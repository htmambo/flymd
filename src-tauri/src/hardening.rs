//! 安全加固共用工具（2026-12 安全审计 R-1.x）。
//!
//! 这里只放**纯逻辑**（无 Tauri 依赖、无全局状态），便于直接单测：
//!   - feature flag 解析（读法统一：0/false/off/no = 关，其余 = 开）
//!   - 路径「组件级」包含判定与「目标不存在」的规范化
//!   - 外部服务的 URL 目标校验（scheme / 主机 / 回环白名单）
//!
//! 为什么不放在 main.rs：这些规则被多条命令共用，独立成模块后
//! 「规则本身」可以被单独验证，而不必拉起 Tauri runtime。

use std::path::{Path, PathBuf};

// ============================================================
// feature flag
// ============================================================

/// 收紧 fs scope（运行时动态授权的严格性）。
pub const FLAG_STRICT_FS_SCOPE: &str = "FLYMD_STRICT_FS_SCOPE";
/// 收紧 http 目标（https 强制 / 回环白名单 / 主机校验）。
pub const FLAG_STRICT_HTTP_SCOPE: &str = "FLYMD_STRICT_HTTP_SCOPE";
/// 收紧 asset 协议范围。
pub const FLAG_STRICT_ASSET_SCOPE: &str = "FLYMD_STRICT_ASSET_SCOPE";
/// 删除操作的可信根集合（R-1.2）。默认开启：它只收窄、不扩权。
pub const FLAG_TRUSTED_DELETE_ROOT: &str = "FLYMD_TRUSTED_DELETE_ROOT";
/// git 加固（R-1.4）。默认开启；异常时可用 env 恢复旧行为。
pub const FLAG_STRICT_GIT_HARDENING: &str = "FLYMD_STRICT_GIT_HARDENING";

/// flag 取值解析：`0/false/off/no`（大小写不敏感、允许首尾空白）= 关，其余 = 开。
///
/// 空字符串视为「未设置」→ 走默认值。理由：环境变量被误设为空时，
/// 静默变成「关」会让安全开关失效，必须回落到默认值而不是最宽松的一侧。
pub fn parse_flag_value(raw: Option<&str>, default: bool) -> bool {
  let Some(v) = raw else { return default };
  let t = v.trim().to_ascii_lowercase();
  if t.is_empty() {
    return default;
  }
  !matches!(t.as_str(), "0" | "false" | "off" | "no")
}

/// 读取进程环境里的 flag。
pub fn flag_enabled(name: &str, default: bool) -> bool {
  parse_flag_value(std::env::var(name).ok().as_deref(), default)
}

/// 逗号分隔的主机白名单（用于本地 PicList / 自建 S3 等回环或私网服务）。
/// 读法：每项形如 `127.0.0.1:36602` 或 `piclist.local`；空 → 不放行任何主机。
pub fn host_allowlist_env(name: &str) -> Vec<String> {
  std::env::var(name)
    .unwrap_or_default()
    .split(|c| c == ',' || c == ';')
    .map(|s| s.trim().to_ascii_lowercase())
    .filter(|s| !s.is_empty())
    .collect()
}

/// 判断 host（可带端口）是否在白名单里。
pub fn host_in_allowlist(host: &str, port: Option<u16>, allow: &[String]) -> bool {
  if allow.is_empty() {
    return false;
  }
  let bare = host.trim().trim_start_matches('[').trim_end_matches(']').to_ascii_lowercase();
  let with_port = match port {
    Some(p) => format!("{bare}:{p}"),
    None => bare.clone(),
  };
  allow.iter().any(|item| {
    let it = item.trim();
    it == &bare || it == &with_port
  })
}

/// 判断主机是否属于回环（127.0.0.0/8、::1、localhost）。
pub fn is_loopback_host(host: &str) -> bool {
  let h = host.trim().trim_start_matches('[').trim_end_matches(']').to_ascii_lowercase();
  if h == "localhost" || h.ends_with(".localhost") {
    return true;
  }
  match h.parse::<std::net::IpAddr>() {
    Ok(std::net::IpAddr::V4(v4)) => v4.is_loopback(),
    Ok(std::net::IpAddr::V6(v6)) => v6.is_loopback(),
    Err(_) => false,
  }
}

// ============================================================
// 路径：组件级包含判定 + 「目标不存在」的规范化
// ============================================================

/// 组件级包含判定（`Path::starts_with`）。
///
/// 为什么不能用字符串前缀：`/lib` 是 `/library` 的字符串前缀，
/// 但两者毫无关系；用前缀比较会把 `/library` 误判成「在 `/lib` 之内」。
pub fn path_is_within(root: &Path, target: &Path) -> bool {
  target.starts_with(root)
}

/// 规范化目标路径：存在 → canonicalize（解析符号链接）；
/// 不存在 → 规范化父目录 + 拼回文件名（`ensure_inside_root` 的既有写法）。
///
/// 为什么需要回退：新建文件（写 .flymd/config.json、原子写的 .tmp 等）
/// 在写之前根本不存在，若只 canonicalize 目标则永远失败，
/// 「写入新文件」这条路径就被堵死了。
pub fn canonicalize_target(path: &Path) -> Result<PathBuf, String> {
  match std::fs::canonicalize(path) {
    Ok(p) => Ok(p),
    Err(_) => {
      let parent = path
        .parent()
        .ok_or_else(|| format!("无效路径: {}", path.display()))?;
      let parent_canon = std::fs::canonicalize(parent)
        .map_err(|e| format!("父目录不可访问: {e}"))?;
      match path.file_name() {
        Some(name) => Ok(parent_canon.join(name)),
        None => Ok(parent_canon),
      }
    }
  }
}

/// 路径是否是符号链接（不存在时返回 false）。
pub fn is_symlink(path: &Path) -> bool {
  std::fs::symlink_metadata(path)
    .map(|m| m.file_type().is_symlink())
    .unwrap_or(false)
}

// ============================================================
// 敏感凭据目录（$HOME 之下）
// ============================================================

/// 受保护的凭据目录清单（**单段**目录名，位于 $HOME 之下）。
///
/// 命中判定基于「段序列」比较，因此 `$HOME/.ssh` 与 `$HOME/a/.ssh` 都会命中；
/// 而不含清单名的普通路径（`$HOME/Documents/notes`）不受影响。
///
/// 注意：**不要**把 `Library` 这类词加进来——它是多段条目 `Library/Keychains`
/// 的首段，单段化会让 `$HOME/Library/MyNotes` 这类正常目录被误拒。
pub const SENSITIVE_HOME_DIR_NAMES: [&str; 9] = [
  ".ssh",
  ".aws",
  ".gnupg",
  ".config",
  ".kube",
  ".docker",
  ".gnome",
  ".password-store",
  ".mozilla",
];

/// 受保护的凭据目录清单（**多段**相对路径，位于 $HOME 之下）。
///
/// 命中判定基于「段序列」比较，条目同时覆盖两个方向：
///   - 条目段序列是子路径的**前缀** → `$HOME/Library/Keychains` 及其子路径命中；
///   - 子路径段序列是条目段序列的**前缀** → `$HOME/Library`、`$HOME/.local`、
///     `$HOME/.local/share` 这些祖先目录命中。
pub const SENSITIVE_HOME_DIR_SUBPATHS: [&str; 2] = [".local/share/keyrings", "Library/Keychains"];

/// 平台相关的大小写折叠：Windows 与 macOS 的文件系统默认大小写不敏感。
///
/// 这个常量只在**调用点**使用；折叠逻辑本身是纯函数（见 `normalize_segments`），
/// 所以在 Linux 上也能直接测试折叠分支——否则折叠代码在本机从未被执行过，
/// 写错了也不会有任何测试变红。
pub const CASE_INSENSITIVE_FS: bool = cfg!(windows) || cfg!(target_os = "macos");

/// 归一化路径段序列：分隔符统一为 `/`（兼容 Windows 的 `\`），丢弃空段与 `.` 段；
/// `case_insensitive` 为真时折叠每段的大小写。
///
/// 纯函数：不读平台、不读环境变量——大小写折叠由调用方显式传入。
pub fn normalize_segments(raw: &str, case_insensitive: bool) -> Vec<String> {
  raw.split(|c| c == '/' || c == '\\')
    .map(|s| s.trim())
    .filter(|s| !s.is_empty() && *s != ".")
    .map(|s| {
      if case_insensitive {
        s.to_lowercase()
      } else {
        s.to_string()
      }
    })
    .collect()
}

/// 判定「库根相对 $HOME 的子路径」是否命中敏感目录清单。
///
/// 命中条件（析取式，三支）：
///   (A) 子路径段序列以某个**多段条目**的段序列为前缀；
///   (B) 子路径的**任一段**等于某个**单段条目**；
///   (C) 子路径段序列是某个**多段条目**段序列的**前缀**（祖先方向）。
///
/// 已知取舍（有意保留，不得收紧）：
///   - `$HOME/Documents/Library/notes` **不**命中（`Documents` 不在敏感段序列起始位置）；
///   - `$HOME/Library/MyNotes` **不**命中（`Library` 不是单段条目，`MyNotes` 也不是
///     `Library/Keychains` 的前缀）；
///   - `$HOME/.local/share/<应用名>` **不**命中（应用名不等于 `keyrings`）。
///   被 (C) 额外拦下的只有 `$HOME/Library`、`$HOME/.local`、`$HOME/.local/share`
///   这三个敏感路径的祖先目录。
///
/// `case_insensitive` 显式控制大小写折叠（平台判定在调用点）。
pub fn is_sensitive_home_path_with(raw_rel: &str, case_insensitive: bool) -> bool {
  let segs = normalize_segments(raw_rel, case_insensitive);
  if segs.is_empty() {
    return false;
  }
  // (B) 任一段等于某个单段条目（`.ssh` / `.aws` / ... ）
  for name in SENSITIVE_HOME_DIR_NAMES {
    let pat = normalize_segments(name, case_insensitive);
    if pat.len() != 1 {
      continue;
    }
    if segs.iter().any(|s| *s == pat[0]) {
      return true;
    }
  }
  // (A) / (C) 多段条目：两个方向的前缀关系
  for sub in SENSITIVE_HOME_DIR_SUBPATHS {
    let pat = normalize_segments(sub, case_insensitive);
    if pat.len() < 2 {
      continue;
    }
    // (A) 条目段序列是子路径的前缀（条目在前）
    if segs.len() >= pat.len() && segs[..pat.len()] == pat[..] {
      return true;
    }
    // (C) 子路径段序列是条目段序列的前缀（祖先方向）
    if segs.len() <= pat.len() && pat[..segs.len()] == segs[..] {
      return true;
    }
  }
  false
}

/// 同上，但使用当前平台的大小写语义（见 `CASE_INSENSITIVE_FS`）。
pub fn is_sensitive_home_path(raw_rel: &str) -> bool {
  is_sensitive_home_path_with(raw_rel, CASE_INSENSITIVE_FS)
}

/// 计算 `target` 相对 `base` 的相对路径（`/` 分隔）；`target` 不在 `base` 之下时返回 `None`。
///
/// 组件级比较（不是字符串前缀）：`/lib` 与 `/library` 毫无关系。
/// `case_insensitive` 显式控制路径前缀比较的大小写折叠（平台判定在调用点）。
pub fn relative_path_under(base: &Path, target: &Path, case_insensitive: bool) -> Option<String> {
  let b: Vec<std::path::Component<'_>> = base.components().collect();
  let t: Vec<std::path::Component<'_>> = target.components().collect();
  if t.len() < b.len() {
    return None;
  }
  for (i, bc) in b.iter().enumerate() {
    let bs = bc.as_os_str().to_string_lossy();
    let ts = t[i].as_os_str().to_string_lossy();
    let same = if case_insensitive {
      bs.eq_ignore_ascii_case(&ts)
    } else {
      bs == ts
    };
    if !same {
      return None;
    }
  }
  let rest: Vec<String> = t[b.len()..]
    .iter()
    .map(|c| c.as_os_str().to_string_lossy().to_string())
    .collect();
  Some(rest.join("/"))
}

// ============================================================
// 外部服务 URL 校验
// ============================================================

/// 外部服务（自建 S3 / ImgLa / PicList）的目标校验结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EndpointCheck {
  /// 规范化后的 base（去掉尾部 '/'）。
  pub base: String,
  /// 是否为回环/本机服务（需要显式白名单才允许明文 http）。
  pub loopback: bool,
}

/// 校验自建服务的 base URL：
///   - 只允许 http/https
///   - 非 https 时必须是回环主机，且回环主机需在白名单内
///   - 公网主机强制 https
///
/// `allow_loopback_plaintext` 为 false（严格模式关闭）时保持旧行为：
/// 允许 http，但回环仍需白名单——不，白名单为空时回环也会被拒，
/// 这会让默认配置下的本地 PicList 直接不可用。
/// 因此调用方需要把「是否严格」显式传进来：
///   - 严格模式：非 https 一律拒绝（回环需白名单）
///   - 宽松模式：允许 http（回环需白名单），用于兼容既有用户
pub fn check_service_base(
  raw: &str,
  strict_https: bool,
  loopback_allowlist: &[String],
) -> Result<EndpointCheck, String> {
  let trimmed = raw.trim();
  if trimmed.is_empty() {
    return Err("服务地址为空".into());
  }
  let u = url::Url::parse(trimmed).map_err(|e| format!("服务地址非法: {e}"))?;
  let scheme = u.scheme().to_ascii_lowercase();
  if scheme != "http" && scheme != "https" {
    return Err(format!("仅允许 http/https，收到 {scheme}"));
  }
  let host = u
    .host_str()
    .unwrap_or("")
    .trim_end_matches('.')
    .to_ascii_lowercase();
  if host.is_empty() {
    return Err("服务地址缺少主机名".into());
  }
  let loopback = is_loopback_host(&host);
  if scheme == "http" {
    // 明文 http 必须显式列入白名单（默认关闭）：本机服务与自建私网服务
    // （MinIO / WebDAV）确实需要 http，但不能让任意公网主机走明文。
    if host_in_allowlist(&host, u.port(), loopback_allowlist) {
      // 白名单显式放行
    } else if loopback {
      return Err(format!(
        "明文 http 的本机服务必须在白名单内（{host}）"
      ));
    } else if strict_https {
      return Err(format!("公网服务必须使用 https（{host}）"));
    }
  }
  let base = trimmed.trim_end_matches('/').to_string();
  Ok(EndpointCheck { base, loopback })
}

#[cfg(test)]
mod tests {
  use super::*;

  // ---------- flag 解析 ----------

  #[test]
  fn flag_off_values() {
    for v in ["0", "false", "off", "no", "OFF", "No", " false ", "0 "] {
      assert!(!parse_flag_value(Some(v), true), "应判为关: {v}");
    }
  }

  #[test]
  fn flag_on_values() {
    for v in ["1", "true", "on", "yes", "enabled", "TRUE"] {
      assert!(parse_flag_value(Some(v), false), "应判为开: {v}");
    }
  }

  #[test]
  fn flag_default_when_unset_or_empty() {
    assert!(parse_flag_value(None, true));
    assert!(!parse_flag_value(None, false));
    // 空串视为未设置 → 回落默认值（不能因为误设空串就把安全开关关掉）
    assert!(parse_flag_value(Some("   "), true));
    assert!(!parse_flag_value(Some(""), false));
  }

  #[test]
  fn flag_names_are_stable() {
    // flag 名是对外契约，改名会让既有部署的 env 失效
    assert_eq!(FLAG_STRICT_FS_SCOPE, "FLYMD_STRICT_FS_SCOPE");
    assert_eq!(FLAG_STRICT_HTTP_SCOPE, "FLYMD_STRICT_HTTP_SCOPE");
    assert_eq!(FLAG_STRICT_ASSET_SCOPE, "FLYMD_STRICT_ASSET_SCOPE");
    assert_eq!(FLAG_TRUSTED_DELETE_ROOT, "FLYMD_TRUSTED_DELETE_ROOT");
    assert_eq!(FLAG_STRICT_GIT_HARDENING, "FLYMD_STRICT_GIT_HARDENING");
  }

  // ---------- 组件级包含 ----------

  #[test]
  fn path_within_is_component_based() {
    assert!(path_is_within(Path::new("/lib"), Path::new("/lib/a.md")));
    assert!(path_is_within(Path::new("/lib"), Path::new("/lib")));
    // 前缀相同但不是同一目录 → 不算在内
    assert!(!path_is_within(Path::new("/lib"), Path::new("/library")));
    assert!(!path_is_within(Path::new("/lib"), Path::new("/libx/a.md")));
    assert!(!path_is_within(Path::new("/lib"), Path::new("/")));
  }

  // ---------- 回环 / 白名单 ----------

  #[test]
  fn loopback_detection() {
    assert!(is_loopback_host("127.0.0.1"));
    assert!(is_loopback_host("127.0.0.2"));
    assert!(is_loopback_host("::1"));
    assert!(is_loopback_host("localhost"));
    assert!(!is_loopback_host("10.0.0.1"));
    assert!(!is_loopback_host("example.com"));
  }

  #[test]
  fn allowlist_matching() {
    let allow = vec!["127.0.0.1:36602".to_string()];
    assert!(host_in_allowlist("127.0.0.1", Some(36602), &allow));
    assert!(!host_in_allowlist("127.0.0.1", Some(1234), &allow));
    assert!(!host_in_allowlist("127.0.0.1", None, &allow));
    assert!(!host_in_allowlist("127.0.0.1", Some(36602), &[]));
  }

  // ---------- 服务地址 ----------

  #[test]
  fn service_base_requires_https_for_public_when_strict() {
    let err = check_service_base("http://example.com", true, &[]).unwrap_err();
    assert!(err.contains("https"));
    // 宽松模式保留明文 http（兼容既有用户）
    assert!(check_service_base("http://example.com", false, &[]).is_ok());
  }

  #[test]
  fn service_base_loopback_needs_allowlist() {
    assert!(check_service_base("http://127.0.0.1:36602", true, &[]).is_err());
    let allow = vec!["127.0.0.1:36602".to_string()];
    assert!(check_service_base("http://127.0.0.1:36602", true, &allow).is_ok());
    // 回环即使在宽松模式也要白名单（否则白名单形同虚设）
    assert!(check_service_base("http://127.0.0.1:36602", false, &[]).is_err());
  }

  #[test]
  fn service_base_private_host_allowlist_works_in_strict_mode() {
    // 自建 MinIO（私网 http）：严格模式下需显式列入白名单
    assert!(check_service_base("http://192.168.1.10:9000", true, &[]).is_err());
    let allow = vec!["192.168.1.10:9000".to_string()];
    assert!(check_service_base("http://192.168.1.10:9000", true, &allow).is_ok());
  }

  #[test]
  fn service_base_rejects_bad_scheme() {
    assert!(check_service_base("ftp://example.com", true, &[]).is_err());
    assert!(check_service_base("file:///etc/passwd", true, &[]).is_err());
    assert!(check_service_base("", true, &[]).is_err());
  }

  #[test]
  fn service_base_strips_trailing_slash() {
    let r = check_service_base("https://example.com/", true, &[]).unwrap();
    assert_eq!(r.base, "https://example.com");
  }

  // ---------- 敏感凭据目录（$HOME 之下） ----------

  #[test]
  fn sensitive_single_segment_names_are_rejected() {
    // 单段条目：`.ssh` / `.aws` / `.config` 等凭据目录
    for name in [
      ".ssh",
      ".aws",
      ".gnupg",
      ".config",
      ".kube",
      ".docker",
      ".gnome",
      ".password-store",
      ".mozilla",
    ] {
      assert!(
        is_sensitive_home_path(name),
        "敏感目录应被拒: {name}"
      );
    }
  }

  #[test]
  fn sensitive_multi_segment_subpath_is_rejected() {
    // 多段条目 `.local/share/keyrings` 及其子路径
    assert!(is_sensitive_home_path(".local/share/keyrings"));
    assert!(is_sensitive_home_path(".local/share/keyrings/login.keyring"));
  }

  #[test]
  fn sensitive_macos_keychain_is_rejected() {
    // 多段条目 `Library/Keychains` 及其子路径
    assert!(is_sensitive_home_path("Library/Keychains"));
    assert!(is_sensitive_home_path("Library/Keychains/login.keychain"));
  }

  #[test]
  fn ancestors_of_sensitive_paths_are_rejected() {
    // 命中侧钉死分支 (C)：敏感路径的**祖先**目录同样不能当库根。
    // 这三条分别对应两个多段条目的祖先方向；
    // 若 (A)/(C) 的两个方向写反，这三条会立刻转红。
    assert!(is_sensitive_home_path("Library"), "$HOME/Library 应被拒");
    assert!(is_sensitive_home_path(".local"), "$HOME/.local 应被拒");
    assert!(is_sensitive_home_path(".local/share"), "$HOME/.local/share 应被拒");
  }

  #[test]
  fn user_directory_named_library_is_not_rejected() {
    // 防「把 Library/Keychains 拆成两个单段名」的误实现：
    // 以 library 为核心概念的笔记应用，`$HOME/Documents/Library/notes` 是合理库根。
    assert!(!is_sensitive_home_path("Documents/Library/notes"));
    // 同理，`Library` 单独出现只是普通目录名（除非它正好是多段条目的祖先）。
    assert!(!is_sensitive_home_path("Library/MyNotes"));
  }

  #[test]
  fn macos_app_data_root_is_not_rejected() {
    // `$HOME/.local/share/<应用名>` 是常见应用数据根，不应被拒
    assert!(!is_sensitive_home_path(".local/share/com.example.app"));
    assert!(!is_sensitive_home_path(".local/share/flymd"));
  }

  #[test]
  fn case_folded_variants_are_rejected() {
    // 折叠语义的纯函数直调（平台无关，Linux 上可执行）：
    // 折叠被省略或方向写反 → 本测试立刻转红。
    assert_eq!(
      normalize_segments(".SSH", true),
      vec![".ssh".to_string()],
      "折叠后应与 .ssh 等价"
    );
    assert!(is_sensitive_home_path_with(".SSH", true), ".SSH 折叠后应命中 .ssh");
    assert!(
      is_sensitive_home_path_with(".CONFIG", true),
      "$HOME/.CONFIG 折叠后应被拒"
    );
    assert!(
      is_sensitive_home_path_with("library/keychains", true),
      "library/keychains 折叠后应命中 Library/Keychains"
    );
  }

  #[test]
  fn literal_case_variants_are_not_matched() {
    // 字面语义：大小写不同即不是同一个目录，不应误判为敏感
    assert_eq!(normalize_segments(".SSH", false), vec![".SSH".to_string()]);
    assert_ne!(
      normalize_segments(".SSH", false),
      normalize_segments(".ssh", false),
      "字面语义下 .SSH 不等于 .ssh"
    );
    assert!(!is_sensitive_home_path_with(".SSH", false));
    assert!(!is_sensitive_home_path_with("library/keychains", false));
  }

  #[test]
  fn case_insensitive_constant_matches_platform() {
    // 平台常量只在调用点出现；这里钉死它在当前平台的取值。
    assert_eq!(
      CASE_INSENSITIVE_FS,
      cfg!(windows) || cfg!(target_os = "macos"),
      "折叠常量应与平台一致"
    );
    #[cfg(all(not(windows), not(target_os = "macos")))]
    assert!(!CASE_INSENSITIVE_FS, "Linux 上不应折叠大小写");
  }

  #[test]
  fn relative_path_under_is_component_based() {
    let base = Path::new("/home/u");
    assert_eq!(
      relative_path_under(base, Path::new("/home/u/.ssh"), false).as_deref(),
      Some(".ssh")
    );
    // 前缀相同但不是同一目录 → 不算在其下
    assert!(relative_path_under(base, Path::new("/home/user2"), false).is_none());
    assert!(relative_path_under(base, Path::new("/etc"), false).is_none());
    // home 本身 → 空相对路径
    assert_eq!(
      relative_path_under(base, Path::new("/home/u"), false).as_deref(),
      Some("")
    );
  }
}
