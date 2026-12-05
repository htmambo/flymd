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
}
