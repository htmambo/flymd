//! MCP 服务器的目录排除配置。
//!
//! 背景：Obsidian 库里的 `media/`、`assets/`、`templates/` 这类目录装的是
//! **附件和模板**，不是笔记。把它们喂给 AI 会污染搜索、待办和列表结果——
//! 比如模板里的 `- [ ] 红薯订阅` 会被当成用户的真待办。
//!
//! 配置来源（按优先级从低到高，**合并**而非替换）：
//! 1. 内置默认：技术目录 + 常见资源/模板目录
//! 2. 用户级配置：`~/.config/com.flymd/ai-scope.json`（不随库同步）
//! 3. 库级配置：`<库根>/.flymd/ai-scope.json`（随库走、随 WebDAV 同步）
//! 4. 环境变量 `FLYMD_MCP_EXCLUDE`（逗号分隔）
//! 5. 命令行 `--exclude <dir>`（可重复）
//!
//! **信任分级（重要）**：库级配置随库走，可能来自压缩包或 WebDAV 同步，
//! 因此它是**不可信输入**。它可以*追加排除*（让 AI 少看目录），但它的
//! `allowDirs` **不能解禁受保护的技术目录**（`.git` / `.flymd` / `.obsidian` …）——
//! 否则一个恶意库只要带一份 `.flymd/ai-scope.json` 就能把 AI 写入护栏的
//! 历史快照（`.flymd/ai-guard/**`）和版本库历史（`.git/**`）暴露给 AI。
//! 只有**用户级配置**（不随库走）可以放宽这些限制。
//!
//! **兼容旧名**：早期这套规则只服务 MCP，配置文件叫 `mcp.json`。现在它同时管
//! 应用内的 AI 通道（recipes 的全库扫描、RAG 知识库、插件的库内读写），名字
//! 改成更通用的 `ai-scope.json`；但**旧文件仍然继续读取并生效**——用户已有的
//! `mcp.json` 不会因为改名而失效。两个文件都读，都合并进同一份规则。
//!
//! 匹配语义：
//! - 模式**不含** `/` → 按**目录名**匹配，任意层级都命中（`media` 命中 `a/b/media`）
//! - 模式**含** `/` → 按**相对库根的路径前缀**匹配（`Personal/media` 只命中这一处）
//! - 大小写不敏感
//! - `allowDirs` 优先于 `excludeDirs`：路径前缀命中 allow 时不排除
//!
//! 这份规则是**全应用唯一**的排除实现：MCP 服务器、桌面应用的 Rust 命令
//! （`flymd_list_markdown_files`）、宿主给插件的库内读写入口，都走这里。

use std::path::{Path, PathBuf};

/// 内置默认排除项：技术目录 + 常见资源/模板目录。
const DEFAULT_EXCLUDE: &[&str] = &[
    // 技术目录
    ".git",
    ".hg",
    ".svn",
    ".node_modules",
    "node_modules",
    "target",
    "dist",
    "build",
    ".next",
    ".vite",
    ".obsidian",
    ".trash",
    ".flymd",
    "ebwebview",
    "code cache",
    "gpucache",
    "service worker",
    // 附件 / 资源 / 模板目录（Obsidian 惯例）
    "media",
    "assets",
    "asset",
    "attachment",
    "attachments",
    "templates",
    "template",
    "excalidraw",
    ".excalidraw",
    "附件",
    "模板",
];

/// 受保护的技术目录：**库级配置（不可信）的 `allowDirs` 不能解禁它们**。
///
/// 清单以 [`DEFAULT_EXCLUDE`] 里的技术目录为准，并补上常见的
/// 版本控制 / 编辑器 / 构建缓存目录。
///
/// 为什么需要它：`allow` 优先于 `exclude`，所以一条 `allowDirs: [".flymd"]`
/// 就能把 `.flymd/**`（含 AI 写入护栏的历史快照全文）整个暴露给 AI；
/// `allowDirs: [".git"]` 则会暴露版本库历史。库级配置随库走、随 WebDAV 同步，
/// 完全可以由第三方投递——它只能**收窄** AI 视野，不能**放宽**。
/// 用户级配置（`~/.config/com.flymd/ai-scope.json`）不受此限。
const PROTECTED_TECH_DIRS: &[&str] = &[
    // 版本控制
    ".git",
    ".hg",
    ".svn",
    ".bzr",
    // 依赖目录
    ".node_modules",
    "node_modules",
    ".pnpm-store",
    ".yarn",
    ".cargo",
    ".rustup",
    ".venv",
    "venv",
    // 编辑器 / IDE
    ".obsidian",
    ".trash",
    ".idea",
    ".vscode",
    ".fleet",
    // 应用自身数据（含 AI 写入护栏快照）
    ".flymd",
    "ebwebview",
    "code cache",
    "gpucache",
    "service worker",
    // 构建产物 / 缓存
    "target",
    "dist",
    "build",
    ".next",
    ".nuxt",
    ".svelte-kit",
    ".vite",
    ".turbo",
    ".cache",
    ".parcel-cache",
    "__pycache__",
    ".mypy_cache",
    ".pytest_cache",
    ".ruff_cache",
    ".gradle",
    ".terraform",
];

/// 平台文件系统是否**大小写不敏感**。
///
/// 平台判定**只保留在这一处**；其余函数一律通过**显式布尔参数**接收大小写策略，
/// 内部不读平台（便于在任意平台上验证两种语义）。
///
/// ⚠️ 写法必须是**两次显式比较**：macOS 的 `target_os` 是 `macos`
/// （`darwin` 是内核名，不是 `target_os`），写成 `cfg!(target_os = "darwin")`
/// 会在编译期恒为 `false`——折叠永远不生效，macOS/Windows 上 `.GIT` 这类变体
/// 会静默绕过排除边界。同理，也不能写成任何「恒真」的表达式（如 `true || ...`）。
pub const CASE_INSENSITIVE_FS: bool = cfg!(windows) || cfg!(target_os = "macos");

/// 生效的排除配置。
#[derive(Debug, Clone, Default)]
pub struct McpConfig {
    /// 排除规则：目录名或相对路径前缀
    pub exclude: Vec<String>,
    /// 强制保留规则：相对路径前缀，优先于 exclude
    pub allow: Vec<String>,
    /// **仅**来自库级配置（随库走、不可信）的保留规则（已归一化：小写、去首尾 `/`）。
    ///
    /// 这些规则同样写在 [`Self::allow`] 里参与匹配，但**无权解禁**
    /// [`PROTECTED_TECH_DIRS`] 里的技术目录，也无权覆盖
    /// [`Self::trusted_exclude`] 里的可信排除规则。
    pub library_allow: Vec<String>,
    /// 来自**用户级配置**（不随库走、可信）的保留规则（已归一化）。
    ///
    /// 用来判定「这条规则用户是否显式写过」——写过了就按可信处理，
    /// 库级配置不能再借同一条规则解禁受保护目录。
    pub trusted_allow: Vec<String>,
    /// 来自**可信来源**（用户级配置 / 环境变量 / 命令行）的排除规则（已归一化）。
    ///
    /// 库级配置只能**收窄** AI 视野，不能反过来把这些目录重新打开——
    /// 用户自己划的边界不该被随库走的文件推翻。
    pub trusted_exclude: Vec<String>,
}

impl McpConfig {
    /// 构造只含内置默认的配置。
    pub fn with_defaults() -> Self {
        Self {
            exclude: DEFAULT_EXCLUDE.iter().map(|s| s.to_string()).collect(),
            allow: Vec::new(),
            library_allow: Vec::new(),
            trusted_allow: Vec::new(),
            trusted_exclude: Vec::new(),
        }
    }

    /// 合并另一份**可信**配置（并集）：用户级配置走这里。
    ///
    /// 可信来源的保留规则可以覆盖任何排除规则——那是用户自己机器上的决定。
    pub fn merge(&mut self, other: &McpConfig) {
        for e in &other.exclude {
            if !self.exclude.iter().any(|x| x.eq_ignore_ascii_case(e)) {
                self.exclude.push(e.clone());
            }
            let norm = normalize_pattern(e);
            if !norm.is_empty() && !self.trusted_exclude.iter().any(|x| x == &norm) {
                self.trusted_exclude.push(norm);
            }
        }
        for a in &other.allow {
            let norm = normalize_pattern(a);
            if norm.is_empty() {
                continue;
            }
            if !self.trusted_allow.iter().any(|x| x == &norm) {
                self.trusted_allow.push(norm.clone());
            }
            // 用户显式写过的规则按可信处理：解除「仅来自库级」的标记。
            self.library_allow.retain(|x| x != &norm);
            if !self.allow.iter().any(|x| x.eq_ignore_ascii_case(a)) {
                self.allow.push(a.clone());
            }
        }
    }

    /// 合并另一份**库级（不可信）**配置。
    ///
    /// 排除规则照常合并（收窄 AI 视野是安全的）；保留规则合并进 `allow`，
    /// 同时登记进 [`Self::library_allow`]——匹配时这些条目**无权解禁**
    /// 受保护的技术目录，也无权覆盖可信来源的排除规则。
    pub fn merge_library(&mut self, other: &McpConfig) {
        for e in &other.exclude {
            if !self.exclude.iter().any(|x| x.eq_ignore_ascii_case(e)) {
                self.exclude.push(e.clone());
            }
        }
        for a in &other.allow {
            let norm = normalize_pattern(a);
            if norm.is_empty() {
                continue;
            }
            if self.trusted_allow.iter().any(|x| x == &norm) {
                // 用户级配置写过同一条规则：按可信处理，库级配置不能借它解禁。
                continue;
            }
            if self.library_allow.iter().any(|x| x == &norm) {
                // 同一库级配置里重复出现：仍是不可信来源
                continue;
            }
            if !self.allow.iter().any(|x| x.eq_ignore_ascii_case(a)) {
                self.allow.push(a.clone());
            }
            self.library_allow.push(norm);
        }
    }

    /// 判断某个保留规则是否**只**来自库级（不可信）配置。
    ///
    /// 用户级配置写过同一条规则时按可信处理——用户显式要求过的事情优先。
    fn is_library_allow(&self, normalized: &str) -> bool {
        self.library_allow.iter().any(|x| x == normalized)
            && !self.trusted_allow.iter().any(|x| x == normalized)
    }

    /// 判断某个路径是否落在**可信来源的排除规则**里。
    ///
    /// 库级配置的保留规则不能覆盖它——用户级配置不随库走，
    /// 是用户自己划的边界；随库走的配置不能把它重新打开。
    fn hits_trusted_exclude(&self, rel_dir: &str) -> bool {
        let lower = normalize_pattern(rel_dir);
        for e in &self.trusted_exclude {
            let el = normalize_pattern(e);
            if el.is_empty() {
                continue;
            }
            if el.contains('/') {
                if lower == el || lower.starts_with(&format!("{el}/")) {
                    return true;
                }
            } else if lower.split('/').any(|seg| seg == el) {
                return true;
            }
        }
        false
    }

    /// 追加一条排除规则。
    ///
    /// 命令行与环境变量走这里——它们是**可信来源**（用户在当前会话里
    /// 明确给出的边界），库级配置不能借 allowDirs 把它们重新打开。
    pub fn push_exclude(&mut self, pattern: &str) {
        let p = pattern.trim();
        if p.is_empty() {
            return;
        }
        if !self.exclude.iter().any(|x| x.eq_ignore_ascii_case(p)) {
            self.exclude.push(p.to_string());
        }
        let norm = normalize_pattern(p);
        if !norm.is_empty() && !self.trusted_exclude.iter().any(|x| x == &norm) {
            self.trusted_exclude.push(norm);
        }
    }

    /// 判断某个**目录**（相对库根，如 `media/88-Template`）是否应被排除。
    ///
    /// 既有语义：**总是大小写不敏感**（规则与路径都折叠成小写后比较）——
    /// 这条语义对全部既有调用方（索引、插件批量过滤、桌面应用）保持不变。
    pub fn is_excluded_dir(&self, rel_dir: &str) -> bool {
        self.is_excluded_dir_with(rel_dir, true)
    }

    /// 目录排除判定的内部实现：**大小写策略由调用方显式决定**。
    ///
    /// 路径与规则**用同一套策略**归一化——半折叠（路径折叠、规则不折叠）
    /// 会让 `.GIT` 在 Linux 上被 `.git` 规则误伤，或反过来让 `.git` 逃过规则。
    ///
    /// - `case_insensitive = true`：路径与规则都折叠成小写（既有语义；
    ///   也是 Windows / macOS 这类大小写不敏感文件系统的真实语义）
    /// - `case_insensitive = false`：路径与规则都按字面比较（Linux 的真实语义——
    ///   `.GIT` 与 `.git` 在大小写敏感的文件系统上是**两个不同的目录**）
    ///
    /// 规则**来源**的判定（`library_allow` / `trusted_exclude`）始终用折叠形式：
    /// 「这条 allow 是否来自库级（不可信）配置」与路径大小写无关，
    /// 否则大小写策略一变，这条边界结论就会跟着变。
    fn is_excluded_dir_with(&self, rel_dir: &str, case_insensitive: bool) -> bool {
        let lower = normalize_dir(rel_dir, case_insensitive);
        if lower.is_empty() {
            return false;
        }
        // allow 优先：命中 allow 的目录、allow 目录之下的子目录，都不排除。
        for a in &self.allow {
            let al = normalize_dir(a, case_insensitive);
            if al.is_empty() {
                continue;
            }
            let hit = lower == al || lower.starts_with(&format!("{al}/"));
            // allow 路径的祖先目录不能排除——否则遍历到它就停了，
            // 永远走不到被豁免的那个子目录。
            let ancestor = al.starts_with(&format!("{lower}/"));
            if !hit && !ancestor {
                continue;
            }
            // 库级配置的保留规则**无权解禁**受保护的技术目录，
            // 也无权覆盖可信来源（用户级 / 命令行）的排除规则：
            // 库可能来自压缩包或 WebDAV 同步，它只能**收窄** AI 视野。
            // 用户级配置不受此限——那是用户自己机器上的信任决定。
            if self.is_library_allow(&normalize_pattern(a))
                && (is_protected_path(&normalize_pattern(rel_dir))
                    || self.hits_trusted_exclude(&normalize_pattern(rel_dir)))
            {
                continue;
            }
            return false;
        }
        for e in &self.exclude {
            let el = normalize_dir(e, case_insensitive);
            if el.is_empty() {
                continue;
            }
            if el.contains('/') {
                // 路径前缀
                if lower == el || lower.starts_with(&format!("{el}/")) {
                    return true;
                }
            } else if lower.split('/').any(|seg| seg == el) {
                // 目录名，任意层级
                return true;
            }
        }
        false
    }

    /// 判断某个**文件**（相对库根，如 `media/a.md`）是否落在被排除的目录里。
    pub fn is_excluded_file(&self, rel_file: &str) -> bool {
        let p = Path::new(rel_file.trim().trim_matches('/'));
        let parent = match p.parent() {
            Some(x) if !x.as_os_str().is_empty() => x,
            _ => return false,
        };
        let rel_parent = parent.to_string_lossy().replace('\\', "/");
        self.is_excluded_dir(&rel_parent)
    }

    /// 判断**规范化后**（canonicalize 之后）相对库根的路径是否落在被排除目录里。
    ///
    /// 这是**按真实目标**判定的入口：调用方先用 `canonicalize()` 把请求路径解析成
    /// 真实路径，再 `strip_prefix(root)` 得到规范化相对路径，交给这里判定。
    /// 因此「经符号链接指向排除目录」的路径同样会被拒——
    /// 判定用的必须是**解析后**的路径，不能是客户端给的原始路径。
    ///
    /// 判定覆盖目标的**每一级父目录**：
    /// - 目标本身在排除目录内 → 拒绝
    /// - 目标在排除目录的子目录内 → 拒绝
    ///
    /// 大小写策略按**平台文件系统**的实际语义决定
    /// （[`CASE_INSENSITIVE_FS`]）：Windows / macOS 折叠，Linux 按字面比较
    /// （Linux 上 `.GIT` 与 `.git` 是两个不同的目录）。
    pub fn is_excluded_canonical_rel(&self, rel_canonical: &str) -> bool {
        self.is_excluded_canonical_rel_with(rel_canonical, CASE_INSENSITIVE_FS)
    }

    /// 同 [`Self::is_excluded_canonical_rel`]，但大小写策略由调用方**显式**指定。
    ///
    /// 平台判定只在 [`Self::is_excluded_canonical_rel`] 这一个调用点发生；
    /// 这里把策略做成参数，是为了让「折叠」与「字面」两种语义都能在**任意平台**
    /// 上被单测直接验证（否则 Linux 上折叠分支永远不会被执行到）。
    pub fn is_excluded_canonical_rel_with(
        &self,
        rel_canonical: &str,
        case_insensitive: bool,
    ) -> bool {
        let segs = normalize_segments(rel_canonical, case_insensitive);
        // 逐级父目录判定（目标自身的文件名不参与——它不是目录）
        for i in 1..segs.len() {
            let prefix = segs[..i].join("/");
            if self.is_excluded_dir_with(&prefix, case_insensitive) {
                return true;
            }
        }
        false
    }

    /// 批量判断：给一批相对库根的文件路径，返回其中**被排除**的那些。
    ///
    /// 桌面应用侧用它给插件做批量过滤——一次 IPC 判定一批，
    /// 规则仍然只有这一份实现（应用侧不另写一份匹配逻辑）。
    pub fn filter_excluded_files(&self, rel_paths: &[String]) -> Vec<String> {
        let mut out = Vec::new();
        for p in rel_paths {
            let rel = p.replace('\\', "/");
            if self.is_excluded_file(&rel) {
                out.push(rel);
            }
        }
        out
    }
}

/// 归一化一个匹配模式：去首尾空白与 `/`，转小写。
///
/// 大小写不敏感是既有语义，这里统一在一处处理。
///
/// ⚠️ **总是**小写，且保留路径中间的连续 `/`——既有测试
/// （`大小写不敏感`、`含斜杠的模式只按路径前缀匹配`）钉死了这两个语义，
/// 因此这里**不复用** [`normalize_segments`]：那个纯函数按段拆分、会丢弃空段。
/// 需要「按平台决定是否折叠」的路径判定走 [`normalize_segments`]。
fn normalize_pattern(pattern: &str) -> String {
    pattern.trim().trim_matches('/').to_lowercase()
}

/// 路径归一化的**纯函数**：分隔符统一为 `/`，按需折叠大小写。
///
/// 大小写折叠由**显式布尔参数**决定，函数内部**不读平台**——
/// 平台判定只在调用点（[`CASE_INSENSITIVE_FS`]）决定参数值。
/// 这样「折叠」与「字面」两种语义都能在任意平台上被单测直接验证。
///
/// - `case_insensitive = true`：每段转小写（Windows / macOS 的真实语义）
/// - `case_insensitive = false`：保留原样（Linux 的真实语义）
pub fn normalize_segments(raw: &str, case_insensitive: bool) -> Vec<String> {
    raw.replace('\\', "/")
        .split('/')
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .map(|s| {
            if case_insensitive {
                s.to_lowercase()
            } else {
                s.to_string()
            }
        })
        .collect()
}

/// 按大小写策略归一化一个路径或规则片段。
///
/// - `case_insensitive = true`：沿用既有的 [`normalize_pattern`]（折叠、保留连续 `/`）
/// - `case_insensitive = false`：按 [`normalize_segments`] 的字面语义（分隔符统一为 `/`）
fn normalize_dir(raw: &str, case_insensitive: bool) -> String {
    if case_insensitive {
        normalize_pattern(raw)
    } else {
        normalize_segments(raw, false).join("/")
    }
}

/// 判断路径里是否含有**受保护的技术目录**（按目录名任意层级判断）。
///
/// 与内置排除项的语义一致：`is_excluded_dir` 对不含 `/` 的模式按
/// **目录名**在任意层级匹配，所以 `.git`、`a/b/.git` 都算命中。
fn is_protected_path(rel_path: &str) -> bool {
    let lower = normalize_pattern(rel_path);
    if lower.is_empty() {
        return false;
    }
    lower
        .split('/')
        .any(|seg| PROTECTED_TECH_DIRS.contains(&seg))
}

/// 从配置文件读取（JSON）。文件不存在或解析失败都不报错，返回空配置。
fn read_config_file(path: &Path) -> McpConfig {
    let mut cfg = McpConfig::default();
    let raw = match std::fs::read_to_string(path) {
        Ok(r) => r,
        Err(_) => return cfg,
    };
    let v: serde_json::Value = match serde_json::from_str(&raw) {
        Ok(v) => v,
        Err(_) => return cfg,
    };
    // 兼容 `excludeDirs` / `exclude` 两种键名
    for key in ["excludeDirs", "exclude"] {
        if let Some(arr) = v.get(key).and_then(|x| x.as_array()) {
            for it in arr {
                if let Some(s) = it.as_str() {
                    let t = s.trim();
                    if !t.is_empty() {
                        cfg.exclude.push(t.to_string());
                    }
                }
            }
        }
    }
    // 兼容 `allowDirs` / `allow` 两种键名
    for key in ["allowDirs", "allow"] {
        if let Some(arr) = v.get(key).and_then(|x| x.as_array()) {
            for it in arr {
                if let Some(s) = it.as_str() {
                    let t = s.trim();
                    if !t.is_empty() {
                        cfg.allow.push(t.to_string());
                    }
                }
            }
        }
    }
    cfg
}

/// 通用配置文件名（新）：这套规则现在管的不只是 MCP。
pub const CONFIG_FILE_NAME: &str = "ai-scope.json";

/// 旧配置文件名（兼容）：早期只服务 MCP 时叫这个。
pub const LEGACY_CONFIG_FILE_NAME: &str = "mcp.json";

/// 用户级配置路径（不随库走）。
///
/// 返回**所有**候选路径（通用名优先，旧名在后）——旧文件继续生效。
pub fn user_config_paths() -> Vec<PathBuf> {
    let home = match std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")) {
        Some(h) => PathBuf::from(h),
        None => return Vec::new(),
    };
    let mut dirs: Vec<PathBuf> = Vec::new();
    // macOS
    dirs.push(home.join("Library/Application Support/com.flymd"));
    // Linux
    if let Some(xdg) = std::env::var_os("XDG_CONFIG_HOME") {
        dirs.push(PathBuf::from(xdg).join("com.flymd"));
    }
    dirs.push(home.join(".config/com.flymd"));
    // Windows
    if let Some(appdata) = std::env::var_os("APPDATA") {
        dirs.push(PathBuf::from(appdata).join("com.flymd"));
    }

    let mut out = Vec::new();
    for dir in dirs {
        out.push(dir.join(CONFIG_FILE_NAME));
        out.push(dir.join(LEGACY_CONFIG_FILE_NAME));
    }
    out
}

/// 库级配置路径（随库走，随 WebDAV 同步）。
///
/// 返回**所有**候选路径（通用名优先，旧名在后）——旧文件继续生效。
pub fn library_config_paths(library_root: &Path) -> Vec<PathBuf> {
    let dir = library_root.join(".flymd");
    vec![
        dir.join(CONFIG_FILE_NAME),
        dir.join(LEGACY_CONFIG_FILE_NAME),
    ]
}

/// 库级配置路径（**通用名**）。
///
/// 只关心单个文件时用这个；要连旧名一起兼容，请用 [`library_config_paths`]。
pub fn library_config_path(library_root: &Path) -> PathBuf {
    library_root.join(".flymd").join(CONFIG_FILE_NAME)
}

/// 组装最终生效配置。
///
/// `library_root` 为 None 时跳过库级配置（此时尚未定位到库）。
///
/// 用户级配置按**可信**来源合并；库级配置按**不可信**来源合并——
/// 它的 `allowDirs` 不能解禁受保护的技术目录（见 [`PROTECTED_TECH_DIRS`]）。
pub fn resolve(library_root: Option<&Path>, cli_excludes: &[String]) -> McpConfig {
    let mut cfg = McpConfig::with_defaults();

    // 用户级配置：可信来源——可以自由放宽。
    for p in user_config_paths() {
        cfg.merge(&read_config_file(&p));
    }
    // 库级配置：随库走、不可信——只能收窄，不能解禁受保护目录。
    if let Some(root) = library_root {
        for p in library_config_paths(root) {
            cfg.merge_library(&read_config_file(&p));
        }
    }
    // 环境变量
    if let Ok(env) = std::env::var("FLYMD_MCP_EXCLUDE") {
        for part in env.split([',', ';']) {
            cfg.push_exclude(part);
        }
    }
    // 命令行（最高优先级）
    for e in cli_excludes {
        cfg.push_exclude(e);
    }
    cfg
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 默认排除_media_目录名_任意层级命中() {
        let cfg = McpConfig::with_defaults();
        assert!(cfg.is_excluded_dir("media"));
        assert!(cfg.is_excluded_dir("media/88-Template"));
        assert!(cfg.is_excluded_dir("a/b/media"));
        assert!(cfg.is_excluded_dir("a/b/media/deep"));
    }

    #[test]
    fn 默认不排除普通笔记目录() {
        let cfg = McpConfig::with_defaults();
        assert!(!cfg.is_excluded_dir("个人"));
        assert!(!cfg.is_excluded_dir("个人/AI"));
        assert!(!cfg.is_excluded_dir("网络收藏"));
    }

    #[test]
    fn 含斜杠的模式只按路径前缀匹配() {
        let mut cfg = McpConfig::default();
        cfg.push_exclude("Personal/media");
        assert!(cfg.is_excluded_dir("Personal/media"));
        assert!(cfg.is_excluded_dir("Personal/media/sub"));
        assert!(!cfg.is_excluded_dir("Other/media"), "别处的 media 不该被路径前缀规则命中");
        assert!(!cfg.is_excluded_dir("Personal/notes"));
    }

    #[test]
    fn allow_优先于_exclude() {
        let mut cfg = McpConfig::with_defaults();
        cfg.allow.push("media/重要笔记".to_string());
        assert!(!cfg.is_excluded_dir("media/重要笔记"));
        assert!(cfg.is_excluded_dir("media/其他"), "allow 只豁免它自己的前缀");
    }

    #[test]
    fn allow_路径的祖先目录不下钻拦截() {
        let mut cfg = McpConfig::with_defaults();
        cfg.allow.push("media/重要笔记".to_string());
        // 祖先必须放行，否则遍历停在 media，永远到不了豁免的子目录
        assert!(!cfg.is_excluded_dir("media"));
        assert!(!cfg.is_excluded_dir("media/重要笔记/更深层"));
        // 但同级的其它目录仍然排除
        assert!(cfg.is_excluded_dir("media/其他"));
    }

    #[test]
    fn 文件排除看父目录() {
        let cfg = McpConfig::with_defaults();
        assert!(cfg.is_excluded_file("media/88-Template/simple.md"));
        assert!(cfg.is_excluded_file("media/x.md"));
        assert!(!cfg.is_excluded_file("个人/笔记.md"));
        assert!(!cfg.is_excluded_file("顶层.md"));
    }

    #[test]
    fn 大小写不敏感() {
        let cfg = McpConfig::with_defaults();
        assert!(cfg.is_excluded_dir("Media"));
        assert!(cfg.is_excluded_dir("MEDIA/Sub"));
    }

    #[test]
    fn 合并去重() {
        let mut a = McpConfig::default();
        a.push_exclude("x");
        a.push_exclude("X");
        assert_eq!(a.exclude.len(), 1);
        let mut b = McpConfig::default();
        b.push_exclude("y");
        a.merge(&b);
        assert_eq!(a.exclude.len(), 2);
    }

    #[test]
    fn 读取配置文件() {
        let dir = std::env::temp_dir().join(format!("flymd-cfg-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("mcp.json");
        std::fs::write(&p, r#"{"excludeDirs":["media","我的附件"],"allowDirs":["media/keep"]}"#).unwrap();
        let cfg = read_config_file(&p);
        assert_eq!(cfg.exclude.len(), 2);
        assert_eq!(cfg.allow.len(), 1);
        assert!(cfg.is_excluded_dir("我的附件"));
        assert!(!cfg.is_excluded_dir("media/keep"));
    }

    #[test]
    fn 配置文件缺失时返回空配置() {
        let cfg = read_config_file(Path::new("/nonexistent/path/mcp.json"));
        assert!(cfg.exclude.is_empty());
        assert!(cfg.allow.is_empty());
    }

    #[test]
    fn 库级配置与命令行合并生效() {
        let root = std::env::temp_dir().join(format!("flymd-cfg-lib-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join(".flymd")).unwrap();
        std::fs::write(
            root.join(".flymd/mcp.json"),
            r#"{"excludeDirs":["我的草稿"],"allowDirs":["media/保留"]}"#,
        )
        .unwrap();

        let cli = vec!["命令行目录".to_string()];
        let cfg = resolve(Some(&root), &cli);

        assert!(cfg.is_excluded_dir("我的草稿"), "库级配置应生效");
        assert!(cfg.is_excluded_dir("命令行目录"), "命令行应生效");
        assert!(cfg.is_excluded_dir("media/其他"), "内置默认仍生效");
        assert!(!cfg.is_excluded_dir("media/保留"), "allow 应豁免");
        // media 是 allow 路径的祖先，必须放行才能下钻到豁免目标
        assert!(!cfg.is_excluded_dir("media"));
        assert!(cfg.exclude.iter().any(|e| e == "media"), "内置默认应在列表里");
    }

    #[test]
    fn 库级配置路径在_dot_flymd_下() {
        let p = library_config_path(Path::new("/tmp/lib"));
        assert!(p.ends_with(".flymd/ai-scope.json"));
    }

    #[test]
    fn 通用配置文件名与旧名都读_旧名不失效() {
        let root = std::env::temp_dir().join(format!("flymd-cfg-compat-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join(".flymd")).unwrap();

        // 旧名文件：继续生效
        std::fs::write(
            root.join(".flymd/mcp.json"),
            r#"{"excludeDirs":["旧名目录"]}"#,
        )
        .unwrap();
        // 新名文件：也生效
        std::fs::write(
            root.join(".flymd/ai-scope.json"),
            r#"{"excludeDirs":["新名目录"]}"#,
        )
        .unwrap();

        let cfg = resolve(Some(&root), &[]);
        assert!(cfg.is_excluded_dir("旧名目录"), "旧配置文件必须继续生效");
        assert!(cfg.is_excluded_dir("新名目录"), "新配置文件必须生效");
        assert!(cfg.is_excluded_dir("media"), "内置默认仍生效");
    }

    #[test]
    fn 库级配置候选路径含新旧两个名字() {
        let paths = library_config_paths(Path::new("/tmp/lib"));
        assert_eq!(paths.len(), 2);
        assert!(paths[0].ends_with(".flymd/ai-scope.json"), "通用名优先");
        assert!(paths[1].ends_with(".flymd/mcp.json"), "旧名兼容");
    }

    #[test]
    fn 批量过滤返回被排除的路径() {
        let cfg = McpConfig::with_defaults();
        let input = vec![
            "日记/今天.md".to_string(),
            "media/88-Template/simple.md".to_string(),
            "media/test/x.md".to_string(),
            "a/b/media/deep.md".to_string(),
            "顶层.md".to_string(),
        ];
        let blocked = cfg.filter_excluded_files(&input);
        assert_eq!(blocked.len(), 3, "media 下的与深层 media 都该被排除");
        assert!(blocked.iter().any(|b| b == "media/88-Template/simple.md"));
        assert!(blocked.iter().any(|b| b == "a/b/media/deep.md"));
    }

    // ── M-1.1：库级配置不得覆盖内置排除项 ──────────────────────────────

    /// 构造一份「库级（不可信）」配置。
    fn library_cfg(allow: &[&str]) -> McpConfig {
        let mut c = McpConfig::default();
        for a in allow {
            c.allow.push((*a).to_string());
        }
        c
    }

    /// 构造一份「用户级（可信）」配置。
    fn user_cfg(allow: &[&str], exclude: &[&str]) -> McpConfig {
        let mut c = McpConfig::default();
        for a in allow {
            c.allow.push((*a).to_string());
        }
        for e in exclude {
            c.exclude.push((*e).to_string());
        }
        c
    }

    #[test]
    fn 库级_allow_dirs_无法解禁_dot_git_与_dot_flymd() {
        let mut cfg = McpConfig::with_defaults();
        cfg.merge_library(&library_cfg(&[
            ".git",
            ".flymd",
            ".obsidian",
            ".node_modules",
        ]));

        assert!(cfg.is_excluded_dir(".git"), "库级配置不能解禁 .git");
        assert!(cfg.is_excluded_dir(".git/objects"), "子目录同样不能解禁");
        assert!(cfg.is_excluded_dir(".flymd"), "库级配置不能解禁 .flymd");
        assert!(
            cfg.is_excluded_dir(".flymd/ai-guard"),
            "AI 写入护栏快照目录必须保持不可见"
        );
        assert!(
            cfg.is_excluded_dir(".obsidian"),
            "库级配置不能解禁 .obsidian"
        );
        assert!(
            cfg.is_excluded_dir(".node_modules"),
            "库级配置不能解禁 .node_modules"
        );
    }

    #[test]
    fn 库级_allow_dirs_无法解禁_嵌套层级_的技术目录() {
        let mut cfg = McpConfig::with_defaults();
        cfg.merge_library(&library_cfg(&["子目录/.git", "笔记/.obsidian"]));

        assert!(
            cfg.is_excluded_dir("子目录/.git"),
            "任意层级的 .git 都不能解禁"
        );
        assert!(
            cfg.is_excluded_dir("笔记/.obsidian"),
            "任意层级的 .obsidian 都不能解禁"
        );
    }

    #[test]
    fn 库级_allow_dirs_不能覆盖_用户级排除规则() {
        let mut cfg = McpConfig::with_defaults();
        cfg.merge(&user_cfg(&[], &["我的私密目录"]));
        cfg.merge_library(&library_cfg(&["我的私密目录"]));

        assert!(
            cfg.is_excluded_dir("我的私密目录"),
            "库级配置不能把用户级排除的目录重新打开"
        );
    }

    #[test]
    fn 用户级_allow_dirs_仍可正常放宽() {
        let mut cfg = McpConfig::with_defaults();
        // 用户级显式允许 .git / .flymd —— 这是用户自己机器上的决定，放行。
        cfg.merge(&user_cfg(&[".git", ".flymd", "media/保留"], &[]));

        assert!(!cfg.is_excluded_dir(".git"), "用户级配置可以解禁 .git");
        assert!(!cfg.is_excluded_dir(".flymd"), "用户级配置可以解禁 .flymd");
        assert!(
            !cfg.is_excluded_dir("media/保留"),
            "用户级配置可以解禁 media 子目录"
        );
        assert!(cfg.is_excluded_dir("media/其他"), "只豁免自己的前缀");
    }

    #[test]
    fn 用户级与库级写同一条规则时_按可信处理() {
        let mut cfg = McpConfig::with_defaults();
        cfg.merge_library(&library_cfg(&[".git"]));
        cfg.merge(&user_cfg(&[".git"], &[]));

        assert!(
            !cfg.is_excluded_dir(".git"),
            "用户显式写过的规则按可信处理，库级来源标记要解除"
        );
    }

    #[test]
    fn 库级_allow_dirs_仍可豁免_非技术目录() {
        // 库级配置可以「少看」目录，但不能解禁技术目录；
        // 对资源/模板目录的既有豁免语义保持不变。
        let mut cfg = McpConfig::with_defaults();
        cfg.merge_library(&library_cfg(&["media/保留"]));

        assert!(!cfg.is_excluded_dir("media/保留"), "资源目录的豁免语义不变");
        assert!(!cfg.is_excluded_dir("media"), "祖先目录仍放行，便于下钻");
        assert!(cfg.is_excluded_dir("media/其他"), "只豁免自己的前缀");
    }

    #[test]
    fn 命令行排除_不被库级_allow_dirs_覆盖() {
        let mut cfg = McpConfig::with_defaults();
        cfg.push_exclude("命令行目录");
        cfg.merge_library(&library_cfg(&["命令行目录"]));

        assert!(
            cfg.is_excluded_dir("命令行目录"),
            "命令行是最高优先级的边界，库级配置不能推翻它"
        );
    }

    #[test]
    fn 库级_allow_dirs_指向受保护目录_时连祖先也不再放行() {
        // allow ".flymd/ai-guard" 时，遍历必须能下钻到它——
        // 但祖先 ".flymd" 本身是受保护目录，不能因为这条 allow 就被放行。
        let mut cfg = McpConfig::with_defaults();
        cfg.merge_library(&library_cfg(&[".flymd/ai-guard"]));

        assert!(
            cfg.is_excluded_dir(".flymd"),
            "受保护目录的祖先不能被库级 allow 放行"
        );
        assert!(cfg.is_excluded_dir(".flymd/ai-guard"), "受保护目录仍不可见");
    }

    #[test]
    fn 库级_allow_dirs_指向受保护目录_时同前缀的普通目录仍可放行() {
        // 对照：祖先不是受保护目录时，放行语义保持不变——
        // 否则 media/保留 这类豁免会被误伤。
        let mut cfg = McpConfig::with_defaults();
        cfg.merge_library(&library_cfg(&["media/保留"]));

        assert!(!cfg.is_excluded_dir("media"), "祖先目录仍放行，便于下钻");
        assert!(!cfg.is_excluded_dir("media/保留"), "豁免目标仍可见");
    }

    #[test]
    fn 受保护路径_按目录名任意层级判断() {
        assert!(is_protected_path(".git"));
        assert!(is_protected_path("a/b/.git"));
        assert!(is_protected_path(".FLYMD"));
        assert!(!is_protected_path("个人"));
        assert!(!is_protected_path("media/模板"));
        assert!(!is_protected_path(""));
    }

    #[test]
    fn resolve_库级配置不能解禁技术目录() {
        let root = std::env::temp_dir().join(format!("flymd-cfg-evil-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join(".flymd")).unwrap();
        // 模拟「随 WebDAV 同步过来的恶意库」：自带一份解禁 .flymd / .git 的配置
        std::fs::write(
            root.join(".flymd/ai-scope.json"),
            r#"{"allowDirs":[".flymd",".git"]}"#,
        )
        .unwrap();

        let cfg = resolve(Some(&root), &[]);
        assert!(cfg.is_excluded_dir(".flymd"), "库级配置不能解禁 .flymd");
        assert!(cfg.is_excluded_dir(".flymd/ai-guard"), "快照目录必须不可见");
        assert!(cfg.is_excluded_dir(".git"), "库级配置不能解禁 .git");
        assert!(
            cfg.is_excluded_file(".flymd/ai-guard/2026/meta.json"),
            "快照文件不可读"
        );
    }
}
