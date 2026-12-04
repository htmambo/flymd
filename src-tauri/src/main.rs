// flymd 桌面端：Tauri 2
// 职责：对话框、文件系统、存储、窗口状态、外链打开等插件初始化

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use tauri::{Manager, Emitter, State};
use tauri_plugin_fs::FsExt;

mod ai_guard;
use std::sync::atomic::Ordering;
// 全局共享：保存通过“打开方式/默认程序”传入且可能早于前端监听的文件路径
#[derive(Default)]
struct PendingOpenPath(std::sync::Mutex<Option<String>>);

// 应用级共享状态：T7 用于窗口显示的 exactly-once 标记；T8 在此基础上扩展
// http client / s3 client 缓存等字段，字段保持 pub 便于直接扩展。
pub struct AppState {
  pub window_shown: std::sync::atomic::AtomicBool,
  // 当前库根（动态 fs scope 的可信来源）。frontend 在库激活/切换时通过
  // grant_fs_scope 命令写入；后端 any 路径命令据此拒绝越界访问。
  pub library_root: std::sync::Arc<std::sync::Mutex<Option<std::path::PathBuf>>>,
  // 无库启动期显式授权的路径白名单：由 OS「打开方式」事件与前端文件对话框选择登记。
  // 无库时 any 路径命令仅放行这些路径（及应用内部路径），不再无条件放行一切。
  pub open_paths: std::sync::Arc<std::sync::Mutex<Vec<std::path::PathBuf>>>,
  // T8 共享 reqwest client：默认配置（无 timeout/redirect/代理/TLS 等特殊项）。
  // 逐点审计结论（FR-4）：原 4 个 Client::builder() 调用点均只配置了 timeout/User-Agent，
  // 可 per-request 复原，已改用 state.http + RequestBuilder::timeout/.header：
  //   http_xmlrpc_post(.timeout 20s)、flymd_piclist_upload(.timeout 30s)、
  //   check_update(UA flymd-updater + 10s)、download_file(UA flymd-updater + 120s)。
  // 例外（保留独立 client，无法 per-request 复原，与 ai_novel 同列）：
  //   ai_novel_api —— connect_timeout / http1_only / pool_max_idle_per_host(0) 均为 client 级配置。
  pub http: reqwest::Client,
  // XML-RPC 专用 client：默认 client 会跟随重定向，公网 URL 可 302 到 169.254.169.254，
  // 绕过 validate_xmlrpc_url 的入口校验。这里在每一跳重定向上重新执行同一校验。
  pub http_xmlrpc: reqwest::Client,
  // T8 S3 client 缓存：key = "endpoint|region|ak|sk|pathStyle" 组合字符串（不哈希，免碰撞），
  // value = (SdkConfig, s3::Client)。锁仅保护查/插两个短临界区，禁止持锁跨 await。
  pub s3_cache: std::sync::Mutex<std::collections::HashMap<String, (aws_config::SdkConfig, aws_sdk_s3::Client)>>,
  // 更新安装包的“已验签”白名单：download_file 校验通过后写入
  // 「规范化绝对路径 → SHA-256」。run_installer 只允许启动此表中的文件，
  // 并在 spawn 前重新计算哈希，防止校验后被替换（TOCTOU）。
  pub verified_installs: std::sync::Mutex<std::collections::HashMap<std::path::PathBuf, String>>,
  // 由 check_update 从 GitHub API（固定仓库）登记的「下载 URL → SHA-256」。
  // 这是更新链路的信任锚：渲染进程只能引用这里出现过的 URL，
  // 不能自带 URL + 自带摘要来让任意二进制通过校验。
  pub pending_assets: std::sync::Mutex<std::collections::HashMap<String, String>>,
}

/// 纯逻辑：把 shown 从 false 原子翻转为 true，仅「首次」调用返回 true。
/// compare_exchange exactly-once 语义：并发/重复调用下 show+set_focus 至多发生一次。
fn try_mark_shown(shown: &std::sync::atomic::AtomicBool) -> bool {
  shown
    .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
    .is_ok()
}

/// show + set_focus 的窗口抽象：ready 命令拿到的是 `Window`，setup 兜底线程
/// 经 `get_webview_window` 拿到的是 `WebviewWindow`，二者在此复用同一封装。
trait RevealOnce {
  fn show_and_focus(&self);
}

impl RevealOnce for tauri::Window {
  fn show_and_focus(&self) {
    let _ = self.show();
    let _ = self.set_focus();
  }
}

impl RevealOnce for tauri::WebviewWindow {
  fn show_and_focus(&self) {
    // show 失败必须留痕：否则前端与兜底双通道都失败时窗口静默不可见，无法排查
    if let Err(e) = self.show() { eprintln!("[flymd] window show failed: {e}"); }
    let _ = self.set_focus();
  }
}

/// 前端异常时的兜底显示延迟（各平台兜底线程共用）。
const SHOW_FALLBACK_MS: u64 = 2500;

/// 薄封装：只有赢得首次显示权的调用方才真正 show + set_focus。
fn reveal_window_once(window: &impl RevealOnce, shown: &std::sync::atomic::AtomicBool) -> bool {
  if !try_mark_shown(shown) {
    return false;
  }
  window.show_and_focus();
  true
}

/// 前端首帧就绪后的第二显示通道（幂等）：与 setup 兜底线程共享同一
/// AppState.window_shown，前端先到时由本命令显示，前端异常时由 setup
/// 2500ms 兜底，二者至多生效一次。
#[tauri::command]
fn flymd_window_ready(window: tauri::Window, state: State<'_, AppState>) {
  reveal_window_once(&window, &state.window_shown);
}
use serde::{Deserialize, Serialize};
use sha2::Digest;
use chrono::{DateTime, Utc};
use std::time::Duration;
use std::sync::OnceLock;

#[cfg(target_os = "linux")]
fn init_linux_render_env() {
  // Linux 默认禁用 WebKitGTK 的 DMABUF 渲染，降低白屏概率；若用户显式设置则尊重用户配置
  use std::env;
  if env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_none() {
    env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
  }
}

// 跨平台:窗口初始化时同步一次 is_maximized 作为前端初始状态 baseline。
// 注意:这里**不**注册 on_window_event 循环监听,因为 macOS WKWebView 上
// 任何调 is_maximized() 都会触发 Tauri #5812/#13199 描述的 looped resize
// 死循环,导致调整尺寸后拖拽 / 按钮 / Cmd+Q 全部失效。
// 真实状态变化的同步完全交给前端的"点最大化按钮 → 主动 syncNow"路径。
fn sync_initial_maximized_state(win: &tauri::WebviewWindow) {
  // 故意只调一次,不存 last_maximized、不 emit、不注册回调。
  // 这次调用的目的是"基线",实际值用 _ 占位,前端如果需要可主动调 syncNow() 拉取。
  let _ = win.is_maximized();
}

// Windows:启动期 baseline。原 install_windows_maximized_resizable_workaround
// 现在仅作为 Windows 路径下"启动时做一次同步"的入口,内部调 sync_initial_maximized_state。
// 注意:这里不去动 resizable(会影响 Windows 的"拖拽标题栏下拉还原"行为)。
#[cfg(target_os = "windows")]
fn install_windows_maximized_resizable_workaround(win: &tauri::WebviewWindow) {
  sync_initial_maximized_state(win);
}

// 启动诊断日志：发布版也能落盘，便于定位“黑屏/卡初始化”等问题
static STARTUP_LOG_PATH: OnceLock<std::path::PathBuf> = OnceLock::new();
static PANIC_HOOK_INSTALLED: OnceLock<()> = OnceLock::new();

// 网络代理设置：由前端写入（主题面板），用于影响 Rust 侧 reqwest/tauri-plugin-http 的新请求
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct NetworkProxyPrefs {
  enabled: bool,
  proxy_url: String,
  no_proxy: String,
}

static NETWORK_PROXY_PREFS: OnceLock<std::sync::Mutex<NetworkProxyPrefs>> = OnceLock::new();

fn default_network_proxy_prefs() -> NetworkProxyPrefs {
  NetworkProxyPrefs {
    enabled: false,
    proxy_url: "".into(),
    no_proxy: "".into(),
  }
}

fn normalize_network_no_proxy(raw: &str) -> String {
  fn add(out: &mut Vec<String>, value: &str) {
    let v = value.trim();
    if v.is_empty() {
      return;
    }
    if out.iter().any(|x| x.eq_ignore_ascii_case(v)) {
      return;
    }
    out.push(v.to_string());
  }

  let mut out: Vec<String> = Vec::new();
  for part in raw.split(|c| c == ',' || c == ' ' || c == '\n' || c == '\r' || c == '\t') {
    add(&mut out, part);
  }
  // 本机地址必须默认绕过代理，否则 dev 服务、本地接口和 WebView 内部请求都会被拖进慢路径。
  for part in ["localhost", "127.0.0.1", "::1"] {
    add(&mut out, part);
  }
  out.join(",")
}

fn apply_network_proxy_env(p: &NetworkProxyPrefs) -> Result<(), String> {
  use std::env;
  if !p.enabled {
    env::remove_var("HTTP_PROXY");
    env::remove_var("HTTPS_PROXY");
    env::remove_var("NO_PROXY");
    return Ok(());
  }

  let u = p.proxy_url.trim();
  if u.is_empty() {
    return Err("proxyUrl 为空".into());
  }

  let parsed = url::Url::parse(u).map_err(|e| format!("proxyUrl 非法：{e}"))?;
  let scheme = parsed.scheme().to_ascii_lowercase();
  if scheme != "http" && scheme != "https" {
    return Err("proxyUrl 仅支持 http/https".into());
  }

  env::set_var("HTTP_PROXY", u);
  env::set_var("HTTPS_PROXY", u);
  let np = normalize_network_no_proxy(p.no_proxy.trim());
  if np.is_empty() {
    env::remove_var("NO_PROXY");
  } else {
    env::set_var("NO_PROXY", np);
  }
  Ok(())
}

#[tauri::command]
fn set_network_proxy(enabled: bool, proxy_url: Option<String>, no_proxy: Option<String>) -> Result<NetworkProxyPrefs, String> {
  let mut prefs = NetworkProxyPrefs {
    enabled,
    proxy_url: proxy_url.unwrap_or_default(),
    no_proxy: no_proxy.unwrap_or_default(),
  };
  if prefs.enabled {
    prefs.no_proxy = normalize_network_no_proxy(&prefs.no_proxy);
  }
  apply_network_proxy_env(&prefs)?;
  let lock = NETWORK_PROXY_PREFS.get_or_init(|| std::sync::Mutex::new(default_network_proxy_prefs()));
  {
    let mut guard = lock.lock().unwrap_or_else(|p| p.into_inner());
    *guard = prefs.clone();
  }
  Ok(prefs)
}

#[tauri::command]
fn get_network_proxy() -> Result<NetworkProxyPrefs, String> {
  let lock = NETWORK_PROXY_PREFS.get_or_init(|| std::sync::Mutex::new(default_network_proxy_prefs()));
  let guard = lock.lock().unwrap_or_else(|p| p.into_inner());
  Ok(guard.clone())
}

fn now_epoch_ms() -> u128 {
  std::time::SystemTime::now()
    .duration_since(std::time::UNIX_EPOCH)
    .map(|d| d.as_millis())
    .unwrap_or(0)
}

fn try_write_log_line(path: &std::path::Path, line: &str) -> std::io::Result<()> {
  use std::io::Write;
  let mut f = std::fs::OpenOptions::new()
    .create(true)
    .append(true)
    .open(path)?;
  writeln!(f, "{line}")?;
  Ok(())
}

fn write_startup_log(line: &str) {
  let Some(path) = STARTUP_LOG_PATH.get() else { return; };
  let _ = try_write_log_line(path, line);
}

fn install_panic_hook_once() {
  if PANIC_HOOK_INSTALLED.set(()).is_err() {
    return;
  }

  std::panic::set_hook(Box::new(|info| {
    // 即使展开后 panic 会被上层捕获/转成错误，这里也值得先落盘：
    // 崩溃现场的栈信息只存在于日志里，错过就再也拿不到了。
    let ts = now_epoch_ms();
    write_startup_log(&format!("[panic] t={ts}ms {info}"));
  }));
}

fn init_startup_log<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
  // 优先写入 app_log_dir；失败则退回 app_data_dir；再失败就放弃（不能为了日志把应用搞崩）
  let dir = app
    .path()
    .app_log_dir()
    .or_else(|_| app.path().app_data_dir());
  let Ok(mut dir) = dir else { return; };
  let _ = std::fs::create_dir_all(&dir);
  dir.push("flymd-startup.log");

  // 覆盖写：保留“最近一次启动”的信息，避免无限增长
  if let Ok(mut f) = std::fs::OpenOptions::new()
    .create(true)
    .write(true)
    .truncate(true)
    .open(&dir)
  {
    use std::io::Write;
    let _ = writeln!(f, "flymd 启动诊断日志（仅保留最近一次）");
  }

  let _ = STARTUP_LOG_PATH.set(dir);
  install_panic_hook_once();

  let ts = now_epoch_ms();
  write_startup_log(&format!("[boot] t={ts}ms pid={}", std::process::id()));

  if let Ok(exe) = std::env::current_exe() {
    let exe_s = exe.to_string_lossy();
    write_startup_log(&format!("[boot] exe={exe_s}"));
    if exe_s.contains("AppTranslocation") {
      write_startup_log("[boot] 检测到 AppTranslocation（quarantine/未签名常见触发点）");
    }
  }
  if let Ok(cwd) = std::env::current_dir() {
    write_startup_log(&format!("[boot] cwd={}", cwd.to_string_lossy()));
  }

  let args: Vec<String> = std::env::args().collect();
  if !args.is_empty() {
    write_startup_log(&format!("[boot] args={}", args.join(" ")));
  }

  // 只记录少量关键变量：GUI 启动与终端启动差异最大的就是这些
  for k in ["PATH", "HOME", "SHELL", "LANG", "LC_ALL"] {
    if let Ok(v) = std::env::var(k) {
      write_startup_log(&format!("[env] {k}={v}"));
    }
  }

  if let Ok(p) = app.path().app_log_dir() {
    write_startup_log(&format!("[path] app_log_dir={}", p.to_string_lossy()));
  }
  if let Ok(p) = app.path().app_config_dir() {
    write_startup_log(&format!("[path] app_config_dir={}", p.to_string_lossy()));
  }
  if let Ok(p) = app.path().app_data_dir() {
    write_startup_log(&format!("[path] app_data_dir={}", p.to_string_lossy()));
  }
}

// 判定是否为受支持的文档扩展名（md/markdown/txt/pdf/doc/docx），并确保路径存在
fn is_supported_doc_path(path: &std::path::Path) -> bool {
  use std::path::Path;
  let p: &Path = path;
  if !p.exists() {
    return false;
  }
  match p.extension().and_then(|s| s.to_str()).map(|s| s.to_ascii_lowercase()) {
    Some(ext) => {
      ext == "md" || ext == "markdown" || ext == "txt" || ext == "pdf"
        || ext == "doc" || ext == "docx"
    }
    None => false,
  }
}

/// 越权防护：确认 `path` 位于 `root` 之内，且不是 `root` 本身。
///
/// move_to_trash / force_remove_path 此前对任意绝对路径来者不拒 —— 前端若因缺陷
/// 传错路径，整个库会被移进回收站。后端这道防线与前端的 isInside 检查互补：
/// 前端能挡住已知的调用路径，这里挡住「将来某个调用点忘了检查」。
///
/// 两处关键处理：
///  - 用 Path::starts_with 做**组件级**比较而非字符串前缀，
///    否则 /notes-backup 会被误判为在 /notes 之内；
///  - 目标可能已不存在（这本来就是删除操作），canonicalize 失败时退化为
///    「规范化父目录 + 重新拼接文件名」，仍然能消除 .. 与符号链接。
fn ensure_inside_root(root: &str, path: &str) -> Result<(), String> {
  use std::path::{Path, PathBuf};

  let root_path = PathBuf::from(root);
  let target = PathBuf::from(path);

  if !target.is_absolute() {
    return Err(format!("拒绝操作非绝对路径: {path}"));
  }
  if !root_path.is_absolute() {
    return Err(format!("root 必须是绝对路径: {root}"));
  }

  let root_canonical = root_path
    .canonicalize()
    .map_err(|e| format!("root 不可访问: {e}"))?;

  let target_canonical: PathBuf = match target.canonicalize() {
    Ok(p) => p,
    Err(_) => {
      // 目标已不存在：规范化父目录后重新拼回文件名
      let parent: &Path = target
        .parent()
        .ok_or_else(|| format!("无效路径: {path}"))?;
      let parent_canonical = parent
        .canonicalize()
        .map_err(|e| format!("父目录不可访问: {e}"))?;
      match target.file_name() {
        Some(name) => parent_canonical.join(name),
        None => parent_canonical,
      }
    }
  };

  if target_canonical == root_canonical {
    return Err("拒绝删除库根目录本身".to_string());
  }
  if !target_canonical.starts_with(&root_canonical) {
    return Err(format!("拒绝操作库外路径: {path}"));
  }
  Ok(())
}

// 判定是否为 Markdown 类文本（供插件扫描使用，不包含 PDF）
fn is_markdown_like_path(path: &std::path::Path) -> bool {
  use std::path::Path;
  let p: &Path = path;
  if !p.exists() {
    return false;
  }
  match p.extension().and_then(|s| s.to_str()).map(|s| s.to_ascii_lowercase()) {
    Some(ext) => ext == "md" || ext == "markdown" || ext == "txt",
    None => false,
  }
}

fn normalize_startup_doc_path(path: std::path::PathBuf) -> Option<std::path::PathBuf> {
  let candidate = if path.is_absolute() {
    path
  } else {
    match std::env::current_dir() {
      Ok(cwd) => cwd.join(path),
      Err(_) => path,
    }
  };

  if !is_supported_doc_path(&candidate) {
    return None;
  }

  Some(candidate.canonicalize().unwrap_or(candidate))
}

fn startup_open_path_from_args() -> Option<std::path::PathBuf> {
  use std::path::PathBuf;

  let args: Vec<std::ffi::OsString> = std::env::args_os().skip(1).collect();
  if args.iter().any(|arg| arg.to_string_lossy() == "--sticky-note") {
    return None;
  }

  args
    .into_iter()
    .filter_map(|arg| normalize_startup_doc_path(PathBuf::from(arg)))
    .next()
}

// 单实例回调专用：用“第二个实例的 cwd”解析相对路径（不能用当前进程的 cwd）。
fn normalize_doc_path_with_cwd(path: std::path::PathBuf, cwd: &str) -> Option<std::path::PathBuf> {
  let candidate = if path.is_absolute() {
    path
  } else {
    std::path::PathBuf::from(cwd).join(path)
  };

  if !is_supported_doc_path(&candidate) {
    return None;
  }

  Some(candidate.canonicalize().unwrap_or(candidate))
}

// 单实例：第二个实例启动时（文件关联/“打开方式”/“在新实例打开”/“生成便签”）的处理。
// 统一语义：把传入的文件并入已运行实例，作为“新标签”打开，并把主窗口拉到前台；
// 第二个实例随后由插件自动退出，不再出现第二个窗口。
fn handle_second_instance_open<R: tauri::Runtime>(app: &tauri::AppHandle<R>, argv: &[String], cwd: &str) {
  use std::path::PathBuf;

  // 取第一个受支持的文档路径；忽略 --sticky-note 等开关 token（按用户选择统一并入标签页）。
  let doc = argv
    .iter()
    .skip(1)
    .filter(|a| !a.starts_with("--"))
    .filter_map(|a| normalize_doc_path_with_cwd(PathBuf::from(a), cwd))
    .next();

  // 单实例语义即“聚焦已有窗口”：无论是否带文件，都先把主窗口唤起到前台。
  if let Some(win) = app.get_webview_window("main") {
    let _ = win.unminimize();
    let _ = win.show();
    let _ = win.set_focus();
  }

  if let Some(path) = doc {
    // 复用统一分发：写入 PendingOpenPath 兜底 + 向前端发送 open-file（前端走标签系统新开标签）
    dispatch_open_file_event(app, &path);
  }
}

// 统一的“打开方式/默认程序”事件分发：写入 PendingOpenPath，并向前端发送 open-file 事件
fn dispatch_open_file_event<R: tauri::Runtime>(app: &tauri::AppHandle<R>, path: &std::path::Path) {
  if !is_supported_doc_path(path) {
    return;
  }
  let path_str = path.to_string_lossy().to_string();
  write_startup_log(&format!("[open] {}", path_str));
  // 无库启动期白名单：OS「打开方式」传入的路径是用户显式授权，登记后 any 路径命令才放行。
  if let Some(state) = app.try_state::<AppState>() {
    if let Ok(canon) = std::fs::canonicalize(path) {
      if let Ok(mut paths) = state.open_paths.lock() {
        if !paths.contains(&canon) { paths.push(canon); }
      }
    }
  }
  // 先写入共享状态：即便当前窗口尚未创建，前端仍可在启动后通过 get_pending_open_path 主动拉取
  if let Some(state) = app.try_state::<PendingOpenPath>() {
    if let Ok(mut slot) = state.0.lock() {
      *slot = Some(path_str.clone());
    }
  }
  // 若主窗口已存在，则主动发送 open-file 事件；否则仅依赖前端兜底拉取
  if let Some(win) = app.get_webview_window("main") {
    let win_clone = win.clone();
    let path_clone = path_str.clone();
    std::thread::spawn(move || {
      std::thread::sleep(std::time::Duration::from_millis(500));
      let _ = win_clone.emit("open-file", path_clone);
      let _ = win_clone.set_focus();
    });
  }
}

// macOS：通过 RunEvent::Opened 捕获 Finder/Launch Services 传入的文件 URL，并复用统一分发逻辑
#[cfg(target_os = "macos")]
fn init_macos_open_plugin<R: tauri::Runtime>() -> tauri::plugin::TauriPlugin<R> {
  // TauriPlugin 不在此处引入：返回类型已用完整路径 tauri::plugin::TauriPlugin
  use tauri::plugin::Builder as PluginBuilder;
  use tauri::RunEvent;

  PluginBuilder::new("macos-open-handler")
    .on_event(|app, event| {
      if let RunEvent::Opened { urls } = event {
        write_startup_log(&format!("[run] Opened urls={}", urls.len()));
        for url in urls {
          // 仅处理 file:// URL，其它协议（如自定义 URL Scheme）暂不介入
          if url.scheme() != "file" {
            continue;
          }
          if let Ok(path) = url.to_file_path() {
            dispatch_open_file_event(app, &path);
          }
        }
      }
    })
    .build()
}


#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UploadReq {
  access_key_id: String,
  secret_access_key: String,
  bucket: String,
  #[serde(default)]
  region: Option<String>,
  #[serde(default)]
  endpoint: Option<String>,
  #[serde(default = "UploadReq::default_true")]
  force_path_style: bool,
  #[serde(default = "UploadReq::default_true")]
  acl_public_read: bool,
  #[serde(default)]
  custom_domain: Option<String>,
  key: String,
  #[serde(default)]
  content_type: Option<String>,
  // 前端可传 Uint8Array -> Vec<u8>
  bytes: Vec<u8>,
}

impl UploadReq {
  fn default_true() -> bool { true }
}

#[derive(Debug, Serialize)]
struct UploadResp {
  key: String,
  public_url: String,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
struct UploadedImageRecord {
  id: String,
  bucket: String,
  key: String,
  public_url: String,
  uploaded_at: String,
  #[serde(default)]
  file_name: Option<String>,
  #[serde(default)]
  content_type: Option<String>,
  #[serde(default)]
  size: Option<u64>,
  // 新增：图床来源（默认 None 视为 s3）
  #[serde(default)]
  provider: Option<String>,
  // 新增：部分图床（如 ImgLa/Lsky）使用数值 key 删除
  #[serde(default)]
  remote_key: Option<u64>,
  // 新增：相册范围（如 ImgLa/Lsky 的 album_id）
  #[serde(default)]
  album_id: Option<u64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UploaderDeleteReq {
  access_key_id: String,
  secret_access_key: String,
  bucket: String,
  #[serde(default)]
  region: Option<String>,
  #[serde(default)]
  endpoint: Option<String>,
  #[serde(default)]
  force_path_style: Option<bool>,
  key: String,
}

fn uploader_history_path(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
  let mut dir = app
    .path()
    .app_config_dir()
    .map_err(|e| format!("app_config_dir error: {e}"))?;
  dir.push("uploader-history.json");
  Ok(dir)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PresignReq {
  access_key_id: String,
  secret_access_key: String,
  bucket: String,
  #[serde(default)]
  region: Option<String>,
  #[serde(default)]
  endpoint: Option<String>,
  #[serde(default)]
  force_path_style: bool,
  #[serde(default)]
  custom_domain: Option<String>,
  key: String,
  #[serde(default)]
  expires: Option<u32>,
}

#[derive(Debug, Serialize)]
struct PresignResp {
  put_url: String,
  public_url: String,
}

/// S3 客户端缓存上限：超出即全清重建（防凭据/端点反复变更导致缓存无界增长）。
const S3_CACHE_MAX_ENTRIES: usize = 32;

/// S3 缓存 key = 有效 endpoint|region|ak|sk 指纹|pathStyle（两处调用点共用此函数防漂移）。
/// SK 不明文入 key：DefaultHasher 64 位指纹（进程内缓存，无需跨版本稳定）；
/// endpoint 取 trim 后有效值（空串 = 未自定义），保证语义相同的配置命中同一条目。
fn s3_cache_key(endpoint: &Option<String>, region: &str, ak: &str, sk: &str, path_style: bool) -> String {
  let endpoint_eff = endpoint.as_deref().map(str::trim).filter(|s| !s.is_empty()).unwrap_or("");
  let sk_fp = {
    let mut h = std::collections::hash_map::DefaultHasher::new();
    std::hash::Hash::hash(sk, &mut h);
    format!("{:016x}", std::hash::Hasher::finish(&h))
  };
  format!("{}|{}|{}|{}|{}", endpoint_eff, region, ak, sk_fp, path_style)
}

/// 有界插入（调用方持有锁）：≥ S3_CACHE_MAX_ENTRIES 时全清再插，重建代价可忽略。
fn s3_cache_insert_bounded(
  cache: &mut std::collections::HashMap<String, (aws_config::SdkConfig, aws_sdk_s3::Client)>,
  key: String,
  val: (aws_config::SdkConfig, aws_sdk_s3::Client),
) {
  if cache.len() >= S3_CACHE_MAX_ENTRIES { cache.clear(); }
  cache.insert(key, val);
}

#[tauri::command]
async fn upload_to_s3(req: UploadReq, state: State<'_, AppState>) -> Result<UploadResp, String> {
  // 使用 AWS SDK for Rust 直传，行为与 PicList（SDK）一致；仅构建机需工具链，用户零依赖。
  use aws_sdk_s3 as s3;
  use aws_config::meta::region::RegionProviderChain;
  use s3::config::Region;
  use s3::types::ObjectCannedAcl;
  use s3::primitives::ByteStream;

  let region_str = req.region.clone().unwrap_or_else(|| "us-east-1".to_string());

  // region 取默认值后的有效值；key 构造统一走 s3_cache_key（两处调用点防漂移）
  let cache_key = s3_cache_key(&req.endpoint, &region_str, &req.access_key_id, &req.secret_access_key, req.force_path_style);

  // 查缓存：锁仅保护 map 查询这一个短临界区，guard 在块结束即释放，绝不持锁跨 await
  let cached = {
    let cache = state
      .s3_cache
      .lock()
      .map_err(|e| format!("s3 cache lock error: {e}"))?;
    cache.get(&cache_key).cloned()
  };

  let (_base_conf, client) = match cached {
    Some(tuple) => tuple,
    None => {
      // 未命中：释放锁后构建（load().await 不得持锁），完成后再短暂加锁插入
      let region = Region::new(region_str.clone());
      let region_provider = RegionProviderChain::first_try(region.clone());
      let base_conf = aws_config::defaults(aws_config::BehaviorVersion::latest())
        .region(region_provider)
        .load()
        .await;

      let creds = s3::config::Credentials::new(
        req.access_key_id.clone(),
        req.secret_access_key.clone(),
        None,
        None,
        "flymd",
      );
      let mut conf_builder = s3::config::Builder::from(&base_conf)
        .credentials_provider(creds)
        .force_path_style(req.force_path_style);
      if let Some(ep) = &req.endpoint { if !ep.trim().is_empty() { conf_builder = conf_builder.endpoint_url(ep.trim()); } }
      let conf = conf_builder.build();
      let client = s3::Client::from_conf(conf);
      let tuple = (base_conf, client);
      {
        let mut cache = state
          .s3_cache
          .lock()
          .map_err(|e| format!("s3 cache lock error: {e}"))?;
        // 并发 miss 时后者覆盖前者，结果等价；有界插入（超限全清重建）
        s3_cache_insert_bounded(&mut cache, cache_key, tuple.clone());
      }
      tuple
    }
  };

  let mut put = client
    .put_object()
    .bucket(req.bucket.clone())
    .key(req.key.clone())
    .body(ByteStream::from(req.bytes.clone()));
  if let Some(ct) = &req.content_type { if !ct.is_empty() { put = put.content_type(ct); } }
  if req.acl_public_read { put = put.acl(ObjectCannedAcl::PublicRead); }
  put.send().await.map_err(|e| format!("put_object error: {e}"))?;

  // 生成外链
  let key_enc = percent_encoding::utf8_percent_encode(&req.key, percent_encoding::NON_ALPHANUMERIC).to_string();
  let public_url = if let Some(custom) = &req.custom_domain {
    let base = custom.trim_end_matches('/');
    format!("{}/{}", base, key_enc)
  } else if let Some(ep) = &req.endpoint {
    let ep = ep.trim_end_matches('/');
    if req.force_path_style {
      // path-style: <endpoint>/<bucket>/<key>
      format!("{}/{}/{}", ep, req.bucket, key_enc)
    } else {
      // virtual-host: https://<bucket>.<host>/<key>
      match ep.parse::<url::Url>() {
        Ok(u) => format!("{}://{}.{}{}{}{}{}", u.scheme(), req.bucket, u.host_str().unwrap_or(""), if u.port().is_some() { ":" } else { "" }, u.port().map(|p| p.to_string()).unwrap_or_default(), if u.path() == "/" { "" } else { u.path() }, format!("/{}", key_enc)),
        Err(_) => format!("{}/{}/{}", ep, req.bucket, key_enc),
      }
    }
  } else {
    // 默认 S3 公域名
    if req.force_path_style { format!("https://s3.amazonaws.com/{}/{}", req.bucket, key_enc) } else { format!("https://{}.s3.amazonaws.com/{}", req.bucket, key_enc) }
  };

  Ok(UploadResp { key: req.key, public_url })
}

#[tauri::command]
async fn presign_put(req: PresignReq) -> Result<PresignResp, String> {
  use hmac::{Hmac, Mac};
  use sha2::Sha256;
  use std::time::SystemTime;

  let region_str = req.region.clone().unwrap_or_else(|| "us-east-1".to_string());
  let service = "s3";
  let expires = req.expires.unwrap_or(600);

  // 构建基础 URL 与 CanonicalURI
  let ep = req.endpoint.clone().unwrap_or_else(|| "https://s3.amazonaws.com".to_string());
  let ep_url = ep.parse::<url::Url>().map_err(|e| format!("invalid endpoint: {e}"))?;

  fn aws_uri_encode_segment(seg: &str) -> String {
    let mut out = String::with_capacity(seg.len());
    for &b in seg.as_bytes() {
      let c = b as char;
      let is_unreserved = (b'A'..=b'Z').contains(&b)
        || (b'a'..=b'z').contains(&b)
        || (b'0'..=b'9').contains(&b)
        || c == '-' || c == '_' || c == '.' || c == '~';
      if is_unreserved { out.push(c) } else { out.push('%'); out.push_str(&format!("{:02X}", b)); }
    }
    out
  }
  let key_enc = req.key.split('/').map(aws_uri_encode_segment).collect::<Vec<_>>().join("/");

  let (mut base_url, host_for_sig, canonical_uri) = if req.force_path_style {
    // <endpoint>/<bucket>/<key>
    let mut u = ep_url.clone();
    let mut new_path = u.path().trim_end_matches('/').to_string();
    new_path.push('/'); new_path.push_str(&req.bucket);
    new_path.push('/'); new_path.push_str(&key_enc);
    u.set_path(&new_path);
    let host_sig = u.host_str().unwrap_or("").to_string();
    (u, host_sig, new_path)
  } else {
    // https://<bucket>.<host>/<key>
    let host = format!("{}.{}", req.bucket, ep_url.host_str().unwrap_or(""));
    let u = url::Url::parse(&format!("{}://{}/{}", ep_url.scheme(), host, key_enc))
      .map_err(|e| format!("build url error: {e}"))?;
    (u, host, format!("/{}", key_enc))
  };

  // 构建 X-Amz-* 查询参数（不包含 Signature）
  let sys_now = SystemTime::now();
  let datetime: DateTime<Utc> = sys_now.into();
  let amz_date = datetime.format("%Y%m%dT%H%M%SZ").to_string();
  let date_stamp = datetime.format("%Y%m%d").to_string();
  let scope = format!("{}/{}/{}/aws4_request", date_stamp, region_str, service);

  // Query 编码（RFC3986，空格用 %20）
  fn enc_q(v: &str) -> String {
    let mut out = String::new();
    for &b in v.as_bytes() {
      let c = b as char;
      let unreserved = (b'A'..=b'Z').contains(&b)
        || (b'a'..=b'z').contains(&b)
        || (b'0'..=b'9').contains(&b)
        || c == '-' || c == '_' || c == '.' || c == '~';
      if unreserved { out.push(c) } else { out.push('%'); out.push_str(&format!("{:02X}", b)); }
    }
    out
  }

  let mut query: Vec<(String, String)> = vec![
    ("X-Amz-Algorithm".into(), "AWS4-HMAC-SHA256".into()),
    ("X-Amz-Credential".into(), format!("{}/{}", req.access_key_id, scope)),
    ("X-Amz-Date".into(), amz_date.clone()),
    ("X-Amz-Expires".into(), expires.to_string()),
    ("X-Amz-SignedHeaders".into(), "host".into()),
  ];
  query.sort_by(|a,b| a.0.cmp(&b.0));
  let canonical_query = query.iter().map(|(k,v)| format!("{}={}", enc_q(k), enc_q(v))).collect::<Vec<_>>().join("&");

  // CanonicalHeaders / SignedHeaders / HashedPayload
  let canonical_headers = format!("host:{}\n", host_for_sig);
  let signed_headers = "host";
  let hashed_payload = "UNSIGNED-PAYLOAD";

  // CanonicalRequest
  let canonical_request = format!(
    "PUT\n{}\n{}\n{}\n{}\n{}",
    canonical_uri, canonical_query, canonical_headers, signed_headers, hashed_payload
  );

  // StringToSign
  let string_to_sign = format!(
    "AWS4-HMAC-SHA256\n{}\n{}\n{}",
    amz_date,
    scope,
    hex::encode(sha2::Sha256::digest(canonical_request.as_bytes()))
  );

  // 派生签名密钥
  type HmacSha256 = Hmac<Sha256>;
  fn hmac(key: &[u8], data: &str) -> Vec<u8> { let mut mac = HmacSha256::new_from_slice(key).unwrap(); mac.update(data.as_bytes()); mac.finalize().into_bytes().to_vec() }
  let k_date = hmac(format!("AWS4{}", req.secret_access_key).as_bytes(), &date_stamp);
  let k_region = hmac(&k_date, &region_str);
  let k_service = hmac(&k_region, service);
  let k_signing = hmac(&k_service, "aws4_request");
  let signature = hex::encode(hmac(&k_signing, &string_to_sign));

  // 构造最终 URL（附加 Signature）
  let mut final_q = canonical_query.clone();
  final_q.push_str(&format!("&X-Amz-Signature={}", signature));
  base_url.set_query(Some(&final_q));

  // 生成外链
  let public_url = if let Some(custom) = &req.custom_domain {
    let base = custom.trim_end_matches('/');
    format!("{}/{}", base, key_enc)
  } else if req.force_path_style {
    format!("{}/{}/{}", ep.trim_end_matches('/'), req.bucket, key_enc)
  } else {
    format!("{}://{}.{}{}{}{}{}",
      ep_url.scheme(), req.bucket, ep_url.host_str().unwrap_or(""),
      if ep_url.port().is_some() { ":" } else { "" }, ep_url.port().map(|p| p.to_string()).unwrap_or_default(),
      if ep_url.path() == "/" { "" } else { ep_url.path() },
      format!("/{}", key_enc)
    )
  };

  Ok(PresignResp { put_url: base_url.to_string(), public_url })
}

// S3/R2 上传历史管理：仅记录非敏感元数据，便于前端插件查看与删除
#[tauri::command]
async fn flymd_record_uploaded_image(app: tauri::AppHandle, record: UploadedImageRecord) -> Result<(), String> {
  use std::fs;

  let path = uploader_history_path(&app)?;
  tauri::async_runtime::spawn_blocking(move || {
    if let Some(parent) = path.parent() {
      fs::create_dir_all(parent).map_err(|e| format!("create_dir_all error: {e}"))?;
    }
    let mut list: Vec<UploadedImageRecord> = match fs::read_to_string(&path) {
      Ok(text) => serde_json::from_str(&text).unwrap_or_default(),
      Err(_) => Vec::new(),
    };
    // 去重：同 bucket/key/public_url 仅保留最新一条
    if let Some(pos) = list
      .iter()
      .position(|x| x.bucket == record.bucket && x.key == record.key && x.public_url == record.public_url)
    {
      list.remove(pos);
    }
    list.push(record);
    const MAX_ITEMS: usize = 2000;
    if list.len() > MAX_ITEMS {
      let drop_n = list.len() - MAX_ITEMS;
      list.drain(0..drop_n);
    }
    let json = serde_json::to_string_pretty(&list).map_err(|e| format!("serialize error: {e}"))?;
    fs::write(&path, json.as_bytes()).map_err(|e| format!("write error: {e}"))?;
    Ok::<(), String>(())
  })
  .await
  .map_err(|e| format!("join error: {e}"))??;

  Ok(())
}

#[tauri::command]
async fn flymd_list_uploaded_images(app: tauri::AppHandle) -> Result<Vec<UploadedImageRecord>, String> {
  use std::fs;

  let path = uploader_history_path(&app)?;
  let list = tauri::async_runtime::spawn_blocking(move || {
    if !path.exists() {
      return Ok::<Vec<UploadedImageRecord>, String>(Vec::new());
    }
    let text = fs::read_to_string(&path).map_err(|e| format!("read error: {e}"))?;
    let mut list: Vec<UploadedImageRecord> = serde_json::from_str(&text).unwrap_or_default();
    // 按时间倒序返回（新上传在前）
    list.sort_by(|a, b| b.uploaded_at.cmp(&a.uploaded_at));
    Ok(list)
  })
  .await
  .map_err(|e| format!("join error: {e}"))??;

  Ok(list)
}

#[tauri::command]
async fn flymd_delete_uploaded_image(app: tauri::AppHandle, req: UploaderDeleteReq, state: State<'_, AppState>) -> Result<(), String> {
  // 1) 使用当前配置删除远端对象
  use aws_config::meta::region::RegionProviderChain;
  use aws_sdk_s3 as s3;
  use s3::config::Region;

  let region_str = req.region.clone().unwrap_or_else(|| "us-east-1".to_string());
  let path_style = req.force_path_style.unwrap_or(true);

  // 缓存 key 与 upload_to_s3 同一形态（统一走 s3_cache_key 防漂移）。
  let cache_key = s3_cache_key(&req.endpoint, &region_str, &req.access_key_id, &req.secret_access_key, path_style);

  // 查缓存：锁仅保护 map 查询这一个短临界区，guard 在块结束即释放，绝不持锁跨 await
  let cached = {
    let cache = state
      .s3_cache
      .lock()
      .map_err(|e| format!("s3 cache lock error: {e}"))?;
    cache.get(&cache_key).cloned()
  };

  let (_base_conf, client) = match cached {
    Some(tuple) => tuple,
    None => {
      // 未命中：释放锁后构建（load().await 不得持锁），完成后再短暂加锁插入
      let region = Region::new(region_str.clone());
      let region_provider = RegionProviderChain::first_try(region.clone());
      let base_conf = aws_config::defaults(aws_config::BehaviorVersion::latest())
        .region(region_provider)
        .load()
        .await;

      let creds = s3::config::Credentials::new(
        req.access_key_id.clone(),
        req.secret_access_key.clone(),
        None,
        None,
        "flymd",
      );
      let mut conf_builder = s3::config::Builder::from(&base_conf)
        .credentials_provider(creds)
        .force_path_style(path_style);
      if let Some(ep) = &req.endpoint {
        if !ep.trim().is_empty() {
          conf_builder = conf_builder.endpoint_url(ep.trim());
        }
      }
      let conf = conf_builder.build();
      let client = s3::Client::from_conf(conf);
      let tuple = (base_conf, client);
      {
        let mut cache = state
          .s3_cache
          .lock()
          .map_err(|e| format!("s3 cache lock error: {e}"))?;
        // 并发 miss 时后者覆盖前者，结果等价；有界插入（超限全清重建）
        s3_cache_insert_bounded(&mut cache, cache_key, tuple.clone());
      }
      tuple
    }
  };

  client
    .delete_object()
    .bucket(req.bucket.clone())
    .key(req.key.clone())
    .send()
    .await
    .map_err(|e| format!("delete_object error: {e}"))?;

  // 2) 本地历史中移除对应记录（按 bucket+key 匹配）
  use std::fs;

  let path = uploader_history_path(&app)?;
  let bucket = req.bucket.clone();
  let key = req.key.clone();
  tauri::async_runtime::spawn_blocking(move || {
    if !path.exists() {
      return Ok::<(), String>(());
    }
    let text = fs::read_to_string(&path).map_err(|e| format!("read error: {e}"))?;
    let mut list: Vec<UploadedImageRecord> = serde_json::from_str(&text).unwrap_or_default();
    let before = list.len();
    list.retain(|r| !(r.bucket == bucket && r.key == key));
    if list.len() != before {
      let json = serde_json::to_string_pretty(&list).map_err(|e| format!("serialize error: {e}"))?;
      fs::write(&path, json.as_bytes()).map_err(|e| format!("write error: {e}"))?;
    }
    Ok(())
  })
  .await
  .map_err(|e| format!("join error: {e}"))??;

  Ok(())
}

// ImgLa（Lsky Pro+）图床：相册/图片列表与删除
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ImgLaAuthReq {
  base_url: String,
  token: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ImgLaListImagesReq {
  base_url: String,
  token: String,
  #[serde(default)]
  album_id: Option<u64>,
  #[serde(default)]
  page: Option<u32>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ImgLaDeleteReq {
  base_url: String,
  token: String,
  key: u64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ImgLaUploadReq {
  base_url: String,
  token: String,
  strategy_id: u64,
  #[serde(default)]
  album_id: Option<u64>,
  file_name: String,
  #[serde(default)]
  content_type: Option<String>,
  // 前端可传 Uint8Array -> Vec<u8>
  bytes: Vec<u8>,
}

#[derive(Debug, Serialize)]
struct ImgLaUploadResp {
  key: u64,
  pathname: String,
  public_url: String,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
struct ImgLaAlbum {
  id: u64,
  name: String,
  #[serde(default)]
  intro: Option<String>,
  #[serde(default)]
  image_num: Option<u64>,
}

#[derive(Debug, Serialize, Clone)]
struct ImgLaStrategy {
  id: u64,
  name: String,
  #[serde(skip_serializing_if = "Option::is_none")]
  intro: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  r#type: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  driver: Option<String>,
}

fn imgla_join(base_url: &str, path: &str) -> String {
  let b = base_url.trim().trim_end_matches('/');
  let p = path.trim().trim_start_matches('/');
  format!("{}/{}", b, p)
}

#[tauri::command]
async fn flymd_imgla_upload(req: ImgLaUploadReq) -> Result<ImgLaUploadResp, String> {
  use reqwest::multipart::{Form, Part};
  use serde_json::Value;

  fn short_text(s: &str, max: usize) -> String {
    if s.len() <= max { return s.to_string(); }
    let mut out = String::with_capacity(max + 32);
    for (i, ch) in s.chars().enumerate() {
      if i >= max { break; }
      out.push(ch);
    }
    out.push_str(&format!("…(len={})", s.len()));
    out
  }

  let base = req.base_url.trim().trim_end_matches('/').to_string();
  if base.is_empty() {
    return Err("baseUrl 为空".into());
  }
  let token = req.token.trim().to_string();
  if token.is_empty() {
    return Err("token 为空".into());
  }
  if req.strategy_id == 0 {
    return Err("strategyId 非法".into());
  }
  if req.bytes.is_empty() {
    return Err("bytes 为空".into());
  }

  let url = imgla_join(&base, "/api/v1/upload");
  let ct = req
    .content_type
    .unwrap_or_else(|| "application/octet-stream".to_string());

  let file_part = Part::bytes(req.bytes)
    .file_name(req.file_name.clone())
    .mime_str(&ct)
    .map_err(|e| format!("mime error: {e}"))?;

  let mut form = Form::new()
    .part("file", file_part)
    .text("strategy_id", req.strategy_id.to_string())
    .text("permission", "0");
  if let Some(aid) = req.album_id {
    if aid > 0 {
      form = form.text("album_id", aid.to_string());
    }
  }

  let client = reqwest::Client::builder()
    .timeout(Duration::from_secs(40))
    .build()
    .map_err(|e| format!("client error: {e}"))?;

  let resp = client
    .post(&url)
    .header("Accept", "application/json")
    .bearer_auth(&token)
    .multipart(form)
    .send()
    .await
    .map_err(|e| format!("send error: {e}"))?;

  let status = resp.status();
  let text = resp.text().await.unwrap_or_default();
  if !status.is_success() {
    return Err(format!("HTTP {}: {}", status.as_u16(), short_text(&text, 800)));
  }

  let v: Value = serde_json::from_str(&text).map_err(|e| {
    if cfg!(debug_assertions) {
      format!("json error: {e}; raw={}", short_text(&text, 800))
    } else {
      format!("json error: {e}")
    }
  })?;
  let ok = v.get("status").and_then(|x| x.as_bool()).unwrap_or(false);
  if !ok {
    let msg = v.get("message").and_then(|x| x.as_str()).unwrap_or("upload failed");
    let code = v.get("code").and_then(|x| x.as_i64()).unwrap_or(0);
    if cfg!(debug_assertions) {
      return Err(format!("ImgLa status=false code={} message={} raw={}", code, msg, short_text(&text, 800)));
    }
    return Err(msg.to_string());
  }

  let data = v.get("data").cloned().unwrap_or(Value::Null);
  let key = data.get("key").and_then(|x| x.as_u64()).unwrap_or(0);
  let pathname = data
    .get("pathname")
    .and_then(|x| x.as_str())
    .unwrap_or("")
    .to_string();
  let public_url = data
    .get("links")
    .and_then(|x| x.get("url"))
    .and_then(|x| x.as_str())
    .unwrap_or("")
    .to_string();

  if key == 0 || public_url.is_empty() {
    return Err("ImgLa 返回数据不完整（缺少 url/key）".into());
  }

  Ok(ImgLaUploadResp { key, pathname, public_url })
}

#[tauri::command]
async fn flymd_imgla_list_albums(req: ImgLaAuthReq) -> Result<Vec<ImgLaAlbum>, String> {
  use std::collections::HashSet;
  use serde_json::Value;

  let base = req.base_url.trim().trim_end_matches('/').to_string();
  if base.is_empty() {
    return Err("baseUrl 为空".into());
  }
  let token = req.token.trim().to_string();
  if token.is_empty() {
    return Err("token 为空".into());
  }

  let client = reqwest::Client::builder()
    .timeout(Duration::from_secs(20))
    .build()
    .map_err(|e| format!("client error: {e}"))?;

  let mut url = imgla_join(&base, "/api/v1/albums?page=1&order=earliest");
  let mut out: Vec<ImgLaAlbum> = Vec::new();
  let mut seen: HashSet<u64> = HashSet::new();

  for _ in 0..50 {
    let resp = client
      .get(&url)
      .header("Accept", "application/json")
      .bearer_auth(&token)
      .send()
      .await
      .map_err(|e| format!("send error: {e}"))?;

    let status = resp.status();
    let v: Value = resp.json().await.map_err(|e| format!("json error: {e}"))?;
    if !status.is_success() {
      return Err(format!("HTTP {}: {}", status.as_u16(), v));
    }

    let data = v.get("data").cloned().unwrap_or(Value::Null);
    if let Some(arr) = data.get("data").and_then(|x| x.as_array()) {
      for a in arr {
        let id = a.get("id").and_then(|x| x.as_u64()).unwrap_or(0);
        if id == 0 || seen.contains(&id) { continue; }
        let name = a.get("name").and_then(|x| x.as_str()).unwrap_or("").to_string();
        let intro = a.get("intro").and_then(|x| x.as_str()).map(|s| s.to_string());
        let image_num = a.get("image_num").and_then(|x| x.as_u64());
        out.push(ImgLaAlbum { id, name, intro, image_num });
        seen.insert(id);
      }
    }

    let next = data.get("next_page_url").and_then(|x| x.as_str()).unwrap_or("").trim();
    if next.is_empty() || next == "null" { break; }
    url = if next.starts_with("http://") || next.starts_with("https://") {
      next.to_string()
    } else {
      imgla_join(&base, next)
    };
  }

  Ok(out)
}

#[tauri::command]
async fn flymd_imgla_list_strategies(req: ImgLaAuthReq) -> Result<Vec<ImgLaStrategy>, String> {
  use serde_json::Value;

  fn short_text(s: &str, max: usize) -> String {
    if s.len() <= max { return s.to_string(); }
    let mut out = String::with_capacity(max + 32);
    for (i, ch) in s.chars().enumerate() {
      if i >= max { break; }
      out.push(ch);
    }
    out.push_str(&format!("…(len={})", s.len()));
    out
  }
  fn v_to_u64(v: &Value) -> u64 {
    if let Some(n) = v.as_u64() { return n; }
    if let Some(s) = v.as_str() {
      if let Ok(n) = s.trim().parse::<u64>() { return n; }
    }
    0
  }
  fn v_to_string(v: Option<&Value>) -> Option<String> {
    let Some(v) = v else { return None; };
    if let Some(s) = v.as_str() {
      let t = s.trim();
      if !t.is_empty() { return Some(t.to_string()); }
    }
    None
  }
  fn find_first_id_array<'a>(root: &'a Value) -> Option<&'a Vec<Value>> {
    // 宽松兜底：有些部署返回结构不是 data/data，直接 BFS 找“像策略列表”的数组
    let mut q: Vec<&'a Value> = Vec::new();
    q.push(root);
    for _ in 0..4096 {
      let Some(cur) = q.pop() else { break; };
      if let Some(arr) = cur.as_array() {
        let mut ok = false;
        for it in arr {
          if let Some(obj) = it.as_object() {
            if obj.contains_key("id") {
              ok = true;
              break;
            }
          }
        }
        if ok {
          return Some(arr);
        }
        // 继续向下探测
        for it in arr {
          q.push(it);
        }
      } else if let Some(obj) = cur.as_object() {
        for (_, v) in obj {
          q.push(v);
        }
      }
    }
    None
  }

  let base = req.base_url.trim().trim_end_matches('/').to_string();
  if base.is_empty() {
    return Err("baseUrl 为空".into());
  }
  let token = req.token.trim().to_string();
  if token.is_empty() {
    return Err("token 为空".into());
  }

  let client = reqwest::Client::builder()
    .timeout(Duration::from_secs(20))
    .build()
    .map_err(|e| format!("client error: {e}"))?;

  let url = imgla_join(&base, "/api/v1/strategies");
  let resp = client
    .get(&url)
    .header("Accept", "application/json")
    .bearer_auth(&token)
    .send()
    .await
    .map_err(|e| format!("send error: {e}"))?;

  let status = resp.status();
  let text = resp.text().await.unwrap_or_default();
  let v: Value = serde_json::from_str(&text).map_err(|e| {
    if cfg!(debug_assertions) {
      format!("json error: {e}; raw={}", short_text(&text, 800))
    } else {
      format!("json error: {e}")
    }
  })?;
  if !status.is_success() {
    return Err(format!("HTTP {}: {}", status.as_u16(), v));
  }
  let ok = v.get("status").and_then(|x| x.as_bool()).unwrap_or(false);
  if !ok {
    let msg = v.get("message").and_then(|x| x.as_str()).unwrap_or("list strategies failed");
    return Err(msg.to_string());
  }

  // 兼容两种结构：data: [] 或 data: { data: [] }
  let data = v.get("data").cloned().unwrap_or(Value::Null);
  let arr: Vec<Value> = if let Some(a) = data.as_array() {
    a.clone()
  } else if let Some(a) = data.get("data").and_then(|x| x.as_array()) {
    a.clone()
  } else if let Some(a) = find_first_id_array(&v) {
    a.clone()
  } else {
    Vec::new()
  };
  if arr.is_empty() {
    if cfg!(debug_assertions) {
      return Err(format!("策略列表为空或无法解析; raw={}", short_text(&text, 800)));
    }
    return Err("策略列表为空或无法解析".into());
  }

  let mut out: Vec<ImgLaStrategy> = Vec::new();
  for it in arr {
    let id = it.get("id").map(v_to_u64).unwrap_or(0);
    if id == 0 { continue; }
    let name = it
      .get("name")
      .and_then(|x| x.as_str())
      .map(|s| s.trim().to_string())
      .filter(|s| !s.is_empty())
      .unwrap_or_else(|| format!("#{id}"));
    let intro = v_to_string(it.get("intro"));
    let ty = v_to_string(it.get("type"));
    let driver = v_to_string(it.get("driver"));
    out.push(ImgLaStrategy { id, name, intro, r#type: ty, driver });
  }
  if out.is_empty() {
    if cfg!(debug_assertions) {
      return Err(format!("策略列表解析为空（id 可能异常）; raw={}", short_text(&text, 800)));
    }
    return Err("策略列表解析为空（id 可能异常）".into());
  }
  Ok(out)
}

#[tauri::command]
async fn flymd_imgla_list_images(req: ImgLaListImagesReq) -> Result<Vec<UploadedImageRecord>, String> {
  use serde_json::Value;

  let base = req.base_url.trim().trim_end_matches('/').to_string();
  if base.is_empty() {
    return Err("baseUrl 为空".into());
  }
  let token = req.token.trim().to_string();
  if token.is_empty() {
    return Err("token 为空".into());
  }

  let page = req.page.unwrap_or(1).max(1);
  let mut url = imgla_join(&base, &format!("/api/v1/images?page={}", page));
  if let Some(aid) = req.album_id {
    url.push_str(&format!("&album_id={}", aid));
  }

  let client = reqwest::Client::builder()
    .timeout(Duration::from_secs(25))
    .build()
    .map_err(|e| format!("client error: {e}"))?;

  let resp = client
    .get(&url)
    .header("Accept", "application/json")
    .bearer_auth(&token)
    .send()
    .await
    .map_err(|e| format!("send error: {e}"))?;

  let status = resp.status();
  let v: Value = resp.json().await.map_err(|e| format!("json error: {e}"))?;
  if !status.is_success() {
    return Err(format!("HTTP {}: {}", status.as_u16(), v));
  }

  let mut out: Vec<UploadedImageRecord> = Vec::new();
  let data = v.get("data").cloned().unwrap_or(Value::Null);
  let arr = data.get("data").and_then(|x| x.as_array()).cloned().unwrap_or_default();
  for it in arr {
    let remote_key = it.get("key").and_then(|x| x.as_u64()).unwrap_or(0);
    if remote_key == 0 { continue; }
    let name = it.get("name").and_then(|x| x.as_str()).unwrap_or("").to_string();
    let pathname = it.get("pathname").and_then(|x| x.as_str()).unwrap_or("").to_string();
    let uploaded_at = it.get("date").and_then(|x| x.as_str()).unwrap_or("").to_string();
    let size = it.get("size").and_then(|x| x.as_u64());
    let public_url = it
      .get("links")
      .and_then(|x| x.get("url"))
      .and_then(|x| x.as_str())
      .unwrap_or("")
      .to_string();

    out.push(UploadedImageRecord {
      id: format!("imgla-{}", remote_key),
      bucket: "imgla".to_string(),
      key: if !pathname.is_empty() { pathname } else { remote_key.to_string() },
      public_url,
      uploaded_at,
      file_name: if name.is_empty() { None } else { Some(name) },
      content_type: it.get("mimetype").and_then(|x| x.as_str()).map(|s| s.to_string()),
      size,
      provider: Some("imgla".into()),
      remote_key: Some(remote_key),
      album_id: req.album_id,
    });
  }

  Ok(out)
}

#[tauri::command]
async fn flymd_imgla_delete_image(app: tauri::AppHandle, req: ImgLaDeleteReq) -> Result<(), String> {
  use std::fs;
  use serde_json::Value;

  let base = req.base_url.trim().trim_end_matches('/').to_string();
  if base.is_empty() {
    return Err("baseUrl 为空".into());
  }
  let token = req.token.trim().to_string();
  if token.is_empty() {
    return Err("token 为空".into());
  }
  if req.key == 0 {
    return Err("key 非法".into());
  }

  let client = reqwest::Client::builder()
    .timeout(Duration::from_secs(25))
    .build()
    .map_err(|e| format!("client error: {e}"))?;

  // Lsky Pro+ 新旧接口并存（而且不同部署可能只支持其中一个）：
  // - 新版（用户侧）：DELETE /api/v2/user/photos，Body 为 [id, ...]，成功通常是 204
  // - 兼容新版（部分部署）：DELETE /api/v1/user/photos，Body 为 [id, ...]
  // - 旧版（兼容）：DELETE /api/v1/images/{key}
  // 现实很残酷：你只能兼容它。
  fn parse_status_or_error(text: &str) -> Result<(), String> {
    // Lsky/兰空常见坑：失败也可能返回 200 + { status:false, message:"..." }
    // 另一个坑：token 失效时可能给你返回 200 + HTML（登录页/错误页），这也不能算成功。
    let t = text.trim();
    if t.is_empty() {
      // 空 body：很多接口会这么干（尤其 204）
      return Ok(());
    }
    let v: Value = serde_json::from_str(t).map_err(|_| {
      // 非 JSON：十有八九是 HTML/文本错误页，别自欺欺人。
      "响应不是 JSON（可能是 token 无效返回的 HTML）".to_string()
    })?;
    let ok = v.get("status").and_then(|x| x.as_bool()).unwrap_or(false);
    if ok {
      return Ok(());
    }
    let msg = v
      .get("message")
      .and_then(|x| x.as_str())
      .unwrap_or("delete failed");
    Err(msg.to_string())
  }

  async fn send_delete(
    client: &reqwest::Client,
    token: &str,
    url: &str,
    body_ids: Option<Vec<u64>>,
    expect_204_only: bool,
  ) -> Result<(), String> {
    let mut req = client
      .delete(url)
      .header("Accept", "application/json")
      .bearer_auth(token);
    if let Some(ids) = body_ids {
      req = req.json(&ids);
    }

    let resp = req.send().await.map_err(|e| format!("send error: {e}"))?;
    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    if expect_204_only {
      // 你给我的证据很清楚：204 才是成功。那就别瞎“成功”了。
      if status.as_u16() != 204 {
        return Err(format!("HTTP {}: {}", status.as_u16(), text));
      }
      return Ok(());
    }

    if status.as_u16() == 204 {
      return Ok(());
    }
    if !status.is_success() {
      return Err(format!("HTTP {}: {}", status.as_u16(), text));
    }
    // 2xx 但不是 204：必须是 JSON 且 status=true，否则一律当失败，避免 200+HTML 假成功。
    parse_status_or_error(&text)?;
    Ok(())
  }

  let ids = vec![req.key];
  let candidates: Vec<(String, Option<Vec<u64>>)> = vec![
    // 新版优先：/api/v2/user/photos（204）
    (imgla_join(&base, "/api/v2/user/photos"), Some(ids.clone())),
    // 兼容：部分旧部署还是 v1
    (imgla_join(&base, "/api/v1/user/photos"), Some(ids.clone())),
    (imgla_join(&base, "/user/photos"), Some(ids.clone())),
    // 旧版：/api/v1/images/{key}
    (imgla_join(&base, &format!("/api/v1/images/{}", req.key)), None),
    (imgla_join(&base, &format!("/images/{}", req.key)), None),
  ];

  let mut errs: Vec<String> = Vec::new();
  for (url, body) in candidates {
    let expect_204_only = url.contains("/api/v2/user/photos");
    match send_delete(&client, &token, &url, body, expect_204_only).await {
      Ok(()) => {
        errs.clear();
        break;
      }
      Err(e) => {
        errs.push(format!("{url} -> {e}"));
      }
    }
  }
  if !errs.is_empty() {
    return Err(format!("删除图片失败（已尝试多个接口）：{}", errs.join(" | ")));
  }

  // 同步从本地上传历史中移除（若存在）
  let path = uploader_history_path(&app)?;
  let key = req.key;
  tauri::async_runtime::spawn_blocking(move || {
    if !path.exists() {
      return Ok::<(), String>(());
    }
    let text = fs::read_to_string(&path).map_err(|e| format!("read error: {e}"))?;
    let mut list: Vec<UploadedImageRecord> = serde_json::from_str(&text).unwrap_or_default();
    let before = list.len();
    list.retain(|r| {
      // provider 缺失的旧记录默认视为 s3，不影响
      if r.provider.as_deref() == Some("imgla") {
        return r.remote_key.unwrap_or(0) != key;
      }
      // 兼容早期写入 bucket=imgla 但未写 provider 的记录
      if r.bucket == "imgla" {
        return r.remote_key.unwrap_or(0) != key;
      }
      true
    });
    if list.len() != before {
      let json = serde_json::to_string_pretty(&list).map_err(|e| format!("serialize error: {e}"))?;
      fs::write(&path, json.as_bytes()).map_err(|e| format!("write error: {e}"))?;
    }
    Ok(())
  })
  .await
  .map_err(|e| format!("join error: {e}"))??;

  Ok(())
}


#[derive(Debug, Deserialize)]
struct XmlHttpReq {
  url: String,
  xml: String,
}

/// XML-RPC 目标校验：只允许 http/https，拒绝 link-local/0.0.0.0/8/云元数据主机。
///
/// 私网与回环保留——Typecho 自托管经常是 `http://127.0.0.1` 或 `http://192.168.x.x`。
/// 这条命令的定位是“内部代理”，所以不追求完全禁 SSRF，只切断最危险的 metadata 通道。
///
/// 已知残余：不做 DNS 解析，主机名解析到 link-local 的情况未覆盖（需要 IP 锁定才能根治）；
/// 重定向由 AppState.http_xmlrpc 的 custom policy 在每一跳重新执行本校验。
/// 云元数据 / link-local 等受限地址。私网与回环不放行判断（自托管需要）。
fn ip_is_blocked(ip: std::net::IpAddr) -> Option<&'static str> {
  use std::net::IpAddr;
  match ip {
    IpAddr::V4(v4) => {
      let o = v4.octets();
      if o[0] == 169 && o[1] == 254 {
        return Some("IPv4 link-local / ECS metadata");
      }
      if o[0] == 0 {
        return Some("0.0.0.0/8");
      }
      if o == [100, 100, 100, 200] {
        return Some("Alibaba Cloud metadata");
      }
      if o == [168, 63, 129, 16] {
        return Some("Azure WireServer");
      }
      if o == [192, 0, 0, 192] {
        return Some("Oracle Cloud metadata");
      }
      None
    }
    IpAddr::V6(v6) => {
      if v6.is_unspecified() {
        return Some("未指定地址");
      }
      let s = v6.segments();
      if (s[0] & 0xffc0) == 0xfe80 {
        return Some("IPv6 link-local");
      }
      // AWS IPv6 IMDS: fd00:ec2::254
      if s[0] == 0xfd00
        && s[1] == 0x0ec2
        && s[2] == 0
        && s[3] == 0
        && s[4] == 0
        && s[5] == 0
        && s[6] == 0
        && s[7] == 0x0254
      {
        return Some("AWS IPv6 metadata");
      }
      if let Some(v4) = v6.to_ipv4_mapped() {
        return ip_is_blocked(IpAddr::V4(v4));
      }
      None
    }
  }
}

fn validate_xmlrpc_url(raw: &str) -> Result<url::Url, String> {
  let u = url::Url::parse(raw.trim()).map_err(|e| format!("invalid url: {e}"))?;
  match u.scheme() {
    "http" | "https" => {}
    other => return Err(format!("仅允许 http/https，收到 {other}")),
  }
  let host = u
    .host_str()
    .unwrap_or("")
    .trim_end_matches('.')
    .to_ascii_lowercase();
  if host.is_empty() {
    return Err("URL 缺少主机名".into());
  }
  if host == "metadata.google.internal" || host == "metadata.goog" {
    return Err("拒绝访问云元数据主机".into());
  }
  let ip_host = host.trim_start_matches('[').trim_end_matches(']');
  if let Ok(ip) = ip_host.parse::<std::net::IpAddr>() {
    if let Some(reason) = ip_is_blocked(ip) {
      return Err(format!("拒绝访问受限地址（{reason}）"));
    }
  }
  Ok(u)
}

/// 初始请求前做一次 DNS 解析校验，拦截 `*.nip.io` 这类解析到 link-local 的主机名。
/// 注意：仍未锁定解析结果，存在 DNS rebinding TOCTOU；重定向跳只做字面量校验。
fn resolved_ips_blocked(host: &str, port: u16) -> Result<(), String> {
  use std::net::ToSocketAddrs;
  let host = host.trim_start_matches('[').trim_end_matches(']');
  let Ok(addrs) = (host, port).to_socket_addrs() else {
    // 解析失败交给 reqwest 报错，避免本地 mDNS/特殊解析器被误杀。
    return Ok(());
  };
  for addr in addrs {
    if let Some(reason) = ip_is_blocked(addr.ip()) {
      return Err(format!("目标解析到受限地址（{reason}），已拒绝"));
    }
  }
  Ok(())
}

/// XML-RPC 响应体上限（8MB）：普通 Typecho 响应远小于此值，同时阻断内存型 DoS。
const XMLRPC_MAX_RESPONSE_BYTES: usize = 8 * 1024 * 1024;

#[tauri::command]
async fn http_xmlrpc_post(req: XmlHttpReq, state: State<'_, AppState>) -> Result<String, String> {
  let target = validate_xmlrpc_url(&req.url)?;
  // 主机名解析到 link-local/metadata 的初始请求也拒绝（重定向由 client policy 逐跳校验）。
  let host_for_dns = target.host_str().unwrap_or("").to_string();
  let port = target.port_or_known_default().unwrap_or(80);
  tauri::async_runtime::spawn_blocking(move || resolved_ips_blocked(&host_for_dns, port))
    .await
    .map_err(|e| format!("join error: {e}"))??;
  // 共享 client：原 builder 仅 .timeout(20s)，此处用 RequestBuilder::timeout 复原（见 AppState 注释审计）
  let res = state
    .http_xmlrpc
    .post(target)
    .timeout(Duration::from_secs(20))
    .header("Content-Type", "text/xml; charset=UTF-8")
    .header("Accept", "text/xml, */*;q=0.1")
    .header("User-Agent", "flymd-typecho-publisher/0.1")
    .body(req.xml)
    .send()
    .await
    .map_err(|e| format!("send error: {e}"))?;
  let status = res.status();
  // 流式读取而非 res.text()：先缓冲再检查会在恶意大响应上先耗尽内存。
  let mut body: Vec<u8> = Vec::new();
  let mut resp = res;
  while let Some(chunk) = resp.chunk().await.map_err(|e| format!("read error: {e}"))? {
    if body.len() + chunk.len() > XMLRPC_MAX_RESPONSE_BYTES {
      return Err(format!(
        "响应体超过 {}MB 上限",
        XMLRPC_MAX_RESPONSE_BYTES / 1024 / 1024
      ));
    }
    body.extend_from_slice(&chunk);
  }
  let text = String::from_utf8_lossy(&body).to_string();
  if !status.is_success() {
    return Err(format!("HTTP {}: {}", status.as_u16(), text));
  }
  Ok(text)
}

// AI 小说引擎后端代理：绕过 WebView CORS/OPTIONS 预检限制（仅允许固定后端与固定路径前缀）
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AiNovelApiReq {
  path: String,
  method: String,
  #[serde(default)]
  token: String,
  #[serde(default)]
  body: Option<serde_json::Value>,
}

fn ai_novel_default_base_url() -> &'static str {
  "https://flymd.llingfei.com/xiaoshuo"
}

fn ai_novel_validate_path(path: &str) -> Result<String, String> {
  let p = path.trim().trim_start_matches('/');
  if p.is_empty() {
    return Err("path 为空".into());
  }
  // 插件不可信：拒绝绝对 URL 和路径穿越
  if p.contains("://") {
    return Err("禁止传入绝对 URL".into());
  }
  if p.contains("..") {
    return Err("禁止路径穿越".into());
  }
  let allow = ["auth/", "billing/", "ai/proxy/"];
  if !allow.iter().any(|pre| p.starts_with(pre)) {
    return Err("非法 path：仅允许 auth/ billing/ ai/proxy/".into());
  }
  Ok(p.to_string())
}

#[tauri::command]
async fn ai_novel_api(req: AiNovelApiReq) -> Result<serde_json::Value, String> {
  let path = ai_novel_validate_path(&req.path)?;
  let method = req.method.trim().to_uppercase();
  if method != "GET" && method != "POST" {
    return Err("仅支持 GET/POST".into());
  }

  let base = ai_novel_default_base_url().trim_end_matches('/');
  let url = format!("{}/{}", base, path);
  // 插件所有接口统一放宽超时：网络差/上游慢时避免误判失败
  let req_timeout = Duration::from_secs(180);

  fn is_retryable_send_error(e: &reqwest::Error) -> bool {
    // 经验：部分服务器/中间层会直接断开 TLS（不发 close_notify），会被 rustls 识别为 UnexpectedEof；重试一次通常就好。
    let s = format!("{e:?}");
    s.contains("UnexpectedEof")
      || s.contains("peer closed connection")
      || s.contains("connection closed")
      || s.contains("broken pipe")
      || s.contains("ConnectionReset")
      || s.contains("SendRequest")
  }

  let make_client = || {
    reqwest::Client::builder()
      .connect_timeout(Duration::from_secs(30))
      // 很多 CDN/反代在 HTTP/2 下会“粗暴断流”（不发 close_notify），导致 rustls 报 UnexpectedEof。
      // 这里强制降级到 HTTP/1.1，让 Connection: close 真正生效，并规避一堆 h2/ALPN 兼容性坑。
      .http1_only()
      // 避免复用“半死不活”的 TLS 连接（最常见的 UnexpectedEof 来源）
      .pool_max_idle_per_host(0)
      .build()
  };

  let client = make_client().map_err(|e| format!("client error: {e:?}"))?;

  let token = req.token.trim().to_string();
  let payload = req.body.unwrap_or_else(|| serde_json::json!({}));

  let build_rb = |c: &reqwest::Client| -> reqwest::RequestBuilder {
    let mut rb = if method == "GET" { c.get(&url) } else { c.post(&url) };
    // 直接关闭连接：避免服务端/中间层对 keep-alive 的不标准关闭导致 UnexpectedEof
    rb = rb.header("Connection", "close");
    if !token.is_empty() {
      rb = rb.header("Authorization", format!("Bearer {}", token));
    }
    if method == "POST" {
      rb = rb.header("Content-Type", "application/json").json(&payload);
    }
    rb.timeout(req_timeout)
  };

  let mut res: Option<reqwest::Response> = None;
  let mut last_err: Option<reqwest::Error> = None;

  // 首次用已构建的 client，失败后再用新 client 退避重试
  match build_rb(&client).send().await {
    Ok(r) => res = Some(r),
    Err(e) => last_err = Some(e),
  }

  if res.is_none() {
    let backoffs = [250u64, 800u64, 1500u64];
    for ms in backoffs {
      let le = last_err.as_ref().unwrap();
      if !is_retryable_send_error(le) {
        return Err(format!("send error: {le:?}"));
      }

      // async 上下文中用 tokio sleep，避免阻塞 runtime worker 线程（原 std::thread::sleep 会卡住整个 worker）
      tokio::time::sleep(Duration::from_millis(ms)).await;
      let client2 = make_client().map_err(|e2| format!("client error: {e2:?}"))?;
      match build_rb(&client2).send().await {
        Ok(r2) => {
          res = Some(r2);
          break;
        }
        Err(e2) => last_err = Some(e2),
      }
    }
  }

  let res = match res {
    Some(r) => r,
    None => {
      let le = last_err.expect("last_err must exist when res is None");
      return Err(format!(
        "send error: {le:?}；提示：这是对端/中间层粗暴断开 TLS（常见于 CDN/HTTP2），建议对 /xiaoshuo/ai/proxy/* 关闭 CDN 加速或切 DNS-only，并确保 Nginx/网关不会提前断开连接。"
      ));
    }
  };
  let status = res.status();
  let text = res.text().await.map_err(|e| format!("read error: {e:?}"))?;

  let json: Option<serde_json::Value> = if text.trim().is_empty() {
    None
  } else {
    serde_json::from_str(&text).ok()
  };

  if !status.is_success() {
    if let Some(j) = &json {
      let msg = j
        .get("error")
        .and_then(|v| v.as_str())
        .or_else(|| j.get("message").and_then(|v| v.as_str()))
        .unwrap_or("");
      if !msg.trim().is_empty() {
        return Err(msg.trim().to_string());
      }
    }
    return Err(format!("HTTP {}: {}", status.as_u16(), text));
  }

  let j = json.ok_or_else(|| "后端返回非 JSON".to_string())?;
  if let Some(false) = j.get("ok").and_then(|v| v.as_bool()) {
    let msg = j.get("error").and_then(|v| v.as_str()).unwrap_or("error");
    return Err(msg.to_string());
  }
  Ok(j)
}

// PicList HTTP 代理：在后端通过 reqwest 调用本地 PicList 内置服务器，避免前端 HTTP scope 限制
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PicListUploadReq {
  host: String,
  #[serde(default)]
  key: String,
  #[serde(default)]
  picbed: String,
  #[serde(default)]
  config_name: String,
  path: String,
}

#[tauri::command]
async fn flymd_piclist_upload(req: PicListUploadReq, state: State<'_, AppState>) -> Result<String, String> {
  use serde_json::Value;
  use url::form_urlencoded;

  fn enc_q(s: &str) -> String {
    form_urlencoded::byte_serialize(s.as_bytes()).collect::<String>()
  }

  let mut host = req.host.trim().to_string();
  if host.is_empty() {
    return Err("PicList host 为空".into());
  }
  if !host.starts_with("http://") && !host.starts_with("https://") {
    host = format!("http://{}", host);
  }
  let mut url = format!("{}/upload", host.trim_end_matches('/'));

  let mut qs: Vec<String> = Vec::new();
  if !req.key.trim().is_empty() {
    qs.push(format!("key={}", enc_q(req.key.trim())));
  }
  if !req.picbed.trim().is_empty() {
    qs.push(format!("picbed={}", enc_q(req.picbed.trim())));
  }
  if !req.config_name.trim().is_empty() {
    qs.push(format!("configName={}", enc_q(req.config_name.trim())));
  }
  if !qs.is_empty() {
    url.push('?');
    url.push_str(&qs.join("&"));
  }

  let payload = serde_json::json!({
    "list": [req.path]
  });

  // 共享 client：原 builder 仅 .timeout(30s)，此处用 RequestBuilder::timeout 复原（见 AppState 注释审计）
  let res = state
    .http
    .post(&url)
    .timeout(Duration::from_secs(30))
    .json(&payload)
    .send()
    .await
    .map_err(|e| format!("send error: {e}"))?;

  let status = res.status();
  let v: Value = res.json().await.map_err(|e| format!("json error: {e}"))?;

  if !status.is_success() {
    return Err(format!("HTTP {}: {}", status.as_u16(), v));
  }

  let ok = v
    .get("success")
    .and_then(|x| x.as_bool())
    .unwrap_or(false);
  if !ok {
    return Err(format!("PicList 返回失败: {}", v));
  }

  let url_field = v
    .get("result")
    .and_then(|r| {
      if r.is_array() {
        r.get(0)
      } else {
        Some(r)
      }
    })
    .and_then(|x| x.as_str())
    .ok_or_else(|| format!("PicList 响应缺少 result 字段: {}", v))?;

  Ok(url_field.to_string())
}

// 相对库根的路径（统一用 `/` 分隔）。无法计算时返回 None。
fn library_relative_path(root: &std::path::Path, target: &std::path::Path) -> Option<String> {
  let rel = target.strip_prefix(root).ok()?;
  Some(rel.to_string_lossy().replace('\\', "/"))
}

// 递归枚举库内所有 md/markdown/txt 文件，**按 AI 可见范围剪枝**。
//
// 抽成独立函数是为了能直接单测（命令本身是 async + tauri runtime）。
fn list_markdown_files_filtered(
  root: &std::path::Path,
  scope: &flymd_mcp::config::McpConfig,
) -> Result<Vec<String>, String> {
  use std::fs;
  use std::path::Path;

  fn walk_dir(
    dir: &Path,
    root: &Path,
    scope: &flymd_mcp::config::McpConfig,
    acc: &mut Vec<String>,
  ) -> Result<(), String> {
    let entries = fs::read_dir(dir)
      .map_err(|e| format!("read_dir error ({}): {}", dir.display(), e))?;
    for entry in entries {
      let entry = entry.map_err(|e| format!("read_dir entry error: {e}"))?;
      let path = entry.path();
      if path.is_dir() {
        // 被排除的目录整棵不进结果（剪枝，不只是事后过滤）
        if let Some(rel) = library_relative_path(root, &path) {
          if scope.is_excluded_dir(&rel) {
            continue;
          }
        }
        walk_dir(&path, root, scope, acc)?;
      } else if crate::is_markdown_like_path(&path) {
        if let Some(s) = path.to_str() {
          acc.push(s.to_string());
        }
      }
    }
    Ok(())
  }

  let mut acc = Vec::<String>::new();
  walk_dir(root, root, scope, &mut acc)?;
  Ok(acc)
}

// 为插件提供的"全库 Markdown 扫描"命令：在给定根目录下递归枚举所有 md/markdown/txt 文件
#[tauri::command]
async fn flymd_list_markdown_files(root: String) -> Result<Vec<String>, String> {
  use std::path::PathBuf;

  let root_path = PathBuf::from(root.clone());
  if !root_path.is_dir() {
    return Err(format!("root 不是有效目录: {}", root));
  }

  // 目录排除规则：与 MCP 服务器**共用同一份实现**（flymd_mcp::config）。
  //
  // 这条命令是应用内 AI 看到全库的入口——recipes 的 `{{files}}`、插件的库文件枚举
  // 都走它。若这里不过滤，模板/附件目录就会只在一侧消失：MCP 客户端里的 AI 看不到
  // `media/88-Template/`，而应用内的定时任务却看得见，边界就不成立了。
  let scope = flymd_mcp::config::resolve(Some(&root_path), &[]);

  // 在后台线程递归遍历，避免阻塞 async runtime
  let result = tauri::async_runtime::spawn_blocking(move || {
    list_markdown_files_filtered(&root_path, &scope)
  })
  .await
  .map_err(|e| format!("join error: {e}"))??;

  Ok(result)
}

/// 解析当前库的 AI 可见范围规则（库根必须是绝对路径）。
///
/// 抽出来是为了两个命令共用同一份校验逻辑，也是为了能直接单测。
fn resolve_ai_scope(library_root: &str) -> Result<flymd_mcp::config::McpConfig, String> {
  use std::path::PathBuf;

  let root = PathBuf::from(library_root);
  if !root.is_absolute() {
    return Err(format!("库根必须是绝对路径: {library_root}"));
  }
  Ok(flymd_mcp::config::resolve(Some(&root), &[]))
}

/// 返回当前库生效的 **AI 可见范围**规则（排除 / 保留）。
///
/// 宿主与插件据此知道"哪些目录 AI 不该看到"。规则来源与 MCP 服务器完全一致
/// （`flymd_mcp::config::McpConfig`），配置在 `<库根>/.flymd/ai-scope.json`
/// （旧名 `mcp.json` 继续生效）。
#[tauri::command]
async fn flymd_ai_scope(library_root: String) -> Result<serde_json::Value, String> {
  let cfg = resolve_ai_scope(&library_root)?;
  Ok(serde_json::json!({
    "excluded": cfg.exclude,
    "allowed": cfg.allow,
  }))
}

/// 批量判断：给一批**库内相对路径**，返回其中被排除的那些。
///
/// 判定在 Rust 侧做（规则只有一份），插件与宿主不需要再实现一遍匹配逻辑——
/// 一次 IPC 判定一批，避免逐文件往返。
#[tauri::command]
async fn flymd_ai_scope_filter(
  library_root: String,
  paths: Vec<String>,
) -> Result<serde_json::Value, String> {
  let cfg = resolve_ai_scope(&library_root)?;
  let blocked = cfg.filter_excluded_files(&paths);
  Ok(serde_json::json!({ "blocked": blocked }))
}

// 文件树"目录是否含受支持文档"整树预扫描：一次 IPC 返回整棵树里"含受支持文档"的目录集合，
// 替代前端逐目录递归 readDir（大库数千目录会产生数千次 IPC 往返，响应消息会
// 淹死 Web 主线程——曾表现为启动后 8~10 秒无法操作）。
//
// 关键设计：
// - 用 walkdir 迭代式遍历，follow_links(false) 免疫 symlink 循环；迭代式无栈溢出风险
// - 仅返回"含文档"的目录列表（Vec<String>），前端用 Set 查 miss → 无文档，
//   比返回全量 HashMap<String, bool> 体积小约 50%（多数目录无文档）
// - 深度上限默认 20，clamp 到 [1, 32]，避免恶意/手滑传入极大 max_depth
// - skip_dir 名单（node_modules/.git/dist/...）大小写不敏感
// - key 归一为正斜杠路径（不 lowercase —— Linux 路径大小写敏感）
// - root 必须是绝对路径（防御任意相对路径调用）
//
// SECURITY: 该命令可枚举任意绝对路径下的目录结构。前端应通过 pluginHost.ts 的 invoke
// denylist 阻止插件调用此命令。该命令与 flymd_list_markdown_files / list_dir_any 等其他
// 文件系统命令一致地接受绝对路径（应用自身数据区之外的合法库根也需可扫描）；
// 真正的插件拦截放在前端包装层。后续可考虑增加 Rust 端"已授权库根"状态以加强纵深防御。
///
/// 返回结构体而非裸数组：`truncated` / `errors` / `visited` 是排查"为何某些目录没标出
/// 文档"的关键信号。截断时 dirs 只是正例的子集（缓存只存 true，缺失会回退懒检查），
/// 但调用方需要在日志/界面里知道这轮结果不完整。
#[derive(serde::Serialize)]
struct DocPresenceScanResult {
  dirs: Vec<String>,
  truncated: bool,
  errors: usize,
  visited: usize,
}

#[tauri::command]
async fn scan_dirs_doc_presence(
  root: String,
  exts: Vec<String>,
  max_depth: Option<usize>,
  prefixes: Option<Vec<String>>,
) -> Result<DocPresenceScanResult, String> {
  use std::collections::HashSet;
  use std::path::PathBuf;
  use walkdir::WalkDir;

  // ---- 输入校验：root 必须是绝对路径且为目录（fs::metadata 把 I/O 错误显式上抛，避免 walker 静默吞掉） ----
  let root_path = PathBuf::from(&root);
  if !root_path.is_absolute() {
    return Err(format!("scan_dirs_doc_presence: root 必须是绝对路径: {}", root));
  }
  let root_meta = std::fs::metadata(&root_path)
    .map_err(|e| format!("scan_dirs_doc_presence: root 不可访问: {}", e))?;
  if !root_meta.is_dir() {
    return Err(format!("scan_dirs_doc_presence: root 不是有效目录: {}", root));
  }

  // ---- 深度上限：
  //   None        → 默认 20；
  //   Some(0)     → 0（只看根自身，与 WalkDir::max_depth(0) 语义对齐；不映射为 20，避免未来调用方传 0 想"仅顶层"反而触发 20 层深扫）；
  //   Some(d)     → d，clamp 上限到 32。
  // 注：原版 Some(d if d <= 0) => 20 是语义反转的"地雷"，已修正。
  let max_depth = match max_depth {
    None => 20,
    Some(0) => 0,
    Some(d) => d.min(32),
  };

  // ---- entry 数量上限：防止恶意/手滑传入 root（如盘根、家目录）造成无界扫描 ----
  const MAX_ENTRIES: usize = 50_000;

  // spawn_blocking 跑整树扫描，避免阻塞 tokio reactor
  tauri::async_runtime::spawn_blocking(move || {
    // 受支持后缀（小写化，去前导点）
    let allow: HashSet<String> = exts
      .iter()
      .map(|e| e.trim_start_matches('.').to_ascii_lowercase())
      .filter(|e| !e.is_empty())
      .collect();
    if allow.is_empty() {
      return Ok::<DocPresenceScanResult, String>(DocPresenceScanResult {
        dirs: Vec::new(),
        truncated: false,
        errors: 0,
        visited: 0,
      });
    }

    // ---- 可选前缀过滤（增量补扫语义）：Some 且非空时只遍历前缀子树。
    // 防御：前缀必须为绝对路径且位于 root 之内，非法条目跳过；全部非法 → 退化为
    // 全扫（安全侧超集，等价于不传前缀的现状语义）。
    let prefix_filter: Vec<PathBuf> = prefixes
      .unwrap_or_default()
      .iter()
      .map(|p| PathBuf::from(p.trim()))
      .filter(|p| p.is_absolute() && p.starts_with(&root_path))
      .collect();
    let prefix_mode = !prefix_filter.is_empty();

    // 跳过的目录名（大小写不敏感，精确匹配 file_name 组件）。
    // 涵盖：构建/版本控制产物、依赖目录、Tauri/WebView 缓存、跨平台系统目录（macOS/Windows/Linux）。
    // 注意：拼写与真实系统目录严格一致（如 `.fseventsd` 不是 `.fseventd`），匹配先 to_ascii_lowercase
    // 再做字符串等比，确保变体（Library / library / LIBRARY）均命中。
    fn skip_dir_name(name: &str) -> bool {
      let n = name.trim().to_ascii_lowercase();
      matches!(
        n.as_str(),
        // 构建/版本控制
        "ebwebview"
          | "node_modules"
          | ".git"
          | ".hg"
          | ".svn"
          | "target"
          | "dist"
          | "build"
          | ".next"
          | ".vite"
          | "code cache"
          | "gpucache"
          | "service worker"
          | ".cache"
          | "vendor"
          // Windows 用户数据目录与回收站
          | "appdata"
          | "local"
          | "roaming"
          | "$recycle.bin"
          | "system volume information"
          // macOS 用户数据与系统目录
          | "library"
          | "applications"
          | ".fseventsd"   // ← FSEvents daemon（真实系统目录）
          | ".spotlight-v100"
          | ".trashes"
          | ".documentrevisions-v100"
          | ".temporaryitems"
          // Linux 卷根与临时
          | "lost+found"
          // 通用大目录
          | "downloads"
      )
    }

    // 1) 收集"直接含支持文档的目录"
    let mut direct_doc_dirs: HashSet<PathBuf> = HashSet::new();
    let mut visited: usize = 0;
    let mut truncated: bool = false;
    let mut error_count: usize = 0;
    let walker = WalkDir::new(&root_path)
      .follow_links(false)
      .min_depth(1) // 跳过根自身（其 depth==0 不参与文件判定）
      .max_depth(max_depth)
      .into_iter()
      // filter_entry 仍按目录名 skip；min_depth 已排除根；
      // 前缀模式下额外限定前缀子树（增量补扫只看被失效区间）。
      // 注意两点：① filter_entry 对根条目（depth==0）同样生效，根不匹配任何前缀，
      // 必须豁免，否则整棵子树被剪空；② 返回 false 会连子树一起剪掉，前缀的
      // 祖先目录（不匹配前缀但通往匹配区）必须放行，否则前缀成员永远不可达。
      .filter_entry(|e| {
        if skip_dir_name(e.file_name().to_string_lossy().as_ref()) {
          return false;
        }
        if prefix_mode && e.depth() > 0 {
          let path = e.path();
          let under_prefix = prefix_filter.iter().any(|p| path.starts_with(p));
          let ancestor_of_prefix = prefix_filter.iter().any(|p| p.starts_with(path));
          if !under_prefix && !ancestor_of_prefix {
            return false;
          }
        }
        true
      });

    for entry in walker {
      let entry = match entry {
        Ok(e) => e,
        Err(_) => {
          // 遍历中途的权限拒绝/句柄失效等不致命错误：计数并继续（不静默吞 root 外的失败）
          error_count += 1;
          continue;
        }
      };
      // 预算保护：超过 MAX_ENTRIES 停止扫描，返回已收集结果（带 root）
      visited += 1;
      if visited > MAX_ENTRIES {
        truncated = true;
        break;
      }
      // 文件类型判定：放行普通文件 + 文件级 symlink（防止 monorepo 中 docs/foo.md -> ../shared/foo.md
      // 形式的常见 symlink 漏报；目录级 symlink 已被 follow_links(false) 阻止递归，安全）。
      let ft = entry.file_type();
      let is_doc_file = if ft.is_file() {
        true
      } else if ft.is_symlink() {
        entry
          .path()
          .metadata()
          .map(|m| m.is_file())
          .unwrap_or(false)
      } else {
        false
      };
      if !is_doc_file {
        continue;
      }
      let path = entry.path();
      // 文件后缀：取最末段；.tar.gz 等多段后缀取最末段
      let ext = path
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
      if allow.contains(&ext) {
        if let Some(parent) = path.parent() {
          // parent 必须位于 root_path 之内（防御路径逃逸）。
          // Path::starts_with 对相等路径也返回 true，故不需显式 == 比较。
          if parent.starts_with(&root_path) {
            direct_doc_dirs.insert(parent.to_path_buf());
          }
        }
      }
    }

    // 2) 底向上聚合：把"含支持文档"信号冒泡到失效区间内的祖先目录。
    // 全扫模式：聚合到 root_path，且 root 自身永远包含——约定：即便其下没有任何 doc，
    // 前端也需把 root 视为"已扫描"以避免重复触发；同时区分 allow 为空（返回 []）
    // 与 allow 非空但零文档（返回 [root]）两种语义。
    // 前缀模式（增量补扫）：以"最短匹配前缀"为聚合上界——失效只发生在前缀集合内，
    // 边界之上的祖先键未被失效，本次补扫不越界回填；不匹配任何前缀的文档目录
    // （如前缀为文件路径时其父目录）的键未被失效，跳过。
    let mut positive: HashSet<PathBuf> = HashSet::new();
    if prefix_mode {
      for dir in &direct_doc_dirs {
        let boundary = {
          let mut best: Option<&PathBuf> = None;
          for p in &prefix_filter {
            if dir.starts_with(p) {
              let shorter = match best {
                Some(b) => p.components().count() < b.components().count(),
                None => true,
              };
              if shorter {
                best = Some(p);
              }
            }
          }
          match best {
            Some(b) => b,
            None => continue,
          }
        };
        for anc in dir.ancestors() {
          positive.insert(anc.to_path_buf());
          if anc == boundary {
            break;
          }
        }
      }
    } else {
      positive.insert(root_path.clone());
      for dir in &direct_doc_dirs {
        for anc in dir.ancestors() {
          if !anc.starts_with(&root_path) {
            break;
          }
          positive.insert(anc.to_path_buf());
        }
      }
    }

    // 3) 序列化：归一为正斜杠字符串，排序便于调试
    let mut result: Vec<String> = positive
      .into_iter()
      .map(|p| p.to_string_lossy().replace('\\', "/"))
      .filter(|p| !p.is_empty())
      .collect();
    result.sort();

    // 4) 可观测信号：截断与遍历错误计入日志，便于生产环境排查"为何某些目录没标出文档"
    if truncated || error_count > 0 {
      eprintln!(
        "[scan_dirs_doc_presence] root={} prefixes={} truncated={} errors={} visited={} returned={}",
        root_path.display(),
        prefix_filter.len(),
        truncated,
        error_count,
        visited,
        result.len()
      );
    }
    Ok(DocPresenceScanResult {
      dirs: result,
      truncated,
      errors: error_count,
      visited,
    })
  })
  .await
  .map_err(|e| format!("join error: {e}"))?
}

// 库内全文搜索：递归扫描 root 下的 md/markdown/txt 文件，返回每个文件的首个命中行
#[derive(serde::Serialize)]
struct FlymdSearchHit {
  path: String,
  line: usize, // 1-based
  snippet: String,
}

struct FlymdSearchHitRaw {
  idx: usize,
  hit: FlymdSearchHit,
}

// 把查询串拆成多个关键词：空格分隔（AND 语义），引号（支持 "" 和 “”）包裹为短语
fn parse_search_terms(query: &str) -> Vec<String> {
  fn is_quote(c: char) -> bool {
    c == '"' || c == '\u{201C}' || c == '\u{201D}'
  }
  let mut terms = Vec::<String>::new();
  let mut cur = String::new();
  let mut in_quote = false;
  for c in query.chars() {
    if is_quote(c) {
      // 引号只作定界，不进入关键词；连续引号/未闭合引号都安全
      in_quote = !in_quote;
      continue;
    }
    if !in_quote && c.is_whitespace() {
      if !cur.is_empty() {
        terms.push(std::mem::take(&mut cur));
      }
      continue;
    }
    cur.push(c);
  }
  if !cur.is_empty() {
    terms.push(cur);
  }
  // 去重 + 过滤纯空白短语（如 `" "`），避免冗余比较和空 snippet 命中
  let mut out = Vec::<String>::new();
  for t in terms {
    let t = t.to_lowercase();
    if t.trim().is_empty() {
      continue;
    }
    if !out.contains(&t) {
      out.push(t);
    }
  }
  out
}

#[tauri::command]
async fn flymd_search_files_content(
  root: String,
  query: String,
  max_hits: Option<usize>,
  skip_paths: Option<Vec<String>>,
) -> Result<Vec<FlymdSearchHit>, String> {
  use std::collections::HashSet;
  use std::fs;
  use std::path::{Path, PathBuf};
  use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
  use std::sync::{Arc, Mutex};

  let root_path = PathBuf::from(root.clone());
  if !root_path.is_dir() {
    return Err(format!("root 不是有效目录: {}", root));
  }
  // 多关键词：空格分隔为 AND；引号包裹为短语
  let terms = parse_search_terms(&query);
  if terms.is_empty() {
    return Ok(Vec::new());
  }
  let max_hits = max_hits.unwrap_or(80).max(1);
  let skip: HashSet<PathBuf> = skip_paths
    .unwrap_or_default()
    .into_iter()
    .map(PathBuf::from)
    .collect();

  let result = tauri::async_runtime::spawn_blocking(move || {
    // 1) 递归枚举候选文件（深度上限 10，与前端 listAllFiles 一致）
    fn walk_dir(dir: &Path, depth: usize, acc: &mut Vec<PathBuf>) {
      if depth > 10 {
        return;
      }
      let entries = match fs::read_dir(dir) {
        Ok(e) => e,
        Err(_) => return,
      };
      for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
          walk_dir(&path, depth + 1, acc);
        } else if crate::is_markdown_like_path(&path) {
          acc.push(path);
        }
      }
    }
    let mut candidates = Vec::<PathBuf>::new();
    walk_dir(&root_path, 0, &mut candidates);
    let indexed: Vec<(usize, PathBuf)> = candidates.into_iter().enumerate().collect();

    // 2) 多线程扫描：共享队列 + 命中上限短路
    let queue = Arc::new(Mutex::new(indexed));
    let hits = Arc::new(Mutex::new(Vec::<FlymdSearchHitRaw>::new()));
    let hit_count = Arc::new(AtomicUsize::new(0));
    let done = Arc::new(AtomicBool::new(false));
    let workers = std::thread::available_parallelism()
      .map(|n| n.get())
      .unwrap_or(4)
      .clamp(2, 8);
    const MAX_FILE_BYTES: u64 = 4 * 1024 * 1024;

    std::thread::scope(|s| {
      for _ in 0..workers {
        let queue = Arc::clone(&queue);
        let hits = Arc::clone(&hits);
        let hit_count = Arc::clone(&hit_count);
        let done = Arc::clone(&done);
        let terms = terms.clone();
        let skip = &skip;
        s.spawn(move || loop {
          if done.load(Ordering::Relaxed) {
            break;
          }
          let item = {
            let mut q = queue.lock().unwrap_or_else(|e| e.into_inner());
            q.pop()
          };
          let (idx, path) = match item {
            Some(v) => v,
            None => break,
          };
          if skip.contains(&path) {
            continue;
          }
          // 读文件；超大文件只读前 4MB，避免极端大 txt 卡死
          let buf = match fs::metadata(&path) {
            Ok(m) if m.len() > MAX_FILE_BYTES => {
              use std::io::Read;
              match fs::File::open(&path) {
                Ok(f) => {
                  let mut b = Vec::new();
                  match f.take(MAX_FILE_BYTES).read_to_end(&mut b) {
                    Ok(_) => b,
                    Err(_) => continue,
                  }
                }
                Err(_) => continue,
              }
            }
            Ok(_) => match fs::read(&path) {
              Ok(b) => b,
              Err(_) => continue,
            },
            Err(_) => continue,
          };
          // 文件级 AND：所有关键词都在文件中出现才算命中；
          // snippet 取第一个包含任一关键词的行
          let text = String::from_utf8_lossy(&buf);
          let mut seen = vec![false; terms.len()];
          let mut seen_count = 0usize;
          let mut snippet_line = 0usize;
          let mut snippet = String::new();
          for (i, line) in text.lines().enumerate() {
            let ll = line.to_lowercase();
            let mut line_matched = false;
            for (ti, t) in terms.iter().enumerate() {
              if ll.contains(t.as_str()) {
                line_matched = true;
                if !seen[ti] {
                  seen[ti] = true;
                  seen_count += 1;
                }
              }
            }
            if line_matched && snippet_line == 0 {
              snippet_line = i + 1;
              snippet = line.trim().chars().take(180).collect();
            }
            if seen_count == terms.len() {
              break;
            }
          }
          if seen_count == terms.len() {
            hits.lock().unwrap_or_else(|e| e.into_inner()).push(FlymdSearchHitRaw {
              idx,
              hit: FlymdSearchHit {
                path: path.to_string_lossy().to_string(),
                line: snippet_line,
                snippet,
              },
            });
            if hit_count.fetch_add(1, Ordering::Relaxed) + 1 >= max_hits {
              done.store(true, Ordering::Relaxed);
            }
          }
        });
      }
    });

    let mut raw = std::mem::take(&mut *hits.lock().unwrap_or_else(|e| e.into_inner()));
    raw.sort_by_key(|r| r.idx); // 保持目录遍历顺序
    raw.truncate(max_hits);
    Ok::<Vec<FlymdSearchHit>, String>(raw.into_iter().map(|r| r.hit).collect())
  })
  .await
  .map_err(|e| format!("join error: {e}"))??;

  Ok(result)
}

// 为插件提供的“任意目录列表”命令：用于兼容缺失 latest.json 时从快照目录推断最新备份
#[derive(serde::Serialize)]
struct FlymdDirEntryLite {
  name: String,
  path: String,
  is_dir: bool,
  is_file: bool,
}

#[tauri::command]
async fn list_dir_any(path: String, state: State<'_, AppState>, app: tauri::AppHandle) -> Result<Vec<FlymdDirEntryLite>, String> {
  validate_any_path_arg(&path)?;
  ensure_path_in_library_scope(&path, &state, &app)?;
  use std::fs;
  use std::path::PathBuf;

  let dir = PathBuf::from(path.clone());
  if !dir.is_dir() {
    return Err(format!("path 不是有效目录: {}", path));
  }

  let entries = tauri::async_runtime::spawn_blocking(move || {
    let mut out: Vec<FlymdDirEntryLite> = Vec::new();
    let rd = fs::read_dir(&dir).map_err(|e| format!("read_dir error ({}): {}", dir.display(), e))?;
    for entry in rd {
      let entry = entry.map_err(|e| format!("read_dir entry error: {e}"))?;
      let p = entry.path();
      let ft = entry
        .file_type()
        .map_err(|e| format!("file_type error ({}): {e}", p.display()))?;
      let name = entry.file_name().to_string_lossy().to_string();
      out.push(FlymdDirEntryLite {
        name,
        path: p.to_string_lossy().to_string(),
        is_dir: ft.is_dir(),
        is_file: ft.is_file(),
      });
    }
    Ok::<Vec<FlymdDirEntryLite>, String>(out)
  })
  .await
  .map_err(|e| format!("join error: {e}"))??;

  Ok(entries)
}

fn main() {
  #[cfg(target_os = "linux")]
  init_linux_render_env();

  let builder = tauri::Builder::default()
    .manage(PendingOpenPath::default());

  // 单实例插件必须最先注册。第二个实例启动时把参数转交给已运行实例（见 handle_second_instance_open），
  // 实现“单应用、多标签”：文件关联/“打开方式”/“在新实例打开”/“生成便签”统一并入主窗口标签页。
  // 仅 Windows / Linux：macOS 由系统复用同一实例（RunEvent::Opened），无需单实例插件。
  #[cfg(any(target_os = "windows", target_os = "linux"))]
  let builder = builder.plugin(tauri_plugin_single_instance::init(|app, argv, cwd| {
    write_startup_log(&format!("[single-instance] argc={} cwd={}", argv.len(), cwd));
    handle_second_instance_open(app, &argv, &cwd);
  }));

  let builder = builder
    .plugin(tauri_plugin_dialog::init())
    .plugin(tauri_plugin_fs::init())
    .plugin(tauri_plugin_store::Builder::default().build())
    .plugin(tauri_plugin_opener::init())
    .plugin(tauri_plugin_http::init())
    .plugin(tauri_plugin_clipboard_manager::init())
    .plugin(tauri_plugin_window_state::Builder::default().build());

  #[cfg(target_os = "macos")]
  let builder = builder.plugin(init_macos_open_plugin());

  // 桌面端：不使用原生 Menu（Linux/GTK 会在窗口顶部生成 menubar），
  // 所有菜单与快捷键入口统一放在前端 UI 内实现。
  //
  // 例外：Windows 上 PDF 预览使用 iframe 加载本地 PDF，键盘事件不会冒泡到主文档，
  // 仅靠前端监听容易失效；这里保留一个“隐藏菜单 + 原生加速键”，用于稳定呼出命令面板。
  #[cfg(all(desktop, target_os = "windows"))]
  let builder = builder
    .menu(|handle| {
      use tauri::menu::{Menu, MenuItem, Submenu};

      let menu = Menu::default(handle)?;
      let cmd = MenuItem::with_id(
        handle,
        "flymd.command_palette",
        "命令面板",
        true,
        Some("CmdOrCtrl+Shift+P"),
      )?;
      // 文件监听设置:Windows PDF iframe / 全局加速键兜底
      let filewatch = MenuItem::with_id(
        handle,
        "flymd.filewatch_prefs",
        "文件监听设置…",
        true,
        Some("CmdOrCtrl+Shift+W"),
      )?;
      let sub = Submenu::with_id_and_items(handle, "flymd.menu", "FlyMD", true, &[&cmd, &filewatch])?;
      menu.append_items(&[&sub])?;
      Ok(menu)
    })
    .on_menu_event(|app, event| {
      let id = event.id().as_ref();
      if id == "flymd.command_palette" {
        if let Some(win) = app.get_webview_window("main") {
          let _ = win.emit("flymd://command-palette", ());
        }
        return;
      }
      if id == "flymd.filewatch_prefs" {
        if let Some(win) = app.get_webview_window("main") {
          let _ = win.emit("flymd://filewatch-prefs", ());
        }
        return;
      }
    });

  // macOS：Tauri 2 的 RunEvent::ExitRequested 在 Cmd+Q / Dock 退出时不可靠，
  // 因此自定义应用菜单中的 Quit 项，让 Cmd+Q 通过前端 'flymd://request-exit'
  // 进入统一退出流程（保存现场后退出）。
  //
  // 重要：Menu::default() 在 macOS 上已构造标准 App 子菜单
  //   [About, Services, Hide, Hide Others, Show All, separator, Quit]
  // 仅 append 一个新的"FlyMD"子菜单会留下两个 Quit，且默认 Quit 仍直连
  // muda 的 `terminate:` selector，绕过前端保存。因此本实现：
  //   1. 取 menu.items() 的第一个 MenuItemKind::Submenu（即标准 App 子菜单）
  //   2. 移除其末尾的预定义 Quit（位置 = items().len() - 1）
  //   3. append 自定义 flymd.quit（带 Cmd+Q 加速键）
  // 这样标准 App 菜单结构保留（About/Hide/etc.），Cmd+Q 走前端 flymd.quit。
  #[cfg(all(desktop, target_os = "macos"))]
  let builder = builder
    .menu(|handle| {
      use tauri::menu::{Menu, MenuItem, MenuItemKind};

      let menu = Menu::default(handle)?;
      let quit = MenuItem::with_id(
        handle,
        "flymd.quit",
        "退出 FlyMD",
        true,
        Some("Cmd+Q"),
      )?;

      // 定位标准 App 子菜单（macOS 上 Menu::default 的第一个 item）。
      // 若 Tauri 版本变化导致结构不符，降级为 append 自定义子菜单（保留旧行为）。
      let top_items = menu.items()?;
      let mut replaced = false;
      if let Some(MenuItemKind::Submenu(app_submenu)) = top_items.into_iter().next() {
        let sub_items = app_submenu.items()?;
        if !sub_items.is_empty() {
          // 末尾通常是 separator + Quit；先尝试移除最后一项（Quit）。
          // remove_at 返回 Option<MenuItemKind>，失败/不存在不致命，记 warn 即可。
          let _ = app_submenu.remove_at(sub_items.len() - 1);
        }
        if app_submenu.append(&quit).is_ok() {
          replaced = true;
        }
      }

      if !replaced {
        // 降级：保留旧行为（额外 FlyMD 子菜单 + Quit），起码自定义 Quit 仍能工作。
        use tauri::menu::Submenu;
        let sub = Submenu::with_id_and_items(handle, "flymd.app", "FlyMD", true, &[&quit])?;
        menu.append_items(&[&sub])?;
        write_startup_log("[macos-menu] WARN: 未能定位标准 App 子菜单，降级追加 FlyMD 子菜单");
      }

      Ok(menu)
    })
    .on_menu_event(|app, event| {
      if event.id().as_ref() == "flymd.quit" {
        write_startup_log("[macos-menu] Cmd+Q / Quit menu triggered");
        // 优先 main 窗口；找不到时退化到任意活窗口；都没有则直接退出进程。
        if let Some(win) = app.get_webview_window("main") {
          let _ = win.emit("flymd://request-exit", ());
        } else if let Some((_label, win)) = app.webview_windows().into_iter().next() {
          let _ = win.emit("flymd://request-exit", ());
        } else {
          write_startup_log("[macos-menu] no webview window available, calling app.exit(0)");
          app.exit(0);
        }
      }
    });

  let builder = builder
    .invoke_handler(tauri::generate_handler![
        grant_fs_scope,
        grant_open_path,
        secret_get,
        secret_set,
        secret_delete,
        upload_to_s3,
        presign_put,
        flymd_record_uploaded_image,
        flymd_list_uploaded_images,
        flymd_delete_uploaded_image,
        flymd_imgla_list_albums,
        flymd_imgla_list_strategies,
        flymd_imgla_list_images,
        flymd_imgla_delete_image,
        flymd_imgla_upload,
        move_to_trash,
        force_remove_path,
        read_text_file_any,
        stat_any,
        write_text_file_any,
        list_dir_any,
        // 库私有化 v2 (PR-2)
        write_file_atomic,
        cleanup_stale_tmp_files,
        try_lock_file,
        unlock_file,
        read_file_locked,
        write_file_locked,
      get_pending_open_path,
      http_xmlrpc_post,
      ai_novel_api,
      flymd_piclist_upload,
      flymd_list_markdown_files,
      flymd_ai_scope,
      flymd_ai_scope_filter,
      flymd_search_files_content,
      scan_dirs_doc_presence,
      check_update,
      download_file,
      git_status_summary,
      git_file_history,
      git_file_diff,
      git_init_repo,
      git_commit_snapshot,
      git_restore_file_version,
      // AI 写入护栏（与 MCP 侧共用 flymd_mcp::guard）
      ai_guard::ai_guard_snapshot,
      ai_guard::ai_guard_preview,
      ai_guard::ai_guard_restore,
      ai_guard::ai_guard_list,
      run_installer,
      set_network_proxy,
      get_network_proxy,
      // Android SAF 命令
      android_pick_document,
      android_create_document,
      android_read_uri,
      android_write_uri,
      android_persist_uri_permission,
      get_cli_args,
      get_platform,
      get_virtual_screen_size,
      open_as_sticky_note,
      office_probe,
      office_preview_cache_path,
      docx_to_markdown,
      office_to_pdf,
      read_file_bytes_any,
      open_path_guarded,
      flymd_window_ready
    ])
    .setup(|app| {
      init_startup_log(&app.handle());
      write_startup_log("[setup] begin");

      app.manage(AppState {
        window_shown: std::sync::atomic::AtomicBool::new(false),
        library_root: std::sync::Arc::new(std::sync::Mutex::new(None)),
        open_paths: std::sync::Arc::new(std::sync::Mutex::new(Vec::new())),
        http: reqwest::Client::builder().build()?,
        http_xmlrpc: reqwest::Client::builder()
          .redirect(reqwest::redirect::Policy::custom(|attempt| {
            if attempt.previous().len() >= 3 {
              return attempt.stop();
            }
            if validate_xmlrpc_url(attempt.url().as_str()).is_ok() {
              attempt.follow()
            } else {
              attempt.stop()
            }
          }))
          .build()?,
        s3_cache: std::sync::Mutex::new(std::collections::HashMap::new()),
        verified_installs: std::sync::Mutex::new(std::collections::HashMap::new()),
        pending_assets: std::sync::Mutex::new(std::collections::HashMap::new()),
      });

      // 处理 `flymd path/to/file.md` 以及文件关联传入的启动参数。
      if let Some(p) = startup_open_path_from_args() {
        let app_handle = app.handle();
        dispatch_open_file_event(&app_handle, &p);
      }

      // 其它初始化逻辑
      if let Some(win) = app.get_webview_window("main") {
        // Windows：隐藏 menubar 但保留加速键（用于 PDF iframe 场景下也能呼出命令面板）。
        #[cfg(target_os = "windows")]
        {
          let _ = app.handle().hide_menu();
          let _ = win.hide_menu();
        }

        #[cfg(target_os = "windows")]
        {
          install_windows_maximized_resizable_workaround(&win);

          // Windows：默认等前端首屏就绪后自行 show。
          // 这里只保留一个兜底，防止前端异常时窗口永远不可见。
          // 与 flymd_window_ready / 非 Windows 兜底一致：走 reveal_window_once 的
          // exactly-once CAS，消除兜底与前端 reveal 竞态时的装饰性 double-show。
          let win_clone = win.clone();
          std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(SHOW_FALLBACK_MS));
            let state = win_clone.state::<AppState>();
            reveal_window_once(&win_clone, &state.window_shown);
          });
        }
        #[cfg(not(target_os = "windows"))]
        {
          // Linux/macOS：显示时机交给前端 revealMainWindowOnce（首帧后 show+set_focus）。
          // 这里只起 SHOW_FALLBACK_MS 兜底线程：前端异常时保证窗口最终可见；
          // 与 flymd_window_ready 命令共享 AppState.window_shown 的 exactly-once 语义。
          let win_clone = win.clone();
          std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(SHOW_FALLBACK_MS));
            let state = win_clone.state::<AppState>();
            reveal_window_once(&win_clone, &state.window_shown);
          });
        }
      }

      write_startup_log("[setup] end");
      Ok(())
    });

  builder
    .run(tauri::generate_context!())
    .expect("error while running tauri application");
}

#[derive(Debug, Serialize)]
struct VirtualScreenSize {
  width: u32,
  height: u32,
  monitors: usize,
}

#[tauri::command]
async fn get_virtual_screen_size(app: tauri::AppHandle) -> Result<VirtualScreenSize, String> {
  // Android 暂不支持多屏信息：直接返回错误，前端回退到仅下限保护逻辑
  #[cfg(target_os = "android")]
  {
    let _ = app;
    return Err("virtual screen size not supported on android".into());
  }

  #[cfg(not(target_os = "android"))]
  {
    let monitors = app
      .available_monitors()
      .map_err(|e| format!("获取显示器信息失败: {e}"))?;
    if monitors.is_empty() {
      return Err("no monitors".into());
    }

    let mut min_x = i32::MAX;
    let mut min_y = i32::MAX;
    let mut max_x = i32::MIN;
    let mut max_y = i32::MIN;

    for m in &monitors {
      let pos = m.position();
      let size = m.size();
      if pos.x < min_x { min_x = pos.x; }
      if pos.y < min_y { min_y = pos.y; }
      let right = pos.x.saturating_add(size.width as i32);
      let bottom = pos.y.saturating_add(size.height as i32);
      if right > max_x { max_x = right; }
      if bottom > max_y { max_y = bottom; }
    }

    let width = max_x.saturating_sub(min_x).max(0) as u32;
    let height = max_y.saturating_sub(min_y).max(0) as u32;

    Ok(VirtualScreenSize {
      width,
      height,
      monitors: monitors.len(),
    })
  }
}

#[tauri::command]
async fn get_cli_args() -> Result<Vec<String>, String> {
  // 返回启动参数（去除可执行文件本身），用于 macOS 兜底打开文件
  use std::env;
  let args: Vec<String> = env::args_os()
    .skip(1)
    .map(|s| s.to_string_lossy().to_string())
    .collect();
  Ok(args)
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct UpdateAssetInfo {
  name: String,
  size: u64,
  direct_url: String,
  proxy_url: String,
  /// GitHub Releases API 的 asset.digest（形如 `sha256:<hex>`）。
  /// 旧版本/部分资产可能没有该字段；缺失时前端不做自动安装。
  sha256: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct CheckUpdateResp {
  has_update: bool,
  current: String,
  latest: String,
  release_name: String,
  notes: String,
  html_url: String,
  // Windows 推荐资产
  asset_win: Option<UpdateAssetInfo>,
  // Linux 双资产
  asset_linux_appimage: Option<UpdateAssetInfo>,
  asset_linux_deb: Option<UpdateAssetInfo>,
  // macOS 双资产（Intel / Apple Silicon）
  asset_macos_x64: Option<UpdateAssetInfo>,
  asset_macos_arm: Option<UpdateAssetInfo>,
}

fn norm_ver(v: &str) -> (i64, i64, i64, i64) {
  // 版本比较：major.minor.patch + 权重（fix>无后缀>预发行）
  let s = v.trim().trim_start_matches('v');
  let mut parts = s.splitn(2, '-');
  let core = parts.next().unwrap_or("");
  let suffix = parts.next().unwrap_or("").to_ascii_lowercase();
  let mut nums = core.split('.').take(3).map(|x| x.parse::<i64>().unwrap_or(0)).collect::<Vec<_>>();
  while nums.len() < 3 { nums.push(0); }
  let weight = if suffix.starts_with("fix") { 2 } else if suffix.is_empty() { 1 } else { 0 };
  (nums[0], nums[1], nums[2], weight)
}

fn is_better(a: &(i64,i64,i64,i64), b: &(i64,i64,i64,i64)) -> bool {
  // a > b ?
  a.0 > b.0 || (a.0==b.0 && (a.1 > b.1 || (a.1==b.1 && (a.2 > b.2 || (a.2==b.2 && a.3 > b.3)))))
}

#[derive(Debug, Deserialize)]
struct GhAsset {
  name: String,
  browser_download_url: String,
  size: Option<u64>,
  /// GitHub 为 Release 资产提供的摘要，格式 `sha256:<hex>`（可能有版本差异）。
  digest: Option<String>,
  #[allow(dead_code)]
  content_type: Option<String>,
}
#[derive(Debug, Deserialize)]
struct GhRelease {
  tag_name: String,
  name: Option<String>,
  body: Option<String>,
  draft: bool,
  prerelease: bool,
  html_url: String,
  assets: Vec<GhAsset>,
}

fn gh_proxy_url(raw: &str) -> String {
  // 代理前缀：按“https://gh-proxy.com/原始URL”拼接
  let prefix = "https://gh-proxy.com/";
  if raw.starts_with(prefix) { raw.to_string() } else { format!("{}{}", prefix, raw) }
}

/// 从 GitHub 的 `digest` 字段（`sha256:<hex>`）提取规范化的小写 hex。
/// 格式不符时返回 None（前端据此不做自动安装）。
fn digest_sha256_hex(raw: Option<&str>) -> Option<String> {
  let s = raw?.trim();
  let hex_part = s.strip_prefix("sha256:").unwrap_or(s).trim().to_ascii_lowercase();
  if hex_part.len() == 64 && hex_part.chars().all(|c| c.is_ascii_hexdigit()) {
    Some(hex_part)
  } else {
    None
  }
}

/// 把 check_update 从 GitHub API 拿到的「资产 URL + 摘要」登记进信任表。
/// 同时登记直连与前端会尝试的镜像前缀，下载时只认这张表里的 URL。
fn register_update_asset(
  map: &mut std::collections::HashMap<String, String>,
  direct_url: &str,
  sha256: &str,
) {
  if map.len() > 64 {
    map.clear();
  }
  let h = sha256.to_ascii_lowercase();
  map.insert(direct_url.to_string(), h.clone());
  map.insert(gh_proxy_url(direct_url), h.clone());
  for prefix in [
    "https://ghfast.top/",
    "https://cdn.gh-proxy.com/",
    "https://edgeone.gh-proxy.com/",
  ] {
    map.insert(format!("{}{}", prefix, direct_url), h.clone());
  }
}

fn os_arch_tag() -> (&'static str, &'static str) {
  let os = {
    #[cfg(target_os = "windows")] { "windows" }
    #[cfg(target_os = "linux")] { "linux" }
    #[cfg(target_os = "macos")] { "macos" }
    #[cfg(not(any(target_os = "windows", target_os = "linux", target_os = "macos")))] { "other" }
  };
  let arch = {
    #[cfg(target_arch = "x86_64")] { "x86_64" }
    #[cfg(target_arch = "aarch64")] { "aarch64" }
    #[cfg(target_arch = "x86")] { "x86" }
    #[cfg(not(any(target_arch = "x86_64", target_arch = "aarch64", target_arch = "x86")))] { "other" }
  };
  (os, arch)
}

fn match_linux_assets(assets: &[GhAsset]) -> (Option<&GhAsset>, Option<&GhAsset>) {
  // 返回 (AppImage, Deb)
  let mut appimage: Option<&GhAsset> = None;
  let mut deb: Option<&GhAsset> = None;
  for a in assets {
    let n = a.name.to_ascii_lowercase();
    // 排除 ARM 相关
    let is_arm = n.contains("arm64") || n.contains("aarch64") || n.contains("armv7");
    if is_arm { continue; }
    if n.ends_with(".appimage") && (n.contains("x86_64") || n.contains("amd64")) {
      if appimage.is_none() { appimage = Some(a); }
    } else if n.ends_with(".deb") && (n.contains("x86_64") || n.contains("amd64")) {
      if deb.is_none() { deb = Some(a); }
    }
  }
  (appimage, deb)
}

fn match_windows_asset(assets: &[GhAsset]) -> Option<&GhAsset> {
  for a in assets {
    let n = a.name.to_ascii_lowercase();
    let is_arm = n.contains("arm64") || n.contains("aarch64") || n.contains("armv7");
    if is_arm { continue; }
    if (n.ends_with(".exe") || n.ends_with(".msi")) && (n.contains("x64") || n.contains("x86_64") || n.contains("amd64")) {
      return Some(a);
    }
  }
  None
}

#[tauri::command]
async fn check_update(_force: Option<bool>, include_prerelease: Option<bool>, state: State<'_, AppState>) -> Result<CheckUpdateResp, String> {
  // 当前版本：与 tauri.conf.json 一致（构建时可由环境注入，这里直接读取 Cargo.toml 同步版本）
  let current = env!("CARGO_PKG_VERSION").to_string();
  let (os_tag, _arch_tag) = os_arch_tag();

  // 节流留空：简单实现始终请求（前端可决定调用频率）

  let url = "https://api.github.com/repos/htmambo/flymd/releases";
  // 共享 client：原 builder 为 .user_agent("flymd-updater") + .timeout(10s)，
  // 均可用 RequestBuilder::header("User-Agent")/.timeout 复原（见 AppState 注释审计）
  let resp = state
    .http
    .get(url)
    .timeout(Duration::from_secs(10))
    .header("User-Agent", "flymd-updater")
    .header("Accept", "application/vnd.github+json")
    .send().await.map_err(|e| format!("request error: {e}"))?;
  if !resp.status().is_success() { return Err(format!("http status {}", resp.status())); }
  let releases: Vec<GhRelease> = resp.json().await.map_err(|e| format!("json error: {e}"))?;
  let include_pre = include_prerelease.unwrap_or(false);
  let latest = releases.into_iter().find(|r| !r.draft && (include_pre || !r.prerelease))
    .ok_or_else(|| "no release found".to_string())?;

  // 统一版本号语义：从 tag_name 中剥离前缀 v，仅保留纯版本号（例如 v0.5.0 -> 0.5.0）
  let latest_tag = latest.tag_name.trim().trim_start_matches('v').to_string();
  let n_cur = norm_ver(&current);
  let n_new = norm_ver(&latest_tag);
  let has_update = is_better(&n_new, &n_cur);

  // 组装资产信息
  let mut asset_win = None;
  let mut asset_linux_appimage = None;
  let mut asset_linux_deb = None;
  let mut asset_macos_x64 = None;
  let mut asset_macos_arm = None;
  if os_tag == "windows" {
    if let Some(a) = match_windows_asset(&latest.assets) {
      asset_win = Some(UpdateAssetInfo{
        name: a.name.clone(),
        size: a.size.unwrap_or(0),
        direct_url: a.browser_download_url.clone(),
        proxy_url: gh_proxy_url(&a.browser_download_url),
        sha256: digest_sha256_hex(a.digest.as_deref()),
      });
    }
  } else if os_tag == "linux" {
    let (ai, deb) = match_linux_assets(&latest.assets);
    if let Some(a) = ai {
      asset_linux_appimage = Some(UpdateAssetInfo{
        name: a.name.clone(),
        size: a.size.unwrap_or(0),
        direct_url: a.browser_download_url.clone(),
        proxy_url: gh_proxy_url(&a.browser_download_url),
        sha256: digest_sha256_hex(a.digest.as_deref()),
      });
    }
    if let Some(a) = deb {
      asset_linux_deb = Some(UpdateAssetInfo{
        name: a.name.clone(),
        size: a.size.unwrap_or(0),
        direct_url: a.browser_download_url.clone(),
        proxy_url: gh_proxy_url(&a.browser_download_url),
        sha256: digest_sha256_hex(a.digest.as_deref()),
      });
    }
  } else if os_tag == "macos" {
    let (x64, arm) = match_macos_assets(&latest.assets);
    if let Some(a) = x64 {
      asset_macos_x64 = Some(UpdateAssetInfo{
        name: a.name.clone(),
        size: a.size.unwrap_or(0),
        direct_url: a.browser_download_url.clone(),
        proxy_url: gh_proxy_url(&a.browser_download_url),
        sha256: digest_sha256_hex(a.digest.as_deref()),
      });
    }
    if let Some(a) = arm {
      asset_macos_arm = Some(UpdateAssetInfo{
        name: a.name.clone(),
        size: a.size.unwrap_or(0),
        direct_url: a.browser_download_url.clone(),
        proxy_url: gh_proxy_url(&a.browser_download_url),
        sha256: digest_sha256_hex(a.digest.as_deref()),
      });
    }
  }

  let notes = latest.body.unwrap_or_default();
  let name = latest.name.unwrap_or_else(|| latest_tag.clone());

  // 信任锚：把本次 release 的资产 URL 与官方摘要登记到 Rust 侧。
  // 渲染进程后续只能下载这里出现过的 URL，且摘要由 Rust 决定，不能由调用方提供。
  if let Ok(mut map) = state.pending_assets.lock() {
    map.clear();
    for a in [
      &asset_win,
      &asset_linux_appimage,
      &asset_linux_deb,
      &asset_macos_x64,
      &asset_macos_arm,
    ]
    .into_iter()
    .flatten()
    {
      if let Some(hex) = a.sha256.as_deref() {
        register_update_asset(&mut map, &a.direct_url, hex);
      }
    }
  }

  Ok(CheckUpdateResp{
    has_update,
    current,
    latest: latest_tag,
    release_name: name,
    notes,
    html_url: latest.html_url,
    asset_win,
    asset_linux_appimage,
    asset_linux_deb,
    asset_macos_x64,
    asset_macos_arm,
  })
}

/// 更新下载允许的域名。GitHub 直连与前端使用的镜像都必须在表内；
/// 这可以防止被注入的渲染进程把 download_file 当成任意 URL 的文件落地原语。
const DOWNLOAD_ALLOWED_HOSTS: &[&str] = &[
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
  "github-releases.githubusercontent.com",
  "gh-proxy.com",
  "cdn.gh-proxy.com",
  "edgeone.gh-proxy.com",
  "ghfast.top",
];

/// 下载文件名白名单化：只保留 ascii 字母数字与 . - _ +，去掉路径分隔符，
/// 拒绝空 / "." / ".." / 隐藏文件名，最长 128 字符。返回 None 时调用方回退默认名。
fn sanitize_download_name(raw: &str) -> Option<String> {
  let decoded = percent_encoding::percent_decode_str(raw).decode_utf8_lossy().to_string();
  let base = decoded.rsplit(['/', '\\']).next().unwrap_or("").trim();
  if base.is_empty() || base == "." || base == ".." {
    return None;
  }
  let cleaned: String = base
    .chars()
    .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | '+'))
    .take(128)
    .collect();
  if cleaned.is_empty() || cleaned.starts_with('.') {
    None
  } else {
    Some(cleaned)
  }
}

fn host_allowed(u: &url::Url) -> bool {
  let host = u.host_str().unwrap_or("").to_ascii_lowercase();
  DOWNLOAD_ALLOWED_HOSTS
    .iter()
    .any(|h| host == *h || host.ends_with(&format!(".{}", h)))
}

#[tauri::command]
#[allow(unused_assignments)]
async fn download_file(
  url: String,
  use_proxy: Option<bool>,
  expected_sha256: Option<String>,
  state: State<'_, AppState>,
) -> Result<String, String> {
  // 上限 512MB：更新包远小于此值，同时阻断磁盘填充型 DoS。
  const MAX_DOWNLOAD_BYTES: u64 = 512 * 1024 * 1024;

  let u = url::Url::parse(&url).map_err(|e| format!("invalid url: {e}"))?;
  if u.scheme() != "https" {
    return Err("仅允许 https 下载".into());
  }
  if !host_allowed(&u) {
    return Err(format!("拒绝下载：域名不在白名单内 ({})", u.host_str().unwrap_or("")));
  }
  let fname = sanitize_download_name(
    u.path_segments().and_then(|mut s| s.next_back()).unwrap_or(""),
  )
  .unwrap_or_else(|| "download.bin".to_string());

  // 保存到用户下载目录（不可用时回退到临时目录）
  #[cfg(target_os = "windows")]
  let base_download = std::env::var("USERPROFILE")
    .map(|p| std::path::PathBuf::from(p).join("Downloads"))
    .unwrap_or_else(|_| std::env::temp_dir());
  #[cfg(not(target_os = "windows"))]
  let base_download = std::env::var("HOME")
    .map(|p| std::path::PathBuf::from(p).join("Downloads"))
    .unwrap_or_else(|_| std::env::temp_dir());

  let proxy_url = url::Url::parse(&gh_proxy_url(&url))
    .map_err(|e| format!("invalid proxy url: {e}"))?;
  // 兼容旧前端参数，但**不信任**它：摘要必须来自 check_update 在 Rust 侧
  // 登记的「官方资产 URL → 摘要」。否则被注入的渲染进程可以自带 URL + 自带
  // 哈希，让任意 GitHub 仓库里的二进制通过校验。
  let _ = expected_sha256;
  let expected = {
    let map = state
      .pending_assets
      .lock()
      .map_err(|e| format!("state lock error: {e}"))?;
    map.get(url.as_str())
      .cloned()
      .or_else(|| {
        // 镜像 URL 形如 `<prefix><官方直链>`：用后缀匹配回查登记表
        map.iter()
          .find(|(k, _)| url.ends_with(k.as_str()))
          .map(|(_, v)| v.clone())
      })
  }
  .ok_or_else(|| "未知或未授权的更新资产，已拒绝下载".to_string())?;
  let expected = Some(expected);

  // 下载函数（共享 client：原 builder 为 .user_agent("flymd-updater") + .timeout(120s)，
  // 均在此用 RequestBuilder::header("User-Agent")/.timeout 复原，见 AppState 注释审计）
  // 写临时文件 → 校验摘要 → 原子替换；同时限制大小并检查重定向后的最终域名。
  async fn do_fetch(
    client: &reqwest::Client,
    url: &url::Url,
    base_dir: &std::path::Path,
    fname: &str,
    expected: &Option<String>,
  ) -> Result<std::path::PathBuf, String> {
    let resp = client
      .get(url.clone())
      .timeout(Duration::from_secs(120))
      .header("User-Agent", "flymd-updater")
      .send().await.map_err(|e| format!("request error: {e}"))?;
    if !resp.status().is_success() {
      return Err(format!("http status {}", resp.status()));
    }
    if !host_allowed(resp.url()) {
      return Err(format!("重定向到未授权的域名: {}", resp.url().host_str().unwrap_or("")));
    }
    if let Some(len) = resp.content_length() {
      if len > MAX_DOWNLOAD_BYTES {
        return Err(format!("下载体积 {len} 字节超过上限"));
      }
    }
    // 临时文件名带 pid + 纳秒 + 尝试序号，并用 create_new（O_EXCL）：
    // 避免并发下载互相截断，也避免有人预置同名符号链接让写入跟随到别处。
    let (tmp, mut f) = {
      let mut created: Option<(std::path::PathBuf, std::fs::File)> = None;
      for attempt in 0..8u32 {
        let nanos = std::time::SystemTime::now()
          .duration_since(std::time::UNIX_EPOCH)
          .map(|d| d.as_nanos())
          .unwrap_or(0);
        let candidate = base_dir.join(format!(
          "{}.{}.{}.{}.part",
          fname,
          std::process::id(),
          nanos,
          attempt
        ));
        match std::fs::OpenOptions::new()
          .create_new(true)
          .write(true)
          .open(&candidate)
        {
          Ok(fh) => {
            created = Some((candidate, fh));
            break;
          }
          Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
          Err(e) => return Err(format!("create file error: {e}")),
        }
      }
      created.ok_or_else(|| "无法创建临时下载文件".to_string())?
    };
    let mut hasher = sha2::Sha256::new();
    let mut total: u64 = 0;
    let mut stream = resp.bytes_stream();
    use futures_util::StreamExt;
    while let Some(chunk) = stream.next().await {
      let bytes = match chunk {
        Ok(b) => b,
        Err(e) => {
          let _ = std::fs::remove_file(&tmp);
          return Err(format!("read chunk error: {e}"));
        }
      };
      total += bytes.len() as u64;
      if total > MAX_DOWNLOAD_BYTES {
        drop(f);
        let _ = std::fs::remove_file(&tmp);
        return Err("下载体积超过上限，已中止".into());
      }
      hasher.update(&bytes);
      if let Err(e) = std::io::Write::write_all(&mut f, &bytes) {
        drop(f);
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("write error: {e}"));
      }
    }
    drop(f);

    if let Some(exp) = expected {
      let got = hex::encode(hasher.finalize());
      if !got.eq_ignore_ascii_case(exp) {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("SHA-256 校验失败（期望 {exp}，实际 {got}）"));
      }
    }

    let final_path = base_dir.join(fname);
    // rename 前移除旧文件（若存在）。remove_file 对符号链接只删除链接本身，
    // 不会写到链接目标；随后 rename 保证目标路径指向刚校验过的内容。
    if final_path.exists() || final_path.symlink_metadata().is_ok() {
      let _ = std::fs::remove_file(&final_path);
    }
    std::fs::rename(&tmp, &final_path).map_err(|e| {
      let _ = std::fs::remove_file(&tmp);
      format!("保存文件失败: {e}")
    })?;
    Ok(final_path)
  }

  let want_proxy = use_proxy.unwrap_or(false);
  let mut attempts: Vec<(url::Url, bool)> = Vec::new();
  if want_proxy {
    attempts.push((proxy_url, true));
    attempts.push((u, false));
  } else {
    attempts.push((u, false));
    attempts.push((proxy_url, true));
  }

  let mut last_err: Option<String> = None;
  for (target, _is_proxy) in attempts {
    match do_fetch(&state.http, &target, &base_download, &fname, &expected).await {
      Ok(path) => {
        // 摘要已由 do_fetch 强制校验通过；登记「路径 → 摘要」供 run_installer
        // 在 spawn 前二次校验（防 TOCTOU 替换）。
        if let Some(hex) = expected.as_deref() {
          let canon = std::fs::canonicalize(&path).unwrap_or_else(|_| path.clone());
          if let Ok(mut set) = state.verified_installs.lock() {
            if set.len() > 16 { set.clear(); }
            set.insert(canon, hex.to_string());
          }
        }
        return Ok(path.to_string_lossy().to_string());
      }
      Err(e) => last_err = Some(e),
    }
  }
  Err(last_err.unwrap_or_else(|| "download failed".into()))
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct GitStatusSummary {
  is_repo: bool,
  repo_root: Option<String>,
  branch: Option<String>,
  head: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct GitCommitEntry {
  hash: String,
  summary: String,
  author: String,
  author_email: Option<String>,
  date: String,
}

fn git_command() -> std::process::Command {
  // mut 仅被下面的 #[cfg(windows)] 分支需要（creation_flags 取 &mut self）。
  // 不加条件属性的话，非 Windows 平台会报 "variable does not need to be mutable"，
  // 而直接删掉 mut 又会让 Windows 构建编译失败。
  #[cfg_attr(not(windows), allow(unused_mut))]
  let mut cmd = std::process::Command::new("git");

  // Windows 下从 GUI 进程拉起 console 子进程时，可能会弹出一闪而过的 cmd/PowerShell 窗口。
  // 这不是“Git 插件”的业务逻辑问题，是进程创建的默认行为问题。
  // 这里统一加无窗口标志，不改变输出/行为，只消掉闪烁。
  #[cfg(windows)]
  {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x08000000;
    cmd.creation_flags(CREATE_NO_WINDOW);
  }

  cmd
}

#[tauri::command]
async fn git_status_summary(repo_path: String) -> Result<GitStatusSummary, String> {
  let res = tauri::async_runtime::spawn_blocking(move || {
    use std::path::Path;

    let path = Path::new(&repo_path);
    if !path.exists() {
      return Ok::<GitStatusSummary, String>(GitStatusSummary {
        is_repo: false,
        repo_root: None,
        branch: None,
        head: None,
      });
    }

    let output = git_command()
      .args(["rev-parse", "--show-toplevel"])
      .current_dir(path)
      .output()
      .map_err(|e| format!("git rev-parse error: {e}"))?;

    if !output.status.success() {
      return Ok(GitStatusSummary {
        is_repo: false,
        repo_root: None,
        branch: None,
        head: None,
      });
    }

    let root = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if root.is_empty() {
      return Ok(GitStatusSummary {
        is_repo: false,
        repo_root: None,
        branch: None,
        head: None,
      });
    }

    let mut branch: Option<String> = None;
    let mut head: Option<String> = None;

    let out_branch = git_command()
      .args(["rev-parse", "--abbrev-ref", "HEAD"])
      .current_dir(&root)
      .output()
      .map_err(|e| format!("git rev-parse --abbrev-ref error: {e}"))?;
    if out_branch.status.success() {
      let s = String::from_utf8_lossy(&out_branch.stdout).trim().to_string();
      if !s.is_empty() {
        branch = Some(s);
      }
    }

    let out_head = git_command()
      .args(["rev-parse", "HEAD"])
      .current_dir(&root)
      .output()
      .map_err(|e| format!("git rev-parse HEAD error: {e}"))?;
    if out_head.status.success() {
      let s = String::from_utf8_lossy(&out_head.stdout).trim().to_string();
      if !s.is_empty() {
        head = Some(s);
      }
    }

    Ok(GitStatusSummary {
      is_repo: true,
      repo_root: Some(root),
      branch,
      head,
    })
  })
  .await
  .map_err(|e| format!("join error: {e}"))?;

  res
}

/// 规范化 target 后确认位于 root 内，返回 (canonical_root, canonical_target)。
/// 用于“只能改仓库内文件”的命令：符号链接会被 canonicalize 解析，
/// root 内指向外部的 symlink 同样会被拒绝。
/// Git revision 只接受 4-40 位十六进制：`commit` 会拼进 `git show` 的参数，
/// 若允许 `--output=/path` 之类的值，git 会把输出写到仓库外。
fn valid_git_rev(rev: &str) -> bool {
  (4..=40).contains(&rev.len()) && rev.chars().all(|c| c.is_ascii_hexdigit())
}

fn canonical_paths_inside_root(
  root: &std::path::Path,
  target: &std::path::Path,
) -> Result<(std::path::PathBuf, std::path::PathBuf), String> {
  let root_canon = std::fs::canonicalize(root).map_err(|e| format!("仓库路径不可访问: {e}"))?;
  let target_canon = std::fs::canonicalize(target).map_err(|e| format!("目标文件不可访问: {e}"))?;
  if !target_canon.starts_with(&root_canon) {
    return Err("目标文件不在仓库内，已拒绝操作".into());
  }
  Ok((root_canon, target_canon))
}

#[tauri::command]
async fn git_restore_file_version(
  repo_path: String,
  file_path: String,
  commit: String,
) -> Result<(), String> {
  let res = tauri::async_runtime::spawn_blocking(move || {
    use std::fs;
    use std::path::PathBuf;

    let root = PathBuf::from(&repo_path);
    if !root.exists() {
      return Err("路径不存在".into());
    }

    let file = PathBuf::from(&file_path);
    if !file.exists() {
      return Err("目标文件不存在".into());
    }
    if !valid_git_rev(&commit) {
      return Err("非法 commit 标识（只接受 4-40 位十六进制）".into());
    }

    let (root_canon, file_canon) = canonical_paths_inside_root(&root, &file)?;
    let rel = file_canon
      .strip_prefix(&root_canon)
      .map_err(|_| "目标文件不在仓库内，已拒绝操作".to_string())?;
    let rel_str = rel.to_string_lossy().replace('\\', "/");

    let output = git_command()
      .arg("show")
      .arg(format!("{commit}:{rel_str}"))
      .current_dir(&root_canon)
      .output()
      .map_err(|e| format!("git show error: {e}"))?;
    if !output.status.success() {
      let msg = String::from_utf8_lossy(&output.stderr).to_string();
      return Err(if msg.is_empty() { "git show failed".into() } else { msg });
    }

    fs::write(&file_canon, &output.stdout).map_err(|e| format!("写入文件失败: {e}"))?;
    Ok(())
  })
  .await
  .map_err(|e| format!("join error: {e}"))?;

  res
}

#[tauri::command]
async fn git_file_history(
  repo_path: String,
  file_path: String,
  max_count: Option<u32>,
) -> Result<Vec<GitCommitEntry>, String> {
  let res = tauri::async_runtime::spawn_blocking(move || {
    use std::path::PathBuf;

    let root = PathBuf::from(&repo_path);
    if !root.exists() {
      return Ok::<Vec<GitCommitEntry>, String>(Vec::new());
    }
    let file = PathBuf::from(&file_path);
    let rel = file.strip_prefix(&root).unwrap_or(&file);

    let max = max_count.unwrap_or(50).max(1);

    let mut cmd = git_command();
    cmd.arg("log");
    cmd.arg(format!("--max-count={}", max));
    cmd.args([
      "--date=iso-strict",
      "--pretty=format:%H%x09%an%x09%ae%x09%ad%x09%s",
      "--",
    ]);
    cmd.arg(rel);

    let output = cmd
      .current_dir(&root)
      .output()
      .map_err(|e| format!("git log error: {e}"))?;
    if !output.status.success() {
      return Ok(Vec::new());
    }

    let text = String::from_utf8_lossy(&output.stdout);
    let mut items: Vec<GitCommitEntry> = Vec::new();
    for line in text.lines() {
      let t = line.trim();
      if t.is_empty() {
        continue;
      }
      let parts: Vec<&str> = t.split('\t').collect();
      if parts.len() < 5 {
        continue;
      }
      let hash = parts[0].trim().to_string();
      let author = parts[1].trim().to_string();
      let email_str = parts[2].trim();
      let date = parts[3].trim().to_string();
      let summary = parts[4].trim().to_string();
      let author_email = if email_str.is_empty() {
        None
      } else {
        Some(email_str.to_string())
      };
      items.push(GitCommitEntry {
        hash,
        summary,
        author,
        author_email,
        date,
      });
    }
    Ok(items)
  })
  .await
  .map_err(|e| format!("join error: {e}"))?;

  res
}

#[tauri::command]
async fn git_file_diff(
  repo_path: String,
  file_path: String,
  commit: Option<String>,
  context_lines: Option<u32>,
) -> Result<String, String> {
  let ctx = context_lines.unwrap_or(3);
  let commit_arg = commit.clone();

  let res = tauri::async_runtime::spawn_blocking(move || {
    use std::path::PathBuf;

    if let Some(c) = commit_arg.as_deref() {
      if !valid_git_rev(c) {
        return Err("非法 commit 标识（只接受 4-40 位十六进制）".into());
      }
    }
    let root = PathBuf::from(&repo_path);
    if !root.exists() {
      return Ok::<String, String>(String::new());
    }
    let file = PathBuf::from(&file_path);
    let rel = file.strip_prefix(&root).unwrap_or(&file);

    let ctx_lines = if ctx == 0 { 1 } else { ctx };

    let mut cmd = git_command();
    if let Some(cmt) = commit_arg {
      cmd.arg("show");
      cmd.arg(format!("--unified={}", ctx_lines));
      cmd.arg(cmt);
      cmd.arg("--");
      cmd.arg(rel);
    } else {
      cmd.arg("diff");
      cmd.arg(format!("--unified={}", ctx_lines));
      cmd.arg("HEAD");
      cmd.arg("--");
      cmd.arg(rel);
    }

    let output = cmd
      .current_dir(&root)
      .output()
      .map_err(|e| format!("git diff error: {e}"))?;
    if !output.status.success() {
      return Ok(String::new());
    }
    Ok(String::from_utf8_lossy(&output.stdout).to_string())
  })
  .await
  .map_err(|e| format!("join error: {e}"))?;

  res
}

#[tauri::command]
async fn git_init_repo(repo_path: String) -> Result<(), String> {
  let res = tauri::async_runtime::spawn_blocking(move || {
    use std::path::PathBuf;

    let root = PathBuf::from(&repo_path);
    if !root.exists() {
      return Err("路径不存在".into());
    }

    let output = git_command()
      .arg("init")
      .current_dir(&root)
      .output()
      .map_err(|e| format!("git init error: {e}"))?;
    if !output.status.success() {
      let msg = String::from_utf8_lossy(&output.stderr).to_string();
      return Err(if msg.is_empty() { "git init failed".into() } else { msg });
    }
    Ok(())
  })
  .await
  .map_err(|e| format!("join error: {e}"))?;

  res
}

#[tauri::command]
async fn git_commit_snapshot(
  repo_path: String,
  file_path: Option<String>,
  message: String,
  all: Option<bool>,
) -> Result<(), String> {
  let res = tauri::async_runtime::spawn_blocking(move || {
    use std::path::PathBuf;

    let root = PathBuf::from(&repo_path);
    if !root.exists() {
      return Err("路径不存在".into());
    }

    let scope_all = all.unwrap_or(false) || file_path.is_none();

    let mut add_cmd = git_command();
    add_cmd.arg("add");
    if scope_all {
      add_cmd.arg("--all");
    } else if let Some(fp) = &file_path {
      let file = PathBuf::from(fp);
      let rel = file.strip_prefix(&root).unwrap_or(&file);
      add_cmd.arg(rel);
    }
    let add_out = add_cmd
      .current_dir(&root)
      .output()
      .map_err(|e| format!("git add error: {e}"))?;
    if !add_out.status.success() {
      let msg = String::from_utf8_lossy(&add_out.stderr).to_string();
      return Err(if msg.is_empty() { "git add failed".into() } else { msg });
    }

    let mut commit_cmd = git_command();
    commit_cmd.arg("commit").arg("-m").arg(message);
    let commit_out = commit_cmd
      .current_dir(&root)
      .output()
      .map_err(|e| format!("git commit error: {e}"))?;
    if !commit_out.status.success() {
      let msg = String::from_utf8_lossy(&commit_out.stderr).to_string();
      if msg.contains("nothing to commit") {
        return Ok(());
      }
      return Err(if msg.is_empty() { "git commit failed".into() } else { msg });
    }

    Ok(())
  })
  .await
  .map_err(|e| format!("join error: {e}"))?;

  res
}

// 任意路径命令的统一输入卫生：拒绝 NUL / C0 控制字符 / DEL / 空路径。
// 这些字符在路径中没有合法用途；NUL 会让 std::fs 返回 InvalidInput，
// 控制字符则可能造成日志注入或跨平台路径解析歧义。
fn validate_any_path_arg(path: &str) -> Result<(), String> {
  if path.is_empty() || path.trim().is_empty() {
    return Err("empty path".into());
  }
  if path.chars().any(|c| c == '\0' || c == '\u{7f}' || (c <= '\u{1f}')) {
    return Err("path contains control characters".into());
  }
  Ok(())
}

/// 库根之外、但属于应用自身的路径（插件目录、Office 预览缓存、临时目录）。
/// 这些路径由应用内部生成，不属于用户库，不计入 fs scope 越界。
fn is_internal_app_path(path: &std::path::Path, app: &tauri::AppHandle) -> bool {
  let canon = match std::fs::canonicalize(path) { Ok(p) => p, Err(_) => return false };
  let mut roots = Vec::new();
  if let Ok(p) = app.path().app_local_data_dir() { roots.push(p); }
  if let Ok(p) = app.path().app_data_dir() { roots.push(p); }
  if let Ok(p) = app.path().cache_dir() { roots.push(p); }
  roots.push(std::env::temp_dir());
  roots.into_iter().any(|r| std::fs::canonicalize(&r).map(|c| canon.starts_with(c)).unwrap_or(false))
}

/// 动态 fs scope 的命令层校验：路径必须位于当前库根内，或是应用内部路径 / 显式授权路径。
/// 库根未设置（无库启动期）时不再无条件放行：仅放行 OS「打开方式」或文件对话框登记的
/// 白名单路径。grant_fs_scope 一旦写入库根即按库根校验，空路径会把状态清回 None（回落到白名单）。
fn ensure_path_in_library_scope(
  path: &str,
  state: &AppState,
  app: &tauri::AppHandle,
) -> Result<(), String> {
  let root = match state.library_root.lock() { Ok(g) => g.clone(), Err(_) => return Err("scope state poisoned".into()) };
  let p = std::path::Path::new(path);
  let canon = std::fs::canonicalize(p).map_err(|e| format!("路径不可访问: {e}"))?;

  if let Some(root) = root {
    let root_canon = std::fs::canonicalize(&root).map_err(|e| format!("库根不可访问: {e}"))?;
    if canon.starts_with(&root_canon) { return Ok(()); }
  } else {
    // 无库启动期：只放行用户显式登记过的文件（打开方式事件 / 文件对话框）
    let allowed = match state.open_paths.lock() {
      Ok(paths) => paths.iter().any(|allowed| canon == *allowed),
      Err(_) => false,
    };
    if allowed { return Ok(()); }
  }

  if is_internal_app_path(p, app) { return Ok(()); }
  Err("路径不在当前库范围内，且未通过文件选择授权，已拒绝访问".into())
}

// ============================================================
// 系统钥匙串：敏感凭据不再明文落盘（flymd-settings.json / local.json）
// ============================================================
// 统一 service 名；调用方用带命名空间的 key（如 s3:<lib>:accessKeyId）区分凭据。
const KEYRING_SERVICE: &str = "flymd";

fn keyring_entry(key: &str) -> Result<keyring::Entry, String> {
  if key.is_empty() || key.len() > 512 {
    return Err("凭据 key 非法".into());
  }
  keyring::Entry::new(KEYRING_SERVICE, key).map_err(|e| format!("打开钥匙串失败: {e}"))
}

/// 读取凭据。返回 None 表示钥匙串中没有该条目（与真正的错误区分开）。
#[tauri::command]
async fn secret_get(key: String) -> Result<Option<String>, String> {
  let entry = keyring_entry(&key)?;
  match entry.get_password() {
    Ok(v) => Ok(Some(v)),
    Err(keyring::Error::NoEntry) => Ok(None),
    Err(e) => Err(format!("读取凭据失败: {e}")),
  }
}

/// 写入凭据（已存在则覆盖）。
#[tauri::command]
async fn secret_set(key: String, value: String) -> Result<(), String> {
  let entry = keyring_entry(&key)?;
  entry.set_password(&value).map_err(|e| format!("保存凭据失败: {e}"))
}

/// 删除凭据。
#[tauri::command]
async fn secret_delete(key: String) -> Result<(), String> {
  let entry = keyring_entry(&key)?;
  match entry.delete_credential() {
    Ok(()) => Ok(()),
    Err(keyring::Error::NoEntry) => Ok(()),
    Err(e) => Err(format!("删除凭据失败: {e}")),
  }
}

/// 登记一个「用户通过文件对话框显式选择」的路径到无库启动期白名单。
/// 仅宿主内部可调用（已加入 PLUGIN_INVOKE_DENYLIST）；只接受已存在的普通文件，
/// 防止渲染层借此把任意目录塞进白名单。
#[tauri::command]
async fn grant_open_path(path: String, state: State<'_, AppState>) -> Result<(), String> {
  validate_any_path_arg(&path)?;
  let p = std::path::PathBuf::from(&path);
  if !p.is_absolute() { return Err("路径必须是绝对路径".into()); }
  let canon = std::fs::canonicalize(&p).map_err(|e| format!("路径不可访问: {e}"))?;
  if !canon.is_file() { return Err("只能授权已存在的普通文件".into()); }
  if let Ok(mut paths) = state.open_paths.lock() {
    if !paths.contains(&canon) { paths.push(canon); }
  }
  Ok(())
}

#[tauri::command]
async fn grant_fs_scope(path: String, app: tauri::AppHandle, state: State<'_, AppState>) -> Result<(), String> {
  // 空路径 = 无库：清理命令层约束，回到启动期放行状态。
  if path.is_empty() || path.trim().is_empty() {
    if let Ok(mut root) = state.library_root.lock() { *root = None; }
    return Ok(())
  }
  validate_any_path_arg(&path)?;
  let p = std::path::PathBuf::from(&path);
  if !p.is_absolute() { return Err("库根必须是绝对路径".into()); }
  if !p.is_dir() { return Err("库根不是有效目录".into()); }
  let canon = std::fs::canonicalize(&p).map_err(|e| format!("库根不可访问: {e}"))?;
  // 插件 fs scope：运行时授予当前库根（递归），供 plugin-fs 的常规 API 使用。
  app.fs_scope().allow_directory(&canon, true).map_err(|e| format!("授予 fs scope 失败: {e}"))?;
  if let Ok(mut root) = state.library_root.lock() { *root = Some(canon); }
  Ok(())
}

#[tauri::command]
async fn read_text_file_any(path: String, state: State<'_, AppState>, app: tauri::AppHandle) -> Result<String, String> {
  validate_any_path_arg(&path)?;
  ensure_path_in_library_scope(&path, &state, &app)?;
  use std::fs::File;
  use std::io::Read;
  use std::path::PathBuf;

  let pathbuf = PathBuf::from(path);
  if !pathbuf.exists() {
    return Err("path not found".into());
  }

  // 后台线程读取，避免阻塞异步运行时
  let res = tauri::async_runtime::spawn_blocking(move || {
    let mut f = File::open(&pathbuf).map_err(|e| format!("open error: {e}"))?;
    let mut buf = Vec::new();
    f.read_to_end(&mut buf).map_err(|e| format!("read error: {e}"))?;
    let s = String::from_utf8_lossy(&buf).to_string();
    Ok::<String, String>(s)
  })
  .await
  .map_err(|e| format!("join error: {e}"))?;

  res
}

// 跨 plugin-fs scope 读 mtime/size,供前端 file-watch stat fallback 使用。
// 返回 { mtimeMs, size };平台 mtime 不可用时降级 created,再不行 0。
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct FileMeta {
  mtime_ms: u64,
  size: u64,
}

#[tauri::command]
async fn stat_any(path: String, state: State<'_, AppState>, app: tauri::AppHandle) -> Result<FileMeta, String> {
  validate_any_path_arg(&path)?;
  ensure_path_in_library_scope(&path, &state, &app)?;
  use std::fs;
  use std::path::PathBuf;
  use std::time::UNIX_EPOCH;

  let pathbuf = PathBuf::from(&path);
  if !pathbuf.exists() {
    return Err("path not found".into());
  }

  tauri::async_runtime::spawn_blocking(move || {
    let md = fs::metadata(&pathbuf).map_err(|e| format!("stat error: {e}"))?;
    let size = md.len();
    let mtime_ms = md
      .modified()
      .ok()
      .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
      .map(|d| d.as_millis() as u64)
      .or_else(|| {
        md
          .created()
          .ok()
          .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
          .map(|d| d.as_millis() as u64)
      })
      .unwrap_or(0);
    Ok::<FileMeta, String>(FileMeta { mtime_ms, size })
  })
  .await
  .map_err(|e| format!("join error: {e}"))?
}

#[tauri::command]
async fn write_text_file_any(path: String, content: String, state: State<'_, AppState>, app: tauri::AppHandle) -> Result<(), String> {
  validate_any_path_arg(&path)?;
  ensure_path_in_library_scope(&path, &state, &app)?;
  use std::fs;
  use std::path::PathBuf;

  let pathbuf = PathBuf::from(path);
  // 后台线程写入，避免阻塞异步执行器
  tauri::async_runtime::spawn_blocking(move || {
    if let Some(parent) = pathbuf.parent() {
      fs::create_dir_all(parent).map_err(|e| format!("create_dir_all error: {e}"))?;
    }
    fs::write(&pathbuf, content.as_bytes()).map_err(|e| format!("write error: {e}"))?;
    Ok::<(), String>(())
  })
  .await
  .map_err(|e| format!("join error: {e}"))??;

  Ok(())
}

// ========== 库私有化 v2 基础设施（PR-2） ==========
// 目的：为后续 PR-3/4 的 .flymd/local.json 提供原子写 + 跨进程文件锁 + stale 清理。
// 设计要点：
//   - 原子写：tmp 文件 + fsync + rename + fsync 父目录；任一失败回滚 tmp
//   - 文件锁：<path>.lock 旁路文件 + fs2 (POSIX flock / Windows LockFileEx)
//   - 超时：用 std::thread::spawn + mpsc::recv_timeout 避免引入 tokio::time
//   - Token：SystemTime nanos + atomic counter 碰撞概率极低

use fs2::FileExt;
use std::collections::HashMap;
use std::fs::File;
use std::sync::Mutex;

/// 全局锁注册表：token -> 持有 fd 的 File（Drop 时自动释放锁）。
static LOCK_REGISTRY: OnceLock<Mutex<HashMap<String, File>>> = OnceLock::new();

fn lock_registry() -> &'static Mutex<HashMap<String, File>> {
    LOCK_REGISTRY.get_or_init(|| Mutex::new(HashMap::new()))
}

fn gen_lock_token() -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let c = COUNTER.fetch_add(1, Ordering::SeqCst);
    format!("{:x}-{:x}", now, c)
}

/// 原子写：先写 `<path>.tmp` → fsync → rename → fsync 父目录。
/// 任一失败清理残留 .tmp 并返回错误。
#[tauri::command]
async fn write_file_atomic(path: String, content: String, state: State<'_, AppState>, app: tauri::AppHandle) -> Result<(), String> {
    validate_any_path_arg(&path)?;
    ensure_path_in_library_scope(&path, &state, &app)?;
    use std::fs;
    use std::io::Write;
    use std::path::PathBuf;

    let pathbuf = PathBuf::from(&path);
    let tmp_path = match pathbuf.file_name() {
        Some(name) => {
            let mut s = name.to_os_string();
            s.push(".tmp");
            match pathbuf.parent() {
                Some(p) => p.join(s),
                None => return Err("invalid path: no parent".into()),
            }
        }
        None => return Err("invalid path: no file name".into()),
    };

    tauri::async_runtime::spawn_blocking(move || {
        // 确保父目录存在
        if let Some(parent) = pathbuf.parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent).map_err(|e| format!("create_dir_all error: {e}"))?;
            }
        }
        // 写 tmp 文件
        {
            let mut f = fs::File::create(&tmp_path)
                .map_err(|e| format!("create tmp error: {e}"))?;
            f.write_all(content.as_bytes())
                .map_err(|e| format!("write tmp error: {e}"))?;
            f.sync_all().map_err(|e| format!("fsync tmp error: {e}"))?;
        }
        // rename (POSIX 原子; Windows ReplaceFile 行为等价)
        fs::rename(&tmp_path, &pathbuf).map_err(|e| {
            // 失败时尽力清理 tmp
            let _ = fs::remove_file(&tmp_path);
            format!("rename error: {e}")
        })?;
        // fsync 父目录确保 rename 元数据落盘（POSIX 需要,Windows 忽略）
        if let Some(parent) = pathbuf.parent() {
            if let Ok(dir) = fs::File::open(parent) {
                let _ = dir.sync_all();
            }
        }
        Ok::<(), String>(())
    })
    .await
    .map_err(|e| format!("join error: {e}"))??;

    Ok(())
}

/// 启动期清理：扫描 `<root>/.flymd/*.tmp` 删除。返回删除数量。
#[tauri::command]
async fn cleanup_stale_tmp_files(root: String) -> Result<u32, String> {
    use std::fs;
    use std::path::PathBuf;

    let flymd_dir = PathBuf::from(&root).join(".flymd");
    tauri::async_runtime::spawn_blocking(move || {
        if !flymd_dir.exists() {
            return Ok::<u32, String>(0);
        }
        let mut count = 0u32;
        let entries = fs::read_dir(&flymd_dir).map_err(|e| format!("read_dir error: {e}"))?;
        for entry in entries {
            let entry = match entry {
                Ok(e) => e,
                Err(_) => continue,
            };
            let name = entry.file_name();
            let name_str = name.to_string_lossy();
            if name_str.ends_with(".tmp") {
                if fs::remove_file(entry.path()).is_ok() {
                    count += 1;
                }
            }
        }
        Ok(count)
    })
    .await
    .map_err(|e| format!("join error: {e}"))?
}

/// 尝试以排他锁持有 `<path>.lock`。超时返回错误。返回 token 用于 unlock。
///
/// 修复（2026-09 PR-2 复审反馈）：
/// - Round 1: 用 `thread::spawn` + `recv_timeout`，超时时调用方拿到 Err，但 thread
///   仍在阻塞 flock，最终 insert LOCK_REGISTRY 但调用方永远不调 unlock → 死 token。
///   修复：仅在 send 成功后才 insert；send 失败 drop fd 立即释放 flock。
/// - Round 2: 调整顺序为"先 lock registry → insert → send → send 失败则 remove"。
///   原因：若先 send 后 insert，Mutex poison 时 send 已成功但 insert 失败，
///   调用方会拿到无效 token（实际锁已被 drop），后续 unlock 找不到 → 不安全。
///   当前实现：先注册到 LOCK_REGISTRY，再 send；send 失败则从 registry 移除并 drop fd。
#[tauri::command]
async fn try_lock_file(path: String, timeout_ms: u64, state: State<'_, AppState>, app: tauri::AppHandle) -> Result<String, String> {
    validate_any_path_arg(&path)?;
    ensure_path_in_library_scope(&path, &state, &app)?;
    use std::path::PathBuf;
    use std::sync::mpsc;
    use std::time::Duration;

    let pathbuf = PathBuf::from(&path);
    // 旁路 lock 文件：<path>.lock
    let lock_path = match pathbuf.file_name() {
        Some(name) => {
            let mut s = name.to_os_string();
            s.push(".lock");
            match pathbuf.parent() {
                Some(p) => p.join(s),
                None => return Err("invalid path: no parent".into()),
            }
        }
        None => return Err("invalid path: no file name".into()),
    };
    let timeout = Duration::from_millis(timeout_ms);

    let (tx, rx) = mpsc::channel::<Result<String, String>>();
    std::thread::spawn(move || {
        // 1. 打开 + flock
        let f_result: Result<std::fs::File, String> = (|| {
            // 确保 lock 文件存在
            if let Some(parent) = lock_path.parent() {
                if !parent.as_os_str().is_empty() {
                    std::fs::create_dir_all(parent)
                        .map_err(|e| format!("create_dir_all error: {e}"))?;
                }
            }
            let f = std::fs::OpenOptions::new()
                .create(true)
                .write(true)
                .open(&lock_path)
                .map_err(|e| format!("open lock file error: {e}"))?;
            f.lock_exclusive()
                .map_err(|e| format!("lock_exclusive error: {e}"))?;
            Ok(f)
        })();

        let f = match f_result {
            Ok(f) => f,
            Err(e) => { let _ = tx.send(Err(e)); return; }
        };

        // 2. 先生成 token,先 register 到 LOCK_REGISTRY。
        //    顺序关键：必须在 send 前 insert，避免 Mutex poison 场景下
        //    调用方拿到 token 但 LOCK_REGISTRY 中无 entry（导致后续 unlock 失败 + 锁漂移）。
        let token = gen_lock_token();
        let mut registry_guard = match lock_registry().lock() {
            Ok(g) => g,
            Err(e) => {
                // Registry lock poison（极小概率，仅某 panic 在持锁时发生），
                // 不 insert，f 随闭包 drop → flock 释放。
                drop(f);
                let _ = tx.send(Err(format!("lock registry poison: {e}")));
                return;
            }
        };
        registry_guard.insert(token.clone(), f);

        // 3. 试图 send token。send 失败 = 调用方已 timeout / receiver drop。
        //    此时从 registry 移除（fd drop → flock 释放），保证 LOCK_REGISTRY 无污染。
        if tx.send(Ok(token.clone())).is_err() {
            // 调用方已 timeout，从 registry 移除,f 随 entry drop → flock 释放
            registry_guard.remove(&token);
        }
    });

    match rx.recv_timeout(timeout) {
        Ok(result) => result,
        Err(_) => Err(format!("Lock timeout after {}ms", timeout_ms)),
    }
}

/// 释放 token 对应的锁。token 不存在时返回错误。
#[tauri::command]
async fn unlock_file(token: String) -> Result<(), String> {
    let mut map = lock_registry()
        .lock()
        .map_err(|e| format!("registry lock error: {e}"))?;
    if map.remove(&token).is_some() {
        // File 被 drop,锁自动释放
        Ok(())
    } else {
        Err(format!("Lock token not found: {}", token))
    }
}

/// 便捷：acquire lock + read + release。返回文件内容。
#[tauri::command]
async fn read_file_locked(path: String, timeout_ms: u64, state: State<'_, AppState>, app: tauri::AppHandle) -> Result<String, String> {
    let token = try_lock_file(path.clone(), timeout_ms, state.clone(), app.clone()).await?;
    let result = read_text_file_any(path.clone(), state, app).await;
    // 任何情况下都尝试释放（即使 read 失败）
    let _ = unlock_file(token).await;
    result
}

/// 便捷：acquire lock + atomic write + release。
#[tauri::command]
async fn write_file_locked(
    path: String,
    content: String,
    timeout_ms: u64,
    state: State<'_, AppState>,
    app: tauri::AppHandle,
) -> Result<(), String> {
    let token = try_lock_file(path.clone(), timeout_ms, state.clone(), app.clone()).await?;
    let result = write_file_atomic(path, content, state, app).await;
    let _ = unlock_file(token).await;
    result
}

// ========== Office 文档预览（doc/docx → 临时 Markdown / PDF） ==========
// 设计：Word 文件转换为临时目录里的 Markdown/PDF 副本，前端用现有 Markdown/PDF
// 预览管线展示；缓存键 = hash(源文件绝对路径 | mtime)，仅源文件变化才重新转换。

// Office 转换工具探测结果
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct OfficeProbeResult {
  pandoc: bool,
  soffice: bool,
}

// docx → Markdown 转换结果：
// status = "ok"（已生成/命中缓存，cache_path 可直接打开）
//        | "fallback"（无 pandoc，需前端用 mammoth 兜底，cache_path 为目标写入路径）
//        | "error"
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DocxToMarkdownResult {
  status: String,
  cache_path: Option<String>,
  cached: bool,
  message: Option<String>,
}

// Office → PDF 转换结果（用于 .doc 预览；docx 优先走 Markdown 管线）
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct OfficeToPdfResult {
  status: String,
  pdf_path: Option<String>,
  cached: bool,
  message: Option<String>,
}

fn office_preview_cache_root() -> std::path::PathBuf {
  std::env::temp_dir().join("flymd-office-preview")
}

// 缓存键：源文件绝对路径 + mtime；同一文件内容变化（mtime 变）即换目录，避免误用旧副本
fn office_cache_key(abs_path: &std::path::Path, mtime_ms: u64) -> String {
  let mut h = sha2::Sha256::new();
  h.update(abs_path.to_string_lossy().as_bytes());
  h.update(b"|");
  h.update(mtime_ms.to_string().as_bytes());
  let digest = h.finalize();
  hex::encode(&digest[..8])
}

// 源文件名 stem 净化：只保留常见字符，避免路径注入/特殊字符问题
fn office_doc_stem(path: &std::path::Path) -> String {
  let raw = path
    .file_stem()
    .map(|s| s.to_string_lossy().to_string())
    .unwrap_or_else(|| "document".to_string());
  let cleaned: String = raw
    .chars()
    .map(|c| {
      if c.is_alphanumeric() || c == '-' || c == '_' || c == '.' || c == ' ' {
        c
      } else {
        '_'
      }
    })
    .collect();
  let cleaned = cleaned.trim();
  if cleaned.is_empty() {
    "document".to_string()
  } else {
    cleaned.to_string()
  }
}

// 探测命令是否可执行（--version 能跑通即认为可用）
fn command_available(program: &str) -> bool {
  std::process::Command::new(program)
    .arg("--version")
    .stdout(std::process::Stdio::null())
    .stderr(std::process::Stdio::null())
    .status()
    .map(|s| s.success())
    .unwrap_or(false)
}

fn find_pandoc() -> bool {
  command_available("pandoc")
}

// LibreOffice 在多数发行版是 soffice，部分（如 Windows 某些安装）只有 libreoffice
fn find_soffice_program() -> Option<String> {
  if command_available("soffice") {
    Some("soffice".to_string())
  } else if command_available("libreoffice") {
    Some("libreoffice".to_string())
  } else {
    None
  }
}

fn file_mtime_ms(path: &std::path::Path) -> Option<u64> {
  let md = std::fs::metadata(path).ok()?;
  md
    .modified()
    .ok()?
    .duration_since(std::time::UNIX_EPOCH)
    .ok()
    .map(|d| d.as_millis() as u64)
}

// LibreOffice 必须使用独立 UserInstallation profile，否则会与系统中已运行的
// LibreOffice 实例发生单实例锁冲突，导致转换直接失败
fn lo_user_installation_url(profile_dir: &std::path::Path) -> String {
  let p = profile_dir.to_string_lossy().replace('\\', "/");
  format!("file://{p}")
}

fn office_source_abs(path: &str) -> Result<std::path::PathBuf, String> {
  let p = std::path::PathBuf::from(path);
  if !p.exists() {
    return Err("path not found".into());
  }
  if p.is_dir() {
    return Err("path is a directory".into());
  }
  Ok(p.canonicalize().unwrap_or(p))
}

#[tauri::command]
async fn office_probe() -> Result<OfficeProbeResult, String> {
  let res = tauri::async_runtime::spawn_blocking(move || OfficeProbeResult {
    pandoc: find_pandoc(),
    soffice: find_soffice_program().is_some(),
  })
  .await
  .map_err(|e| format!("join error: {e}"))?;
  write_startup_log(&format!(
    "[office] probe: pandoc={} soffice={}",
    res.pandoc, res.soffice
  ));
  Ok(res)
}

// 仅计算 Office 预览缓存产物路径（不执行转换，缓存文件存在才返回）：
// 供前端标签系统在"打开前"按产物路径去重，命中已有预览标签时直接激活，
// 避免先新建空标签再关闭的闪烁
#[tauri::command]
async fn office_preview_cache_path(path: String) -> Result<Option<String>, String> {
  tauri::async_runtime::spawn_blocking(move || -> Result<Option<String>, String> {
    let Ok(src) = office_source_abs(&path) else {
      return Ok(None);
    };
    let mtime = file_mtime_ms(&src).unwrap_or(0);
    let key = office_cache_key(&src, mtime);
    let stem = office_doc_stem(&src);
    let cache_dir = office_preview_cache_root().join(key);
    for ext in ["md", "pdf"] {
      let target = cache_dir.join(format!("{stem}.{ext}"));
      if target.exists() {
        return Ok(Some(target.to_string_lossy().to_string()));
      }
    }
    Ok(None)
  })
  .await
  .map_err(|e| format!("join error: {e}"))?
}

// docx → Markdown（优先 pandoc -t gfm；无 pandoc 时返回 fallback 让前端走 mammoth）
#[tauri::command]
async fn docx_to_markdown(path: String) -> Result<DocxToMarkdownResult, String> {
  let src = office_source_abs(&path)?;
  let ext = src
    .extension()
    .and_then(|s| s.to_str())
    .map(|s| s.to_ascii_lowercase())
    .unwrap_or_default();
  if ext != "docx" {
    return Ok(DocxToMarkdownResult {
      status: "error".into(),
      cache_path: None,
      cached: false,
      message: Some(format!("docx_to_markdown 仅支持 .docx，收到: .{ext}")),
    });
  }

  let res = tauri::async_runtime::spawn_blocking(move || -> Result<DocxToMarkdownResult, String> {
    let mtime = file_mtime_ms(&src).unwrap_or(0);
    let key = office_cache_key(&src, mtime);
    let stem = office_doc_stem(&src);
    let cache_dir = office_preview_cache_root().join(key);
    let target = cache_dir.join(format!("{stem}.md"));

    if target.exists() {
      write_startup_log(&format!(
        "[office] docx→md 命中缓存: {} -> {}",
        src.to_string_lossy(),
        target.to_string_lossy()
      ));
      return Ok(DocxToMarkdownResult {
        status: "ok".into(),
        cache_path: Some(target.to_string_lossy().to_string()),
        cached: true,
        message: None,
      });
    }

    if let Err(e) = std::fs::create_dir_all(&cache_dir) {
      return Ok(DocxToMarkdownResult {
        status: "error".into(),
        cache_path: None,
        cached: false,
        message: Some(format!("create cache dir error: {e}")),
      });
    }

    if find_pandoc() {
      write_startup_log(&format!(
        "[office] docx→md 实际转换(pandoc): {} -> {}",
        src.to_string_lossy(),
        target.to_string_lossy()
      ));
      let out = std::process::Command::new("pandoc")
        .arg(&src)
        .arg("-t")
        .arg("gfm")
        .arg("--wrap=none")
        .arg("-o")
        .arg(&target)
        .output();
      match out {
        Ok(o) if o.status.success() && target.exists() => {
          return Ok(DocxToMarkdownResult {
            status: "ok".into(),
            cache_path: Some(target.to_string_lossy().to_string()),
            cached: false,
            message: None,
          });
        }
        Ok(o) => {
          let stderr = String::from_utf8_lossy(&o.stderr).to_string();
          write_startup_log(&format!("[office] pandoc 转换失败: {stderr}"));
          // pandoc 失败仍允许前端 mammoth 兜底
          return Ok(DocxToMarkdownResult {
            status: "fallback".into(),
            cache_path: Some(target.to_string_lossy().to_string()),
            cached: false,
            message: Some(if stderr.is_empty() { "pandoc failed".into() } else { stderr }),
          });
        }
        Err(e) => {
          return Ok(DocxToMarkdownResult {
            status: "fallback".into(),
            cache_path: Some(target.to_string_lossy().to_string()),
            cached: false,
            message: Some(format!("pandoc spawn error: {e}")),
          });
        }
      }
    }

    write_startup_log(&format!(
      "[office] 无 pandoc，docx→md 走前端 mammoth 兜底: {}",
      src.to_string_lossy()
    ));
    Ok(DocxToMarkdownResult {
      status: "fallback".into(),
      cache_path: Some(target.to_string_lossy().to_string()),
      cached: false,
      message: None,
    })
  })
  .await
  .map_err(|e| format!("join error: {e}"))??;

  Ok(res)
}

// Office（.doc/.docx）→ PDF，供 .doc 预览使用；必须系统装有 LibreOffice
#[tauri::command]
async fn office_to_pdf(path: String) -> Result<OfficeToPdfResult, String> {
  let src = office_source_abs(&path)?;
  let ext = src
    .extension()
    .and_then(|s| s.to_str())
    .map(|s| s.to_ascii_lowercase())
    .unwrap_or_default();
  if ext != "doc" && ext != "docx" {
    return Ok(OfficeToPdfResult {
      status: "error".into(),
      pdf_path: None,
      cached: false,
      message: Some(format!("office_to_pdf 仅支持 .doc/.docx，收到: .{ext}")),
    });
  }

  let res = tauri::async_runtime::spawn_blocking(move || -> Result<OfficeToPdfResult, String> {
    let mtime = file_mtime_ms(&src).unwrap_or(0);
    let key = office_cache_key(&src, mtime);
    let stem = office_doc_stem(&src);
    let cache_dir = office_preview_cache_root().join(key);
    let target = cache_dir.join(format!("{stem}.pdf"));

    if target.exists() {
      write_startup_log(&format!(
        "[office] →pdf 命中缓存: {} -> {}",
        src.to_string_lossy(),
        target.to_string_lossy()
      ));
      return Ok(OfficeToPdfResult {
        status: "ok".into(),
        pdf_path: Some(target.to_string_lossy().to_string()),
        cached: true,
        message: None,
      });
    }

    let Some(program) = find_soffice_program() else {
      write_startup_log("[office] 未检测到 LibreOffice，无法转 PDF");
      return Ok(OfficeToPdfResult {
        status: "error".into(),
        pdf_path: None,
        cached: false,
        message: Some("LibreOffice not found".into()),
      });
    };

    if let Err(e) = std::fs::create_dir_all(&cache_dir) {
      return Ok(OfficeToPdfResult {
        status: "error".into(),
        pdf_path: None,
        cached: false,
        message: Some(format!("create cache dir error: {e}")),
      });
    }

    let profile_dir = office_preview_cache_root().join("lo-profile");
    let _ = std::fs::create_dir_all(&profile_dir);
    let profile_url = lo_user_installation_url(&profile_dir);

    write_startup_log(&format!(
      "[office] →pdf 实际转换(soffice): {} -> {}",
      src.to_string_lossy(),
      target.to_string_lossy()
    ));
    let out = std::process::Command::new(&program)
      .arg("--headless")
      .arg("--norestore")
      .arg(format!("-env:UserInstallation={profile_url}"))
      .arg("--convert-to")
      .arg("pdf")
      .arg("--outdir")
      .arg(&cache_dir)
      .arg(&src)
      .output();

    match out {
      Ok(o) if o.status.success() && target.exists() => Ok(OfficeToPdfResult {
        status: "ok".into(),
        pdf_path: Some(target.to_string_lossy().to_string()),
        cached: false,
        message: None,
      }),
      Ok(o) => {
        let stderr = String::from_utf8_lossy(&o.stderr).to_string();
        let stdout = String::from_utf8_lossy(&o.stdout).to_string();
        let detail = if !stderr.trim().is_empty() { stderr } else { stdout };
        write_startup_log(&format!("[office] soffice 转换失败: {detail}"));
        Ok(OfficeToPdfResult {
          status: "error".into(),
          pdf_path: None,
          cached: false,
          message: Some(if detail.trim().is_empty() { "soffice convert failed".into() } else { detail }),
        })
      }
      Err(e) => Ok(OfficeToPdfResult {
        status: "error".into(),
        pdf_path: None,
        cached: false,
        message: Some(format!("soffice spawn error: {e}")),
      }),
    }
  })
  .await
  .map_err(|e| format!("join error: {e}"))??;

  Ok(res)
}

/// 任意字节读取上限（256MB）：docx 兜底转换远小于此值，同时阻断把整个大文件读进内存。
const MAX_READ_BYTES_ANY: u64 = 256 * 1024 * 1024;

fn check_read_size_any(len: u64) -> Result<(), String> {
  if len > MAX_READ_BYTES_ANY {
    Err(format!(
      "文件过大：{} 字节，上限 {}MB",
      len,
      MAX_READ_BYTES_ANY / 1024 / 1024
    ))
  } else {
    Ok(())
  }
}

// 读取任意文件字节（供前端 mammoth 兜底读 docx；read_text_file_any 是 lossy 文本，不适用二进制）
#[tauri::command]
async fn read_file_bytes_any(path: String, state: State<'_, AppState>, app: tauri::AppHandle) -> Result<Vec<u8>, String> {
  validate_any_path_arg(&path)?;
  ensure_path_in_library_scope(&path, &state, &app)?;
  use std::io::Read;
  let pathbuf = std::path::PathBuf::from(path);
  if !pathbuf.exists() {
    return Err("path not found".into());
  }
  let meta = std::fs::metadata(&pathbuf).map_err(|e| format!("stat error: {e}"))?;
  check_read_size_any(meta.len())?;

  tauri::async_runtime::spawn_blocking(move || {
    let f = std::fs::File::open(&pathbuf).map_err(|e| format!("open error: {e}"))?;
    // 再 take(MAX+1)：防止 metadata 检查后文件被追加/替换导致无界读取。
    let mut limited = f.take(MAX_READ_BYTES_ANY + 1);
    let mut buf = Vec::new();
    limited
      .read_to_end(&mut buf)
      .map_err(|e| format!("read error: {e}"))?;
    check_read_size_any(buf.len() as u64)?;
    Ok::<Vec<u8>, String>(buf)
  })
  .await
  .map_err(|e| format!("join error: {e}"))?
}

const OPEN_PATH_INSTALLER_EXTS: &[&str] = &["exe", "msi", "appimage", "deb", "rpm", "pkg", "dmg"];
// 不含 html/htm/svg：这些文件可携带脚本，交给系统浏览器打开等于新增执行面。
const OPEN_PATH_FILE_EXTS: &[&str] = &[
  "pdf", "md", "markdown", "txt", "doc", "docx", "xls", "xlsx", "ppt", "pptx",
  "png", "jpg", "jpeg", "gif", "webp", "bmp", "avif",
  "mp4", "webm", "mov", "mp3", "wav", "m4a", "flac",
  "json", "csv", "log",
];

/// 计算文件 SHA-256（十六进制）。run_installer 与 open_path_guarded 共用。
fn sha256_file_hex(path: &std::path::Path) -> Result<String, String> {
  use std::io::Read;
  let mut file = std::fs::File::open(path).map_err(|e| format!("安装包不可读: {e}"))?;
  let mut hasher = sha2::Sha256::new();
  let mut buf = [0u8; 64 * 1024];
  loop {
    let n = file.read(&mut buf).map_err(|e| format!("读取安装包失败: {e}"))?;
    if n == 0 {
      break;
    }
    hasher.update(&buf[..n]);
  }
  Ok(hex::encode(hasher.finalize()))
}

/// 查 download_file 登记过的「路径 → 期望摘要」。注册键可能未 canonicalize
/// （macOS /var → /private/var 等），这里同时按 canonical 形式匹配。
fn expected_install_hash(state: &AppState, canon: &std::path::Path) -> Option<String> {
  let set = state.verified_installs.lock().ok()?;
  if let Some(v) = set.get(canon) {
    return Some(v.clone());
  }
  for (k, v) in set.iter() {
    if let Ok(kc) = std::fs::canonicalize(k) {
      if kc == canon {
        return Some(v.clone());
      }
    }
  }
  None
}

/// 安装包路径是否在 Downloads / temp 内（纯函数，便于单测）。
fn installer_path_allowed(
  canon: &std::path::Path,
  downloads: Option<&std::path::Path>,
  temp: Option<&std::path::Path>,
) -> bool {
  downloads.map(|d| canon.starts_with(d)).unwrap_or(false)
    || temp.map(|t| canon.starts_with(t)).unwrap_or(false)
}

/// 扩展名分类：`installer`（仅下载/临时目录）、`file`（普通可打开文件）、None（拒绝）。
fn open_path_ext_kind(ext: &str) -> Option<&'static str> {
  if OPEN_PATH_INSTALLER_EXTS.contains(&ext) {
    Some("installer")
  } else if OPEN_PATH_FILE_EXTS.contains(&ext) {
    Some("file")
  } else {
    None
  }
}

/// 前端文件/目录打开的唯一入口（取代 `opener:allow-open-path` 的 `**` 授权）。
///
/// - 目录：交给系统文件管理器；
/// - 文件：扩展名白名单（文档/图片/音视频），避免把任意可执行文件当“文件”打开；
/// - 安装包：只允许 Downloads / temp，保留更新流程“下载后手动打开”的回退能力。
#[tauri::command]
async fn open_path_guarded(path: String, state: State<'_, AppState>) -> Result<(), String> {
  use std::path::PathBuf;

  let canon = std::fs::canonicalize(&path).map_err(|e| format!("路径不可访问: {e}"))?;
  if canon.is_dir() {
    return tauri_plugin_opener::open_path(&canon, None::<&str>)
      .map_err(|e| format!("打开目录失败: {e}"));
  }
  if !canon.is_file() {
    return Err("只能打开文件或目录".into());
  }

  let ext = canon
    .extension()
    .and_then(|s| s.to_str())
    .unwrap_or("")
    .to_ascii_lowercase();

  match open_path_ext_kind(&ext) {
    Some("installer") => {
      let home = std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .ok()
        .map(PathBuf::from);
      let downloads = home
        .as_ref()
        .and_then(|h| std::fs::canonicalize(h.join("Downloads")).ok());
      let temp = std::fs::canonicalize(std::env::temp_dir()).ok();
      if !installer_path_allowed(&canon, downloads.as_deref(), temp.as_deref()) {
        return Err("安装包只能从下载目录或临时目录打开".into());
      }
      // 安装包必须来自 download_file 的登记（SHA-256 已校验），并在打开前重新哈希，
      // 防止“校验通过后被替换”的 TOCTOU。未登记的文件只允许用户手动打开。
      let Some(expected) = expected_install_hash(&state, &canon) else {
        return Err("安装包未通过 SHA-256 校验，已拒绝打开；请通过应用内更新或手动安装".into());
      };
      // 大文件哈希放到阻塞线程池，避免占用 Tokio worker（100–500MB 约 0.2–1s）。
      let hash_path = canon.clone();
      let got = tauri::async_runtime::spawn_blocking(move || sha256_file_hex(&hash_path))
        .await
        .map_err(|e| format!("join error: {e}"))??;
      if !got.eq_ignore_ascii_case(&expected) {
        if let Ok(mut set) = state.verified_installs.lock() {
          set.remove(&canon);
        }
        return Err("安装包在打开前被替换，已中止".into());
      }
    }
    Some("file") => {}
    _ => return Err(format!("拒绝打开该类型文件: .{ext}")),
  }

  tauri_plugin_opener::open_path(&canon, None::<&str>).map_err(|e| format!("打开失败: {e}"))
}

// 前端兜底查询：获取并清空待打开路径，避免事件竞态丢失
#[tauri::command]
async fn get_pending_open_path(state: State<'_, PendingOpenPath>) -> Result<Option<String>, ()> {
  if let Ok(mut slot) = state.0.lock() {
    Ok(slot.take())
  } else {
    Ok(None)
  }
}

#[tauri::command]
async fn move_to_trash(path: String, root: String) -> Result<(), String> {
  // 越权防护：root 必填，任何删除都强制校验（见 ensure_inside_root）。
  ensure_inside_root(&root, &path)?;
  // 使用 trash crate 跨平台移动到回收站
  tauri::async_runtime::spawn_blocking(move || {
    trash::delete(path).map_err(|e| format!("move_to_trash error: {e}"))
  })
  .await
  .map_err(|e| format!("join error: {e}"))??;
  Ok(())
}

#[tauri::command]
async fn force_remove_path(path: String, root: String) -> Result<(), String> {
  use std::fs;
  // 越权防护：root 必填，任何删除都强制校验（同 move_to_trash）
  ensure_inside_root(&root, &path)?;
  let pathbuf = std::path::PathBuf::from(path);
  tauri::async_runtime::spawn_blocking(move || {
    if pathbuf.is_dir() {
      fs::remove_dir_all(&pathbuf).map_err(|e| format!("remove_dir_all error: {e}"))
    } else {
      fs::remove_file(&pathbuf).map_err(|e| format!("remove_file error: {e}"))
    }
  })
  .await
  .map_err(|e| format!("join error: {e}"))??;
  Ok(())
}

#[tauri::command]
async fn run_installer(path: String, state: State<'_, AppState>) -> Result<(), String> {
  #[cfg(target_os = "windows")]
  {
    use std::process::Command;

    // 只允许启动“下载目录/临时目录内的 .exe/.msi，且由 download_file 在
    // SHA-256 校验通过后登记过”的安装包。任何任意路径（含注入 JS 构造的路径）
    // 都会在登记表这一关被拒绝。
    let canon = std::fs::canonicalize(&path).map_err(|e| format!("安装包不可访问: {e}"))?;
    if !canon.is_file() {
      return Err("安装包不是文件".into());
    }
    let ext = canon
      .extension()
      .and_then(|s| s.to_str())
      .unwrap_or("")
      .to_ascii_lowercase();
    if ext != "exe" && ext != "msi" {
      return Err(format!("拒绝运行非安装包文件: .{ext}"));
    }

    let download_dir = std::env::var("USERPROFILE")
      .map(|p| std::path::PathBuf::from(p).join("Downloads"))
      .unwrap_or_else(|_| std::env::temp_dir());
    // canonicalize 两侧，避免 Windows 的 `\\?\` 前缀导致 starts_with 误判
    let download_dir = std::fs::canonicalize(&download_dir).unwrap_or(download_dir);
    let temp_dir = std::fs::canonicalize(std::env::temp_dir())
      .unwrap_or_else(|_| std::env::temp_dir());
    if !installer_path_allowed(&canon, Some(&download_dir), Some(&temp_dir)) {
      return Err("拒绝运行下载目录之外的安装包".into());
    }

    // 复用 download_file 登记的摘要；spawn 前重新哈希防 TOCTOU。
    let Some(expected) = expected_install_hash(&state, &canon) else {
      return Err("安装包未通过 SHA-256 校验，已拒绝自动运行；请手动打开".into());
    };
    let hash_path = canon.clone();
    let got = tauri::async_runtime::spawn_blocking(move || sha256_file_hex(&hash_path))
      .await
      .map_err(|e| format!("join error: {e}"))??;
    if !got.eq_ignore_ascii_case(&expected) {
      if let Ok(mut set) = state.verified_installs.lock() {
        set.remove(&canon);
      }
      return Err("安装包在运行前被替换，已中止".into());
    }

    // 路径通过环境变量传入，不拼进 PowerShell 命令串，消除引号/分号注入面。
    // 用 spawn 而不是 status：Start-Process 会立即返回，status 会阻塞异步线程
    // 直到 powershell 退出。
    let spawned = Command::new("powershell")
      .args([
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "Start-Process -FilePath $env:FLYMD_INSTALLER -Verb RunAs",
      ])
      .env("FLYMD_INSTALLER", &canon)
      .spawn();
    match spawned {
      Ok(_child) => {
        if let Ok(mut set) = state.verified_installs.lock() {
          set.remove(&canon);
        }
        Ok(())
      }
      Err(e) => Err(format!("spawn error: {e}")),
    }
  }
  #[cfg(not(target_os = "windows"))]
  {
    let _ = (&path, &state);
    Err("run_installer only supports Windows".into())
  }
}

// ============ Android SAF 文件操作命令（移动端专用） ============
// 这些命令在 Android 上通过 JNI 调用原生 SAF API
// 桌面版返回错误提示

#[tauri::command]
async fn android_pick_document() -> Result<String, String> {
  #[cfg(target_os = "android")]
  {
    // TODO: 实现 JNI 调用 Intent ACTION_OPEN_DOCUMENT
    // 返回 content:// URI
    Err("android_pick_document: JNI implementation pending".into())
  }
  #[cfg(not(target_os = "android"))]
  {
    Err("android_pick_document only available on Android".into())
  }
}

#[tauri::command]
async fn android_create_document(_filename: String, _mime_type: String) -> Result<String, String> {
  #[cfg(target_os = "android")]
  {
    // TODO: 实现 JNI 调用 Intent ACTION_CREATE_DOCUMENT
    // 返回 content:// URI
    let _ = filename;
    let _ = mime_type;
    Err("android_create_document: JNI implementation pending".into())
  }
  #[cfg(not(target_os = "android"))]
  {
    Err("android_create_document only available on Android".into())
  }
}

#[tauri::command]
async fn android_read_uri(_uri: String) -> Result<String, String> {
  #[cfg(target_os = "android")]
  {
    // TODO: 实现 JNI 调用 ContentResolver.openInputStream
    // 读取 URI 内容并返回文本
    let _ = uri;
    Err("android_read_uri: JNI implementation pending".into())
  }
  #[cfg(not(target_os = "android"))]
  {
    Err("android_read_uri only available on Android".into())
  }
}

#[tauri::command]
async fn android_write_uri(_uri: String, _content: String) -> Result<(), String> {
  #[cfg(target_os = "android")]
  {
    // TODO: 实现 JNI 调用 ContentResolver.openOutputStream
    // 写入内容到 URI
    let _ = uri;
    let _ = content;
    Err("android_write_uri: JNI implementation pending".into())
  }
  #[cfg(not(target_os = "android"))]
  {
    Err("android_write_uri only available on Android".into())
  }
}

#[tauri::command]
async fn android_persist_uri_permission(_uri: String) -> Result<(), String> {
  #[cfg(target_os = "android")]
  {
    // TODO: 实现 JNI 调用 takePersistableUriPermission
    // 持久化 URI 访问权限
    let _ = uri;
    Err("android_persist_uri_permission: JNI implementation pending".into())
  }
  #[cfg(not(target_os = "android"))]
  {
    Err("android_persist_uri_permission only available on Android".into())
  }
}

// 便签模式：以新实例打开文件并自动进入便签模式
#[tauri::command]
async fn open_as_sticky_note(path: String) -> Result<(), String> {
  use std::process::Command;
  use std::env;

  let exe = env::current_exe().map_err(|e| format!("获取可执行文件路径失败: {e}"))?;

  Command::new(exe)
    .arg("--sticky-note")
    .arg(&path)
    .spawn()
    .map_err(|e| format!("启动便签实例失败: {e}"))?;

  Ok(())
}

#[tauri::command]
async fn get_platform() -> Result<String, String> {
  // 返回当前平台标识，前端用于条件分支
  #[cfg(target_os = "android")]
  {
    Ok("android".into())
  }
  #[cfg(target_os = "windows")]
  {
    Ok("windows".into())
  }
  #[cfg(target_os = "linux")]
  {
    Ok("linux".into())
  }
  #[cfg(target_os = "macos")]
  {
    Ok("macos".into())
  }
  #[cfg(not(any(target_os = "android", target_os = "windows", target_os = "linux", target_os = "macos")))]
  {
    Ok("unknown".into())
  }
}

fn match_macos_assets(assets: &[GhAsset]) -> (Option<&GhAsset>, Option<&GhAsset>) {
  // 返回 (x64, arm64)；优先使用 macOS 专用包，避免误选 Windows 便携 ZIP
  let mut x64: Option<&GhAsset> = None;
  let mut arm: Option<&GhAsset> = None;
  for a in assets {
    let n = a.name.to_ascii_lowercase();
    // 仅考虑 macOS 常见包后缀：
    // - .dmg / .pkg：安装包
    // - .app.zip：打包后的 .app（避免把 Windows 便携版 zip 当成 mac 包）
    let is_macos_pkg = n.ends_with(".dmg") || n.ends_with(".pkg") || n.ends_with(".app.zip");
    if !is_macos_pkg { continue; }

    // 通用（universal）包：同时填充 x64 / arm，前端统一走“立即更新”
    let is_universal = n.contains("universal");
    if is_universal {
      if x64.is_none() { x64 = Some(a); }
      if arm.is_none() { arm = Some(a); }
      continue;
    }

    if (n.contains("arm64") || n.contains("aarch64")) && arm.is_none() {
      arm = Some(a);
      continue;
    }
    if (n.contains("x86_64") || n.contains("x64") || n.contains("amd64")) && x64.is_none() {
      x64 = Some(a);
      continue;
    }
  }
  (x64, arm)
}


#[cfg(test)]
mod office_preview_tests {
  use super::*;

  #[test]
  fn cache_key_deterministic() {
    let p = std::path::Path::new("/tmp/报告.docx");
    let a = office_cache_key(p, 123456);
    let b = office_cache_key(p, 123456);
    assert_eq!(a, b);
    assert_eq!(a.len(), 16);
  }

  #[test]
  fn cache_key_depends_on_path_and_mtime() {
    let p = std::path::Path::new("/tmp/a.docx");
    let k1 = office_cache_key(p, 1);
    let k2 = office_cache_key(p, 2);
    let k3 = office_cache_key(std::path::Path::new("/tmp/b.docx"), 1);
    assert_ne!(k1, k2);
    assert_ne!(k1, k3);
  }

  #[test]
  fn stem_sanitize_and_fallback() {
    let p = std::path::Path::new("/tmp/季度 报告-v2.docx");
    assert_eq!(office_doc_stem(p), "季度 报告-v2");
    let weird = std::path::Path::new("/tmp/../../../../etc/passwd");
    // stem 净化后不允许出现路径分隔语义，且不包含 /
    let stem = office_doc_stem(weird);
    assert!(!stem.contains('/'));
    assert!(!stem.contains('\\'));
    let none = std::path::Path::new("/tmp/.docx");
    let stem2 = office_doc_stem(none);
    assert!(!stem2.is_empty());
  }

  #[test]
  fn supported_doc_path_accepts_office() {
    // 不存在的路径恒为 false（该函数要求 exists）
    assert!(!is_supported_doc_path(std::path::Path::new("/no/such/file.docx")));
    // 临时造一个真实文件验证扩展名放行
    let dir = std::env::temp_dir().join(format!("flymd-office-test-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    for ext in ["docx", "doc", "md", "pdf"] {
      let f = dir.join(format!("t.{ext}"));
      std::fs::write(&f, b"x").unwrap();
      assert!(is_supported_doc_path(&f), "ext {ext} 应被放行");
      std::fs::remove_file(&f).unwrap();
    }
    let bad = dir.join("t.exe");
    std::fs::write(&bad, b"x").unwrap();
    assert!(!is_supported_doc_path(&bad));
    std::fs::remove_file(&bad).unwrap();
    std::fs::remove_dir(&dir).unwrap();
  }

  #[test]
  fn lo_profile_url() {
    let url = lo_user_installation_url(std::path::Path::new("/tmp/flymd/lo-profile"));
    assert!(url.starts_with("file://"));
    assert!(!url.contains('\\'));
  }
}

/// ensure_inside_root 的行为验证。
///
/// 这道防线挡住的是「前端因缺陷传错路径」——例如右键菜单误传库根本身，
/// 一次误操作就把整个库移进回收站。测试用真实临时目录而非硬编码路径，
/// 因为 canonicalize 在 macOS 上会把 /var 解析成 /private/var。
#[cfg(test)]
mod delete_guard_tests {
  use super::*;

  /// 建一个 root/{sub} 结构，返回 (root, 已删的 target 路径)
  fn make_root() -> (std::path::PathBuf, std::path::PathBuf) {
    let base = std::env::temp_dir().join(format!(
      "flymd_guard_test_{}_{:?}",
      std::process::id(),
      std::thread::current().id()
    ));
    let _ = std::fs::remove_dir_all(&base);
    let root = base.join("notes");
    let sub = root.join("sub");
    std::fs::create_dir_all(&sub).expect("create test dirs");
    let target = sub.join("a.md");
    std::fs::write(&target, b"x").expect("write test file");
    (root, target)
  }

  fn root_str(root: &std::path::Path) -> String {
    root.to_string_lossy().to_string()
  }

  #[test]
  fn allows_file_inside_root() {
    let (root, target) = make_root();
    let r = ensure_inside_root(&root_str(&root), &target.to_string_lossy());
    let _ = std::fs::remove_dir_all(root.parent().unwrap());
    assert!(r.is_ok(), "库内文件应被允许: {:?}", r);
  }

  #[test]
  fn allows_nested_directory_inside_root() {
    let (root, _t) = make_root();
    let sub = root.join("sub");
    let r = ensure_inside_root(&root_str(&root), &sub.to_string_lossy());
    let _ = std::fs::remove_dir_all(root.parent().unwrap());
    assert!(r.is_ok(), "库内子目录应被允许: {:?}", r);
  }

  #[test]
  fn rejects_root_itself() {
    let (root, _t) = make_root();
    let r = ensure_inside_root(&root_str(&root), &root_str(&root));
    let _ = std::fs::remove_dir_all(root.parent().unwrap());
    assert!(r.is_err(), "库根本身必须被拒绝");
    assert!(r.unwrap_err().contains("库根"));
  }

  #[test]
  fn rejects_sibling_prefix_directory() {
    // /notes-backup 不在 /notes 之内 —— 字符串前缀比较会误判为「在内」
    let (root, _t) = make_root();
    let sibling = root.with_file_name("notes-backup");
    std::fs::create_dir_all(&sibling).unwrap();
    let r = ensure_inside_root(&root_str(&root), &sibling.to_string_lossy());
    let _ = std::fs::remove_dir_all(root.parent().unwrap());
    assert!(r.is_err(), "同前缀的兄弟目录必须被拒绝: {:?}", r);
  }

  #[test]
  fn rejects_parent_escape_via_dotdot() {
    // canonicalize 会消解 ..，因此词法上「看起来在库内」的路径也会被拒
    let (root, _t) = make_root();
    let sneaky = root.join("sub").join("..").join("..").join("outside.md");
    let r = ensure_inside_root(&root_str(&root), &sneaky.to_string_lossy());
    let _ = std::fs::remove_dir_all(root.parent().unwrap());
    assert!(r.is_err(), "经 .. 逃逸到库外的路径必须被拒绝: {:?}", r);
  }

  #[test]
  fn rejects_non_absolute_path() {
    let (root, _t) = make_root();
    let r = ensure_inside_root(&root_str(&root), "relative/a.md");
    let _ = std::fs::remove_dir_all(root.parent().unwrap());
    assert!(r.is_err(), "非绝对路径必须被拒绝");
  }

  #[test]
  fn handles_already_deleted_target() {
    // 删除操作里目标常常已不存在；canonicalize 失败时应回退到父目录规范化，
    // 而不是把整个操作判为失败
    let (root, target) = make_root();
    std::fs::remove_file(&target).unwrap();
    let r = ensure_inside_root(&root_str(&root), &target.to_string_lossy());
    let _ = std::fs::remove_dir_all(root.parent().unwrap());
    assert!(r.is_ok(), "目标已不存在但仍在库内时应被允许: {:?}", r);
  }

  #[test]
  fn rejects_symlink_pointing_outside_root() {
    #[cfg(unix)]
    {
      let (root, _t) = make_root();
      let outside = root.parent().unwrap().join("secret.md");
      std::fs::write(&outside, b"secret").unwrap();
      let link = root.join("sub").join("link.md");
      std::os::unix::fs::symlink(&outside, &link).unwrap();
      let r = ensure_inside_root(&root_str(&root), &link.to_string_lossy());
      let _ = std::fs::remove_dir_all(root.parent().unwrap());
      assert!(r.is_err(), "指向库外的符号链接必须被拒绝: {:?}", r);
    }
  }
}

/// try_mark_shown 的 exactly-once 语义验证（T7 窗口显示时机的可测纯逻辑）。
///
/// Tauri Window 无法在单测中构造，因此可测单元是 try_mark_shown；
/// reveal_window_once / flymd_window_ready / setup 兜底线程都只是它的薄封装。
#[cfg(test)]
mod window_reveal_tests {
  use super::*;
  use std::sync::atomic::AtomicBool;

  #[test]
  fn first_call_wins_second_call_loses() {
    let shown = AtomicBool::new(false);
    assert!(try_mark_shown(&shown), "首次调用应赢得显示权");
    assert!(!try_mark_shown(&shown), "第二次调用必须返回 false");
    assert!(!try_mark_shown(&shown), "第三次调用仍必须返回 false");
  }

  #[test]
  fn flag_transitions_false_to_true_exactly_once() {
    let shown = AtomicBool::new(false);
    assert_eq!(shown.load(Ordering::SeqCst), false);
    assert!(try_mark_shown(&shown));
    assert_eq!(shown.load(Ordering::SeqCst), true, "首次成功后 flag 必须为 true");
    assert!(!try_mark_shown(&shown));
    assert_eq!(shown.load(Ordering::SeqCst), true, "失败后 flag 仍保持 true");
  }

  #[test]
  fn concurrent_calls_have_single_winner() {
    let shown = std::sync::Arc::new(AtomicBool::new(false));
    let winners = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let mut handles = Vec::new();
    for _ in 0..16 {
      let shown = shown.clone();
      let winners = winners.clone();
      handles.push(std::thread::spawn(move || {
        if try_mark_shown(&shown) {
          winners.fetch_add(1, Ordering::SeqCst);
        }
      }));
    }
    for h in handles {
      h.join().unwrap();
    }
    assert_eq!(
      winners.load(Ordering::SeqCst),
      1,
      "16 个并发调用中必须恰好 1 个赢家（exactly-once）"
    );
  }
}

#[cfg(test)]
mod ai_scope_tests {
  use super::*;

  /// 建一个带排除目录的测试库，返回库根路径。
  ///
  /// 结构：
  /// ```
  /// root/
  ///   笔记/正常.md
  ///   media/88-Template/模板.md      ← 内置默认排除（media）
  ///   media/test/情况.md
  ///   .flymd/ai-scope.json          ← 库级配置：额外排除「草稿」
  ///   草稿/半成品.md
  ///   顶层.md
  /// ```
  fn make_library() -> std::path::PathBuf {
    let base = std::env::temp_dir().join(format!(
      "flymd_ai_scope_test_{}_{:?}",
      std::process::id(),
      std::thread::current().id()
    ));
    let _ = std::fs::remove_dir_all(&base);
    let root = base.join("lib");
    for d in [
      root.join("笔记"),
      root.join("media").join("88-Template"),
      root.join("media").join("test"),
      root.join("草稿"),
      root.join(".flymd"),
    ] {
      std::fs::create_dir_all(&d).expect("create test dirs");
    }
    for f in [
      root.join("笔记").join("正常.md"),
      root.join("media").join("88-Template").join("模板.md"),
      root.join("media").join("test").join("情况.md"),
      root.join("草稿").join("半成品.md"),
      root.join("顶层.md"),
    ] {
      std::fs::write(&f, b"# x").expect("write test file");
    }
    std::fs::write(
      root.join(".flymd").join("ai-scope.json"),
      r#"{"excludeDirs":["草稿"]}"#,
    )
    .expect("write scope config");
    root
  }

  fn rels(root: &std::path::Path, list: &[String]) -> Vec<String> {
    let mut out: Vec<String> = list
      .iter()
      .filter_map(|p| library_relative_path(root, std::path::Path::new(p)))
      .collect();
    out.sort();
    out
  }

  #[test]
  fn 全库扫描排除_media_目录() {
    let root = make_library();
    let scope = flymd_mcp::config::resolve(Some(&root), &[]);
    let list = list_markdown_files_filtered(&root, &scope).expect("list files");
    let rel = rels(&root, &list);

    assert!(
      !rel.iter().any(|r| r.starts_with("media/")),
      "media/ 下的文件必须被排除，实际: {rel:?}"
    );
    assert!(rel.contains(&"笔记/正常.md".to_string()), "正常笔记要留下");
    assert!(rel.contains(&"顶层.md".to_string()), "顶层笔记要留下");
  }

  #[test]
  fn 全库扫描遵守库级_ai_scope_配置() {
    let root = make_library();
    let scope = flymd_mcp::config::resolve(Some(&root), &[]);
    let list = list_markdown_files_filtered(&root, &scope).expect("list files");
    let rel = rels(&root, &list);

    assert!(
      !rel.iter().any(|r| r.starts_with("草稿/")),
      "库级配置排除的「草稿」必须生效，实际: {rel:?}"
    );
  }

  #[test]
  fn 全局规则_allow_优先于_exclude() {
    let root = make_library();
    // 在默认排除之外，豁免 media/test
    std::fs::write(
      root.join(".flymd").join("ai-scope.json"),
      r#"{"excludeDirs":["草稿"],"allowDirs":["media/test"]}"#,
    )
    .expect("write scope config");

    let scope = flymd_mcp::config::resolve(Some(&root), &[]);
    let list = list_markdown_files_filtered(&root, &scope).expect("list files");
    let rel = rels(&root, &list);

    assert!(
      rel.contains(&"media/test/情况.md".to_string()),
      "被 allow 豁免的目录要重新出现，实际: {rel:?}"
    );
    assert!(
      !rel.iter().any(|r| r.starts_with("media/88-Template")),
      "没被豁免的 media 子目录仍然排除"
    );
  }

  #[test]
  fn 批量过滤返回被排除的相对路径() {
    let root = make_library();
    let scope = flymd_mcp::config::resolve(Some(&root), &[]);
    let input = vec![
      "笔记/正常.md".to_string(),
      "media/88-Template/模板.md".to_string(),
      "草稿/半成品.md".to_string(),
    ];
    let blocked = scope.filter_excluded_files(&input);
    assert_eq!(blocked.len(), 2, "media 与 草稿 都该被排除: {blocked:?}");
    assert!(blocked.iter().any(|b| b.contains("88-Template")));
    assert!(blocked.iter().any(|b| b.contains("草稿")));
  }

  #[test]
  fn 库根必须是绝对路径() {
    // flymd_ai_scope / flymd_ai_scope_filter 共用这套校验
    assert!(resolve_ai_scope("relative/path").is_err());
    assert!(resolve_ai_scope("").is_err());
    assert!(resolve_ai_scope(&root_str_for_test()).is_ok());
  }

  fn root_str_for_test() -> String {
    make_library().to_string_lossy().to_string()
  }
}

#[cfg(test)]
mod download_hardening_tests {
  use super::{digest_sha256_hex, host_allowed, sanitize_download_name};
  use url::Url;

  #[test]
  fn digest_accepts_sha256_prefix_and_normalizes_case() {
    let hex = "a".repeat(64);
    let raw = format!("sha256:{}", hex.to_ascii_uppercase());
    assert_eq!(digest_sha256_hex(Some(&raw)), Some(hex.clone()));
    assert_eq!(digest_sha256_hex(Some(hex.as_str())), Some(hex));
  }

  #[test]
  fn digest_rejects_malformed_values() {
    assert_eq!(digest_sha256_hex(None), None);
    assert_eq!(digest_sha256_hex(Some("")), None);
    assert_eq!(digest_sha256_hex(Some("sha512:abcd")), None);
    assert_eq!(digest_sha256_hex(Some(&"a".repeat(63))), None);
    assert_eq!(digest_sha256_hex(Some(&"g".repeat(64))), None);
  }

  #[test]
  fn download_name_strips_paths_and_percent_encoding() {
    assert_eq!(sanitize_download_name("file.exe").as_deref(), Some("file.exe"));
    assert_eq!(sanitize_download_name("../../evil.exe").as_deref(), Some("evil.exe"));
    assert_eq!(sanitize_download_name("%2e%2e%2fevil.exe").as_deref(), Some("evil.exe"));
    assert_eq!(sanitize_download_name("a b.exe").as_deref(), Some("ab.exe"));
    assert_eq!(sanitize_download_name("C:\\tmp\\x.msi").as_deref(), Some("x.msi"));
  }

  #[test]
  fn download_name_rejects_empty_dotdot_and_hidden() {
    assert_eq!(sanitize_download_name(""), None);
    assert_eq!(sanitize_download_name(".."), None);
    assert_eq!(sanitize_download_name("."), None);
    assert_eq!(sanitize_download_name(".hidden"), None);
  }

  #[test]
  fn host_allowlist_matches_exact_and_subdomains_only() {
    assert!(host_allowed(&Url::parse("https://github.com/a/b").unwrap()));
    assert!(host_allowed(&Url::parse("https://objects.githubusercontent.com/x").unwrap()));
    assert!(host_allowed(&Url::parse("https://sub.gh-proxy.com/x").unwrap()));
    assert!(!host_allowed(&Url::parse("https://evilgithub.com/x").unwrap()));
    assert!(!host_allowed(&Url::parse("https://github.com.evil.test/x").unwrap()));
    assert!(!host_allowed(&Url::parse("https://example.com/x").unwrap()));
  }
}

#[cfg(test)]
mod hardening_round2_tests {
  use super::{
    canonical_paths_inside_root, check_read_size_any, installer_path_allowed, ip_is_blocked,
    open_path_ext_kind, valid_git_rev, validate_xmlrpc_url, MAX_READ_BYTES_ANY,
  };
  use std::net::IpAddr;

  #[test]
  fn xmlrpc_allows_public_and_private_http() {
    assert!(validate_xmlrpc_url("https://blog.example.com/xmlrpc.php").is_ok());
    // 自托管 Typecho：回环/私网必须保留
    assert!(validate_xmlrpc_url("http://127.0.0.1:8080/xmlrpc.php").is_ok());
    assert!(validate_xmlrpc_url("http://192.168.1.20/xmlrpc.php").is_ok());
  }

  #[test]
  fn xmlrpc_rejects_dangerous_targets() {
    assert!(validate_xmlrpc_url("ftp://example.com/x").is_err());
    assert!(validate_xmlrpc_url("file:///etc/passwd").is_err());
    assert!(validate_xmlrpc_url("http://169.254.169.254/latest/meta-data/").is_err());
    assert!(validate_xmlrpc_url("http://0.0.0.0:8080/").is_err());
    assert!(validate_xmlrpc_url("http://metadata.google.internal/").is_err());
    assert!(validate_xmlrpc_url("http://metadata.google.internal./").is_err());
    // WHATWG URL 会把十进制/十六进制/末尾点的 IPv4 归一化，必须仍然命中 link-local。
    assert!(validate_xmlrpc_url("http://2852039166/").is_err());
    assert!(validate_xmlrpc_url("http://0xa9.0xfe.0xa9.0xfe/").is_err());
    assert!(validate_xmlrpc_url("http://169.254.169.254./").is_err());
    assert!(validate_xmlrpc_url("http://[fe80::1]/").is_err());
    assert!(validate_xmlrpc_url("http://[::ffff:169.254.169.254]/").is_err());
    assert!(validate_xmlrpc_url("not a url").is_err());
  }

  #[test]
  fn read_size_cap_boundary() {
    assert!(check_read_size_any(0).is_ok());
    assert!(check_read_size_any(MAX_READ_BYTES_ANY).is_ok());
    assert!(check_read_size_any(MAX_READ_BYTES_ANY + 1).is_err());
  }

  #[test]
  fn open_path_extension_classification() {
    assert_eq!(open_path_ext_kind("pdf"), Some("file"));
    assert_eq!(open_path_ext_kind("md"), Some("file"));
    assert_eq!(open_path_ext_kind("exe"), Some("installer"));
    assert_eq!(open_path_ext_kind("appimage"), Some("installer"));
    assert_eq!(open_path_ext_kind("sh"), None);
    assert_eq!(open_path_ext_kind("desktop"), None);
    // 可携带脚本、交给系统浏览器会新增执行面
    assert_eq!(open_path_ext_kind("html"), None);
    assert_eq!(open_path_ext_kind("htm"), None);
    assert_eq!(open_path_ext_kind("svg"), None);
    assert_eq!(open_path_ext_kind(""), None);
  }

  #[test]
  fn git_rev_only_accepts_hex() {
    assert!(valid_git_rev("abc1234"));
    assert!(valid_git_rev(&"a".repeat(40)));
    assert!(!valid_git_rev("abc"));
    assert!(!valid_git_rev(&"a".repeat(41)));
    assert!(!valid_git_rev("HEAD"));
    assert!(!valid_git_rev("--output=/tmp/x"));
    assert!(!valid_git_rev("abc1234;rm"));
  }

  #[test]
  fn metadata_ip_ranges_blocked() {
    for s in [
      "169.254.169.254",
      "169.254.170.2",
      "100.100.100.200",
      "168.63.129.16",
      "192.0.0.192",
      "0.0.0.0",
      "::",
      "fe80::1",
      "::ffff:169.254.169.254",
      "fd00:ec2::254",
    ] {
      let ip: IpAddr = s.parse().unwrap();
      assert!(ip_is_blocked(ip).is_some(), "{s} should be blocked");
    }
    for s in ["8.8.8.8", "127.0.0.1", "192.168.1.10", "::1"] {
      let ip: IpAddr = s.parse().unwrap();
      assert!(ip_is_blocked(ip).is_none(), "{s} should be allowed");
    }
  }

  #[test]
  fn installer_path_allowed_checks_downloads_and_temp() {
    let base = std::env::temp_dir().join(format!(
      "flymd-installer-{}-{}",
      std::process::id(),
      line!()
    ));
    let downloads = base.join("Downloads");
    let temp = base.join("tmp");
    let other = base.join("other");
    for d in [&downloads, &temp, &other] {
      std::fs::create_dir_all(d).unwrap();
    }
    let in_dl = downloads.join("setup.exe");
    let in_tmp = temp.join("setup.exe");
    let outside = other.join("setup.exe");
    for f in [&in_dl, &in_tmp, &outside] {
      std::fs::write(f, "x").unwrap();
    }

    assert!(installer_path_allowed(&in_dl, Some(&downloads), Some(&temp)));
    assert!(installer_path_allowed(&in_tmp, Some(&downloads), Some(&temp)));
    assert!(!installer_path_allowed(&outside, Some(&downloads), Some(&temp)));
    // 兄弟目录前缀不能被误判
    let sibling = base.join("Downloads-backup");
    std::fs::create_dir_all(&sibling).unwrap();
    let sibling_file = sibling.join("setup.exe");
    std::fs::write(&sibling_file, "x").unwrap();
    assert!(!installer_path_allowed(&sibling_file, Some(&downloads), Some(&temp)));

    let _ = std::fs::remove_dir_all(&base);
  }

  #[test]
  fn canonical_paths_reject_outside_root() {
    let base = std::env::temp_dir().join(format!(
      "flymd-hardening-{}-{}",
      std::process::id(),
      line!()
    ));
    let root = base.join("repo");
    std::fs::create_dir_all(&root).unwrap();
    let inside = root.join("a.md");
    let outside = base.join("outside.md");
    std::fs::write(&inside, "x").unwrap();
    std::fs::write(&outside, "y").unwrap();

    assert!(canonical_paths_inside_root(&root, &inside).is_ok());
    assert!(canonical_paths_inside_root(&root, &outside).is_err());
    // 兄弟目录前缀不能被误判为同一棵树
    let sibling = base.join("repo-backup");
    std::fs::create_dir_all(&sibling).unwrap();
    let sibling_file = sibling.join("b.md");
    std::fs::write(&sibling_file, "z").unwrap();
    assert!(canonical_paths_inside_root(&root, &sibling_file).is_err());

    let _ = std::fs::remove_dir_all(&base);
  }
}

#[cfg(test)]
mod any_path_guard_tests {
  use super::*;

  #[test]
  fn accepts_normal_absolute_paths() {
    assert!(validate_any_path_arg("/home/user/doc.md").is_ok());
    assert!(validate_any_path_arg("C:\\Users\\user\\doc.md").is_ok());
    assert!(validate_any_path_arg("\\\\server\\share\\doc.md").is_ok());
    assert!(validate_any_path_arg("/tmp/报告 草稿.docx").is_ok());
  }

  #[test]
  fn rejects_empty_and_whitespace_paths() {
    assert!(validate_any_path_arg("").is_err());
    assert!(validate_any_path_arg("   ").is_err());
    assert!(validate_any_path_arg("\t\n").is_err());
  }

  #[test]
  fn rejects_control_characters() {
    assert!(validate_any_path_arg("/tmp/a\0b").is_err());
    assert!(validate_any_path_arg("/tmp/a\nb").is_err());
    assert!(validate_any_path_arg("/tmp/a\rb").is_err());
    assert!(validate_any_path_arg("/tmp/a\u{7f}b").is_err());
    assert!(validate_any_path_arg("/tmp/a\u{1f}b").is_err());
  }
}
