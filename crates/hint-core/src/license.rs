//! 激活客户端核心：设备码、Ed25519 凭证验签、离线状态机与本地持久化。
//!
//! ## 设计要点
//!
//! - **设备码三要素**（Windows）：`MachineGuid` + 系统盘卷序列号 + CPU 型号，
//!   拼串后 SHA-256，取前 32 位小写 hex 作为 `device_id`，完整 64 位作为指纹快照。
//!   任一来源读取失败都降级为空串——宁可设备码退化，也不能因为某项注册表读不到
//!   就让整个应用起不来。
//! - **凭证完全离线可验**：激活码兑换/试用/联网校验都返回服务端 Ed25519 签名的
//!   credential，签名覆盖 `hint|device_id|expiry|source|issued_at`。客户端内置公钥，
//!   验签通过且 product/device_id 匹配才认账，因此断网也能判定有效状态。
//! - **离线宽限 7 天**：每次成功联网（激活/试用/校验）刷新 `last_online_ok_at`；
//!   连续离线超过 7 天进入 `network_required`，必须重新联网校验。
//! - **时钟回拨防线**：`last_seen_clock` 只前进不后退；本地时钟比它早 24 小时以上
//!   视为回拨，进入 `network_required`（否则改系统时间就能白嫖过期凭证）。
//! - **凭证落盘加密**：Windows 下 `license.json` 用 DPAPI（CurrentUser + 固定
//!   entropy）加密；换用户/换机复制后无法解密，按凭证无效处理并备份 `.bad`
//!   （原始内容保留）。旧版本明文文件加载成功后立即加密重写（迁移）。
//! - **网络失败 ≠ 凭证无效**：超时/5xx/解析失败一律是 `Network`/`ServerError`
//!   （可重试），绝不因此清除本地凭证；只有服务端明确 `valid:false` 或本地验签
//!   不过才判定无效。
//!
//! 重装恢复（`restore()`）走服务端 `/api/device_status`：本地没有凭证或凭证被判
//! 无效时，按设备码向服务端要回一份新签凭证——这是换机重装后唯一的恢复通道
//! （激活码一次性，不能重放）。

use base64::Engine as _;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;
use std::time::{SystemTime, UNIX_EPOCH};

/// 内置公钥（raw 32 字节 base64）。开发/E2E 可用 `HINT_LICENSE_PUBKEY_B64` 覆盖。
const BUILTIN_PUBKEY_B64: &str = "LS/y2Cy7Uekaun6wCdzsGSMEL5p+Wql6z7BzM20622Y=";

/// 激活服务默认地址；`HINT_ACTIVATE_BASE_URL` 可覆盖（开发/E2E）。
const DEFAULT_BASE_URL: &str = "https://activate.lxseek.com/hint";

/// 本地状态文件名（放在 data_dir 下）。
const STATE_FILE: &str = "license.json";

/// 损坏状态文件的备份后缀。
const STATE_FILE_BAD: &str = "license.json.bad";

/// 离线宽限：from 最后一次成功联网起 7 天。
const OFFLINE_GRACE_SECS: i64 = 7 * 86_400;

/// 时钟回拨容忍：本地时钟早于 last_seen_clock 超过 24 小时即视为回拨。
const CLOCK_ROLLBACK_TOLERANCE_SECS: i64 = 86_400;

/// 单次网络请求总超时。
const HTTP_TIMEOUT: Duration = Duration::from_secs(10);

/// 当前客户端版本（随包版本走，服务端用于观测/兼容）。
fn client_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

/// 可注入时钟：返回 unix 秒。生产用系统时钟，单测注入假时钟。
type ClockFn = Arc<dyn Fn() -> i64 + Send + Sync>;

fn system_clock_now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// 激活相关错误。Display 全部为中文，壳层可直接展示。
#[derive(Debug, thiserror::Error)]
pub enum LicenseError {
    /// 网络不可达/超时（可重试，不代表凭证无效）。
    #[error("网络错误：{0}")]
    Network(String),
    /// 激活码格式/内容无效。
    #[error("激活码无效")]
    InvalidCode,
    /// 激活码已被使用（一次性）。
    #[error("激活码已被使用")]
    AlreadyUsed,
    /// 激活码已过期。
    #[error("激活码已过期")]
    CodeExpired,
    /// 本设备试用已使用过。
    #[error("试用已使用过")]
    TrialUsed,
    /// 服务端限流。
    #[error("请求过于频繁，请稍后再试")]
    RateLimited,
    /// 设备被服务端拒绝（设备标识无效，或试用 IP 配额/请求来源受限）。
    #[error("设备校验未通过，或请求来源/试用名额受限")]
    DeviceRejected,
    /// 服务端错误（5xx/响应异常/验签失败等，可重试）。
    #[error("服务器错误：{0}")]
    ServerError(String),
    /// 本地状态文件读写失败。
    #[error("本地存储错误：{0}")]
    Storage(String),
}

/// 激活状态快照。字段 camelCase 过 IPC，前端直接消费。
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LicenseStatus {
    /// "trial"|"active"|"network_required"|"expired"|"unactivated"|"invalid"
    pub state: String,
    /// "activation_code"|"trial"|""（无凭证时为空）
    pub source: String,
    /// unix 秒，0=无
    pub expire_at: i64,
    /// 剩余天数，向上取整；未激活/已过期=0
    pub days_left: i64,
    /// 32 位小写 hex
    pub device_id: String,
    /// XXXX-XXXX-XXXX-XXXX（大写）
    pub device_id_display: String,
    /// 最后一次成功联网校验的 unix 秒，0=从未
    pub last_online_ok_at: i64,
    /// 中文说明
    pub message: String,
}

/// 服务端签发的凭证。与 wire 协议同形（snake_case），序列化后原样回传服务端。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Credential {
    pub v: u8,
    pub product: String,
    pub device_id: String,
    pub expiry: i64,
    pub source: String,
    pub issued_at: i64,
    /// base64（64 字节 Ed25519 detached 签名）
    pub sig: String,
}

/// 落盘的本地状态。字段按协议保持 snake_case。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct StoredState {
    #[serde(default)]
    credential: Option<Credential>,
    #[serde(default)]
    fingerprint: String,
    #[serde(default)]
    last_seen_clock: i64,
    #[serde(default)]
    last_online_ok_at: i64,
}

/// 设备身份三件套（构造时算一次，之后只读）。
#[derive(Debug, Clone)]
struct DeviceIdentity {
    /// 32 位小写 hex
    id: String,
    /// 64 位小写 hex（完整 SHA-256，用于指纹漂移检测）
    fingerprint: String,
    /// XXXX-XXXX-XXXX-XXXX
    display: String,
}

/// 激活客户端。内部 `Mutex` 保护可变状态，`Send + Sync`，供 AppState 长期持有。
pub struct LicenseManager {
    inner: Mutex<StoredState>,
    data_dir: PathBuf,
    ident: DeviceIdentity,
    pubkey: [u8; 32],
    base_url: String,
    client: reqwest::Client,
    clock: ClockFn,
}

impl LicenseManager {
    /// 读本地状态构造；不联网。
    pub fn new(data_dir: &Path) -> Self {
        Self::new_internal(
            data_dir,
            Arc::new(system_clock_now),
            device_identity(),
            load_public_key(),
            load_base_url(),
        )
    }

    /// 内部构造：时钟/设备/公钥/地址全部可注入，单测用。
    fn new_internal(
        data_dir: &Path,
        clock: ClockFn,
        ident: DeviceIdentity,
        pubkey: [u8; 32],
        base_url: String,
    ) -> Self {
        let (state, plaintext_migrated) = load_state(data_dir);
        let manager = Self {
            inner: Mutex::new(state),
            data_dir: data_dir.to_path_buf(),
            ident,
            pubkey,
            base_url: base_url.trim_end_matches('/').to_string(),
            client: reqwest::Client::builder()
                .timeout(HTTP_TIMEOUT)
                .build()
                .unwrap_or_else(|_| reqwest::Client::new()),
            clock,
        };
        // 旧版本明文状态：加载成功后立即加密重写（Windows）。
        if plaintext_migrated && cfg!(windows) {
            let state = manager.lock_state().clone();
            if let Err(err) = manager.persist(&state) {
                tracing::warn!(error = %err, "迁移明文激活状态失败");
            }
        }
        manager
    }

    /// 同步状态计算（可能推进 last_seen_clock 并落盘）。
    pub fn status(&self) -> LicenseStatus {
        let now = (self.clock)();
        let mut state = self.lock_state();
        let mut changed = false;
        if now > state.last_seen_clock {
            state.last_seen_clock = now;
            changed = true;
        }
        let status = self.compute_status(&state, now);
        if changed && let Err(err) = self.persist(&state) {
            tracing::warn!(error = %err, "写入激活状态失败（status 路径）");
        }
        status
    }

    /// trial/active 为 true。
    pub fn is_usable(&self) -> bool {
        matches!(self.status().state.as_str(), "trial" | "active")
    }

    /// 展示用设备码：前 16 位按 4 分组加横线（大写）。
    pub fn device_id_display(&self) -> String {
        self.ident.display.clone()
    }

    /// 用激活码激活（联网）。
    pub async fn activate(&self, code: &str) -> Result<LicenseStatus, LicenseError> {
        let code = code.trim();
        if code.is_empty() {
            return Err(LicenseError::InvalidCode);
        }
        let body = serde_json::json!({
            "code": code,
            "device_id": self.ident.id,
            "client_version": client_version(),
        });
        let resp = self.post_json("/api/activate_by_code", body).await?;
        self.accept_credential_response(&resp)
    }

    /// 开始试用（联网，一设备一次）。
    pub async fn start_trial(&self) -> Result<LicenseStatus, LicenseError> {
        let body = serde_json::json!({
            "device_id": self.ident.id,
            "client_version": client_version(),
        });
        let resp = self.post_json("/api/trial", body).await?;
        self.accept_credential_response(&resp)
    }

    /// 立即联网校验：刷新 last_online_ok_at；服务端续期凭证验签后持久化。
    pub async fn verify_now(&self) -> Result<LicenseStatus, LicenseError> {
        // 先快照再 await，别把锁带进网络等待。
        let credential = {
            let state = self.lock_state();
            state.credential.clone()
        };
        let Some(credential) = credential else {
            // 本地没有凭证，没什么可校验的。
            return Ok(self.status());
        };

        let body = serde_json::json!({
            "device_id": self.ident.id,
            "credential": credential,
        });
        let resp = self.post_json("/api/verify", body).await?;
        check_business_code(&resp)?;

        let valid = resp.get("valid").and_then(|v| v.as_bool()).unwrap_or(false);
        if !valid {
            // 服务端明确判定无效（撤销/密钥轮换等）：清除本地凭证，回到未激活。
            let now = (self.clock)();
            let mut state = self.lock_state();
            let prev = state.clone();
            state.credential = None;
            state.fingerprint.clear();
            state.last_online_ok_at = now;
            if now > state.last_seen_clock {
                state.last_seen_clock = now;
            }
            if let Err(err) = self.persist(&state) {
                *state = prev;
                return Err(err);
            }
            let mut status = self.compute_status(&state, now);
            let server_msg = resp
                .get("message")
                .and_then(|m| m.as_str())
                .unwrap_or("")
                .trim();
            status.message = if server_msg.is_empty() {
                "服务器判定当前激活凭证无效，请重新激活".to_string()
            } else {
                format!("服务器判定当前激活凭证无效：{server_msg}，请重新激活")
            };
            return Ok(status);
        }

        // valid=true：有续期凭证就验签后落盘；没有就只刷新在线时间。
        let renewed = match resp.get("credential") {
            Some(value) if !value.is_null() => {
                let cred: Credential = serde_json::from_value(value.clone())
                    .map_err(|e| LicenseError::ServerError(format!("续期凭证格式错误：{e}")))?;
                if !verify_credential(&cred, &self.ident.id, &self.pubkey) {
                    return Err(LicenseError::ServerError(
                        "服务器返回的续期凭证验签失败".to_string(),
                    ));
                }
                Some(cred)
            }
            _ => None,
        };

        let now = (self.clock)();
        let mut state = self.lock_state();
        let prev = state.clone();
        if let Some(cred) = renewed {
            state.credential = Some(cred);
            state.fingerprint = self.ident.fingerprint.clone();
        }
        state.last_online_ok_at = now;
        if now > state.last_seen_clock {
            state.last_seen_clock = now;
        }
        if let Err(err) = self.persist(&state) {
            *state = prev;
            return Err(err);
        }
        Ok(self.compute_status(&state, now))
    }

    // ------------------------------------------------------------------
    // 内部工具
    // ------------------------------------------------------------------

    fn lock_state(&self) -> MutexGuard<'_, StoredState> {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// 服务端成功响应 → 验签 → 持久化。
    fn accept_credential_response(
        &self,
        resp: &serde_json::Value,
    ) -> Result<LicenseStatus, LicenseError> {
        check_business_code(resp)?;
        let value = resp
            .get("credential")
            .ok_or_else(|| LicenseError::ServerError("服务器响应缺少激活凭证".to_string()))?;
        let cred: Credential = serde_json::from_value(value.clone())
            .map_err(|e| LicenseError::ServerError(format!("激活凭证格式错误：{e}")))?;
        if !verify_credential(&cred, &self.ident.id, &self.pubkey) {
            return Err(LicenseError::ServerError(
                "服务器返回的激活凭证验签失败".to_string(),
            ));
        }
        self.install_credential(cred)
    }

    /// 安装一份已验签凭证：刷新在线时间，落盘后返回最新状态。
    fn install_credential(&self, cred: Credential) -> Result<LicenseStatus, LicenseError> {
        let now = (self.clock)();
        let mut state = self.lock_state();
        let prev = state.clone();
        state.credential = Some(cred);
        state.fingerprint = self.ident.fingerprint.clone();
        state.last_online_ok_at = now;
        if now > state.last_seen_clock {
            state.last_seen_clock = now;
        }
        if let Err(err) = self.persist(&state) {
            *state = prev;
            return Err(err);
        }
        Ok(self.compute_status(&state, now))
    }

    /// 重装恢复：按设备码向服务端查询并取回一份新签凭证。
    ///
    /// - `active:true` → 凭证验签（签名/product/device_id）后持久化，刷新
    ///   `last_online_ok_at` / `last_seen_clock`，返回最新状态；
    /// - `active:false` → 服务端认为该设备无有效权益，本地状态原样返回（不清凭证）；
    /// - 请求层失败（网络/5xx/解析）→ `Network`（可重试），**绝不改动本地状态**。
    ///
    /// 场景：换机重装后激活码已一次性用掉，靠设备码从服务端恢复。
    pub async fn restore(&self) -> Result<LicenseStatus, LicenseError> {
        let body = serde_json::json!({ "device_id": self.ident.id });
        let resp = self
            .post_json("/api/device_status", body)
            .await
            // 本方法的契约把请求层失败统一归为 Network（可重试）；业务码仍走下方映射。
            .map_err(|err| match err {
                LicenseError::ServerError(message) => LicenseError::Network(message),
                other => other,
            })?;
        check_business_code(&resp)?;

        let active = resp
            .get("active")
            .and_then(|value| value.as_bool())
            .unwrap_or(false);
        if !active {
            return Ok(self.status());
        }

        let value = resp
            .get("credential")
            .filter(|value| !value.is_null())
            .ok_or_else(|| LicenseError::ServerError("服务器响应缺少激活凭证".to_string()))?;
        let cred: Credential = serde_json::from_value(value.clone())
            .map_err(|e| LicenseError::ServerError(format!("激活凭证格式错误：{e}")))?;
        if !verify_credential(&cred, &self.ident.id, &self.pubkey) {
            return Err(LicenseError::ServerError(
                "服务器返回的恢复凭证验签失败".to_string(),
            ));
        }
        self.install_credential(cred)
    }

    /// 状态机核心（纯计算，不落盘）。判定顺序按协议：
    /// 无凭证 → unactivated；验签/设备/指纹不符 → invalid；时钟回拨 → network_required；
    /// 过期 → expired；否则 trial/active；离线超 7 天 → network_required。
    fn compute_status(&self, state: &StoredState, now: i64) -> LicenseStatus {
        let base =
            |state_name: &str, source: &str, expire_at: i64, days_left: i64, message: String| {
                LicenseStatus {
                    state: state_name.to_string(),
                    source: source.to_string(),
                    expire_at,
                    days_left,
                    device_id: self.ident.id.clone(),
                    device_id_display: self.ident.display.clone(),
                    last_online_ok_at: state.last_online_ok_at,
                    message,
                }
            };

        let Some(cred) = state.credential.as_ref() else {
            return base(
                "unactivated",
                "",
                0,
                0,
                "尚未激活，请输入激活码或开始试用".to_string(),
            );
        };

        if !verify_credential(cred, &self.ident.id, &self.pubkey) {
            return base(
                "invalid",
                "",
                cred.expiry,
                0,
                "激活凭证无效（签名或产品/设备不匹配），请重新激活".to_string(),
            );
        }
        if state.fingerprint != self.ident.fingerprint {
            return base(
                "invalid",
                "",
                cred.expiry,
                0,
                "设备指纹已变化，激活凭证与当前设备不匹配，请重新激活".to_string(),
            );
        }
        if now < state.last_seen_clock - CLOCK_ROLLBACK_TOLERANCE_SECS {
            return base(
                "network_required",
                &cred.source,
                cred.expiry,
                0,
                "检测到系统时间被回拨，需要联网校验后才能继续使用".to_string(),
            );
        }
        if cred.expiry <= now {
            return base(
                "expired",
                &cred.source,
                cred.expiry,
                0,
                "激活已过期，请重新激活".to_string(),
            );
        }

        let days_left = (cred.expiry - now + 86_399) / 86_400;
        if now - state.last_online_ok_at > OFFLINE_GRACE_SECS {
            return base(
                "network_required",
                &cred.source,
                cred.expiry,
                days_left,
                "已连续离线超过 7 天，需要联网校验后才能继续使用".to_string(),
            );
        }

        let state_name = if cred.source == "trial" {
            "trial"
        } else {
            "active"
        };
        let label = if state_name == "trial" {
            "试用中"
        } else {
            "已激活"
        };
        base(
            state_name,
            &cred.source,
            cred.expiry,
            days_left,
            format!("{label}，剩余 {days_left} 天"),
        )
    }

    /// JSON POST，统一错误口径：网络层失败→Network；5xx/解析失败→ServerError。
    async fn post_json(
        &self,
        path: &str,
        body: serde_json::Value,
    ) -> Result<serde_json::Value, LicenseError> {
        let url = format!("{}{}", self.base_url, path);
        let resp = self
            .client
            .post(&url)
            .json(&body)
            .send()
            .await
            .map_err(|e| LicenseError::Network(format!("{e}")))?;
        let http_status = resp.status();
        let text = resp
            .text()
            .await
            .map_err(|e| LicenseError::Network(format!("读取响应失败：{e}")))?;
        match serde_json::from_str::<serde_json::Value>(&text) {
            Ok(value) => Ok(value),
            Err(_) => {
                if http_status.is_server_error() {
                    Err(LicenseError::ServerError(format!(
                        "服务器返回 HTTP {http_status}"
                    )))
                } else {
                    Err(LicenseError::ServerError(format!(
                        "服务器响应无法解析（HTTP {http_status}）"
                    )))
                }
            }
        }
    }

    /// 原子写（tmp+rename）。tmp 带 pid 后缀，多实例并发时不互相踩。
    /// Windows 下写入前先经 DPAPI 加密（见 `encode_state`）。
    fn persist(&self, state: &StoredState) -> Result<(), LicenseError> {
        std::fs::create_dir_all(&self.data_dir)
            .map_err(|e| LicenseError::Storage(format!("创建数据目录失败：{e}")))?;
        let path = self.data_dir.join(STATE_FILE);
        let tmp = self
            .data_dir
            .join(format!("{STATE_FILE}.tmp.{}", std::process::id()));
        let payload = encode_state(state)?;
        std::fs::write(&tmp, payload)
            .map_err(|e| LicenseError::Storage(format!("写入临时文件失败：{e}")))?;
        std::fs::rename(&tmp, &path).map_err(|e| {
            let _ = std::fs::remove_file(&tmp);
            LicenseError::Storage(format!("替换状态文件失败：{e}"))
        })?;
        Ok(())
    }
}

// ----------------------------------------------------------------------
// 本地状态读写
// ----------------------------------------------------------------------

/// 读取本地状态；文件缺失/损坏都不算错误。返回 (状态, 是否旧明文格式)。
/// 解密失败/损坏时备份为 `.bad`（保留原内容）并按未激活处理。
fn load_state(data_dir: &Path) -> (StoredState, bool) {
    let path = data_dir.join(STATE_FILE);
    let Ok(text) = std::fs::read_to_string(&path) else {
        return (StoredState::default(), false);
    };
    match decode_state(&text) {
        Some((state, plaintext)) => (state, plaintext),
        None => {
            tracing::warn!("激活状态文件无法解析或解密，已备份为 .bad 并重置");
            let bad = data_dir.join(STATE_FILE_BAD);
            let _ = std::fs::remove_file(&bad);
            let _ = std::fs::rename(&path, &bad);
            (StoredState::default(), false)
        }
    }
}

// ----------------------------------------------------------------------
// 落盘编解码
//
// Windows 下整个状态结构序列化后用 DPAPI（CurrentUser + 固定 entropy）加密，
// 以 `{"enc":"dpapi","v":1,"data":"<base64>"}` 包装落盘：换用户/换机复制文件后
// 解不开，按凭证无效处理。其它平台保持明文 JSON（仅编译/测试用途）。
// 旧版本明文 JSON 仍可解析，加载后由调用方立即加密重写（迁移）。
// ----------------------------------------------------------------------

/// 密文包装的格式标记。
const WRAPPER_ENC: &str = "dpapi";
/// 密文包装的版本号（为将来换密钥/算法留余地）。
const WRAPPER_VERSION: u32 = 1;

/// DPAPI 附加熵：绑定本产品，别的程序拿到密文也不能直接解。
#[cfg(windows)]
const DPAPI_ENTROPY: &[u8] = b"hint-license-v1";

#[derive(Serialize, Deserialize)]
struct EncryptedWrapper {
    enc: String,
    v: u32,
    data: String,
}

/// 状态 → 落盘文本。Windows 加密为包装 JSON；其它平台明文。
fn encode_state(state: &StoredState) -> Result<String, LicenseError> {
    let plain = serde_json::to_vec(state)
        .map_err(|e| LicenseError::Storage(format!("序列化状态失败：{e}")))?;
    #[cfg(windows)]
    {
        let cipher = dpapi_encrypt(&plain)
            .map_err(|e| LicenseError::Storage(format!("加密激活状态失败：{e}")))?;
        let wrapper = EncryptedWrapper {
            enc: WRAPPER_ENC.to_string(),
            v: WRAPPER_VERSION,
            data: base64::engine::general_purpose::STANDARD.encode(cipher),
        };
        serde_json::to_string_pretty(&wrapper)
            .map_err(|e| LicenseError::Storage(format!("序列化状态失败：{e}")))
    }
    #[cfg(not(windows))]
    {
        String::from_utf8(plain).map_err(|e| LicenseError::Storage(format!("序列化状态失败：{e}")))
    }
}

/// 落盘文本 → 状态。返回 (状态, 是否旧明文格式)；无法解析/解密 → None。
fn decode_state(text: &str) -> Option<(StoredState, bool)> {
    let value: serde_json::Value = serde_json::from_str(text).ok()?;
    if value.get("enc").and_then(|enc| enc.as_str()) == Some(WRAPPER_ENC) {
        let data = value.get("data")?.as_str()?;
        let cipher = base64::engine::general_purpose::STANDARD
            .decode(data)
            .ok()?;
        let plain = dpapi_decrypt(&cipher).ok()?;
        let state = serde_json::from_slice(&plain).ok()?;
        Some((state, false))
    } else {
        // 旧版本明文格式：调用方在 Windows 下会立即加密重写（迁移）。
        let state = serde_json::from_value(value).ok()?;
        Some((state, true))
    }
}

// ----------------------------------------------------------------------
// Windows DPAPI
// ----------------------------------------------------------------------

#[cfg(windows)]
fn dpapi_encrypt(plain: &[u8]) -> Result<Vec<u8>, String> {
    dpapi_call(plain, true)
}

#[cfg(windows)]
fn dpapi_decrypt(cipher: &[u8]) -> Result<Vec<u8>, String> {
    dpapi_call(cipher, false)
}

/// 非 Windows 无 DPAPI：密文一律解不开（按损坏处理），明文兜底由编码层负责。
#[cfg(not(windows))]
fn dpapi_decrypt(_cipher: &[u8]) -> Result<Vec<u8>, String> {
    Err("当前平台不支持 DPAPI".to_string())
}

#[cfg(windows)]
fn dpapi_call(input: &[u8], protect: bool) -> Result<Vec<u8>, String> {
    use windows::Win32::Foundation::{HLOCAL, LocalFree};
    use windows::Win32::Security::Cryptography::{
        CRYPT_INTEGER_BLOB, CRYPTPROTECT_UI_FORBIDDEN, CryptProtectData, CryptUnprotectData,
    };
    use windows::core::PCWSTR;

    let input_blob = CRYPT_INTEGER_BLOB {
        cbData: input.len() as u32,
        pbData: input.as_ptr() as *mut u8,
    };
    let entropy_blob = CRYPT_INTEGER_BLOB {
        cbData: DPAPI_ENTROPY.len() as u32,
        pbData: DPAPI_ENTROPY.as_ptr() as *mut u8,
    };
    let mut output = CRYPT_INTEGER_BLOB::default();
    unsafe {
        let result = if protect {
            CryptProtectData(
                &input_blob,
                PCWSTR::null(),
                Some(&entropy_blob),
                None,
                None,
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        } else {
            CryptUnprotectData(
                &input_blob,
                None,
                Some(&entropy_blob),
                None,
                None,
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        };
        if let Err(err) = result {
            return Err(format!("DPAPI 调用失败：{err}"));
        }
        let bytes = std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec();
        // 输出缓冲由 DPAPI 通过 LocalAlloc 分配，必须 LocalFree。
        let _ = LocalFree(Some(HLOCAL(output.pbData as *mut core::ffi::c_void)));
        Ok(bytes)
    }
}

// ----------------------------------------------------------------------
// 凭证验签
// ----------------------------------------------------------------------

/// 签名载荷（UTF-8）：`hint|{device_id}|{expiry}|{source}|{issued_at}`。
fn credential_payload(cred: &Credential) -> String {
    format!(
        "hint|{}|{}|{}|{}",
        cred.device_id, cred.expiry, cred.source, cred.issued_at
    )
}

/// 完整校验：结构字段合法 + product 匹配 + 设备匹配 + Ed25519 验签。
fn verify_credential(cred: &Credential, expected_device: &str, pubkey: &[u8; 32]) -> bool {
    if cred.v != 1 || cred.product != "hint" || cred.device_id != expected_device {
        return false;
    }
    if cred.source != "activation_code" && cred.source != "trial" {
        return false;
    }
    if cred.expiry <= 0 {
        return false;
    }
    let Ok(verifying_key) = ed25519_dalek::VerifyingKey::from_bytes(pubkey) else {
        return false;
    };
    let Ok(raw) = base64::engine::general_purpose::STANDARD.decode(cred.sig.as_bytes()) else {
        return false;
    };
    if raw.len() != 64 {
        return false;
    }
    let mut sig_bytes = [0u8; 64];
    sig_bytes.copy_from_slice(&raw);
    let signature = ed25519_dalek::Signature::from_bytes(&sig_bytes);
    verifying_key
        .verify_strict(credential_payload(cred).as_bytes(), &signature)
        .is_ok()
}

/// 读取公钥：`HINT_LICENSE_PUBKEY_B64` 优先，解析失败回落到内置公钥。
fn load_public_key() -> [u8; 32] {
    let builtin = decode_pubkey(BUILTIN_PUBKEY_B64).expect("内置公钥必须是合法 base64/32 字节");
    let Ok(env_value) = std::env::var("HINT_LICENSE_PUBKEY_B64") else {
        return builtin;
    };
    let env_value = env_value.trim();
    if env_value.is_empty() {
        return builtin;
    }
    match decode_pubkey(env_value) {
        Some(key) => {
            tracing::warn!("使用 HINT_LICENSE_PUBKEY_B64 覆盖内置激活公钥");
            key
        }
        None => {
            tracing::warn!("HINT_LICENSE_PUBKEY_B64 非法，回落到内置公钥");
            builtin
        }
    }
}

fn decode_pubkey(b64: &str) -> Option<[u8; 32]> {
    let raw = base64::engine::general_purpose::STANDARD
        .decode(b64.trim())
        .ok()?;
    if raw.len() != 32 {
        return None;
    }
    let mut key = [0u8; 32];
    key.copy_from_slice(&raw);
    Some(key)
}

fn load_base_url() -> String {
    let raw = std::env::var("HINT_ACTIVATE_BASE_URL")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| DEFAULT_BASE_URL.to_string());
    raw.trim().trim_end_matches('/').to_string()
}

// ----------------------------------------------------------------------
// 业务码映射
// ----------------------------------------------------------------------

/// 服务端业务码 → 客户端错误。0 表示成功。
fn check_business_code(resp: &serde_json::Value) -> Result<(), LicenseError> {
    let code = resp.get("code").and_then(|c| c.as_i64()).unwrap_or(-1);
    let message = resp
        .get("message")
        .and_then(|m| m.as_str())
        .unwrap_or("")
        .trim();
    match code {
        0 => Ok(()),
        1 => Err(LicenseError::InvalidCode),
        2 => Err(LicenseError::AlreadyUsed),
        3 => Err(LicenseError::CodeExpired),
        5 => Err(LicenseError::TrialUsed),
        6 => Err(LicenseError::RateLimited),
        7 => Err(LicenseError::DeviceRejected),
        other => Err(LicenseError::ServerError(if message.is_empty() {
            format!("服务器返回错误码 {other}")
        } else {
            format!("服务器错误（{other}）：{message}")
        })),
    }
}

// ----------------------------------------------------------------------
// 设备码
// ----------------------------------------------------------------------

/// 由三要素推导设备身份（纯函数，可单测）。
///
/// `device_id` = SHA-256("guid|volume|cpu") 小写 hex 前 32 位；
/// `fingerprint` = 完整 64 位 hex；`display` = 前 16 位按 4 分组加横线（大写）。
fn device_identity_from_parts(guid: &str, volume_serial: &str, cpu: &str) -> DeviceIdentity {
    let mut hasher = Sha256::new();
    hasher.update(format!("{guid}|{volume_serial}|{cpu}").as_bytes());
    let fingerprint = hex::encode(hasher.finalize());
    let id = fingerprint[..32].to_string();
    DeviceIdentity {
        display: display_from_id(&id),
        id,
        fingerprint,
    }
}

fn display_from_id(id: &str) -> String {
    let up = id.to_ascii_uppercase();
    format!("{}-{}-{}-{}", &up[0..4], &up[4..8], &up[8..12], &up[12..16])
}

/// 读取本机设备身份。逐项降级为空串，绝不让注册表/API 失败阻断启动。
fn device_identity() -> DeviceIdentity {
    #[cfg(windows)]
    {
        let guid = machine_guid().unwrap_or_default();
        let volume = system_volume_serial()
            .map(|serial| serial.to_string())
            .unwrap_or_default();
        let cpu = cpu_name().unwrap_or_default();
        device_identity_from_parts(guid.trim(), &volume, cpu.trim())
    }
    #[cfg(not(windows))]
    {
        let host = std::env::var("HOSTNAME")
            .or_else(|_| std::env::var("COMPUTERNAME"))
            .unwrap_or_default();
        let user = std::env::var("USER")
            .or_else(|_| std::env::var("USERNAME"))
            .unwrap_or_default();
        device_identity_from_parts(host.trim(), user.trim(), "")
    }
}

#[cfg(windows)]
fn machine_guid() -> Option<String> {
    use winreg::RegKey;
    use winreg::enums::HKEY_LOCAL_MACHINE;
    let hklm = RegKey::predef(HKEY_LOCAL_MACHINE);
    let key = hklm.open_subkey("SOFTWARE\\Microsoft\\Cryptography").ok()?;
    key.get_value::<String, _>("MachineGuid").ok()
}

#[cfg(windows)]
fn cpu_name() -> Option<String> {
    use winreg::RegKey;
    use winreg::enums::HKEY_LOCAL_MACHINE;
    let hklm = RegKey::predef(HKEY_LOCAL_MACHINE);
    let key = hklm
        .open_subkey("HARDWARE\\DESCRIPTION\\System\\CentralProcessor\\0")
        .ok()?;
    key.get_value::<String, _>("ProcessorNameString").ok()
}

/// 系统盘卷序列号（`GetVolumeInformationW`）。`SystemDrive` 缺失时按 `C:` 兜底。
#[cfg(windows)]
fn system_volume_serial() -> Option<u32> {
    use windows::Win32::Storage::FileSystem::GetVolumeInformationW;
    use windows::core::PCWSTR;

    let drive = std::env::var("SystemDrive").unwrap_or_else(|_| "C:".to_string());
    let root = format!("{drive}\\");
    let wide: Vec<u16> = root.encode_utf16().chain(std::iter::once(0)).collect();
    let mut serial: u32 = 0;
    unsafe {
        GetVolumeInformationW(
            PCWSTR::from_raw(wide.as_ptr()),
            None,
            Some(&mut serial as *mut u32),
            None,
            None,
            None,
        )
        .ok()?;
    }
    Some(serial)
}

// ----------------------------------------------------------------------
// 测试
// ----------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicI64, Ordering};

    /// 测试基准时刻（2027-01-15 左右）。
    const T0: i64 = 1_800_000_000;
    /// 测试设备：固定 32 位 hex，夹具凭证均按它签发。
    const TEST_DEVICE: &str = "0123456789abcdef0123456789abcdef";
    const TEST_FINGERPRINT: &str =
        "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    /// 测试公钥（node:crypto 生成的测试密钥对，非生产密钥）。
    const TEST_PUBKEY_B64: &str = "MlGn2/3rsW25OVLxA9LmlkGV0kjwSukOHG6oPpcpys0=";

    // 以下凭证由 node:crypto 用测试私钥签发，签名载荷 hint|device|expiry|source|issued_at。
    const FIXTURE_VALID_TRIAL: &str = r#"{
      "v": 1,
      "product": "hint",
      "device_id": "0123456789abcdef0123456789abcdef",
      "expiry": 1800259200,
      "source": "trial",
      "issued_at": 1799999000,
      "sig": "UENmwukyNkpRVdakZ1U3ERbq9L1UiHXAVIUmQQTkOYAj+h8Oa34AYwUi4aMBUQLpZgQEa3xr1yhng7AnEZOZAQ=="
    }"#;
    const FIXTURE_VALID_ACTIVE: &str = r#"{
      "v": 1,
      "product": "hint",
      "device_id": "0123456789abcdef0123456789abcdef",
      "expiry": 1802592000,
      "source": "activation_code",
      "issued_at": 1799999000,
      "sig": "Mi8hxt4qONnqwa9QTVzEmOOS5mKKVYg0R7omkGHwquQAX1tlJyzIH73GPt1setSr2vB1BIb+U7MDc6uMsCjmBA=="
    }"#;
    const FIXTURE_EXPIRED: &str = r#"{
      "v": 1,
      "product": "hint",
      "device_id": "0123456789abcdef0123456789abcdef",
      "expiry": 1799999990,
      "source": "activation_code",
      "issued_at": 1791360000,
      "sig": "2rcp1nUUuwKKJRcp/FF1Pu7nhBmgQEtB5KWcLAosxwFYRVkHDSbiP9IZSIldwkICsmtUDr/q1vs5Sn4kUdEzBw=="
    }"#;
    const FIXTURE_SHORT_EXPIRY: &str = r#"{
      "v": 1,
      "product": "hint",
      "device_id": "0123456789abcdef0123456789abcdef",
      "expiry": 1800003600,
      "source": "activation_code",
      "issued_at": 1799999000,
      "sig": "lNj4aGx6KCWgcNxRuh7fObeA3MRJaZnYxjcR8pXXVOJFaYI7t224160tG6Z2iogOLOFdSHJ1auRiqzEIC5dMDQ=="
    }"#;
    const FIXTURE_WRONG_DEVICE: &str = r#"{
      "v": 1,
      "product": "hint",
      "device_id": "ffffffffffffffffffffffffffffffff",
      "expiry": 1802592000,
      "source": "activation_code",
      "issued_at": 1799999000,
      "sig": "SI6dqunSliHfGGBfbf2MtYeXYzAYiurPf40YNgaY6b0LUCAWwaZngqUpWbaaeNsrf5k+4s4cN/btfBCeBoFDBg=="
    }"#;
    const FIXTURE_WRONG_PRODUCT: &str = r#"{
      "v": 1,
      "product": "other",
      "device_id": "0123456789abcdef0123456789abcdef",
      "expiry": 1802592000,
      "source": "activation_code",
      "issued_at": 1799999000,
      "sig": "Mi8hxt4qONnqwa9QTVzEmOOS5mKKVYg0R7omkGHwquQAX1tlJyzIH73GPt1setSr2vB1BIb+U7MDc6uMsCjmBA=="
    }"#;
    const FIXTURE_BAD_SOURCE: &str = r#"{
      "v": 1,
      "product": "hint",
      "device_id": "0123456789abcdef0123456789abcdef",
      "expiry": 1802592000,
      "source": "weird",
      "issued_at": 1799999000,
      "sig": "hnTyIpmadyF1WbbnAw2e7BGsc7SvUGGvW+0gN4166FoPS5PcmUiilJMADL/HNR9B3gqzoUxVQ2VjsZA3sEfRBQ=="
    }"#;

    #[derive(Clone)]
    struct TestClock(Arc<AtomicI64>);

    impl TestClock {
        fn new(t: i64) -> Self {
            Self(Arc::new(AtomicI64::new(t)))
        }
        fn set(&self, t: i64) {
            self.0.store(t, Ordering::SeqCst);
        }
        fn get(&self) -> i64 {
            self.0.load(Ordering::SeqCst)
        }
    }

    fn test_ident() -> DeviceIdentity {
        DeviceIdentity {
            id: TEST_DEVICE.to_string(),
            fingerprint: TEST_FINGERPRINT.to_string(),
            display: display_from_id(TEST_DEVICE),
        }
    }

    fn test_pubkey() -> [u8; 32] {
        decode_pubkey(TEST_PUBKEY_B64).expect("测试公钥必须合法")
    }

    fn test_manager(dir: &Path, clock: &TestClock) -> LicenseManager {
        test_manager_at(dir, clock, "http://127.0.0.1:9")
    }

    fn test_manager_at(dir: &Path, clock: &TestClock, base_url: &str) -> LicenseManager {
        let clock = clock.clone();
        LicenseManager::new_internal(
            dir,
            Arc::new(move || clock.get()),
            test_ident(),
            test_pubkey(),
            base_url.to_string(),
        )
    }

    fn fixture(json: &str) -> Credential {
        serde_json::from_str(json).expect("夹具 JSON 必须可解析")
    }

    fn read_state_file(dir: &Path) -> StoredState {
        let text = std::fs::read_to_string(dir.join(STATE_FILE)).expect("状态文件应存在");
        let (state, _) = decode_state(&text).expect("状态文件必须可解析");
        state
    }

    // ---------------- 验签 ----------------

    #[test]
    fn credential_signature_valid() {
        assert!(verify_credential(
            &fixture(FIXTURE_VALID_TRIAL),
            TEST_DEVICE,
            &test_pubkey()
        ));
        assert!(verify_credential(
            &fixture(FIXTURE_VALID_ACTIVE),
            TEST_DEVICE,
            &test_pubkey()
        ));
    }

    #[test]
    fn credential_tampered_rejected() {
        let mut cred = fixture(FIXTURE_VALID_ACTIVE);
        cred.expiry += 86400;
        assert!(!verify_credential(&cred, TEST_DEVICE, &test_pubkey()));

        let mut cred = fixture(FIXTURE_VALID_ACTIVE);
        cred.sig = "AAAA".to_string();
        assert!(!verify_credential(&cred, TEST_DEVICE, &test_pubkey()));
    }

    #[test]
    fn credential_wrong_device_rejected() {
        // 签名本身有效，但凭证是给别的设备的。
        assert!(!verify_credential(
            &fixture(FIXTURE_WRONG_DEVICE),
            TEST_DEVICE,
            &test_pubkey()
        ));
        // 本机凭证拿去校验别的设备也不行。
        assert!(!verify_credential(
            &fixture(FIXTURE_VALID_ACTIVE),
            "ffffffffffffffffffffffffffffffff",
            &test_pubkey()
        ));
    }

    #[test]
    fn credential_wrong_product_rejected() {
        assert!(!verify_credential(
            &fixture(FIXTURE_WRONG_PRODUCT),
            TEST_DEVICE,
            &test_pubkey()
        ));
    }

    #[test]
    fn credential_bad_source_rejected() {
        assert!(!verify_credential(
            &fixture(FIXTURE_BAD_SOURCE),
            TEST_DEVICE,
            &test_pubkey()
        ));
    }

    // ---------------- 状态机 ----------------

    #[test]
    fn status_unactivated_on_fresh_dir() {
        let dir = tempfile::tempdir().unwrap();
        let clock = TestClock::new(T0);
        let mgr = test_manager(dir.path(), &clock);
        let status = mgr.status();
        assert_eq!(status.state, "unactivated");
        assert_eq!(status.source, "");
        assert_eq!(status.expire_at, 0);
        assert_eq!(status.days_left, 0);
        assert_eq!(status.device_id, TEST_DEVICE);
        assert_eq!(status.device_id_display, "0123-4567-89AB-CDEF");
        assert_eq!(status.last_online_ok_at, 0);
        assert!(status.message.contains("激活"));
        assert!(!mgr.is_usable());
    }

    #[test]
    fn status_machine_trial_active_expired() {
        let dir = tempfile::tempdir().unwrap();
        let clock = TestClock::new(T0);
        let mgr = test_manager(dir.path(), &clock);

        let trial = mgr
            .install_credential(fixture(FIXTURE_VALID_TRIAL))
            .unwrap();
        assert_eq!(trial.state, "trial");
        assert_eq!(trial.source, "trial");
        assert_eq!(trial.days_left, 3);
        assert_eq!(trial.expire_at, T0 + 3 * 86_400);
        assert_eq!(trial.last_online_ok_at, T0);
        assert!(mgr.is_usable());

        let active = mgr
            .install_credential(fixture(FIXTURE_VALID_ACTIVE))
            .unwrap();
        assert_eq!(active.state, "active");
        assert_eq!(active.source, "activation_code");
        assert_eq!(active.days_left, 30);
        assert!(mgr.is_usable());

        clock.set(T0 + 30 * 86_400 + 1);
        let expired = mgr.status();
        assert_eq!(expired.state, "expired");
        assert_eq!(expired.days_left, 0);
        assert_eq!(expired.expire_at, T0 + 30 * 86_400);
        assert!(!mgr.is_usable());
    }

    #[test]
    fn expired_fixture_installs_as_expired() {
        let dir = tempfile::tempdir().unwrap();
        let clock = TestClock::new(T0);
        let mgr = test_manager(dir.path(), &clock);
        let status = mgr.install_credential(fixture(FIXTURE_EXPIRED)).unwrap();
        assert_eq!(status.state, "expired");
    }

    #[test]
    fn days_left_rounds_up() {
        let dir = tempfile::tempdir().unwrap();
        let clock = TestClock::new(T0);
        let mgr = test_manager(dir.path(), &clock);
        // 距到期 3600 秒 → 向上取整为 1 天。
        let status = mgr
            .install_credential(fixture(FIXTURE_SHORT_EXPIRY))
            .unwrap();
        assert_eq!(status.days_left, 1);
    }

    #[test]
    fn offline_grace_boundary_at_seven_days() {
        let dir = tempfile::tempdir().unwrap();
        let clock = TestClock::new(T0);
        let mgr = test_manager(dir.path(), &clock);
        mgr.install_credential(fixture(FIXTURE_VALID_ACTIVE))
            .unwrap();

        // 第 7 天整：仍在宽限内（> 7 天才要求联网）。
        clock.set(T0 + OFFLINE_GRACE_SECS);
        assert_eq!(mgr.status().state, "active");

        // 第 7 天 + 1 秒：进入 network_required。
        clock.set(T0 + OFFLINE_GRACE_SECS + 1);
        let status = mgr.status();
        assert_eq!(status.state, "network_required");
        assert!(status.message.contains("离线"));
        assert!(!mgr.is_usable());
    }

    #[test]
    fn clock_rollback_requires_network() {
        let dir = tempfile::tempdir().unwrap();
        let clock = TestClock::new(T0);
        let mgr = test_manager(dir.path(), &clock);
        mgr.install_credential(fixture(FIXTURE_VALID_TRIAL))
            .unwrap();

        // 回拨 1 小时：容忍范围内，仍正常。
        clock.set(T0 - 3_600);
        assert_eq!(mgr.status().state, "trial");

        // 回拨超过 24 小时：判定为时钟异常。
        clock.set(T0 - CLOCK_ROLLBACK_TOLERANCE_SECS - 1);
        let status = mgr.status();
        assert_eq!(status.state, "network_required");
        assert!(status.message.contains("时间"));
    }

    #[test]
    fn invalid_credential_state_on_device_mismatch() {
        let dir = tempfile::tempdir().unwrap();
        let clock = TestClock::new(T0);
        let mgr = test_manager(dir.path(), &clock);
        let status = mgr
            .install_credential(fixture(FIXTURE_WRONG_DEVICE))
            .unwrap();
        assert_eq!(status.state, "invalid");
        assert!(status.message.contains("无效"));
        assert!(!mgr.is_usable());
    }

    // ---------------- 持久化 ----------------

    #[test]
    fn persistence_roundtrip() {
        let dir = tempfile::tempdir().unwrap();
        let clock = TestClock::new(T0);
        {
            let mgr = test_manager(dir.path(), &clock);
            mgr.install_credential(fixture(FIXTURE_VALID_ACTIVE))
                .unwrap();
        }
        // 重新构造（模拟重启）：状态从磁盘恢复。
        let mgr2 = test_manager(dir.path(), &clock);
        let status = mgr2.status();
        assert_eq!(status.state, "active");
        assert_eq!(status.days_left, 30);
        assert_eq!(status.expire_at, T0 + 30 * 86_400);
        assert_eq!(status.last_online_ok_at, T0);
    }

    #[test]
    fn corrupted_state_file_backs_up_and_resets() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join(STATE_FILE), "{not json").unwrap();
        let clock = TestClock::new(T0);
        let mgr = test_manager(dir.path(), &clock);
        assert_eq!(mgr.status().state, "unactivated");
        let bad = dir.path().join(STATE_FILE_BAD);
        assert!(bad.exists(), "损坏文件应备份为 .bad");
        assert_eq!(std::fs::read_to_string(bad).unwrap(), "{not json");
    }

    #[test]
    fn fingerprint_mismatch_invalidates() {
        let dir = tempfile::tempdir().unwrap();
        let clock = TestClock::new(T0);
        {
            let mgr = test_manager(dir.path(), &clock);
            mgr.install_credential(fixture(FIXTURE_VALID_ACTIVE))
                .unwrap();
        }
        // 篡改指纹快照，模拟换机/复制数据。
        let mut state = read_state_file(dir.path());
        state.fingerprint = "ff".repeat(32);
        std::fs::write(dir.path().join(STATE_FILE), encode_state(&state).unwrap()).unwrap();
        let mgr2 = test_manager(dir.path(), &clock);
        let status = mgr2.status();
        assert_eq!(status.state, "invalid");
        assert!(status.message.contains("指纹"));
    }

    #[test]
    fn last_seen_clock_advances_only_forward() {
        let dir = tempfile::tempdir().unwrap();
        let clock = TestClock::new(T0);
        let mgr = test_manager(dir.path(), &clock);
        mgr.install_credential(fixture(FIXTURE_VALID_TRIAL))
            .unwrap();

        clock.set(T0 + 100);
        mgr.status();
        assert_eq!(read_state_file(dir.path()).last_seen_clock, T0 + 100);

        // 小回拨：last_seen_clock 不后退。
        clock.set(T0 + 50);
        mgr.status();
        assert_eq!(read_state_file(dir.path()).last_seen_clock, T0 + 100);
    }

    // ---------------- 设备码 ----------------

    #[test]
    fn device_identity_is_deterministic() {
        let a = device_identity_from_parts("guid-1", "123456", "cpu-x");
        let b = device_identity_from_parts("guid-1", "123456", "cpu-x");
        assert_eq!(a.id, b.id);
        assert_eq!(a.fingerprint, b.fingerprint);
        assert_eq!(a.id.len(), 32);
        assert_eq!(a.fingerprint.len(), 64);
        assert!(
            a.id.chars()
                .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
        );
        assert!(a.fingerprint.starts_with(&a.id));

        let c = device_identity_from_parts("guid-1", "123456", "cpu-y");
        assert_ne!(a.id, c.id, "任一要素变化都应改变设备码");
    }

    #[test]
    fn device_display_groups_of_four() {
        let ident = device_identity_from_parts("g", "1", "c");
        let display = &ident.display;
        assert_eq!(display.len(), 19);
        let parts: Vec<&str> = display.split('-').collect();
        assert_eq!(parts.len(), 4);
        assert!(parts.iter().all(|p| p.len() == 4));
        assert_eq!(display.to_ascii_uppercase(), *display);
    }

    // ---------------- 错误与序列化 ----------------

    #[test]
    fn error_display_is_chinese() {
        assert_eq!(LicenseError::InvalidCode.to_string(), "激活码无效");
        assert_eq!(LicenseError::AlreadyUsed.to_string(), "激活码已被使用");
        assert_eq!(LicenseError::CodeExpired.to_string(), "激活码已过期");
        assert_eq!(LicenseError::TrialUsed.to_string(), "试用已使用过");
        assert_eq!(
            LicenseError::RateLimited.to_string(),
            "请求过于频繁，请稍后再试"
        );
        assert_eq!(
            LicenseError::DeviceRejected.to_string(),
            "设备校验未通过，或请求来源/试用名额受限"
        );
        assert_eq!(
            LicenseError::Network("连接失败".into()).to_string(),
            "网络错误：连接失败"
        );
        assert_eq!(
            LicenseError::ServerError("500".into()).to_string(),
            "服务器错误：500"
        );
        assert_eq!(
            LicenseError::Storage("磁盘满".into()).to_string(),
            "本地存储错误：磁盘满"
        );
    }

    #[test]
    fn business_code_mapping() {
        let cases = [
            (0, None),
            (1, Some("激活码无效")),
            (2, Some("激活码已被使用")),
            (3, Some("激活码已过期")),
            (5, Some("试用已使用过")),
            (6, Some("请求过于频繁，请稍后再试")),
            (7, Some("设备校验未通过，或请求来源/试用名额受限")),
        ];
        for (code, expected) in cases {
            let resp = serde_json::json!({ "code": code });
            match (check_business_code(&resp), expected) {
                (Ok(()), None) => {}
                (Err(err), Some(msg)) => assert_eq!(err.to_string(), msg),
                other => panic!("错误码 {code} 映射不符：{other:?}"),
            }
        }
        let unknown = check_business_code(&serde_json::json!({ "code": 99, "message": "boom" }));
        assert!(matches!(unknown, Err(LicenseError::ServerError(_))));
    }

    #[test]
    fn status_serializes_camel_case() {
        let dir = tempfile::tempdir().unwrap();
        let clock = TestClock::new(T0);
        let mgr = test_manager(dir.path(), &clock);
        let json = serde_json::to_value(mgr.status()).unwrap();
        for key in [
            "state",
            "source",
            "expireAt",
            "daysLeft",
            "deviceId",
            "deviceIdDisplay",
            "lastOnlineOkAt",
            "message",
        ] {
            assert!(json.get(key).is_some(), "缺字段 {key}");
        }
    }

    // ---------------- 网络失败不误判 ----------------

    #[test]
    fn manager_is_send_sync() {
        fn assert_send_sync<T: Send + Sync>() {}
        assert_send_sync::<LicenseManager>();
    }

    #[tokio::test]
    async fn activate_empty_code_rejected_without_network() {
        let dir = tempfile::tempdir().unwrap();
        let clock = TestClock::new(T0);
        let mgr = test_manager(dir.path(), &clock);
        assert!(matches!(
            mgr.activate("   ").await,
            Err(LicenseError::InvalidCode)
        ));
    }

    #[tokio::test]
    async fn network_failure_is_not_invalid_credential() {
        let dir = tempfile::tempdir().unwrap();
        let clock = TestClock::new(T0);
        let mgr = test_manager(dir.path(), &clock);

        // 端口 9 上没有服务，连接必然失败。
        let err = mgr.activate("SOME-CODE").await.expect_err("应该网络失败");
        assert!(
            matches!(err, LicenseError::Network(_) | LicenseError::ServerError(_)),
            "网络失败不能映射为凭证错误：{err:?}"
        );
        assert_eq!(
            mgr.status().state,
            "unactivated",
            "网络失败不得改动本地状态"
        );
    }

    #[tokio::test]
    async fn verify_network_failure_keeps_credential() {
        let dir = tempfile::tempdir().unwrap();
        let clock = TestClock::new(T0);
        let mgr = test_manager(dir.path(), &clock);
        mgr.install_credential(fixture(FIXTURE_VALID_ACTIVE))
            .unwrap();

        let err = mgr.verify_now().await.expect_err("应该网络失败");
        assert!(matches!(
            err,
            LicenseError::Network(_) | LicenseError::ServerError(_)
        ));
        assert_eq!(
            mgr.status().state,
            "active",
            "联网失败后本地凭证必须继续可用"
        );
    }

    #[tokio::test]
    async fn verify_without_credential_returns_unactivated() {
        let dir = tempfile::tempdir().unwrap();
        let clock = TestClock::new(T0);
        let mgr = test_manager(dir.path(), &clock);
        let status = mgr.verify_now().await.unwrap();
        assert_eq!(status.state, "unactivated");
    }

    /// 服务端 verify 权威化：本地凭证 expiry 已过，但服务端 valid:true + 新凭证
    /// （设备记录仍有效）→ 客户端必须接受新凭证落盘并回到可用状态。
    #[tokio::test]
    async fn verify_accepts_renewed_credential_after_local_expiry() {
        let dir = tempfile::tempdir().unwrap();
        let clock = TestClock::new(T0);
        let body = format!(r#"{{"code":0,"valid":true,"credential":{FIXTURE_VALID_ACTIVE}}}"#);
        let (base, handle) = spawn_mock_http(200, &body);
        let mgr = test_manager_at(dir.path(), &clock, &base);
        // 本地装一份已过期凭证（expiry = T0 - 10），本地状态先判 expired。
        mgr.install_credential(fixture(FIXTURE_EXPIRED)).unwrap();
        assert_eq!(mgr.status().state, "expired");

        let status = mgr.verify_now().await.expect("服务端应放行续期");
        handle.join().unwrap();
        assert_eq!(status.state, "active");
        assert_eq!(status.days_left, 30);
        assert!(mgr.is_usable());

        // 新凭证已持久化：重启后仍是 active。
        let reloaded = test_manager(dir.path(), &clock);
        assert_eq!(reloaded.status().state, "active");
    }

    /// 服务端 verify 权威化：设备记录过期 → valid:false reason=expired，
    /// 客户端清凭证回未激活，并把服务端原因透出到 message。
    #[tokio::test]
    async fn verify_server_invalid_expired_clears_credential() {
        let dir = tempfile::tempdir().unwrap();
        let clock = TestClock::new(T0);
        let body = r#"{"code":0,"valid":false,"reason":"expired","message":"设备授权已过期"}"#;
        let (base, handle) = spawn_mock_http(200, body);
        let mgr = test_manager_at(dir.path(), &clock, &base);
        mgr.install_credential(fixture(FIXTURE_VALID_ACTIVE))
            .unwrap();

        let status = mgr
            .verify_now()
            .await
            .expect("valid:false 是业务结果不是错误");
        handle.join().unwrap();
        assert_eq!(status.state, "unactivated");
        assert!(
            status.message.contains("设备授权已过期"),
            "应透出服务端原因：{}",
            status.message
        );
        assert!(!mgr.is_usable());
        // 本地凭证已清除并落盘。
        assert!(read_state_file(dir.path()).credential.is_none());
    }

    // ---------------- 重装恢复 restore ----------------

    /// 单次请求的极简 mock HTTP 服务：返回固定状态码与 JSON 体。
    fn spawn_mock_http(status: u16, body: &str) -> (String, std::thread::JoinHandle<()>) {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("mock 端口绑定失败");
        let addr = listener.local_addr().expect("mock 地址");
        let body = body.to_string();
        let handle = std::thread::spawn(move || {
            let Ok((mut stream, _)) = listener.accept() else {
                return;
            };
            // 读到完整请求（头 + Content-Length 声明的体）再回包，避免 reqwest 写体被掐断。
            let mut data = Vec::new();
            let mut buf = [0u8; 2048];
            loop {
                match stream.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        data.extend_from_slice(&buf[..n]);
                        if let Some(pos) = data.windows(4).position(|w| w == b"\r\n\r\n") {
                            let headers =
                                String::from_utf8_lossy(&data[..pos]).to_ascii_lowercase();
                            let body_len = headers
                                .lines()
                                .find_map(|line| line.strip_prefix("content-length:"))
                                .and_then(|value| value.trim().parse::<usize>().ok())
                                .unwrap_or(0);
                            if data.len() >= pos + 4 + body_len {
                                break;
                            }
                        }
                    }
                    Err(_) => break,
                }
            }
            let reason = if status == 200 {
                "OK"
            } else {
                "Internal Server Error"
            };
            let response = format!(
                "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = stream.write_all(response.as_bytes());
            let _ = stream.flush();
        });
        (format!("http://{addr}"), handle)
    }

    fn device_status_body(active: bool, credential: Option<&str>) -> String {
        let credential = credential.unwrap_or("null");
        format!(
            r#"{{"code":0,"active":{active},"status":"active","expire_at":{},"source":"activation_code","credential":{credential}}}"#,
            T0 + 30 * 86_400
        )
    }

    #[tokio::test]
    async fn restore_active_installs_and_persists_credential() {
        let dir = tempfile::tempdir().unwrap();
        let clock = TestClock::new(T0);
        let (base, handle) =
            spawn_mock_http(200, &device_status_body(true, Some(FIXTURE_VALID_ACTIVE)));
        let mgr = test_manager_at(dir.path(), &clock, &base);
        let status = mgr.restore().await.unwrap();
        handle.join().unwrap();
        assert_eq!(status.state, "active");
        assert_eq!(status.days_left, 30);
        assert_eq!(status.last_online_ok_at, T0);
        assert!(mgr.is_usable());

        // 重启后仍在（持久化生效）。
        let reloaded = test_manager(dir.path(), &clock);
        assert_eq!(reloaded.status().state, "active");
    }

    #[tokio::test]
    async fn restore_inactive_returns_current_state() {
        let dir = tempfile::tempdir().unwrap();
        let clock = TestClock::new(T0);
        let (base, handle) =
            spawn_mock_http(200, r#"{"code":0,"active":false,"status":"unactivated"}"#);
        let mgr = test_manager_at(dir.path(), &clock, &base);
        let status = mgr.restore().await.unwrap();
        handle.join().unwrap();
        assert_eq!(status.state, "unactivated");
        assert!(!mgr.is_usable());
    }

    #[tokio::test]
    async fn restore_inactive_does_not_clear_local_credential() {
        let dir = tempfile::tempdir().unwrap();
        let clock = TestClock::new(T0);
        let (base, handle) = spawn_mock_http(200, r#"{"code":0,"active":false}"#);
        let mgr = test_manager_at(dir.path(), &clock, &base);
        mgr.install_credential(fixture(FIXTURE_VALID_ACTIVE))
            .unwrap();
        let status = mgr.restore().await.unwrap();
        handle.join().unwrap();
        assert_eq!(status.state, "active", "active:false 不得清除本地有效凭证");
    }

    #[tokio::test]
    async fn restore_missing_credential_is_server_error() {
        let dir = tempfile::tempdir().unwrap();
        let clock = TestClock::new(T0);
        let (base, handle) = spawn_mock_http(200, r#"{"code":0,"active":true}"#);
        let mgr = test_manager_at(dir.path(), &clock, &base);
        let err = mgr.restore().await.expect_err("缺 credential 应报错");
        handle.join().unwrap();
        assert!(matches!(err, LicenseError::ServerError(_)));
        assert_eq!(mgr.status().state, "unactivated", "失败不得改动本地状态");
    }

    #[tokio::test]
    async fn restore_bad_credential_rejected() {
        let dir = tempfile::tempdir().unwrap();
        let clock = TestClock::new(T0);
        let (base, handle) =
            spawn_mock_http(200, &device_status_body(true, Some(FIXTURE_WRONG_DEVICE)));
        let mgr = test_manager_at(dir.path(), &clock, &base);
        let err = mgr.restore().await.expect_err("错设备凭证应被拒");
        handle.join().unwrap();
        assert!(matches!(err, LicenseError::ServerError(_)));
        assert_eq!(mgr.status().state, "unactivated");
    }

    #[tokio::test]
    async fn restore_http_5xx_maps_network_and_keeps_state() {
        let dir = tempfile::tempdir().unwrap();
        let clock = TestClock::new(T0);
        let (base, handle) = spawn_mock_http(500, "oops");
        let mgr = test_manager_at(dir.path(), &clock, &base);
        mgr.install_credential(fixture(FIXTURE_VALID_ACTIVE))
            .unwrap();
        let err = mgr.restore().await.expect_err("5xx 应报错");
        handle.join().unwrap();
        assert!(
            matches!(err, LicenseError::Network(_)),
            "restore 契约要求 5xx 映射 Network：{err:?}"
        );
        assert_eq!(mgr.status().state, "active", "请求失败不得改动本地状态");
    }

    #[tokio::test]
    async fn restore_network_failure_keeps_state() {
        let dir = tempfile::tempdir().unwrap();
        let clock = TestClock::new(T0);
        let mgr = test_manager(dir.path(), &clock);
        mgr.install_credential(fixture(FIXTURE_VALID_ACTIVE))
            .unwrap();
        let err = mgr.restore().await.expect_err("拒连应报错");
        assert!(matches!(err, LicenseError::Network(_)));
        assert_eq!(mgr.status().state, "active", "网络失败不得改动本地状态");
    }

    #[tokio::test]
    async fn restore_business_error_code_maps() {
        let dir = tempfile::tempdir().unwrap();
        let clock = TestClock::new(T0);
        let (base, handle) = spawn_mock_http(200, r#"{"code":4,"message":"bad request"}"#);
        let mgr = test_manager_at(dir.path(), &clock, &base);
        let err = mgr.restore().await.expect_err("业务错误码应报错");
        handle.join().unwrap();
        assert!(matches!(err, LicenseError::ServerError(_)));
        assert_eq!(mgr.status().state, "unactivated");
    }

    // ---------------- DPAPI 落盘加密 ----------------

    #[cfg(windows)]
    #[test]
    fn dpapi_roundtrip() {
        let plain = b"hint license state payload";
        let cipher = dpapi_encrypt(plain).expect("DPAPI 加密失败");
        assert_ne!(cipher, plain);
        let back = dpapi_decrypt(&cipher).expect("DPAPI 解密失败");
        assert_eq!(back, plain);
    }

    #[cfg(windows)]
    #[test]
    fn dpapi_rejects_garbage() {
        assert!(dpapi_decrypt(&[0u8; 16]).is_err());
        // 篡改密文（翻转一个字节）也必须解不开。
        let cipher = dpapi_encrypt(b"payload").expect("加密失败");
        let mut tampered = cipher.clone();
        let last = tampered.len() - 1;
        tampered[last] ^= 0xFF;
        assert!(dpapi_decrypt(&tampered).is_err());
    }

    #[test]
    fn state_file_is_encrypted_on_windows() {
        let dir = tempfile::tempdir().unwrap();
        let clock = TestClock::new(T0);
        let mgr = test_manager(dir.path(), &clock);
        mgr.install_credential(fixture(FIXTURE_VALID_ACTIVE))
            .unwrap();
        let raw = std::fs::read_to_string(dir.path().join(STATE_FILE)).unwrap();
        if cfg!(windows) {
            let value: serde_json::Value = serde_json::from_str(&raw).unwrap();
            assert_eq!(
                value.get("enc").and_then(|v| v.as_str()),
                Some("dpapi"),
                "Windows 下落盘必须是 DPAPI 密文包装"
            );
            assert!(
                value.get("credential").is_none(),
                "密文包装里不得出现明文 credential 结构"
            );
        } else {
            // 非 Windows：明文兜底仍可解析。
            let state: StoredState = serde_json::from_str(&raw).unwrap();
            assert!(state.credential.is_some());
        }
        // 重新加载走解密路径，状态仍在。
        let reloaded = test_manager(dir.path(), &clock);
        assert_eq!(reloaded.status().state, "active");
    }

    #[test]
    fn plaintext_state_migrates_on_load() {
        let dir = tempfile::tempdir().unwrap();
        let clock = TestClock::new(T0);
        let state = StoredState {
            credential: Some(fixture(FIXTURE_VALID_ACTIVE)),
            fingerprint: TEST_FINGERPRINT.to_string(),
            last_seen_clock: T0,
            last_online_ok_at: T0,
        };
        // 模拟旧版本明文落盘。
        std::fs::write(
            dir.path().join(STATE_FILE),
            serde_json::to_string_pretty(&state).unwrap(),
        )
        .unwrap();

        let mgr = test_manager(dir.path(), &clock); // 构造即触发迁移
        assert_eq!(mgr.status().state, "active");

        let raw = std::fs::read_to_string(dir.path().join(STATE_FILE)).unwrap();
        if cfg!(windows) {
            let value: serde_json::Value = serde_json::from_str(&raw).unwrap();
            assert_eq!(
                value.get("enc").and_then(|v| v.as_str()),
                Some("dpapi"),
                "旧明文应在加载后立即加密重写"
            );
        } else {
            assert!(serde_json::from_str::<StoredState>(&raw).is_ok());
        }

        // 迁移后再次加载仍 active（加解密闭环）。
        let mgr2 = test_manager(dir.path(), &clock);
        assert_eq!(mgr2.status().state, "active");
    }

    #[test]
    fn corrupted_ciphertext_backs_up_and_resets() {
        let dir = tempfile::tempdir().unwrap();
        let original = r#"{"enc":"dpapi","v":1,"data":"AAAA"}"#;
        std::fs::write(dir.path().join(STATE_FILE), original).unwrap();
        let clock = TestClock::new(T0);
        let mgr = test_manager(dir.path(), &clock);
        assert_eq!(mgr.status().state, "unactivated");
        let bad = dir.path().join(STATE_FILE_BAD);
        assert!(bad.exists(), "损坏密文应备份为 .bad");
        assert_eq!(
            std::fs::read_to_string(bad).unwrap(),
            original,
            ".bad 必须保留原始损坏内容"
        );
    }

    #[test]
    fn decode_state_accepts_legacy_plaintext_and_rejects_junk() {
        let state = StoredState {
            credential: Some(fixture(FIXTURE_VALID_TRIAL)),
            fingerprint: TEST_FINGERPRINT.to_string(),
            last_seen_clock: T0,
            last_online_ok_at: T0,
        };
        let text = serde_json::to_string(&state).unwrap();
        let (decoded, was_plaintext) = decode_state(&text).expect("旧明文应可解析");
        assert!(was_plaintext);
        assert_eq!(decoded.credential, state.credential);

        assert!(decode_state("{not json").is_none());
        assert!(decode_state(r#"{"enc":"dpapi","v":1,"data":"!!!"}"#).is_none());
    }
}
