use crate::error::Result;

const SERVICE: &str = "hint.desktop";

fn entry(provider: &str) -> Result<keyring::Entry> {
    Ok(keyring::Entry::new(SERVICE, provider)?)
}

pub fn save(provider: &str, key: &str) -> Result<()> {
    entry(provider)?.set_password(key)?;
    Ok(())
}

pub fn get(provider: &str) -> Result<String> {
    Ok(entry(provider)?.get_password()?)
}

/// 是否已保存 Key，**区分「未配置」与「keyring 故障」**。
///
/// - `Ok(true)`：已保存；
/// - `Ok(false)`：未配置（keyring 里没有这条记录，`NoEntry`）；
/// - `Err(..)`：keyring 本身不可用（服务异常、权限、损坏）。
///
/// 旧实现把三类都压成 `false`：keyring 故障时界面提示「请先填 API Key」，
/// 用户反复重填也存不进去，真正的错误被吞掉。
pub fn has_reporting(provider: &str) -> Result<bool> {
    match keyring::Entry::new(SERVICE, provider).and_then(|entry| entry.get_password()) {
        Ok(_) => Ok(true),
        Err(keyring::Error::NoEntry) => Ok(false),
        Err(error) => Err(error.into()),
    }
}

/// 兼容旧调用点的布尔版：未配置与 keyring 故障都返回 `false`，
/// 但故障会记一条 WARN（不再完全静默）。需要区分两类时用 [`has_reporting`]。
pub fn has(provider: &str) -> bool {
    match has_reporting(provider) {
        Ok(found) => found,
        Err(error) => {
            tracing::warn!(%error, provider, "读取 Key 失败（keyring 异常），按未配置处理");
            false
        }
    }
}

#[allow(dead_code)]
pub fn delete(provider: &str) -> Result<()> {
    entry(provider)?.delete_credential()?;
    Ok(())
}
