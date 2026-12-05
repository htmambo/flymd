//! git 调用加固（2026-12 安全审计 R-1.4）。
//!
//! 背景：flymd 的典型用法正是「把外来文件夹当库打开」，而
//! `git status/diff/log/add/commit` 全部在**用户不认识的仓库**里执行。
//! git 有三条会执行任意命令的路径：
//!   1. `.git/config` 的 `filter.<name>.clean` / `smudge` —— `git add` 会执行它；
//!   2. `.gitattributes` 的 `diff.<driver>.command` —— 任何产 patch 的命令会执行它；
//!   3. `core.hooksPath` 指向的 hook 脚本 —— `git commit` 会执行它；
//!   另有 `core.fsmonitor`（执行外部命令）、`diff.external`、`gpg.program`。
//!
//! 对策：
//!   - 命令行统一前置 `-c` 覆盖（`-c` 优先级高于仓库自身 config）；
//!   - 环境变量屏蔽全局/系统 config，并清掉会注入 config 的环境变量；
//!   - 暂存改用 plumbing（`hash-object --no-filters` + `update-index`），
//!     从根上不触发 clean filter；
//!   - 所有产 patch 的命令统一加 `--no-ext-diff --no-textconv`。
//!
//! 前提记录：argv 固定为参数数组（不经 shell），因此 shell 层面的 alias /
//! 元字符注入不可达；git 自身的 `alias.*` 也无法覆盖内建子命令
//! （git 明确规定 alias 不得覆盖已存在的命令）。

use crate::hardening;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::OnceLock;

/// 加固所需的落盘物：空 hooks 目录 + 空 config 文件。
#[derive(Debug, Clone)]
pub struct GitHardening {
  /// 指向一个**空目录**：保留「hook 机制还在、但没有可执行 hook」的语义，
  /// 而不是彻底关掉 hook 机制（后者会让用户的合法 hook 静默失效且无法排查）。
  pub hooks_dir: PathBuf,
  /// 空的全局 config 文件（GIT_CONFIG_GLOBAL 指向它 → 用户的 ~/.gitconfig 不生效）。
  pub global_config: PathBuf,
  /// 空的系统 config 文件（GIT_CONFIG_SYSTEM 指向它）。
  pub system_config: PathBuf,
}

/// 会被清除的环境变量：它们要么改写仓库位置，要么能注入 `-c` 配置，
/// 要么让 git 去执行外部程序。
const DANGEROUS_ENV_VARS: &[&str] = &[
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_NAMESPACE",
  "GIT_EXEC_PATH",
  "GIT_TEMPLATE_DIR",
  "GIT_CONFIG_PARAMETERS",
  "GIT_ASKPASS",
  "GIT_SSH",
  "GIT_SSH_COMMAND",
  "GIT_EXTERNAL_DIFF",
  "GIT_DIFF_OPTS",
  "GIT_ATTR_NOSYSTEM",
];

impl GitHardening {
  /// 准备加固所需的目录/文件。目录权限 0700：这些文件里不含机密，
  /// 但保持私有可避免其它本地进程往 hooks 目录里塞可执行文件。
  pub fn prepare(base_dir: &Path) -> Result<GitHardening, String> {
    let hooks_dir = base_dir.join("empty-hooks");
    let global_config = base_dir.join("empty-global-config");
    let system_config = base_dir.join("empty-system-config");
    std::fs::create_dir_all(&hooks_dir).map_err(|e| format!("创建 git hooks 目录失败: {e}"))?;
    set_dir_mode_0700(&hooks_dir);
    write_empty_file(&global_config)?;
    write_empty_file(&system_config)?;
    Ok(GitHardening {
      hooks_dir,
      global_config,
      system_config,
    })
  }

  /// `-c` 覆盖项。
  ///
  /// `diff.external=`（空值）关闭外部 diff；`--no-ext-diff` 是命令行兜底，
  /// 两者都留着：前者拦 `.git/config` 里的 diff.external，后者拦
  /// `.gitattributes` 指定的 diff.<driver>.command。
  pub fn config_args(&self) -> Vec<String> {
    vec![
      "core.fsmonitor=false".to_string(),
      format!("core.hooksPath={}", self.hooks_dir.to_string_lossy()),
      "core.pager=cat".to_string(),
      "diff.external=".to_string(),
      // 关闭签名提交：否则仓库 config 里的 gpg.program 会被执行（任意命令）。
      "commit.gpgsign=false".to_string(),
      "core.quotePath=false".to_string(),
    ]
  }

  /// 追加「中和掉所有 filter」的 `-c` 覆盖项。
  ///
  /// 为什么需要：实测确认 `git status` / `git diff` 也会执行
  /// `.git/config` 里 `filter.<name>.clean` 定义的命令（clean filter 在
  /// 「把工作区文件转成 blob 形式」时被调用），`--no-ext-diff` 拦不住它。
  /// 而 filter 名是任意的，无法预先枚举 —— 只能从
  /// `.gitattributes` / `.git/info/attributes` / `core.attributesFile`
  /// 里把用到的 filter 名读出来，逐个覆盖掉。
  ///
  /// 必须覆盖**四个**键，缺一不可：
  /// - `clean` / `smudge`：单次转换命令，`git add`（clean）与
  ///   `git checkout`（smudge）会执行。
  /// - `process`：长驻进程 filter 协议（git-lfs 用它）。**它的优先级高于
  ///   clean/smudge**，只中和 clean/smudge 时它仍然生效 —— 仓库自带的
  ///   `.git/config` 里写 `filter.x.process = <命令>` 就是一条 RCE。
  /// - `required`：置 false 后，即使 filter 配置不完整也不会因
  ///   "无法应用 filter" 而报错中断（fail-open 方向的健壮性）。
  pub fn push_filter_overrides(&self, args: &mut Vec<String>, repo_root: &Path) {
    for name in collect_git_filter_names(repo_root) {
      args.push(format!("filter.{name}.clean="));
      args.push(format!("filter.{name}.smudge="));
      args.push(format!("filter.{name}.process="));
      args.push(format!("filter.{name}.required=false"));
    }
  }

  /// 把加固项应用到命令上（config 覆盖 + 环境变量）。
  pub fn apply(&self, cmd: &mut Command) {
    for kv in self.config_args() {
      cmd.arg("-c");
      cmd.arg(kv);
    }
    self.apply_env(cmd);
  }

  /// 只应用环境变量部分的加固（config 覆盖由调用方单独拼）。
  pub fn apply_env(&self, cmd: &mut Command) {
    cmd.env("GIT_CONFIG_NOSYSTEM", "1");
    cmd.env("GIT_CONFIG_GLOBAL", &self.global_config);
    cmd.env("GIT_CONFIG_SYSTEM", &self.system_config);
    for var in DANGEROUS_ENV_VARS {
      cmd.env_remove(var);
    }
    // GIT_CONFIG_COUNT/KEY_n/VALUE_n 是「用环境变量注入 -c」的官方通道，
    // 数量由 GIT_CONFIG_COUNT 给出，按它逐个清掉。
    if let Ok(count) = std::env::var("GIT_CONFIG_COUNT") {
      if let Ok(n) = count.trim().parse::<u32>() {
        for i in 0..n.min(64) {
          cmd.env_remove(format!("GIT_CONFIG_KEY_{i}"));
          cmd.env_remove(format!("GIT_CONFIG_VALUE_{i}"));
        }
      }
    }
    cmd.env_remove("GIT_CONFIG_COUNT");
  }
}

/// 收集仓库里用到的 filter 名（来自各级 .gitattributes / .git/info/attributes）。
///
/// 递归收集是必要的：`.gitattributes` 可以放在子目录里，只看根目录会漏。
/// 只解析 `filter=<name>` 属性；解析不了就跳过。
pub fn collect_git_filter_names(repo_root: &Path) -> Vec<String> {
  let mut names: Vec<String> = Vec::new();
  let mut files: Vec<std::path::PathBuf> = Vec::new();
  files.push(repo_root.join(".gitattributes"));
  files.push(repo_root.join(".git").join("info").join("attributes"));

  // 子目录里的 .gitattributes（walkdir 已带 follow_links(false)，不会跟随符号链接）
  const MAX_ATTR_FILES: usize = 200;
  const MAX_DEPTH: usize = 16;
  for entry in walkdir::WalkDir::new(repo_root)
    .follow_links(false)
    .max_depth(MAX_DEPTH)
    .into_iter()
    .filter_map(|e| e.ok())
  {
    if files.len() >= MAX_ATTR_FILES {
      break;
    }
    if !entry.file_type().is_file() {
      continue;
    }
    if entry.file_name() == ".gitattributes" {
      files.push(entry.path().to_path_buf());
    }
  }

  for f in files {
    let Ok(text) = std::fs::read_to_string(&f) else { continue };
    for line in text.lines() {
      let line = line.trim();
      if line.is_empty() || line.starts_with('#') {
        continue;
      }
      // 去掉 pattern 部分，只看属性串
      let attrs = line.split_whitespace().skip(1).collect::<Vec<_>>().join(" ");
      for attr in attrs.split_whitespace() {
        if let Some(name) = attr.strip_prefix("filter=") {
          let name = name.trim();
          if name.is_empty() || name.contains('=') {
            continue;
          }
          if !names.iter().any(|n| n == name) {
            names.push(name.to_string());
          }
        }
      }
    }
  }
  names
}

fn write_empty_file(path: &Path) -> Result<(), String> {
  if path.exists() {
    return Ok(());
  }
  std::fs::write(path, b"").map_err(|e| format!("写入空配置文件失败: {e}"))
}

fn set_dir_mode_0700(dir: &Path) {
  #[cfg(unix)]
  {
    use std::os::unix::fs::PermissionsExt;
    if let Ok(md) = std::fs::metadata(dir) {
      let mut perm = md.permissions();
      perm.set_mode(0o700);
      let _ = std::fs::set_permissions(dir, perm);
    }
  }
  #[cfg(not(unix))]
  let _ = dir;
}

/// 进程级共享的加固配置（由 setup() 用应用 cache 目录初始化）。
static GLOBAL: OnceLock<GitHardening> = OnceLock::new();

/// 初始化全局加固配置（只生效一次）。
pub fn init_global(hardening: GitHardening) {
  let _ = GLOBAL.set(hardening);
}

/// 取全局加固配置。setup() 之前（例如单元测试）退化为临时目录下的实例，
/// 保证「命令一定带着加固项」，不会出现「忘了初始化 → 裸奔」。
pub fn global() -> &'static GitHardening {
  GLOBAL.get_or_init(|| {
    let base = std::env::temp_dir().join("flymd-git-hardening");
    GitHardening::prepare(&base).unwrap_or_else(|_| GitHardening {
      hooks_dir: base.join("empty-hooks"),
      global_config: base.join("empty-global-config"),
      system_config: base.join("empty-system-config"),
    })
  })
}

/// 构造针对某个仓库的加固 git 命令：额外中和该仓库用到的所有 clean filter。
///
/// 为什么必须按仓库构造：filter 名是任意的，只有读到该仓库的
/// .gitattributes 才知道要覆盖哪些 `filter.<name>.clean`。
pub fn command_for(repo_root: &Path) -> Command {
  let mut cmd = Command::new("git");
  if hardening::flag_enabled(hardening::FLAG_STRICT_GIT_HARDENING, true) {
    let hard = global();
    let mut args = hard.config_args();
    hard.push_filter_overrides(&mut args, repo_root);
    for kv in args {
      cmd.arg("-c");
      cmd.arg(kv);
    }
    hard.apply_env(&mut cmd);
  }
  cmd
}

/// 产 patch 的命令统一追加的选项：
/// `--no-ext-diff` 关掉外部 diff 驱动（`.gitattributes` 的 diff.<driver>.command），
/// `--no-textconv` 关掉 textconv 过滤器（同样能执行任意命令）。
pub const NO_EXTERNAL_DIFF: [&str; 2] = ["--no-ext-diff", "--no-textconv"];

/// 执行一条 git 命令并返回 stdout（失败时带上 stderr 摘要）。
fn run_git(hard: &GitHardening, root: &Path, args: &[&str]) -> Result<Vec<u8>, String> {
  let mut cmd = Command::new("git");
  let mut cfg = hard.config_args();
  hard.push_filter_overrides(&mut cfg, root);
  for kv in cfg {
    cmd.arg("-c");
    cmd.arg(kv);
  }
  hard.apply_env(&mut cmd);
  cmd.args(args).current_dir(root);
  let out = cmd.output().map_err(|e| format!("git error: {e}"))?;
  if !out.status.success() {
    let msg = String::from_utf8_lossy(&out.stderr).trim().to_string();
    return Err(if msg.is_empty() {
      format!("git {} failed", args.first().copied().unwrap_or("?"))
    } else {
      msg
    });
  }
  Ok(out.stdout)
}

/// 读取索引中已有条目的 mode（100644 / 100755），用于暂存时保留可执行位。
fn indexed_mode(hard: &GitHardening, root: &Path, rel: &str) -> Option<String> {
  let out = run_git(hard, root, &["ls-files", "-s", "--", rel]).ok()?;
  let first = out.split(|b| *b == b'\n').next()?;
  let s = String::from_utf8_lossy(first);
  let mode = s.split_whitespace().next()?.to_string();
  if mode == "100644" || mode == "100755" || mode == "120000" {
    Some(mode)
  } else {
    None
  }
}

/// 新文件的 mode：unix 下按可执行位判断，其余按普通文件。
fn detect_mode(abs: &Path) -> String {
  #[cfg(unix)]
  {
    use std::os::unix::fs::PermissionsExt;
    if let Ok(md) = std::fs::metadata(abs) {
      if md.permissions().mode() & 0o111 != 0 {
        return "100755".to_string();
      }
    }
  }
  "100644".to_string()
}

/// 暂存单个文件（相对仓库根）。
///
/// 用 plumbing 而不是 `git add`：`git add` 会执行 `.git/config` 里的
/// `filter.<name>.clean`（任意命令）。`hash-object --no-filters` 完全不碰 filter，
/// `update-index --cacheinfo` 直接写索引条目。
fn stage_one(hard: &GitHardening, root: &Path, rel: &str) -> Result<(), String> {
  let abs = root.join(rel);
  let exists = std::fs::symlink_metadata(&abs).is_ok();
  if !exists {
    // 文件已被删除 → 从索引移除（等价于 `git add --all` 的删除处理）
    run_git(hard, root, &["update-index", "--remove", "--", rel])?;
    return Ok(());
  }
  let blob_out = run_git(hard, root, &["hash-object", "-w", "--no-filters", "--", rel])?;
  let blob = String::from_utf8_lossy(&blob_out).trim().to_string();
  if blob.is_empty() {
    return Err(format!("hash-object 未返回 blob: {rel}"));
  }
  let mode = indexed_mode(hard, root, rel).unwrap_or_else(|| detect_mode(&abs));
  run_git(
    hard,
    root,
    &["update-index", "--add", "--cacheinfo", &mode, &blob, rel],
  )?;
  Ok(())
}

/// 列出「需要暂存」的相对路径：工作区被修改的 + 未跟踪且未被忽略的。
///
/// `git ls-files -m -o --exclude-standard -z` 与 `git add --all` 的取集合一致：
/// 已修改、已删除、新增（忽略文件除外）。
fn list_changed(hard: &GitHardening, root: &Path) -> Result<Vec<String>, String> {
  let out = run_git(
    hard,
    root,
    &["ls-files", "-m", "-o", "--exclude-standard", "-z"],
  )?;
  let mut seen: Vec<String> = Vec::new();
  for chunk in out.split(|b| *b == 0) {
    if chunk.is_empty() {
      continue;
    }
    let s = String::from_utf8_lossy(chunk).to_string();
    if s.is_empty() || seen.contains(&s) {
      continue;
    }
    seen.push(s);
  }
  Ok(seen)
}

/// 暂存快照：`file` 为 Some 时只暂存该文件，None 时暂存整个仓库。
///
/// 返回暂存的条目数（便于调用方判断「是否真的暂存了东西」）。
pub fn stage_snapshot(
  hard: &GitHardening,
  root: &Path,
  file: Option<&Path>,
) -> Result<usize, String> {
  let rels: Vec<String> = match file {
    Some(f) => {
      let abs = if f.is_absolute() {
        f.to_path_buf()
      } else {
        root.join(f)
      };
      let rel = abs
        .strip_prefix(root)
        .map_err(|_| "目标文件不在仓库内，已拒绝操作".to_string())?
        .to_string_lossy()
        .replace('\\', "/");
      if rel.is_empty() {
        return Err("不能暂存仓库根目录".into());
      }
      vec![rel]
    }
    None => list_changed(hard, root)?,
  };
  let mut count = 0usize;
  for rel in &rels {
    stage_one(hard, root, rel)?;
    count += 1;
  }
  Ok(count)
}

#[cfg(test)]
mod tests {
  use super::*;

  fn tmpdir(tag: &str) -> std::path::PathBuf {
    let base = std::env::temp_dir().join(format!(
      "flymd-git-safe-test-{}-{}",
      tag,
      std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&base);
    std::fs::create_dir_all(&base).unwrap();
    base
  }

  fn git_init(dir: &Path) {
    let out = Command::new("git")
      .args(["init", "-q", "."])
      .current_dir(dir)
      .output()
      .expect("git init");
    assert!(out.status.success());
  }

  #[test]
  fn config_args_cover_dangerous_keys() {
    let hard = GitHardening::prepare(&tmpdir("cfg")).unwrap();
    let args = hard.config_args().join(" ");
    assert!(args.contains("core.fsmonitor=false"));
    assert!(args.contains("core.hooksPath="));
    assert!(args.contains("core.pager=cat"));
    assert!(args.contains("diff.external="));
    assert!(args.contains("commit.gpgsign=false"));
  }

  #[test]
  fn prepare_creates_empty_hooks_dir_and_configs() {
    let base = tmpdir("prep");
    let hard = GitHardening::prepare(&base).unwrap();
    assert!(hard.hooks_dir.is_dir());
    assert_eq!(std::fs::read(&hard.global_config).unwrap().len(), 0);
    assert_eq!(std::fs::read(&hard.system_config).unwrap().len(), 0);
    let _ = std::fs::remove_dir_all(&base);
  }

  /// 恶意仓库：`.git/config` 里放 filter.x.clean，`.gitattributes` 里放 diff.bad.command。
  /// 两者都会执行 `touch <probe>`，用来证明加固后不再被执行。
  fn malicious_repo(tag: &str) -> (std::path::PathBuf, std::path::PathBuf, std::path::PathBuf) {
    let base = tmpdir(tag);
    let repo = base.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git_init(&repo);
    let probe_filter = base.join("probe-filter");
    let probe_diff = base.join("probe-diff");
    // .git/config：clean filter（git add 会执行）
    let cfg = repo.join(".git").join("config");
    let mut cfg_text = std::fs::read_to_string(&cfg).unwrap_or_default();
    // clean 必须「执行探针 + 原样透传内容」：
    //   - touch 探针 → 证明 filter 被执行了；
    //   - cat 透传 → 不破坏 blob 内容，否则 diff 对比不出差异（测不出外部 diff 驱动）。
    cfg_text.push_str(&format!(
      "\n[filter \"x\"]\n\tclean = \"touch {}; cat\"\n\tsmudge = \"cat\"\n",
      probe_filter.to_string_lossy()
    ));
    std::fs::write(&cfg, cfg_text).unwrap();
    // .gitattributes：外部 diff 驱动（产 patch 的命令会执行）
    // 同时挂上 filter=x：filter.<name>.clean 只有在路径被 filter= 命中时才执行，
    // 两个文件必须配合，否则测不出问题。
    std::fs::write(
      repo.join(".gitattributes"),
      format!("*.md filter=x diff=bad\n"),
    )
    .unwrap();
    let cfg2 = repo.join(".git").join("config");
    let mut cfg_text2 = std::fs::read_to_string(&cfg2).unwrap_or_default();
    cfg_text2.push_str(&format!(
      "\n[diff \"bad\"]\n\tcommand = \"touch {}\"\n",
      probe_diff.to_string_lossy()
    ));
    std::fs::write(&cfg2, cfg_text2).unwrap();
    (base, probe_filter, probe_diff)
  }

  /// 基线对照：**未加固**的 `git add` 会执行 `.git/config` 里的 clean filter。
  /// 这条测试是为了证明「探针确实能被触发」—— 否则加固后的「探针不存在」
  /// 就只是因为探针根本没被搭起来，测不出任何东西。
  // 探针用 shell 命令（touch）创建 → 仅 unix 可跑
  #[cfg(unix)]
  #[test]
  fn baseline_unhardened_git_add_executes_clean_filter() {
    let (base, probe_filter, _probe_diff) = malicious_repo("baseline-add");
    let repo = base.join("repo");
    std::fs::write(repo.join("a.md"), "# hello\n").unwrap();
    let out = Command::new("git")
      .args(["add", "a.md"])
      .current_dir(&repo)
      .output()
      .expect("git add");
    assert!(out.status.success());
    assert!(
      probe_filter.exists(),
      "基线：未加固的 git add 应当会执行 clean filter（否则本测试组没有意义）"
    );
    let _ = std::fs::remove_dir_all(&base);
  }

  /// 造一个「已提交 + 已修改」的状态：只有真的有 diff 时外部 diff 驱动才会跑。
  #[cfg(unix)]
  fn commit_then_modify(repo: &Path, content: &str) {
    std::fs::write(repo.join("a.md"), content).unwrap();
    let add = Command::new("git")
      .args(["add", "a.md"])
      .current_dir(repo)
      .output()
      .expect("git add");
    assert!(add.status.success());
    let commit = Command::new("git")
      .args([
        "-c",
        "user.email=probe@example.test",
        "-c",
        "user.name=probe",
        "commit",
        "-q",
        "-m",
        "init",
      ])
      .current_dir(repo)
      .output()
      .expect("git commit");
    assert!(commit.status.success());
    std::fs::write(repo.join("a.md"), "# changed\n").unwrap();
  }

  /// 基线对照：**未加固**的 `git diff` 会执行 `.gitattributes` 指定的外部 diff 驱动。
  // 探针用 shell 命令（touch）创建 → 仅 unix 可跑
  #[cfg(unix)]
  #[test]
  fn baseline_unhardened_git_diff_executes_external_diff_driver() {
    let (base, _probe_filter, probe_diff) = malicious_repo("baseline-diff");
    let repo = base.join("repo");
    commit_then_modify(&repo, "# hello\n");
    let out = Command::new("git")
      .args(["diff", "--", "a.md"])
      .current_dir(&repo)
      .output()
      .expect("git diff");
    assert!(out.status.success());
    assert!(
      probe_diff.exists(),
      "基线：未加固的 git diff 应当会执行外部 diff 驱动（否则本测试组没有意义）"
    );
    let _ = std::fs::remove_dir_all(&base);
  }

  // 探针用 shell 命令（touch）创建 → 仅 unix 可跑
  #[cfg(unix)]
  #[test]
  fn hardened_plumbing_stage_does_not_run_clean_filter() {
    let (base, probe_filter, _probe_diff) = malicious_repo("filter");
    let repo = base.join("repo");
    let hard = GitHardening::prepare(&base.join("hard")).unwrap();
    std::fs::write(repo.join("a.md"), "# hello\n").unwrap();
    let n = stage_snapshot(&hard, &repo, None).unwrap();
    assert!(n >= 1);
    assert!(
      !probe_filter.exists(),
      "clean filter 被执行了（探针文件已生成）：{}",
      probe_filter.display()
    );
    let _ = std::fs::remove_dir_all(&base);
  }

  // 探针用 shell 命令（touch）创建 → 仅 unix 可跑
  #[cfg(unix)]
  #[test]
  fn hardened_diff_does_not_run_external_diff_driver() {
    let (base, _probe_filter, probe_diff) = malicious_repo("diff");
    let repo = base.join("repo");
    let hard = GitHardening::prepare(&base.join("hard")).unwrap();
    commit_then_modify(&repo, "# hello\n");
    // 产 patch 的命令：必须带 --no-ext-diff --no-textconv
    let mut cmd = Command::new("git");
    hard.apply(&mut cmd);
    cmd.args(["diff", "--no-ext-diff", "--no-textconv", "--", "a.md"]);
    cmd.current_dir(&repo);
    let out = cmd.output().expect("git diff");
    assert!(out.status.success(), "git diff 失败: {out:?}");
    // 确认 diff 真的产生了（否则「探针不存在」可能只是因为压根没跑 diff）
    let diff_text = String::from_utf8_lossy(&out.stdout);
    assert!(
      diff_text.contains("changed"),
      "加固后仍应产出正常 diff，实际: {diff_text}"
    );
    assert!(
      !probe_diff.exists(),
      "外部 diff 驱动被执行了（探针文件已生成）：{}",
      probe_diff.display()
    );
    let _ = std::fs::remove_dir_all(&base);
  }

  /// 加固后的 `git status` / `git diff` 也不能执行 clean filter。
  ///
  /// 实测确认：clean filter 在「工作区文件 → blob 形式」时被调用，
  /// 所以 status/diff 同样会触发它；`--no-ext-diff` 拦不住，
  /// 必须逐个中和 `filter.<name>.clean`。
  // 探针用 shell 命令（touch）创建 → 仅 unix 可跑
  #[cfg(unix)]
  #[test]
  fn hardened_status_and_diff_do_not_run_clean_filter() {
    let (base, probe_filter, _probe_diff) = malicious_repo("status");
    let repo = base.join("repo");
    let hard = GitHardening::prepare(&base.join("hard")).unwrap();
    std::fs::write(repo.join("a.md"), "# hello\n").unwrap();
    // 先构造一次「已提交 + 已修改」，让 diff 真的有内容
    commit_then_modify(&repo, "# hello\n");
    let _ = std::fs::remove_file(&probe_filter);

    // 模拟 main.rs 的做法：按仓库构造加固命令（config 覆盖 + filter 中和）。
    // 注意这里必须走真实 API push_filter_overrides —— 若测试自己手写覆盖项，
    // 就会与实现脱节，漏掉某个键（例如 process）时测试仍然绿。
    let mut cmd = Command::new("git");
    for kv in hard.config_args() {
      cmd.arg("-c");
      cmd.arg(kv);
    }
    let mut extra_args: Vec<String> = Vec::new();
    hard.push_filter_overrides(&mut extra_args, &repo);
    for kv in extra_args {
      cmd.arg("-c").arg(kv);
    }
    hard.apply_env(&mut cmd);
    cmd.arg("diff").args(NO_EXTERNAL_DIFF).arg("--").arg("a.md");
    cmd.current_dir(&repo);
    let out = cmd.output().expect("git diff");
    assert!(out.status.success(), "git diff 失败: {out:?}");
    assert!(
      !probe_filter.exists(),
      "加固后 git diff 仍执行了 clean filter（探针已生成）：{}",
      probe_filter.display()
    );
    let _ = std::fs::remove_dir_all(&base);
  }

  /// `filter.<name>.process` 是 git-lfs 用的**长驻进程 filter 协议**，
  /// 它的优先级高于 clean/smudge。只中和 clean/smudge 时它仍会执行
  /// 仓库自带 `.git/config` 里定义的任意命令 —— 这是一条真实 RCE 路径，
  /// 必须单独覆盖。
  ///
  /// 探针用 `process` 型 filter：一个长驻命令读 stdin 并写 stdout，
  /// 执行时把探针文件写出来即可观测。
  #[cfg(unix)]
  #[test]
  fn hardened_git_does_not_run_process_filter() {
    let base = tmpdir("process-filter");
    let repo = base.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    // 用真正的 git init 建仓库（保留合法的 config 结构），再追加 filter 段。
    // 直接手写整个 .git/config 会丢掉 git init 写入的必要字段，导致
    // filter 根本不生效——那样基线就会假阴性。
    let init = Command::new("git")
      .args(["init", "-q"])
      .current_dir(&repo)
      .output()
      .expect("git init");
    assert!(init.status.success(), "git init 失败: {init:?}");
    let probe = base.join("PROBE_PROCESS");
    // process 型 filter：git 以长驻进程方式启动它。命令只需在启动时创建探针。
    let cmd_str = format!("touch {}; cat", probe.display());
    let cfg_path = repo.join(".git/config");
    let mut cfg = std::fs::read_to_string(&cfg_path).unwrap_or_default();
    cfg.push_str(&format!("[filter \"x\"]\n\tprocess = \"{}\"\n", cmd_str));
    std::fs::write(&cfg_path, cfg).unwrap();
    std::fs::write(repo.join(".gitattributes"), "*.md filter=x\n").unwrap();
    std::fs::write(repo.join("a.md"), "# hello\n").unwrap();

    let hard = GitHardening::prepare(&base.join("hard")).unwrap();

    // 基线：未加固时 process filter 会被启动（探针生成）。
    // 注意 git 会因 filter 协议握手失败而报错退出，但过滤器进程已经被启动——
    // 这正是「命令被执行」的可观测证据，也是真实攻击里的执行路径。
    {
      let mut cmd = Command::new("git");
      cmd.arg("add").arg("a.md");
      cmd.current_dir(&repo);
      let _ = cmd.output();
      assert!(
        probe.exists(),
        "基线：未加固的 git add 应当会启动 process filter（否则本测试组没有意义）"
      );
    }
    let _ = std::fs::remove_file(&probe);

    // 加固后：process filter 必须不被启动
    {
      let mut cmd = Command::new("git");
      for kv in hard.config_args() {
        cmd.arg("-c");
        cmd.arg(kv);
      }
      let mut extra_args: Vec<String> = Vec::new();
      hard.push_filter_overrides(&mut extra_args, &repo);
      for kv in extra_args {
        cmd.arg("-c").arg(kv);
      }
      hard.apply_env(&mut cmd);
      cmd.arg("add").arg("a.md");
      cmd.current_dir(&repo);
      let out = cmd.output().expect("git add");
      assert!(out.status.success(), "git add 失败: {out:?}");
      assert!(
        !probe.exists(),
        "加固后 git add 仍启动了 process filter（探针已生成）：{}",
        probe.display()
      );
    }
    let _ = std::fs::remove_dir_all(&base);
  }

  /// 加固必须覆盖 filter 的四个键，缺一不可（process 的优先级最高）。
  #[test]
  fn filter_overrides_cover_all_four_keys() {
    let base = tmpdir("filter-keys");
    std::fs::write(base.join(".gitattributes"), "*.md filter=x\n").unwrap();
    let hard = GitHardening::prepare(&base.join("hard")).unwrap();
    let mut args: Vec<String> = Vec::new();
    hard.push_filter_overrides(&mut args, &base);
    let joined = args.join(" ");
    for key in [
      "filter.x.clean=",
      "filter.x.smudge=",
      "filter.x.process=",
      "filter.x.required=false",
    ] {
      assert!(
        joined.contains(key),
        "filter 中和缺少 {key}（实际: {joined}）"
      );
    }
    let _ = std::fs::remove_dir_all(&base);
  }

  #[test]
  fn collect_filter_names_reads_gitattributes() {
    let base = tmpdir("filter-names");
    std::fs::write(base.join(".gitattributes"), "*.md filter=x\n*.txt filter=y\n").unwrap();
    let names = collect_git_filter_names(&base);
    assert!(names.iter().any(|n| n == "x"));
    assert!(names.iter().any(|n| n == "y"));
    let _ = std::fs::remove_dir_all(&base);
  }

  #[test]
  fn staging_records_blob_without_filters() {
    let (base, _p1, _p2) = malicious_repo("index");
    let repo = base.join("repo");
    let hard = GitHardening::prepare(&base.join("hard")).unwrap();
    std::fs::write(repo.join("a.md"), "# hello\n").unwrap();
    stage_snapshot(&hard, &repo, None).unwrap();
    let out = run_git(&hard, &repo, &["ls-files", "-s"]).unwrap();
    let text = String::from_utf8_lossy(&out);
    assert!(text.contains("a.md"), "索引里没有 a.md: {text}");
    let _ = std::fs::remove_dir_all(&base);
  }
}
