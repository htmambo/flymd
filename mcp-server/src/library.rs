//! 库根定位、文件索引与路径安全。
//!
//! 安全约束：**所有文件访问必须被限制在库根之内**。MCP 客户端会把用户输入
//! 原样传进来，`..` 穿越、绝对路径、指向库外的符号链接都必须被拒绝。

use std::path::{Component, Path, PathBuf};
use std::time::SystemTime;

use flymd_mcp::config::McpConfig;

/// 单个笔记的索引条目。
#[derive(Debug, Clone)]
pub struct NoteFile {
    /// 相对库根的路径（统一用 `/` 分隔）
    pub rel: String,
    pub abs: PathBuf,
    pub size: u64,
    pub modified: Option<SystemTime>,
}

/// 单个笔记的读取上限，避免误读超大文件把客户端上下文打爆。
///
/// 批量扫描（`search` / `list_tasks` / `get_backlinks`）与单篇读取
/// （`read_note`）**共用**这一个上限——否则一个几 GB 的 `.md`
/// 就能把扫描路径变成 OOM 或长时间卡死。
pub const MAX_NOTE_BYTES: u64 = 4 * 1024 * 1024;

/// 遍历时跳过的文件名。
const SKIP_FILES: &[&str] = &[".DS_Store"];

/// 批量扫描时被跳过的文件——跳过的原因要**可见**，不能静默丢弃。
#[derive(Debug, Clone)]
pub struct SkippedNote {
    /// 相对库根的路径
    pub path: String,
    /// 跳过原因（中文说明）
    pub reason: String,
}

/// 扫描（`search` / `list_tasks` / `get_backlinks`）用的受限读取。
///
/// 与 [`Library::read_note`] 用同一套体积上限：超限或读失败时返回 `Err`，
/// 由调用方记录成「跳过」并展示给用户。先 `stat` 再读——
/// 绝不把超大文件整个读进内存。
pub fn read_note_for_scan(note: &NoteFile) -> Result<String, String> {
    let meta = std::fs::metadata(&note.abs).map_err(|e| format!("无法读取 {}: {e}", note.rel))?;
    if meta.len() > MAX_NOTE_BYTES {
        return Err(format!("超过 {} MB 体积上限", MAX_NOTE_BYTES / 1024 / 1024));
    }
    std::fs::read_to_string(&note.abs).map_err(|e| format!("无法读取 {}: {e}", note.rel))
}

/// 笔记扩展名。
const NOTE_EXTS: &[&str] = &["md", "markdown"];

/// 一个已解析的笔记库。
#[derive(Debug, Clone)]
pub struct Library {
    /// 已 canonicalize 的库根
    root: PathBuf,
    /// 目录排除配置
    config: McpConfig,
}

impl Library {
    /// 按优先级定位库根：`--library` > `FLYMD_LIBRARY` > 应用设置文件 > 当前目录。
    ///
    /// 定位完成后按 `内置默认 → 用户级配置 → 库级配置 → 环境变量 → 命令行`
    /// 的顺序**合并**目录排除规则。
    pub fn resolve(explicit: Option<&str>, cli_excludes: &[String]) -> Result<Self, String> {
        let root = Self::resolve_root(explicit)?;
        let config = flymd_mcp::config::resolve(Some(&root), cli_excludes);
        Ok(Self { root, config })
    }

    /// 按优先级定位库根。
    fn resolve_root(explicit: Option<&str>) -> Result<PathBuf, String> {
        if let Some(p) = explicit {
            return Self::from_path(Path::new(p)).map(|l| l.root);
        }
        if let Ok(p) = std::env::var("FLYMD_LIBRARY") {
            if !p.trim().is_empty() {
                return Self::from_path(Path::new(p.trim())).map(|l| l.root);
            }
        }
        if let Some(p) = library_root_from_settings() {
            return Self::from_path(&p).map(|l| l.root);
        }
        let cwd = std::env::current_dir().map_err(|e| format!("无法获取当前目录: {e}"))?;
        if has_note(&cwd) {
            return Self::from_path(&cwd).map(|l| l.root);
        }
        Err(
            "未能定位笔记库。请用 --library <路径> 指定，或设置环境变量 FLYMD_LIBRARY。\n\
             提示：在 flymd 应用内打开库后，库根路径可在「库设置」中看到。"
                .into(),
        )
    }

    pub(crate) fn from_path(p: &Path) -> Result<Self, String> {
        let canon = p
            .canonicalize()
            .map_err(|e| format!("无法访问库路径 {}: {e}", p.display()))?;
        if !canon.is_dir() {
            return Err(format!("库路径不是目录: {}", canon.display()));
        }
        Ok(Self {
            root: canon,
            config: McpConfig::with_defaults(),
        })
    }

    /// 构造一个带指定排除配置的库（供测试与显式传参使用）。
    #[allow(dead_code)]
    pub fn with_config(p: &Path, config: McpConfig) -> Result<Self, String> {
        let mut lib = Self::from_path(p)?;
        lib.config = config;
        Ok(lib)
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn config(&self) -> &McpConfig {
        &self.config
    }

    /// 本库的写入护栏快照存储。
    pub fn guard_store(&self) -> flymd_mcp::guard::GuardStore {
        flymd_mcp::guard::GuardStore::new(&self.root)
    }

    /// 把客户端传入的相对路径解析为库内的绝对路径，并做越界防护。
    pub fn resolve_relative(&self, rel: &str) -> Result<PathBuf, String> {
        let rel = rel.trim();
        if rel.is_empty() {
            return Err("路径不能为空".into());
        }
        let p = Path::new(rel);
        if p.is_absolute() {
            return Err(format!("路径必须是相对于库根的相对路径，收到绝对路径: {rel}"));
        }
        for c in p.components() {
            match c {
                Component::ParentDir => {
                    return Err(format!("路径不允许包含 `..`：{rel}"));
                }
                Component::RootDir | Component::Prefix(_) => {
                    return Err(format!("非法路径: {rel}"));
                }
                _ => {}
            }
        }
        let joined = self.root.join(p);
        // canonicalize 失败（符号链接环、权限不足、目标不存在）→ 一律拒绝，
        // 不 panic、不放行。
        let canon = joined
            .canonicalize()
            .map_err(|e| format!("路径无法解析：{rel}（{e}）"))?;
        if !canon.starts_with(&self.root) {
            return Err(format!("路径越出库根范围: {rel}"));
        }
        // 排除判定必须基于**规范化后**相对库根的路径：
        // 只看客户端给的原始路径，会被库内符号链接绕过
        // （`notes/link -> ../.git` 时，原始路径命中不了任何排除规则）。
        let canon_rel = canonical_rel(&self.root, &canon);
        if self.config.is_excluded_canonical_rel(&canon_rel) {
            return Err(format!(
                "路径位于被排除的目录中，不对 MCP 客户端开放: {rel}\n\
                 规范化路径: {canon_rel}\n\
                 提示：在 <库根>/.flymd/ai-scope.json 的 excludeDirs 里移除对应目录，或用 --exclude 覆盖。"
            ));
        }
        Ok(canon)
    }

    /// 把客户端传入的相对路径解析为**可写入**的库内绝对路径。
    ///
    /// 与 `resolve_relative` 的区别：目标文件可能还不存在（新建笔记），
    /// 因此不能对整条路径做 canonicalize——改为校验「最近的已存在祖先目录」。
    ///
    /// 防护项与只读通道一致，并额外加一条：
    /// - 越界防护（绝对路径、`..`、指向库外的符号链接）
    /// - **被排除目录一律拒绝写入**——排除目录是用户划定的边界
    /// - 目标本身是符号链接时拒绝写入（写穿链接会写到别处）
    pub fn resolve_write_path(&self, rel: &str) -> Result<PathBuf, String> {
        let rel = rel.trim();
        if rel.is_empty() {
            return Err("路径不能为空".into());
        }
        let p = Path::new(rel);
        if p.is_absolute() {
            return Err(format!("路径必须是相对于库根的相对路径，收到绝对路径: {rel}"));
        }
        for c in p.components() {
            match c {
                Component::ParentDir => {
                    return Err(format!("路径不允许包含 `..`：{rel}"));
                }
                Component::RootDir | Component::Prefix(_) => {
                    return Err(format!("非法路径: {rel}"));
                }
                _ => {}
            }
        }
        let joined = self.root.join(p);
        // 目标是符号链接 → 拒绝写入（写穿链接会写到别处）。
        // 用 symlink_metadata 而非 exists()：**悬空**符号链接（目标不存在）
        // 的 exists() 是 false，但写穿它同样会落到链接目标上——那是库外。
        if let Ok(md) = std::fs::symlink_metadata(&joined) {
            if md.file_type().is_symlink() {
                return Err(format!("目标是符号链接，拒绝写入: {rel}"));
            }
        }
        // 目标不存在时：`joined` 解析不了，改用「最近的已存在祖先」推算
        // **写入的真实落点**——祖先里的符号链接在这一步被解析，
        // 于是 `notes/link/pwned.txt`（link -> ../.git）的落点是 `.git/pwned.txt`，
        // 会被排除判定拦下。
        let canon_rel = if joined.exists() {
            let canon = joined
                .canonicalize()
                .map_err(|e| format!("路径无法解析：{rel}（{e}）"))?;
            if !canon.starts_with(&self.root) {
                return Err(format!("路径越出库根范围: {rel}"));
            }
            canonical_rel(&self.root, &canon)
        } else {
            // 目标还不存在：校验最近的已存在祖先目录，确保不会写到库外。
            let mut base = joined
                .parent()
                .map(|x| x.to_path_buf())
                .unwrap_or_else(|| self.root.clone());
            while !base.exists() {
                match base.parent() {
                    Some(parent) if parent != base => base = parent.to_path_buf(),
                    _ => break,
                }
            }
            let canon_base = base
                .canonicalize()
                .map_err(|e| format!("路径无法解析：{rel}（{e}）"))?;
            if !canon_base.starts_with(&self.root) {
                return Err(format!("路径越出库根范围: {rel}"));
            }
            // 尚未创建的尾部路径段：出现符号链接（悬空链接）就拒绝——
            // 写穿它会落到链接目标上，而那可能已经在库外。
            let tail = joined.strip_prefix(&base).unwrap_or(Path::new(""));
            let mut cur = base.clone();
            for comp in tail.components() {
                cur.push(comp);
                if let Ok(md) = std::fs::symlink_metadata(&cur) {
                    if md.file_type().is_symlink() {
                        return Err(format!("路径包含符号链接，拒绝写入: {rel}"));
                    }
                }
            }
            // 祖先之后、尚未创建的路径段原样接到规范化祖先后面 → 写入的真实落点
            let rest = tail.to_string_lossy().replace('\\', "/");
            let base_rel = canonical_rel(&self.root, &canon_base);
            if base_rel.is_empty() {
                rest
            } else if rest.is_empty() {
                base_rel
            } else {
                format!("{base_rel}/{rest}")
            }
        };
        // 排除目录是用户明确划出的边界，AI 不该往里写。
        if self.config.is_excluded_canonical_rel(&canon_rel) {
            return Err(format!(
                "路径位于被排除的目录中，MCP 客户端不可写入: {rel}\n\
                 规范化路径: {canon_rel}\n\
                 提示：在 <库根>/.flymd/ai-scope.json 的 excludeDirs 里移除对应目录，或用 --exclude 覆盖。"
            ));
        }
        Ok(joined)
    }

    /// 递归索引库内所有笔记。
    ///
    /// 遍历时按相对路径判断目录排除，被排除的目录整棵跳过。
    pub fn notes(&self) -> Vec<NoteFile> {
        let mut out = Vec::new();
        // 队列元素：(绝对路径, 相对库根的路径)
        let mut dirs: Vec<(PathBuf, String)> = vec![(self.root.clone(), String::new())];
        while let Some((dir, dir_rel)) = dirs.pop() {
            let entries = match std::fs::read_dir(&dir) {
                Ok(e) => e,
                Err(_) => continue,
            };
            for entry in entries.flatten() {
                let path = entry.path();
                let name = entry.file_name().to_string_lossy().to_string();
                let ft = match entry.file_type() {
                    Ok(t) => t,
                    Err(_) => continue,
                };
                if ft.is_dir() {
                    // 不跟随符号链接目录，避免环路
                    if ft.is_symlink() {
                        continue;
                    }
                    let child_rel = if dir_rel.is_empty() {
                        name.clone()
                    } else {
                        format!("{dir_rel}/{name}")
                    };
                    if self.config.is_excluded_dir(&child_rel) {
                        continue;
                    }
                    dirs.push((path, child_rel));
                    continue;
                }
                if !ft.is_file() {
                    continue;
                }
                if SKIP_FILES.contains(&name.as_str()) {
                    continue;
                }
                let ext = path
                    .extension()
                    .map(|e| e.to_string_lossy().to_lowercase())
                    .unwrap_or_default();
                if !NOTE_EXTS.contains(&ext.as_str()) {
                    continue;
                }
                let meta = match entry.metadata() {
                    Ok(m) => m,
                    Err(_) => continue,
                };
                let rel = match path.strip_prefix(&self.root) {
                    Ok(r) => r.to_string_lossy().replace('\\', "/"),
                    Err(_) => continue,
                };
                out.push(NoteFile {
                    rel,
                    abs: path,
                    size: meta.len(),
                    modified: meta.modified().ok(),
                });
            }
        }
        out.sort_by(|a, b| a.rel.cmp(&b.rel));
        out
    }

    /// 列出库内**实际被排除**的目录（相对库根的路径）。
    ///
    /// 用于启动日志与 `--print-config`：让「哪些目录没进 AI 视野」是可自查的，
    /// 而不是黑箱。
    pub fn excluded_dirs(&self) -> Vec<String> {
        let mut out = Vec::new();
        let mut dirs: Vec<(PathBuf, String)> = vec![(self.root.clone(), String::new())];
        while let Some((dir, dir_rel)) = dirs.pop() {
            let entries = match std::fs::read_dir(&dir) {
                Ok(e) => e,
                Err(_) => continue,
            };
            for entry in entries.flatten() {
                let path = entry.path();
                let name = entry.file_name().to_string_lossy().to_string();
                let ft = match entry.file_type() {
                    Ok(t) => t,
                    Err(_) => continue,
                };
                if !ft.is_dir() || ft.is_symlink() {
                    continue;
                }
                let child_rel = if dir_rel.is_empty() {
                    name.clone()
                } else {
                    format!("{dir_rel}/{name}")
                };
                if self.config.is_excluded_dir(&child_rel) {
                    out.push(child_rel);
                    continue;
                }
                dirs.push((path, child_rel));
            }
        }
        out.sort();
        out
    }

    /// 读取单个笔记内容（带体积上限）。
    pub fn read_note(&self, rel: &str) -> Result<String, String> {
        let abs = self.resolve_relative(rel)?;
        let meta = std::fs::metadata(&abs).map_err(|e| format!("无法读取 {rel}: {e}"))?;
        if meta.len() > MAX_NOTE_BYTES {
            return Err(format!(
                "{rel} 过大（{:.1} MB），超过 {} MB 上限",
                meta.len() as f64 / 1048576.0,
                MAX_NOTE_BYTES / 1048576
            ));
        }
        std::fs::read_to_string(&abs).map_err(|e| format!("无法读取 {rel}: {e}"))
    }

    /// 库内所有笔记中，出现过 `[[目标]]` 的来源列表。
    ///
    /// 按目标名匹配，忽略大小写与扩展名差异（`笔记` 匹配 `笔记.md`）。
    ///
    /// 返回值里同时给出**被跳过的文件**（超限 / 读失败）——
    /// 跳过的原因必须可见，不能静默丢弃，否则调用方会以为
    /// 「库里根本没有这条链接」。
    pub fn backlinks(&self, target: &str) -> BacklinkResult {
        let want = normalize_link_key(target);
        let mut out = BacklinkResult::default();
        for note in self.notes() {
            let content = match read_note_for_scan(&note) {
                Ok(c) => c,
                Err(reason) => {
                    out.skipped.push(SkippedNote {
                        path: note.rel.clone(),
                        reason,
                    });
                    continue;
                }
            };
            // 行文本只取一次：先建一份行数组，再按下标取——
            // 避免「每个链接都从文件头重新迭代一遍行」造成的
            // O(链接数 × 行数) 二次复杂度。
            let lines: Vec<&str> = content.lines().collect();
            for link in crate::parse::extract_wikilinks(&content) {
                if normalize_link_key(&link.target) != want {
                    continue;
                }
                let text = lines
                    .get(link.line.saturating_sub(1))
                    .copied()
                    .unwrap_or("")
                    .trim()
                    .to_string();
                out.links.push((note.rel.clone(), link.line, text));
            }
        }
        out
    }
}

/// 反链扫描结果：命中的来源 + 被跳过的文件。
#[derive(Debug, Clone, Default)]
pub struct BacklinkResult {
    /// `(来源相对路径, 行号, 该行文本)`
    pub links: Vec<(String, usize, String)>,
    /// 因体积超限 / 读取失败而跳过的文件
    pub skipped: Vec<SkippedNote>,
}

/// 双链目标归一化：去扩展名、去首尾空白、转小写。
fn normalize_link_key(s: &str) -> String {
    let s = s.trim();
    let stem = match s.rsplit_once('.') {
        Some((base, ext)) if NOTE_EXTS.contains(&ext.to_lowercase().as_str()) => base,
        _ => s,
    };
    stem.trim().to_lowercase()
}

/// 规范化后的绝对路径 → 相对库根的路径（分隔符统一为 `/`）。
///
/// 排除判定用的就是这个**规范化相对路径**：符号链接被解析后的真实位置，
/// 而不是客户端给的原始路径。
fn canonical_rel(root: &Path, canon: &Path) -> String {
    canon
        .strip_prefix(root)
        .map(|r| r.to_string_lossy().replace('\\', "/"))
        .unwrap_or_default()
}

/// 从应用设置文件里读库根。
fn library_root_from_settings() -> Option<PathBuf> {
    for path in settings_candidates() {
        let raw = match std::fs::read_to_string(&path) {
            Ok(r) => r,
            Err(_) => continue,
        };
        let v: serde_json::Value = match serde_json::from_str(&raw) {
            Ok(v) => v,
            Err(_) => continue,
        };
        if let Some(root) = pick_library_root(&v) {
            return Some(PathBuf::from(root));
        }
    }
    None
}

/// 从 store 内容里挑出库根：优先 `activeLibraryId` 对应项，其次 `libraryRoot`。
fn pick_library_root(v: &serde_json::Value) -> Option<String> {
    let active = v.get("activeLibraryId").and_then(|x| x.as_str());
    if let (Some(active), Some(list)) = (
        active,
        v.get("libraries").and_then(|x| x.as_array()),
    ) {
        for lib in list {
            if lib.get("id").and_then(|x| x.as_str()) == Some(active) {
                if let Some(root) = lib.get("root").and_then(|x| x.as_str()) {
                    if !root.is_empty() {
                        return Some(root.to_string());
                    }
                }
            }
        }
    }
    v.get("libraryRoot")
        .and_then(|x| x.as_str())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
}

/// 应用设置文件的候选路径（按平台）。
fn settings_candidates() -> Vec<PathBuf> {
    let mut out = Vec::new();
    let home = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE"));
    if let Some(home) = home {
        let home = PathBuf::from(home);
        // macOS
        out.push(home.join("Library/Application Support/com.flymd/flymd-settings.json"));
        // Linux
        if let Some(xdg) = std::env::var_os("XDG_CONFIG_HOME") {
            out.push(PathBuf::from(xdg).join("com.flymd/flymd-settings.json"));
        }
        out.push(home.join(".config/com.flymd/flymd-settings.json"));
        // Windows
        if let Some(appdata) = std::env::var_os("APPDATA") {
            out.push(PathBuf::from(appdata).join("com.flymd/flymd-settings.json"));
        }
    }
    // 便携模式：配置写在可执行文件同级目录
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            out.push(dir.join("flymd-settings.json"));
        }
    }
    // 当前目录
    out.push(PathBuf::from("flymd-settings.json"));
    out
}

/// 目录是否包含笔记文件（用于 cwd 兜底）。
fn has_note(dir: &Path) -> bool {
    let entries = match std::fs::read_dir(dir) {
        Ok(e) => e,
        Err(_) => return false,
    };
    entries.flatten().any(|e| {
        let path = e.path();
        if !path.is_file() {
            return false;
        }
        path.extension()
            .map(|x| x.to_string_lossy().to_lowercase())
            .map(|x| NOTE_EXTS.contains(&x.as_str()))
            .unwrap_or(false)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmpdir(tag: &str) -> PathBuf {
        let p = std::env::temp_dir().join(format!("flymd-mcp-test-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&p);
        std::fs::create_dir_all(&p).unwrap();
        p
    }

    /// 正常路径仍然可读可写——修复不能变成「一律拒绝」的过度拦截。
    #[test]
    fn 正常路径仍可读写() {
        let root = tmpdir("normal-path");
        std::fs::create_dir_all(root.join("notes")).unwrap();
        std::fs::write(root.join("notes/a.md"), "# A").unwrap();

        let lib = Library::from_path(&root).unwrap();
        assert!(
            lib.resolve_relative("notes/a.md").is_ok(),
            "普通笔记必须仍可读"
        );
        assert!(
            lib.resolve_write_path("notes/b.md").is_ok(),
            "普通笔记必须仍可写"
        );
        assert!(lib.read_note("notes/a.md").is_ok());
    }

    /// 折叠语义：大小写变体被折叠后**命中**排除规则。
    ///
    /// 平台无关、可在本机直接执行：`case_insensitive` 是显式参数，
    /// 不依赖运行平台的编译期常量（否则 Linux 上折叠分支永远不会被执行）。
    #[test]
    fn 折叠语义下大小写变体被拒() {
        // `.SSH` 折叠成 `.ssh`；`Library/Keychains` 折叠成 `library/keychains`
        assert_eq!(
            flymd_mcp::config::normalize_segments(".SSH", true),
            vec![".ssh".to_string()]
        );
        assert_eq!(
            flymd_mcp::config::normalize_segments("Library/Keychains", true),
            vec!["library".to_string(), "keychains".to_string()]
        );

        // 折叠语义下 `.GIT/...` 与 `.git/...` 等价 → 同样被排除
        let cfg = McpConfig::with_defaults();
        assert!(cfg.is_excluded_canonical_rel_with(".git/config", true));
        assert!(cfg.is_excluded_canonical_rel_with(".GIT/config", true));
    }

    /// 字面语义：大小写变体**不**被误判成排除规则命中。
    ///
    /// 这一条必须走**真实校验入口**（路径级），而不是直接调纯函数——
    /// 否则调用点把 `case_insensitive` 参数传反了也没人发现。
    #[test]
    fn 字面语义下大小写变体不被误判() {
        let cfg = McpConfig::with_defaults();

        // Linux 上 `.GIT` 与 `.git` 是两个不同的目录 → 字面语义下不该命中 `.git` 规则
        assert!(
            !cfg.is_excluded_canonical_rel_with(".GIT/config", false),
            "字面语义下 `.GIT` 不等于 `.git`，不应被误判为排除"
        );
        // 真正的 `.git` 仍然命中
        assert!(cfg.is_excluded_canonical_rel_with(".git/config", false));
        // 真正命中的目录名规则照常命中
        assert!(cfg.is_excluded_canonical_rel_with("media/a.md", false));

        // 平台默认入口按**当前平台**的语义走。
        // Linux 上 `.GIT` 不被排除；Windows/macOS 上文件系统本身大小写不敏感，
        // `.GIT` 就是 `.git`，必须被排除。
        if flymd_mcp::config::CASE_INSENSITIVE_FS {
            assert!(cfg.is_excluded_canonical_rel(".GIT/config"));
        } else {
            assert!(!cfg.is_excluded_canonical_rel(".GIT/config"));
            assert!(cfg.is_excluded_canonical_rel(".git/config"));
        }

        // 路径级：经**真实校验入口**（resolve_relative）走一遍同样的语义。
        let root = tmpdir("case-literal");
        std::fs::create_dir_all(root.join(".git")).unwrap();
        std::fs::write(root.join(".git/secret.md"), "s").unwrap();
        std::fs::create_dir_all(root.join(".GIT")).unwrap();
        std::fs::write(root.join(".GIT/secret.md"), "s").unwrap();
        let lib = Library::from_path(&root).unwrap();
        assert!(
            lib.resolve_relative(".git/secret.md").is_err(),
            "真正的 `.git` 必须被拒绝"
        );
        if flymd_mcp::config::CASE_INSENSITIVE_FS {
            assert!(lib.resolve_relative(".GIT/secret.md").is_err());
        } else {
            assert!(
                lib.resolve_relative(".GIT/secret.md").is_ok(),
                "Linux 上 `.GIT` 与 `.git` 是不同目录，字面语义下不该被误判为排除"
            );
        }
    }

    /// 平台判定常量在当前平台返回预期值。
    ///
    /// ⚠️ 这条钉死的是**平台判定的方向**：写成永真表达式
    /// （如 `cfg!(unix) || ...`）会让所有平台都开启折叠；
    /// 写成 `cfg!(target_os = "darwin")`（macOS 的 `target_os` 是 `macos`）
    /// 会让折叠永远不生效。
    #[test]
    fn 平台判定在当前平台符合预期() {
        let ci = flymd_mcp::config::CASE_INSENSITIVE_FS;
        if cfg!(target_os = "linux") {
            assert!(!ci, "Linux 文件系统大小写敏感，不应开启折叠");
        } else if cfg!(windows) || cfg!(target_os = "macos") {
            assert!(ci, "Windows/macOS 文件系统大小写不敏感，应开启折叠");
        } else {
            panic!("未知平台的大小写语义未定义");
        }
    }

    #[test]
    fn 索引收集笔记并跳过忽略目录() {
        let root = tmpdir("index");
        std::fs::write(root.join("a.md"), "# A").unwrap();
        std::fs::write(root.join("b.markdown"), "# B").unwrap();
        std::fs::write(root.join("c.txt"), "not a note").unwrap();
        std::fs::create_dir_all(root.join(".git")).unwrap();
        std::fs::write(root.join(".git/hidden.md"), "# hidden").unwrap();

        let lib = Library::from_path(&root).unwrap();
        let notes = lib.notes();
        let names: Vec<&str> = notes.iter().map(|n| n.rel.as_str()).collect();
        assert_eq!(names, vec!["a.md", "b.markdown"]);
    }

    #[test]
    fn 拒绝越界路径() {
        let root = tmpdir("escape");
        std::fs::write(root.join("ok.md"), "ok").unwrap();
        let lib = Library::from_path(&root).unwrap();

        assert!(lib.resolve_relative("../secret.md").is_err());
        assert!(lib.resolve_relative("/etc/passwd").is_err());
        assert!(lib.resolve_relative("").is_err());
        assert!(lib.resolve_relative("ok.md").is_ok());
    }

    #[test]
    fn 拒绝指向库外的符号链接() {
        let root = tmpdir("symlink");
        let outside = tmpdir("outside");
        std::fs::write(outside.join("secret.md"), "secret").unwrap();
        std::fs::write(root.join("ok.md"), "ok").unwrap();

        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(outside.join("secret.md"), root.join("link.md")).unwrap();
            let lib = Library::from_path(&root).unwrap();
            assert!(
                lib.resolve_relative("link.md").is_err(),
                "指向库外的符号链接必须被拒绝"
            );
        }
    }

    /// 排除目录**经库内符号链接**不得可读。
    ///
    /// `notes/link -> ../.git`：请求路径 `notes/link/config` 表面上不匹配任何
    /// 排除规则，但它规范化后的真实目标是 `<库根>/.git/config`——
    /// 判定必须基于**规范化后**的路径，否则排除边界形同虚设。
    #[test]
    #[cfg(unix)]
    fn 排除目录经符号链接不可读() {
        let root = tmpdir("symlink-excl-read");
        std::fs::create_dir_all(root.join(".git")).unwrap();
        std::fs::write(root.join(".git/config"), "[core]\n").unwrap();
        std::fs::create_dir_all(root.join("notes")).unwrap();
        std::os::unix::fs::symlink(root.join(".git"), root.join("notes/link")).unwrap();

        let lib = Library::from_path(&root).unwrap();
        let err = lib
            .resolve_relative("notes/link/config")
            .expect_err("经符号链接读排除目录必须被拒绝");
        assert!(err.contains("被排除"), "错误信息应说明被排除，实际: {err}");
        assert!(
            lib.read_note("notes/link/config").is_err(),
            "read_note 也必须拒绝经符号链接的排除目录"
        );
    }

    /// 排除目录**经库内符号链接**不得可写。
    ///
    /// 否则 AI 能往 `<库根>/.git/` 里落盘（写入侧比读取侧更严重）。
    #[test]
    #[cfg(unix)]
    fn 排除目录经符号链接不可写() {
        let root = tmpdir("symlink-excl-write");
        std::fs::create_dir_all(root.join(".git")).unwrap();
        std::fs::create_dir_all(root.join("notes")).unwrap();
        std::os::unix::fs::symlink(root.join(".git"), root.join("notes/link")).unwrap();

        let lib = Library::from_path(&root).unwrap();
        let err = lib
            .resolve_write_path("notes/link/pwned.txt")
            .expect_err("经符号链接写排除目录必须被拒绝");
        assert!(err.contains("被排除"), "错误信息应说明被排除，实际: {err}");
        assert!(
            !root.join(".git/pwned.txt").exists(),
            "不得在排除目录里落盘"
        );
    }

    #[test]
    fn 读取超限文件被拦截() {
        let root = tmpdir("big");
        let big = vec![b'x'; (MAX_NOTE_BYTES + 1) as usize];
        std::fs::write(root.join("big.md"), &big).unwrap();
        let lib = Library::from_path(&root).unwrap();
        assert!(lib.read_note("big.md").is_err());
    }

    #[test]
    fn 反链按归一化目标匹配() {
        let root = tmpdir("backlink");
        std::fs::write(root.join("source.md"), "见 [[目标笔记]] 与 [[另一篇#小节]]\n").unwrap();
        std::fs::write(root.join("target.md"), "# 目标笔记\n").unwrap();
        let lib = Library::from_path(&root).unwrap();

        let bl = lib.backlinks("目标笔记");
        assert_eq!(bl.links.len(), 1);
        assert_eq!(bl.links[0].0, "source.md");
        assert!(bl.skipped.is_empty());

        // 目标写作带扩展名也应命中
        assert_eq!(lib.backlinks("目标笔记.md").links.len(), 1);
    }

    /// 反链结果与「改前」一致：同一 fixture 下逐条比对
    /// (来源路径, 行号, 行文本)。
    ///
    /// 改前的实现是 `content.lines().nth(link.line - 1)`——对每个链接
    /// 都从文件头重新迭代一遍行。改成「先建行数组再按下标取」后，
    /// 结果必须逐字节相同。
    #[test]
    fn 反链结果与逐行取行完全一致() {
        let root = tmpdir("backlink-fixture");
        // 多链接、同一行多个链接、代码块内的假链接、空行、缩进行
        let source = concat!(
            "# 标题\n",
            "\n",
            "第一处 [[目标A]]\n",
            "第二处 [[目标A]] 与同行 [[目标A]]\n",
            "```\n",
            "代码块里的 [[目标A]] 不算数\n",
            "```\n",
            "  缩进行 [[目标A]]\n",
            "带小节 [[目标A#小节]]\n",
            "带别名 [[目标A|显示名]]\n",
        );
        std::fs::write(root.join("source.md"), source).unwrap();
        std::fs::write(root.join("other.md"), "无关内容\n").unwrap();
        let lib = Library::from_path(&root).unwrap();

        // 参考实现：改前的算法（逐链接从头迭代行）
        let content = std::fs::read_to_string(root.join("source.md")).unwrap();
        let want_key = normalize_link_key("目标A");
        let mut expected: Vec<(String, usize, String)> = Vec::new();
        for link in crate::parse::extract_wikilinks(&content) {
            if normalize_link_key(&link.target) == want_key {
                let text = content
                    .lines()
                    .nth(link.line.saturating_sub(1))
                    .unwrap_or("")
                    .trim()
                    .to_string();
                expected.push(("source.md".to_string(), link.line, text));
            }
        }
        assert!(expected.len() >= 5, "fixture 应产出多条反链: {expected:?}");

        let got = lib.backlinks("目标A");
        assert_eq!(got.links, expected, "反链结果必须与改前逐字节一致");
    }

    #[test]
    fn 反链_超大文件被跳过且跳过可见() {
        let root = tmpdir("backlink-big");
        std::fs::write(root.join("source.md"), "见 [[目标笔记]]\n").unwrap();
        let big = vec![b'x'; (MAX_NOTE_BYTES + 1) as usize];
        std::fs::write(root.join("big.md"), &big).unwrap();
        let lib = Library::from_path(&root).unwrap();

        let bl = lib.backlinks("目标笔记");
        // 超大文件里的内容没被读进来，但它确实被跳过了——必须可见
        assert_eq!(bl.links.len(), 1, "正常文件里的链接仍应命中");
        assert_eq!(bl.skipped.len(), 1, "超大文件应被记录为跳过");
        assert_eq!(bl.skipped[0].path, "big.md");
        assert!(
            bl.skipped[0].reason.contains("体积上限"),
            "跳过原因应说明体积上限，实际: {}",
            bl.skipped[0].reason
        );
    }

    #[test]
    fn 设置文件优先取活跃库() {
        let v: serde_json::Value = serde_json::json!({
            "libraryRoot": "/tmp/a",
            "activeLibraryId": "lib-2",
            "libraries": [
                {"id": "lib-1", "root": "/tmp/one"},
                {"id": "lib-2", "root": "/tmp/two"}
            ]
        });
        assert_eq!(pick_library_root(&v).as_deref(), Some("/tmp/two"));
    }

    /// 构造一个带 `media/`、`附件/` 子目录的测试库。
    fn exclude_fixture(tag: &str) -> PathBuf {
        let root = tmpdir(tag);
        std::fs::write(root.join("真笔记.md"), "# 真笔记\n").unwrap();
        std::fs::create_dir_all(root.join("media/88-Template")).unwrap();
        std::fs::write(
            root.join("media/88-Template/simple.md"),
            "# 模板\n\n- [ ] 红薯订阅\n",
        )
        .unwrap();
        std::fs::create_dir_all(root.join("附件")).unwrap();
        std::fs::write(root.join("附件/图片说明.md"), "# 说明\n").unwrap();
        std::fs::create_dir_all(root.join("子目录/media")).unwrap();
        std::fs::write(root.join("子目录/media/深层.md"), "# 深层\n").unwrap();
        std::fs::create_dir_all(root.join("正常目录")).unwrap();
        std::fs::write(root.join("正常目录/笔记.md"), "# 正常\n").unwrap();
        root
    }

    #[test]
    fn 被排除目录不进索引() {
        let root = exclude_fixture("excl-index");
        let lib = Library::with_config(&root, McpConfig::with_defaults()).unwrap();
        let names: Vec<String> = lib.notes().into_iter().map(|n| n.rel).collect();

        assert!(names.iter().any(|x| x == "真笔记.md"));
        assert!(names.iter().any(|x| x == "正常目录/笔记.md"));
        assert!(
            !names.iter().any(|n| n.starts_with("media/")),
            "media 目录不该出现在索引里，实际: {names:?}"
        );
        assert!(
            !names.iter().any(|n| n.starts_with("附件/")),
            "附件目录不该出现在索引里，实际: {names:?}"
        );
    }

    #[test]
    fn 嵌套层级里的同名目录也被排除() {
        let root = exclude_fixture("excl-nested");
        let lib = Library::with_config(&root, McpConfig::with_defaults()).unwrap();
        let names: Vec<String> = lib.notes().into_iter().map(|n| n.rel).collect();
        assert!(
            !names.iter().any(|n| n.contains("/media/")),
            "任意层级的 media 都该被排除，实际: {names:?}"
        );
    }

    #[test]
    fn 被排除目录里的文件不可读() {
        let root = exclude_fixture("excl-read");
        let lib = Library::with_config(&root, McpConfig::with_defaults()).unwrap();
        let err = lib
            .read_note("media/88-Template/simple.md")
            .expect_err("被排除的模板不该能读到");
        assert!(err.contains("被排除"), "错误信息应说明被排除，实际: {err}");
    }

    #[test]
    fn allow_豁免后目录重新可见() {
        let root = exclude_fixture("excl-allow");
        let mut cfg = McpConfig::with_defaults();
        cfg.allow.push("media/88-Template".to_string());
        let lib = Library::with_config(&root, cfg).unwrap();
        let names: Vec<String> = lib.notes().into_iter().map(|n| n.rel).collect();
        assert!(
            names.iter().any(|x| x == "media/88-Template/simple.md"),
            "allow 豁免后应重新可见，实际: {names:?}"
        );
    }

    #[test]
    fn 排除目录清单可自查() {
        let root = exclude_fixture("excl-list");
        let lib = Library::with_config(&root, McpConfig::with_defaults()).unwrap();
        let dirs = lib.excluded_dirs();
        assert!(dirs.contains(&"media".to_string()), "实际: {dirs:?}");
        assert!(dirs.contains(&"附件".to_string()), "实际: {dirs:?}");
        assert!(dirs.contains(&"子目录/media".to_string()), "实际: {dirs:?}");
    }

    #[test]
    fn 自定义排除规则生效() {
        let root = exclude_fixture("excl-custom");
        let mut cfg = McpConfig::default();
        cfg.push_exclude("正常目录");
        let lib = Library::with_config(&root, cfg).unwrap();
        let names: Vec<String> = lib.notes().into_iter().map(|n| n.rel).collect();
        assert!(!names.iter().any(|x| x == "正常目录/笔记.md"), "实际: {names:?}");
        // 默认规则不在自定义配置里，media 仍然可见
        assert!(names.iter().any(|x| x == "media/88-Template/simple.md"), "实际: {names:?}");
    }
}
