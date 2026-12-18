use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};

pub async fn write(target: PathBuf, content: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || replace(&target, content.as_bytes()))
        .await
        .map_err(|e| format!("join error: {e}"))?
        .map_err(|e| format!("原子写入失败: {e}"))
}

fn replace(target: &Path, bytes: &[u8]) -> io::Result<()> {
    let permissions = match fs::symlink_metadata(target) {
        Ok(meta) if meta.is_file() => {
            // rename 只检查父目录权限，先确认原文件也允许写入。
            fs::OpenOptions::new().write(true).open(target)?;
            Some(meta.permissions())
        }
        Ok(_) => {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "目标不是普通文件",
            ))
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => None,
        Err(e) => return Err(e),
    };
    let (tmp, mut file) = super::create_exclusive_sidecar(&target.with_extension("flymd.tmp"))?;
    let result = (move || {
        file.write_all(bytes)?;
        if let Some(mode) = permissions {
            file.set_permissions(mode)?;
        }
        file.sync_all()
    })()
    .and_then(|_| fs::rename(&tmp, target));
    if let Err(error) = result {
        let _ = fs::remove_file(tmp);
        return Err(error);
    }
    if let Some(dir) = target.parent().and_then(|p| fs::File::open(p).ok()) {
        let _ = dir.sync_all();
    }
    Ok(())
}

#[test]
fn create_replace_and_preserve_permissions() {
    let dir = std::env::temp_dir().join(super::gen_lock_token());
    fs::create_dir(&dir).unwrap();
    let note = dir.join("test.md");
    replace(&note, b"first").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&note, fs::Permissions::from_mode(0o640)).unwrap();
    }
    let before = fs::metadata(&note).unwrap().permissions();
    replace(&note, b"second").unwrap();
    assert_eq!(fs::metadata(&note).unwrap().permissions(), before);
    assert_eq!(fs::read(&note).unwrap(), b"second");
    assert!(replace(&dir, b"invalid").is_err());
    assert_eq!(dir.read_dir().unwrap().count(), 1);
    fs::remove_dir_all(dir).unwrap();
}
