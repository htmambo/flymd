use ring::signature::{UnparsedPublicKey, ED25519};
use sha2::{Digest, Sha256};
use std::time::Duration;

fn pins() -> &'static str {
    option_env!("FLYMD_DISTRIBUTION_KEYS").unwrap_or("").trim()
}

fn verify(keys: &str, payload: &[u8], signature: &str) -> Result<(), String> {
    let sig = hex::decode(signature.trim()).map_err(|_| "签名格式无效")?;
    for key in keys.split(',') {
        let public = hex::decode(key.trim()).map_err(|_| "构建公钥无效")?;
        if UnparsedPublicKey::new(&ED25519, public)
            .verify(payload, &sig)
            .is_ok()
        {
            return Ok(());
        }
    }
    Err("分发签名验证失败".into())
}

#[tauri::command]
pub fn verify_market(text: String, signature: String) -> Result<(), String> {
    if pins().is_empty() {
        return Err("未配置市场签名公钥".into());
    }
    let message = format!("flymd-market-v1\n{:x}", Sha256::digest(text.as_bytes()));
    verify(pins(), message.as_bytes(), &signature)
}

pub async fn verify_release(
    release: &super::GhRelease,
    client: &reqwest::Client,
) -> Result<(), String> {
    if pins().is_empty() {
        return Ok(());
    }
    let asset = release
        .assets
        .iter()
        .find(|a| a.name == "flymd-release.json")
        .ok_or("缺少签名清单")?;
    if asset.size.unwrap_or(u64::MAX) > 65536
        || !asset
            .browser_download_url
            .starts_with("https://github.com/htmambo/flymd/releases/download/")
    {
        return Err("更新清单来源或大小无效".into());
    }
    #[derive(serde::Deserialize)]
    struct Manifest {
        payload: String,
        signature: String,
    }
    #[derive(serde::Deserialize)]
    struct Release {
        tag: String,
        files: std::collections::HashMap<String, String>,
    }
    let manifest: Manifest = client
        .get(&asset.browser_download_url)
        .timeout(Duration::from_secs(10))
        .send()
        .await
        .and_then(|r| r.error_for_status())
        .map_err(|e| e.to_string())?
        .json()
        .await
        .map_err(|e| e.to_string())?;
    let message = format!("flymd-release-v1\n{}", manifest.payload);
    verify(pins(), message.as_bytes(), &manifest.signature)?;
    let signed: Release = serde_json::from_str(&manifest.payload).map_err(|e| e.to_string())?;
    if signed.tag != release.tag_name {
        return Err("发布版本与签名不一致".into());
    }
    for file in &release.assets {
        if file.name == asset.name || file.name == "index.json.sig" {
            continue;
        }
        let digest = super::digest_sha256_hex(file.digest.as_deref()).ok_or("缺少文件摘要")?;
        if signed.files.get(&file.name) != Some(&digest) {
            return Err(format!("发布文件与签名不一致: {}", file.name));
        }
    }
    Ok(())
}

#[test]
fn validates_rotation_and_rejects_changed_payload() {
    use ring::signature::{Ed25519KeyPair, KeyPair};
    let key = Ed25519KeyPair::from_seed_unchecked(&[7; 32]).unwrap();
    let pins = format!("{},{}", "00".repeat(32), hex::encode(key.public_key()));
    let signature = hex::encode(key.sign(b"flymd-release-v1\n{}").as_ref());
    assert!(verify(&pins, b"flymd-release-v1\n{}", &signature).is_ok());
    assert!(verify(&pins, b"flymd-market-v1\n{}", &signature).is_err());
    assert!(verify(&pins, b"flymd-release-v1\n{}", "").is_err());
    assert!(verify(&"00".repeat(32), b"flymd-release-v1\n{}", &signature).is_err());
}
