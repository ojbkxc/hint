//! 大模型调用：三协议非流式 [`complete`] 与流式 [`stream`]。
//!
//! - OpenAI 兼容（DeepSeek / 通义 / 智谱 / Ollama / vLLM / one-api 等）：
//!   `POST {base}/chat/completions`，SSE 取 `choices[0].delta.content`；
//! - Anthropic Messages：`POST {base}/v1/messages`，SSE 取 `content_block_delta.delta.text`；
//! - Gemini：`POST {base}/v1beta/models/{model}:streamGenerateContent?alt=sse`，
//!   SSE 取 `candidates[0].content.parts[].text`。
//!
//! 历史消息统一按「面试官 = user 侧，我 = assistant/model 侧」映射。
//!
//! 首字前失败（连接被拒、超时、5xx、429）会自动重试一次；已经输出过文本
//! 再断开则不重试，只报「生成中断」，避免把重复内容推给用户。

use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use futures_util::StreamExt;
use futures_util::future::{Either, select};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::pin::pin;

use crate::error::{CoreError, Result};
use crate::settings::{ProviderKind, Settings};

/// 首字超时：从发起请求到收到**第一个**非空增量。
///
/// 实测推理模型（deepseek-v4.1-flash 被网关路由到 spark-x2.6-low）的首字
/// P99 ≈ 120 秒、最高 118 秒——原来「整条流 60 秒」会把正常请求判死。这里给
/// 150 秒覆盖实测尾部并留余量；首字前失败仍会自动重试一次。
const STREAM_FIRST_TOKEN_TIMEOUT: Duration = Duration::from_secs(150);

/// 增量间空闲超时：已经输出过文本后，两段增量之间允许的最长静默。
///
/// 与首字预算分开的意义：慢模型「想很久再开口」是正常的，但开口之后长时间
/// 不再吐字通常是连接挂死——两种失败该用不同的预算。取 45 秒（30–60 区间中值）。
const STREAM_IDLE_TIMEOUT: Duration = Duration::from_secs(45);

/// 非流式短请求（连接测试、小输入）的总超时。
const COMPLETE_TIMEOUT: Duration = Duration::from_secs(60);

/// 非流式长请求的总超时：整理档案的输入可达 24000 字（见
/// `profile::ORGANIZE_INPUT_LIMIT`），推理模型光思考就可能超过 60 秒。
const COMPLETE_LONG_TIMEOUT: Duration = Duration::from_secs(300);

/// 输入字符数超过该阈值就按长请求给超时（整理档案 / 大段资料）。
const LONG_REQUEST_CHARS: usize = 8_000;

/// 首字前失败后的重试间隔。
const STREAM_RETRY_DELAY: Duration = Duration::from_millis(1_500);

/// 流式调用的最大尝试次数（首次 + 自动重试一次）。
const MAX_STREAM_ATTEMPTS: usize = 2;

/// 单条 SSE 数据的缓冲上限。正常情况下每收到一个换行就会处理并清空，
/// 缓冲里只留着半行；没有换行的异常/恶意端点会让缓冲无限增长，这里兜底。
const MAX_SSE_LINE_BYTES: usize = 1024 * 1024;

/// Anthropic / Gemini 要求首条消息必须是用户侧；历史以「我」开头时补的占位。
const LEADING_USER_PLACEHOLDER: &str = "（继续之前的对话）";

/// 对话历史中的说话人。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TurnRole {
    /// 面试官（映射到模型侧的 user）。
    Interviewer,
    /// 候选人本人（映射到模型侧的 assistant / model）。
    Me,
}

/// 一轮历史对话。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Turn {
    /// 说话人。
    pub role: TurnRole,
    /// 该轮文本。
    pub text: String,
}

/// 内联图片（base64 数据，不含 `data:` URL 前缀）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImagePart {
    /// MIME 类型，例如 `image/jpeg`。
    pub mime: String,
    /// base64 编码的图片字节。
    pub data_base64: String,
}

/// 一次对话请求。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatRequest {
    /// 系统提示词。
    pub system: String,
    /// 本轮用户问题。
    pub user: String,
    /// 历史对话，按时间正序；默认空。
    #[serde(default)]
    pub history: Vec<Turn>,
    /// 随本轮问题一起发送的图片；默认空。
    #[serde(default)]
    pub images: Vec<ImagePart>,
}

/// 非流式调用的返回。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatResponse {
    /// 完整回答文本。
    pub text: String,
    /// 使用的模型名。
    pub model: String,
}

/// 流式调用的统计结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatStats {
    /// 完整回答文本（增量已通过 `on_delta` 逐段送出）。
    pub text: String,
    /// 使用的模型名。
    pub model: String,
    /// 首个非空增量的耗时（毫秒）；未收到任何增量时为 0。
    pub ttft_ms: u64,
    /// 从发起到结束的总耗时（毫秒）。
    pub total_ms: u64,
}

fn base(base_url: &str) -> &str {
    base_url.trim().trim_end_matches('/')
}

/// 协议名，用于错误提示。
fn protocol_label(provider: ProviderKind) -> &'static str {
    match provider {
        ProviderKind::OpenAi => "OpenAI 兼容",
        ProviderKind::Anthropic => "Anthropic",
        ProviderKind::Gemini => "Gemini",
    }
}

/// OpenAI 兼容的 chat completions 端点。
///
/// 用户填的 Base URL 形态五花八门，这里统一兜底：
/// - `https://api.deepseek.com` → 补成 `/v1/chat/completions`；
/// - `https://api.deepseek.com/v1` → 补成 `/v1/chat/completions`；
/// - `https://gateway.example.com/v2` → 保留版本段，拼 `/chat/completions`；
/// - `https://x.com/v1/chat/completions`（完整端点）→ 原样使用；
/// - `https://x.com/chat/completions` → 原样使用。
fn openai_chat_url(base_url: &str) -> String {
    let root = base(base_url);
    if root.ends_with("/chat/completions") {
        return root.to_string();
    }
    if has_version_suffix(root) {
        return format!("{root}/chat/completions");
    }
    format!("{root}/v1/chat/completions")
}

/// OpenAI 兼容的 models 端点。
///
/// 与 [`openai_chat_url`] 同理：剥掉误填的 `/chat/completions`，没有版本段时
/// 补 `/v1`，避免拼成 `/v1/v1/models` 或漏掉版本段。
fn openai_models_url(base_url: &str) -> String {
    let root = base(base_url);
    let root = root.strip_suffix("/chat/completions").unwrap_or(root);
    let root = root.trim_end_matches('/');
    if has_version_suffix(root) {
        format!("{root}/models")
    } else {
        format!("{root}/v1/models")
    }
}

/// 路径最后一段是否形如 `v1` / `v2` / `v1beta` 的版本段。
fn has_version_suffix(root: &str) -> bool {
    let last = root.rsplit('/').next().unwrap_or("");
    let mut chars = last.chars();
    matches!(chars.next(), Some('v' | 'V')) && chars.next().is_some_and(|c| c.is_ascii_digit())
}

/// Anthropic 的 Messages 端点。
///
/// 用户把 Base URL 填成 `https://api.anthropic.com/v1`（甚至完整端点）都
/// 很常见；这里去掉重复的 `/v1`，避免拼成 `/v1/v1/messages`。
fn anthropic_messages_url(base_url: &str) -> String {
    let root = base(base_url);
    if root.ends_with("/messages") {
        return root.to_string();
    }
    if root.ends_with("/v1") {
        format!("{root}/messages")
    } else {
        format!("{root}/v1/messages")
    }
}

/// Anthropic 的 models 端点；去掉误填的 `/messages` 与重复的 `/v1`，
/// 避免 `/v1/messages/v1/models` 或 `/v1/v1/models`。
fn anthropic_models_url(base_url: &str) -> String {
    let root = base(base_url);
    let root = root.strip_suffix("/messages").unwrap_or(root);
    let root = root.trim_end_matches('/');
    if root.ends_with("/v1") {
        format!("{root}/models")
    } else {
        format!("{root}/v1/models")
    }
}

/// Gemini 的 generateContent 端点；`stream` 决定是否用 `alt=sse`。
///
/// 同理去掉重复的 `/v1beta`；模型名里误带的 `models/` 前缀也会被剥掉。
fn gemini_url(base_url: &str, model: &str, stream: bool) -> String {
    let root = base(base_url);
    let version = if root.ends_with("/v1beta") {
        ""
    } else {
        "/v1beta"
    };
    let model = model.trim();
    let model = model.strip_prefix("models/").unwrap_or(model);
    let action = if stream {
        "streamGenerateContent?alt=sse"
    } else {
        "generateContent"
    };
    format!("{root}{version}/models/{model}:{action}")
}

/// Gemini 的 models 端点；去掉重复的 `/v1beta`，避免 `/v1beta/v1beta/models`。
fn gemini_models_url(base_url: &str) -> String {
    let root = base(base_url);
    if root.ends_with("/v1beta") {
        format!("{root}/models")
    } else {
        format!("{root}/v1beta/models")
    }
}

/// 按状态码给出中文建议；正文原始片段由 [`ensure_success`] 单独附上。
fn status_advice(status: u16, settings: &Settings) -> String {
    match status {
        401 => format!(
            "API Key 无效或已过期。请到设置页重新保存 Key（当前协议：{}）。",
            protocol_label(settings.provider)
        ),
        403 => "接口无访问权限或额度不足。请检查账号状态与套餐。".to_string(),
        404 => format!(
            "接口地址或模型名不存在。请检查 Base URL 与模型名（当前：{} / {}）。",
            base(&settings.base_url),
            settings.model.trim()
        ),
        429 => "请求过于频繁或超出限额。稍等片刻后点「重新生成」重试。".to_string(),
        500..=599 => "模型服务端异常。稍等片刻后点「重新生成」重试。".to_string(),
        _ => "请求被模型接口拒绝。请检查设置页中的 Base URL、模型名与 API Key。".to_string(),
    }
}

/// 按设置算出本次该用的代理（None = 直连）。
///
/// 走异步入口：系统代理探测（`reg query`）在缓存未命中时会被放到独立线程，
/// 不在 async 热路径上同步阻塞。
async fn proxy_for(settings: &Settings) -> Option<String> {
    crate::proxy::effective_proxy_url_async(settings.proxy_mode, &settings.proxy_url).await
}

/// 把代理挂到 reqwest 构建器上。
///
/// 三种情况必须分清，否则「系统有代理软件」这个场景会出各种怪事：
/// - `Some(url)`：显式走这个代理；
/// - `None`：**显式禁用一切代理**（含 `HTTP(S)_PROXY` 环境变量）。
///   reqwest 默认会自动读环境变量，用户选了「直连」却仍被环境变量改道，
///   表现就是「我明明设了直连，怎么还走代理/连不上」。
/// - 地址无法被 reqwest 解析时退回直连并记 WARN——绝不能塞占位地址硬走
///   代理，那会变成「所有请求必然失败」，比直连更糟。
fn with_proxy(builder: reqwest::ClientBuilder, proxy: Option<&str>) -> reqwest::ClientBuilder {
    let Some(url) = proxy else {
        return builder.no_proxy();
    };
    match reqwest::Proxy::all(url) {
        Ok(parsed) => builder.proxy(parsed),
        Err(error) => {
            tracing::warn!(%error, "代理地址无法被 reqwest 解析，本次按直连处理");
            builder.no_proxy()
        }
    }
}

/// 按请求规模算非流式超时：长输入（整理档案）给长预算，短请求保持原口径。
fn complete_timeout(request: &ChatRequest) -> Duration {
    let history_chars: usize = request
        .history
        .iter()
        .map(|turn| turn.text.chars().count())
        .sum();
    let total = request.system.chars().count() + request.user.chars().count() + history_chars;
    if total >= LONG_REQUEST_CHARS {
        COMPLETE_LONG_TIMEOUT
    } else {
        COMPLETE_TIMEOUT
    }
}

async fn client_with_timeout(settings: &Settings, timeout: Duration) -> Result<reqwest::Client> {
    let proxy = proxy_for(settings).await;
    Ok(with_proxy(
        reqwest::Client::builder().timeout(timeout),
        proxy.as_deref(),
    )
    .build()?)
}

async fn client(settings: &Settings) -> Result<reqwest::Client> {
    client_with_timeout(settings, COMPLETE_TIMEOUT).await
}

/// 流式调用使用的常驻客户端：复用连接，不设整体超时（由首字/空闲两个预算控制）。
///
/// 缓存键里带上生效代理：用户改了代理设置后必须重建，否则会继续走旧代理
/// （表现是「改了设置还是连不上」）。
async fn stream_client(settings: &Settings) -> Result<reqwest::Client> {
    use tokio::sync::Mutex;

    static CACHE: Mutex<Option<(String, reqwest::Client)>> = Mutex::const_new(None);

    let proxy = proxy_for(settings).await;
    let key = proxy.clone().unwrap_or_else(|| "direct".to_string());
    let mut guard = CACHE.lock().await;
    if let Some((cached_key, cached)) = guard.as_ref()
        && cached_key == &key
    {
        return Ok(cached.clone());
    }
    let built = with_proxy(
        reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .pool_idle_timeout(Duration::from_secs(90))
            .tcp_keepalive(Duration::from_secs(60)),
        proxy.as_deref(),
    )
    .build()
    .map_err(CoreError::from)?;
    *guard = Some((key, built.clone()));
    Ok(built)
}

/// 取字符串前 `max_chars` 个字符（按字符边界截断，避免切坏 UTF-8）。
fn truncate(text: &str, max_chars: usize) -> String {
    text.chars().take(max_chars).collect()
}

/// 错误响应体最多读取的字节数；避免异常端点返回超大 body 撑爆内存。
const ERROR_BODY_LIMIT: usize = 64 * 1024;

/// 非 SSE 兜底路径（Gemini 等返回整块 JSON / 文本）的响应体上限。
///
/// 正常答案远小于此值；异常/恶意端点返回超大 body 时截断而不是整读进内存。
/// 比 SSE 单行上限略小——这条路径是一次性读完整个 body，不是逐行流式。
const NON_SSE_BODY_LIMIT: usize = 8 * 1024 * 1024;

/// 有上限地读取完整响应体：最多读 `limit` 字节，超出部分丢弃。
///
/// 用于非流式的兜底路径（返回整块 JSON 或文本的端点），与 [`read_error_body`]
/// 的区别是上限更大且不关心取消（这类响应通常很小、一次性返回）。
async fn read_body_capped(response: reqwest::Response, limit: usize) -> String {
    let mut stream = response.bytes_stream();
    let mut collected = Vec::new();
    while collected.len() < limit {
        match stream.next().await {
            Some(Ok(chunk)) => collected.extend_from_slice(&chunk),
            _ => break,
        }
    }
    let end = collected.len().min(limit);
    String::from_utf8_lossy(&collected[..end]).into_owned()
}

/// 有上限地读取错误响应体：最多读 `ERROR_BODY_LIMIT` 字节，超出部分直接丢弃。
///
/// 服务端回了非 2xx 之后仍可能挂着不发 body；这里与取消标记做 select，
/// 用户按「重新生成」或结束会话时不必等满 60 秒超时。
async fn read_error_body(response: reqwest::Response, cancel: Option<&AtomicBool>) -> String {
    let mut stream = response.bytes_stream();
    let mut collected = Vec::new();
    while collected.len() < ERROR_BODY_LIMIT {
        let next = pin!(stream.next());
        let item = match cancel {
            Some(cancel) => {
                let cancelled = pin!(wait_cancel(cancel));
                match select(next, cancelled).await {
                    Either::Left((item, _)) => item,
                    Either::Right(((), _)) => break,
                }
            }
            None => next.await,
        };
        match item {
            Some(Ok(chunk)) => collected.extend_from_slice(&chunk),
            _ => break,
        }
    }
    let end = collected.len().min(ERROR_BODY_LIMIT);
    String::from_utf8_lossy(&collected[..end]).into_owned()
}

/// 非 2xx 响应统一转成「中文建议 + 状态码 + 原始响应片段」的错误。
///
/// `cancel` 只在流式路径上传入：错误体读取同样要能被「重新生成 / 结束会话」
/// 打断，否则旧请求会一直占着串行的答案 worker。
async fn ensure_success(
    response: reqwest::Response,
    settings: &Settings,
    cancel: Option<&AtomicBool>,
) -> Result<reqwest::Response> {
    let status = response.status();
    if status.is_success() {
        return Ok(response);
    }
    let code = status.as_u16();
    let raw = read_error_body(response, cancel).await;
    let body = if raw.trim().is_empty() {
        "（空响应体）".to_string()
    } else {
        truncate(&raw, 500)
    };
    Err(CoreError::HttpStatus {
        status: code,
        advice: status_advice(code, settings),
        body,
    })
}

/// 解析非流式响应体；失败时给出中文说明而不是「配置解析失败」。
fn parse_json_response(raw: &str) -> Result<Value> {
    serde_json::from_str(raw).map_err(|error| {
        CoreError::Api(format!(
            "模型返回的不是合法 JSON：{error}；响应片段：{}",
            truncate(raw, 500)
        ))
    })
}

fn ensure_text(text: Option<&str>, raw: &str) -> Result<String> {
    match text {
        Some(text) if !text.trim().is_empty() => Ok(text.trim().to_string()),
        // `raw` 必须截断：这条错误串会经 `模型连接失败：{error}` 一路传到前端并进日志。
        // 三方接口在异常时可能返回整页 HTML 或超大 JSON（实测某些网关的 502 会带
        // 几十 KB 的错误页），全量拼进去会把错误框撑成几屏、把日志灌满。
        // 500 字符与 `parse_json_response` 的口径一致——同一份响应在不同失败点上
        // 给出的片段长度不该忽长忽短。
        _ => Err(CoreError::Api(format!(
            "响应中没有可用文本：{}",
            truncate(raw, 500)
        ))),
    }
}

/// 按当前配置发起一次非流式对话。
///
/// M0 的连接测试仍在使用；需要逐字输出时请改用 [`stream`]。
pub async fn complete(
    settings: &Settings,
    api_key: &str,
    request: ChatRequest,
) -> Result<ChatResponse> {
    // 超时按输入规模选择：整理档案（输入可达 24000 字）60 秒必死，给 300 秒。
    let client = client_with_timeout(settings, complete_timeout(&request)).await?;
    match settings.provider {
        ProviderKind::OpenAi => openai(&client, settings, api_key, request).await,
        ProviderKind::Anthropic => anthropic(&client, settings, api_key, request).await,
        ProviderKind::Gemini => gemini(&client, settings, api_key, request).await,
    }
}

/// 拉取接口可用的模型列表，供设置页下拉选择。
///
/// - OpenAI 兼容：`GET {base}/models`，取 `data[].id`；
/// - Anthropic：`GET {base}/v1/models`，取 `data[].id`；
/// - Gemini：`GET {base}/v1beta/models`，取 `models[].name`（剥掉 `models/` 前缀）。
///
/// 部分中转 / 自建网关不支持 `/models`（返回 404 或空列表）；空列表不算致命
/// 错误，由前端提示用户手动填写模型名。
pub async fn fetch_models(settings: &Settings, api_key: &str) -> Result<Vec<String>> {
    let client = client(settings).await?;
    match settings.provider {
        ProviderKind::OpenAi => openai_models(&client, settings, api_key).await,
        ProviderKind::Anthropic => anthropic_models(&client, settings, api_key).await,
        ProviderKind::Gemini => gemini_models(&client, settings, api_key).await,
    }
}

async fn openai_models(
    client: &reqwest::Client,
    settings: &Settings,
    api_key: &str,
) -> Result<Vec<String>> {
    let url = openai_models_url(&settings.base_url);
    let response = client.get(url).bearer_auth(api_key).send().await?;
    let response = ensure_success(response, settings, None).await?;
    let raw = read_body_capped(response, NON_SSE_BODY_LIMIT).await;
    let value = parse_json_response(&raw)?;
    Ok(models_from_ids(value["data"].as_array()))
}

async fn anthropic_models(
    client: &reqwest::Client,
    settings: &Settings,
    api_key: &str,
) -> Result<Vec<String>> {
    let url = anthropic_models_url(&settings.base_url);
    let response = client
        .get(url)
        .header("x-api-key", api_key)
        .header("anthropic-version", "2023-06-01")
        .send()
        .await?;
    let response = ensure_success(response, settings, None).await?;
    let raw = read_body_capped(response, NON_SSE_BODY_LIMIT).await;
    let value = parse_json_response(&raw)?;
    Ok(models_from_ids(value["data"].as_array()))
}

async fn gemini_models(
    client: &reqwest::Client,
    settings: &Settings,
    api_key: &str,
) -> Result<Vec<String>> {
    let url = gemini_models_url(&settings.base_url);
    let response = client
        .get(url)
        .header("x-goog-api-key", api_key)
        .send()
        .await?;
    let response = ensure_success(response, settings, None).await?;
    let raw = read_body_capped(response, NON_SSE_BODY_LIMIT).await;
    let value = parse_json_response(&raw)?;
    Ok(models_from_gemini(&value))
}

/// 从 Gemini `/models` 响应里抽取可对话的模型名。
///
/// - `name` 形如 `models/gemini-2.5-flash`，剥掉 `models/` 前缀；
/// - 只保留 `supportedGenerationMethods` 含 `generateContent` 的模型：
///   Gemini 会同时返回 embedding、aqa 等不能对话的模型，混进下拉会误导；
/// - 字段缺失时无法判断，保守保留。
fn models_from_gemini(value: &Value) -> Vec<String> {
    value["models"]
        .as_array()
        .map(|models| {
            models
                .iter()
                .filter(
                    |model| match model["supportedGenerationMethods"].as_array() {
                        Some(methods) => methods
                            .iter()
                            .any(|method| method.as_str() == Some("generateContent")),
                        None => true,
                    },
                )
                .filter_map(|model| model["name"].as_str())
                .map(|name| name.strip_prefix("models/").unwrap_or(name).to_string())
                .filter(|name| !name.trim().is_empty())
                .collect()
        })
        .unwrap_or_default()
}

/// 从 OpenAI / Anthropic 的 `data[].id` 数组里抽取模型名（去空白、去空项）。
fn models_from_ids(data: Option<&Vec<Value>>) -> Vec<String> {
    data.map(|items| {
        items
            .iter()
            .filter_map(|item| item["id"].as_str())
            .map(|id| id.trim().to_string())
            .filter(|id| !id.is_empty())
            .collect()
    })
    .unwrap_or_default()
}

async fn openai(
    client: &reqwest::Client,
    settings: &Settings,
    api_key: &str,
    request: ChatRequest,
) -> Result<ChatResponse> {
    let url = openai_chat_url(&settings.base_url);
    let body = openai_body(settings, &request, false);
    let response = client
        .post(url)
        .bearer_auth(api_key)
        .json(&body)
        .send()
        .await?;
    let response = ensure_success(response, settings, None).await?;
    let raw = read_body_capped(response, NON_SSE_BODY_LIMIT).await;

    let value = parse_json_response(&raw)?;
    let text = ensure_text(value["choices"][0]["message"]["content"].as_str(), &raw)?;
    Ok(ChatResponse {
        text,
        model: settings.model.clone(),
    })
}

async fn anthropic(
    client: &reqwest::Client,
    settings: &Settings,
    api_key: &str,
    request: ChatRequest,
) -> Result<ChatResponse> {
    let url = anthropic_messages_url(&settings.base_url);
    let body = anthropic_body(settings, &request, false);
    let response = client
        .post(url)
        .header("x-api-key", api_key)
        .header("anthropic-version", "2023-06-01")
        .json(&body)
        .send()
        .await?;
    let response = ensure_success(response, settings, None).await?;
    let raw = read_body_capped(response, NON_SSE_BODY_LIMIT).await;

    let value = parse_json_response(&raw)?;
    // content 里可能有 thinking / tool_use 块，取第一个 text 块。
    let text = value["content"]
        .as_array()
        .and_then(|blocks| {
            blocks
                .iter()
                .find(|block| block["type"].as_str() == Some("text"))
                .and_then(|block| block["text"].as_str())
        })
        .or_else(|| value["content"][0]["text"].as_str());
    let text = ensure_text(text, &raw)?;
    Ok(ChatResponse {
        text,
        model: settings.model.clone(),
    })
}

async fn gemini(
    client: &reqwest::Client,
    settings: &Settings,
    api_key: &str,
    request: ChatRequest,
) -> Result<ChatResponse> {
    let url = gemini_url(&settings.base_url, &settings.model, false);
    let body = gemini_body(&request);
    let response = client
        .post(url)
        .header("x-goog-api-key", api_key)
        .json(&body)
        .send()
        .await?;
    let response = ensure_success(response, settings, None).await?;
    let raw = read_body_capped(response, NON_SSE_BODY_LIMIT).await;

    let value = parse_json_response(&raw)?;
    let text = gemini_text_of(&value);
    let text = ensure_text(text.as_deref(), &raw)?;
    Ok(ChatResponse {
        text,
        model: settings.model.clone(),
    })
}

/// 从单个 Gemini 响应值里取出全部可见文本（跳过 thought 思维链）。
fn gemini_text_of(value: &Value) -> Option<String> {
    let parts = value["candidates"][0]["content"]["parts"].as_array()?;
    let mut text = String::new();
    for part in parts {
        if part["thought"].as_bool() == Some(true) {
            continue;
        }
        if let Some(chunk) = part["text"].as_str() {
            text.push_str(chunk);
        }
    }
    if text.is_empty() { None } else { Some(text) }
}

/// 合并连续同角色且非空的历史轮次。Anthropic 与 Gemini 都要求 user/模型侧交替。
fn merged_history(request: &ChatRequest) -> Vec<(TurnRole, String)> {
    let mut merged: Vec<(TurnRole, String)> = Vec::with_capacity(request.history.len());
    for turn in &request.history {
        if turn.text.trim().is_empty() {
            continue;
        }
        if let Some((role, text)) = merged.last_mut()
            && *role == turn.role
        {
            text.push('\n');
            text.push_str(&turn.text);
            continue;
        }
        merged.push((turn.role, turn.text.clone()));
    }
    merged
}

/// OpenAI 兼容协议中的角色名。
fn openai_role(role: TurnRole) -> &'static str {
    match role {
        TurnRole::Interviewer => "user",
        TurnRole::Me => "assistant",
    }
}

/// Anthropic 协议中的角色名。
fn anthropic_role(role: TurnRole) -> &'static str {
    match role {
        TurnRole::Interviewer => "user",
        TurnRole::Me => "assistant",
    }
}

/// Gemini 协议中的角色名。
fn gemini_role(role: TurnRole) -> &'static str {
    match role {
        TurnRole::Interviewer => "user",
        TurnRole::Me => "model",
    }
}

/// Anthropic / Gemini 要求首条消息是用户侧；历史以「我」开头时补一条占位。
fn ensure_leading_user(messages: &mut Vec<Value>, assistant_role: &str, placeholder: Value) {
    if messages
        .first()
        .and_then(|message| message["role"].as_str())
        == Some(assistant_role)
    {
        messages.insert(0, placeholder);
    }
}

/// 组装 OpenAI 兼容协议的请求体；`stream` 控制是否要求流式返回。
/// 单次回复的 token 上限。
///
/// ## 为什么从 1024 提到 8192
///
/// 1024 在两个真实场景下不够用，且**失败方式很隐蔽**：
///
/// 1. **推理模型把额度全花在思考上**。真机实测（deepseek-v4.1-flash）整理面试档案时
///    返回 `finish_reason: "length"`、`content: ""`，而 `reasoning_content` 里是
///    「Let me extract facts carefully…」——1024 个 token 全被思考过程吃光，正文
///    一个字都没输出。表现是「整理失败：模型没有按格式输出」，用户完全看不出真实原因。
/// 2. **整理档案要输出 10～20 条事实**，每条 30～60 字，光正文就要 1000～2000 token，
///    加上思考过程 1024 必然截断。
///
/// 8192 不影响作答速度：`max_tokens` 只是上限，不会强制生成到那么长。也不会让
/// 口语短答变长——提示词里已经限定了「一两句话」。
const MAX_OUTPUT_TOKENS: u32 = 8192;

fn openai_body(settings: &Settings, request: &ChatRequest, stream: bool) -> Value {
    let mut messages: Vec<Value> = Vec::with_capacity(request.history.len() + 2);
    messages.push(json!({ "role": "system", "content": request.system }));
    for (role, text) in merged_history(request) {
        messages.push(json!({ "role": openai_role(role), "content": text }));
    }

    let content = if request.images.is_empty() {
        json!(request.user)
    } else {
        let mut parts: Vec<Value> = Vec::with_capacity(request.images.len() + 1);
        parts.push(json!({ "type": "text", "text": request.user }));
        for image in &request.images {
            parts.push(json!({
                "type": "image_url",
                "image_url": {
                    "url": format!("data:{};base64,{}", image.mime, image.data_base64),
                },
            }));
        }
        Value::Array(parts)
    };
    messages.push(json!({ "role": "user", "content": content }));

    json!({
        "model": settings.model,
        "messages": messages,
        "max_tokens": MAX_OUTPUT_TOKENS,
        "stream": stream,
    })
}

/// 组装 Anthropic Messages 协议的请求体；连续同角色轮次会合并。
fn anthropic_body(settings: &Settings, request: &ChatRequest, stream: bool) -> Value {
    let mut messages: Vec<Value> = Vec::with_capacity(request.history.len() + 2);
    for (role, text) in merged_history(request) {
        messages.push(json!({ "role": anthropic_role(role), "content": text }));
    }

    if request.images.is_empty() {
        // 历史末尾若是面试官发言，把当前问题并进同一轮，保持 user/assistant 交替。
        if messages.last().and_then(|message| message["role"].as_str()) == Some("user") {
            if let Some(previous) = messages.last_mut() {
                let merged = match previous["content"].as_str() {
                    Some(prev) => format!("{prev}\n{}", request.user),
                    None => request.user.clone(),
                };
                previous["content"] = Value::String(merged);
            }
        } else {
            messages.push(json!({ "role": "user", "content": request.user }));
        }
    } else {
        let mut parts: Vec<Value> = Vec::with_capacity(request.images.len() + 1);
        // 同上：避免在当前问题前出现连续两条 user 消息。
        // 外层角色检查不能省——末条是 assistant 时绝不 pop。
        if messages.last().and_then(|message| message["role"].as_str()) == Some("user")
            && let Some(previous) = messages.pop()
            && let Some(text) = previous["content"].as_str()
        {
            parts.push(json!({ "type": "text", "text": text }));
        }
        parts.push(json!({ "type": "text", "text": request.user }));
        for image in &request.images {
            parts.push(json!({
                "type": "image",
                "source": {
                    "type": "base64",
                    "media_type": image.mime,
                    "data": image.data_base64,
                },
            }));
        }
        messages.push(json!({ "role": "user", "content": Value::Array(parts) }));
    }

    // Anthropic 要求首条必须是 user；历史以「我」开头时补占位，避免 400。
    ensure_leading_user(
        &mut messages,
        "assistant",
        json!({ "role": "user", "content": LEADING_USER_PLACEHOLDER }),
    );

    json!({
        "model": settings.model,
        "max_tokens": MAX_OUTPUT_TOKENS,
        "system": request.system,
        "messages": messages,
        "stream": stream,
    })
}

/// 组装 Gemini generateContent / streamGenerateContent 协议的请求体。
fn gemini_body(request: &ChatRequest) -> Value {
    let mut contents: Vec<Value> = Vec::with_capacity(request.history.len() + 2);
    for (role, text) in merged_history(request) {
        contents.push(json!({
            "role": gemini_role(role),
            "parts": [{ "text": text }],
        }));
    }

    let mut user_parts: Vec<Value> = Vec::with_capacity(request.images.len() + 1);
    user_parts.push(json!({ "text": request.user }));
    for image in &request.images {
        user_parts.push(json!({
            "inline_data": {
                "mime_type": image.mime,
                "data": image.data_base64,
            },
        }));
    }

    // 历史末尾是 user 时并入其 parts，保持 user/model 交替。
    let mut remaining_parts = Some(user_parts);
    if let Some(last) = contents.last_mut()
        && last["role"].as_str() == Some("user")
        && let Some(existing) = last["parts"].as_array_mut()
        && let Some(parts) = remaining_parts.take()
    {
        existing.extend(parts);
    }
    if let Some(parts) = remaining_parts {
        contents.push(json!({ "role": "user", "parts": parts }));
    }

    // Gemini 同样要求首条是 user；首条为 model 时补占位。
    ensure_leading_user(
        &mut contents,
        "model",
        json!({ "role": "user", "parts": [{ "text": LEADING_USER_PLACEHOLDER }] }),
    );

    json!({
        "systemInstruction": { "parts": [{ "text": request.system }] },
        "contents": contents,
        "generationConfig": { "maxOutputTokens": MAX_OUTPUT_TOKENS },
    })
}

/// 首字前失败是否值得再试一次。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RetryDecision {
    Retry,
    Stop,
}

/// 纯逻辑：仅「未输出任何文本 + 未取消 + 错误可重试 + 还有尝试次数」才重试。
fn retry_decision(
    attempts_made: usize,
    emitted_chars: usize,
    cancelled: bool,
    error: &CoreError,
) -> RetryDecision {
    if attempts_made >= MAX_STREAM_ATTEMPTS {
        return RetryDecision::Stop;
    }
    if cancelled || emitted_chars > 0 || !error.is_retryable() {
        return RetryDecision::Stop;
    }
    RetryDecision::Retry
}

/// 按当前配置发起一次流式对话。
///
/// 每收到一段非空增量就调用一次 `on_delta`；回调返回后检查 `cancel`，
/// 已置位（`true`）则立即停止并返回已生成文本。超时拆成两个预算：
/// **首字**（[`STREAM_FIRST_TOKEN_TIMEOUT`]，覆盖实测 P99≈120 秒）与
/// **增量间空闲**（[`STREAM_IDLE_TIMEOUT`]）。首字前遇到可重试错误会自动
/// 重试一次（间隔约 1.5 秒），因此最坏总时长约为 2×首字预算。
///
/// # 参数
///
/// - `cancel`：跨线程取消标记，由调用方置位；
/// - `on_delta`：增量回调，在异步上下文中同步执行，应保持轻量。
///
/// # 返回
///
/// 返回 [`ChatStats`]，其中 `text` 为完整文本，`ttft_ms` 为首个非空增量的耗时。
/// 未取消却一个字符都没收到时返回错误，而不是把空文本当成功。
pub async fn stream(
    settings: &Settings,
    api_key: &str,
    request: ChatRequest,
    cancel: &std::sync::atomic::AtomicBool,
    mut on_delta: impl FnMut(&str),
) -> Result<ChatStats> {
    let started = Instant::now();
    let client = stream_client(settings).await?;
    let emitted = AtomicUsize::new(0);
    // 最近一次非空增量的时刻（相对 `started` 的毫秒数）；0 = 还没收到增量。
    let last_delta_ms = AtomicU64::new(0);
    let mut attempts = 0usize;

    loop {
        attempts += 1;
        // 首字预算从「本次尝试」起算：重试前已经耗掉的时间不能算进新一次尝试。
        let attempt_started = Instant::now();
        let result = {
            let stream_fut = pin!(stream_once(
                &client,
                settings,
                api_key,
                &request,
                started,
                cancel,
                &mut on_delta,
                &emitted,
                &last_delta_ms,
            ));
            let watchdog = pin!(watch_stream_timeout(
                &emitted,
                &last_delta_ms,
                started,
                attempt_started,
            ));
            match select(stream_fut, watchdog).await {
                Either::Left((result, _)) => result,
                Either::Right((message, _)) => Err(CoreError::Stream(message)),
            }
        };

        match result {
            Ok((text, ttft_ms)) => {
                // 一个字都没收到却「成功」：前端会把空 text 当成一轮空答案显示，
                // 用户既看不到内容也看不到原因。最常见的是网关忽略 `stream: true`
                // 直接回整包 JSON —— `pump_sse` 一行 `data:` 都取不到。
                // 这里改报可读错误，让用户看到「生成失败」而不是一片空白。
                if text.trim().is_empty() && !cancel.load(Ordering::Relaxed) {
                    // 调用方会补上「请到设置页检查…」的动作提示，这里只说原因。
                    let message = "模型接口没有返回任何文本（流式响应为空）：常见原因是\
                                   网关忽略了 stream 参数直接回整包 JSON，或者模型名\
                                   不是对话模型、内容被过滤。";
                    return Err(CoreError::Api(message.to_string()));
                }
                return Ok(ChatStats {
                    text,
                    model: settings.model.clone(),
                    ttft_ms,
                    total_ms: (started.elapsed().as_millis() as u64).max(1),
                });
            }
            Err(error) => {
                let decision = retry_decision(
                    attempts,
                    emitted.load(Ordering::Relaxed),
                    cancel.load(Ordering::Relaxed),
                    &error,
                );
                if decision == RetryDecision::Retry {
                    tracing::warn!(%error, "首字前调用失败，1.5 秒后自动重试一次");
                    tokio::time::sleep(STREAM_RETRY_DELAY).await;
                    continue;
                }
                return Err(error);
            }
        }
    }
}

/// 流式看门狗：按「首字」或「增量间空闲」两个预算判超时。
///
/// 首字前用 [`STREAM_FIRST_TOKEN_TIMEOUT`]（从本次尝试开始计时）；收到第一段
/// 文本后改用 [`STREAM_IDLE_TIMEOUT`]（从最近一段增量计时）。与 `stream_once`
/// 做 `select`：看门狗先完成即取消（drop）在途请求并返回超时错误。
async fn watch_stream_timeout(
    emitted: &AtomicUsize,
    last_delta_ms: &AtomicU64,
    started: Instant,
    attempt_started: Instant,
) -> String {
    loop {
        tokio::time::sleep(Duration::from_millis(200)).await;
        let emitted_now = emitted.load(Ordering::Relaxed);
        let budget = if emitted_now == 0 {
            STREAM_FIRST_TOKEN_TIMEOUT
        } else {
            STREAM_IDLE_TIMEOUT
        };
        // 首字前从本次尝试起算；已有增量则从最近一次增量起算。
        let last_activity = if emitted_now == 0 {
            attempt_started
        } else {
            started + Duration::from_millis(last_delta_ms.load(Ordering::Relaxed))
        };
        if last_activity.elapsed() > budget {
            return stream_timeout_message(emitted_now, budget);
        }
    }
}

/// 超时错误文案：区分「首字没来」与「输出到一半断了」。
///
/// 已输出过文本时必须提示「已输出的内容可能不完整」，否则用户会以为答案
/// 就是半截。与旧实现的措辞保持一致，只把固定 60 秒换成实际预算。
fn stream_timeout_message(emitted: usize, budget: Duration) -> String {
    let reason = if emitted == 0 {
        format!("首字超过 {} 秒仍未返回", budget.as_secs())
    } else {
        format!("超过 {} 秒没有新内容", budget.as_secs())
    };
    if emitted > 0 {
        format!("生成中断：流式响应超时（{reason}），已输出的内容可能不完整，请点「重新生成」。")
    } else {
        format!("流式响应超时（{reason}）。")
    }
}

/// 单次流式尝试，按协议分发。
#[allow(clippy::too_many_arguments)]
async fn stream_once(
    client: &reqwest::Client,
    settings: &Settings,
    api_key: &str,
    request: &ChatRequest,
    started: Instant,
    cancel: &AtomicBool,
    on_delta: &mut impl FnMut(&str),
    emitted: &AtomicUsize,
    last_delta_ms: &AtomicU64,
) -> Result<(String, u64)> {
    match settings.provider {
        ProviderKind::OpenAi => {
            openai_stream(
                client,
                settings,
                api_key,
                request,
                started,
                cancel,
                on_delta,
                emitted,
                last_delta_ms,
            )
            .await
        }
        ProviderKind::Anthropic => {
            anthropic_stream(
                client,
                settings,
                api_key,
                request,
                started,
                cancel,
                on_delta,
                emitted,
                last_delta_ms,
            )
            .await
        }
        ProviderKind::Gemini => {
            gemini_stream(
                client,
                settings,
                api_key,
                request,
                started,
                cancel,
                on_delta,
                emitted,
                last_delta_ms,
            )
            .await
        }
    }
}

/// 可取消的发送：取消置位后立即返回，避免挂起的建连/等首字节拖住答案队列。
///
/// `reqwest` 的 `send()` 要等响应头；服务端接受连接却不响应时可能挂到读超时，
/// 用户按「重新生成」后旧请求仍占着串行的答案 worker。
async fn send_cancellable(
    request: reqwest::RequestBuilder,
    cancel: &AtomicBool,
) -> Result<reqwest::Response> {
    if cancel.load(Ordering::Relaxed) {
        return Err(CoreError::Stream("已取消".into()));
    }
    // 用 futures-util 的 select 而不是 tokio::select!（后者需要 tokio 的
    // macros feature，会引入新依赖）。两边都 pin 住以满足 Unpin 要求。
    let send = pin!(request.send());
    let cancelled = pin!(wait_cancel(cancel));
    match select(send, cancelled).await {
        Either::Left((response, _)) => response.map_err(CoreError::from),
        Either::Right(((), _)) => Err(CoreError::Stream("已取消".into())),
    }
}

async fn wait_cancel(cancel: &AtomicBool) {
    while !cancel.load(Ordering::Relaxed) {
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

#[allow(clippy::too_many_arguments)]
async fn openai_stream(
    client: &reqwest::Client,
    settings: &Settings,
    api_key: &str,
    request: &ChatRequest,
    started: Instant,
    cancel: &AtomicBool,
    on_delta: &mut impl FnMut(&str),
    emitted: &AtomicUsize,
    last_delta_ms: &AtomicU64,
) -> Result<(String, u64)> {
    if cancel.load(Ordering::Relaxed) {
        return Ok((String::new(), 0));
    }

    let url = openai_chat_url(&settings.base_url);
    let body = openai_body(settings, request, true);
    let response =
        send_cancellable(client.post(url).bearer_auth(api_key).json(&body), cancel).await?;
    let response = ensure_success(response, settings, Some(cancel)).await?;

    let mut text = String::new();
    let mut ttft_ms = 0u64;
    pump_sse(
        response,
        cancel,
        |data| {
            if cancel.load(Ordering::Relaxed) {
                return Ok(SseStep::Cancelled);
            }
            let value: Value = match serde_json::from_str(data) {
                Ok(value) => value,
                Err(error) => {
                    tracing::warn!("跳过无法解析的 OpenAI SSE 数据行：{error}");
                    return Ok(SseStep::Continue);
                }
            };
            if !value["error"].is_null() {
                return Err(CoreError::Api(format!(
                    "OpenAI 流式接口返回错误：{}",
                    truncate(&value["error"].to_string(), 500)
                )));
            }
            let chunk = value["choices"][0]["delta"]["content"]
                .as_str()
                .unwrap_or_default();
            Ok(emit_delta(
                chunk,
                &mut text,
                &mut ttft_ms,
                started,
                cancel,
                on_delta,
                emitted,
                last_delta_ms,
            ))
        },
        emitted,
    )
    .await?;

    Ok((text, ttft_ms))
}

#[allow(clippy::too_many_arguments)]
async fn anthropic_stream(
    client: &reqwest::Client,
    settings: &Settings,
    api_key: &str,
    request: &ChatRequest,
    started: Instant,
    cancel: &AtomicBool,
    on_delta: &mut impl FnMut(&str),
    emitted: &AtomicUsize,
    last_delta_ms: &AtomicU64,
) -> Result<(String, u64)> {
    if cancel.load(Ordering::Relaxed) {
        return Ok((String::new(), 0));
    }

    let url = anthropic_messages_url(&settings.base_url);
    let body = anthropic_body(settings, request, true);
    let response = send_cancellable(
        client
            .post(url)
            .header("x-api-key", api_key)
            .header("anthropic-version", "2023-06-01")
            .json(&body),
        cancel,
    )
    .await?;
    let response = ensure_success(response, settings, Some(cancel)).await?;

    let mut text = String::new();
    let mut ttft_ms = 0u64;
    pump_sse(
        response,
        cancel,
        |data| {
            if cancel.load(Ordering::Relaxed) {
                return Ok(SseStep::Cancelled);
            }
            let value: Value = match serde_json::from_str(data) {
                Ok(value) => value,
                Err(error) => {
                    tracing::warn!("跳过无法解析的 Anthropic SSE 数据行：{error}");
                    return Ok(SseStep::Continue);
                }
            };
            match value["type"].as_str() {
                Some("content_block_delta") => {
                    let chunk = value["delta"]["text"].as_str().unwrap_or_default();
                    Ok(emit_delta(
                        chunk,
                        &mut text,
                        &mut ttft_ms,
                        started,
                        cancel,
                        on_delta,
                        emitted,
                        last_delta_ms,
                    ))
                }
                Some("message_stop") => Ok(SseStep::Done),
                Some("error") => Err(CoreError::Api(format!(
                    "Anthropic 流式接口返回错误：{}",
                    truncate(data, 500)
                ))),
                _ => Ok(SseStep::Continue),
            }
        },
        emitted,
    )
    .await?;

    Ok((text, ttft_ms))
}

#[allow(clippy::too_many_arguments)]
async fn gemini_stream(
    client: &reqwest::Client,
    settings: &Settings,
    api_key: &str,
    request: &ChatRequest,
    started: Instant,
    cancel: &AtomicBool,
    on_delta: &mut impl FnMut(&str),
    emitted: &AtomicUsize,
    last_delta_ms: &AtomicU64,
) -> Result<(String, u64)> {
    if cancel.load(Ordering::Relaxed) {
        return Ok((String::new(), 0));
    }

    let url = gemini_url(&settings.base_url, &settings.model, true);
    let body = gemini_body(request);
    let response = send_cancellable(
        client
            .post(url)
            .header("x-goog-api-key", api_key)
            .json(&body),
        cancel,
    )
    .await?;
    let response = ensure_success(response, settings, Some(cancel)).await?;

    let mut text = String::new();
    let mut ttft_ms = 0u64;
    let mut handle_value = |value: &Value| -> Result<SseStep> {
        if cancel.load(Ordering::Relaxed) {
            return Ok(SseStep::Cancelled);
        }
        if !value["error"].is_null() {
            return Err(CoreError::Api(format!(
                "Gemini 流式接口返回错误：{}",
                truncate(&value["error"].to_string(), 500)
            )));
        }
        let Some(parts) = value["candidates"][0]["content"]["parts"].as_array() else {
            return Ok(SseStep::Continue);
        };
        for part in parts {
            // 2.5 系列会下发 thought 思维链，不能当答案念出来。
            if part["thought"].as_bool() == Some(true) {
                continue;
            }
            let chunk = part["text"].as_str().unwrap_or_default();
            match emit_delta(
                chunk,
                &mut text,
                &mut ttft_ms,
                started,
                cancel,
                on_delta,
                emitted,
                last_delta_ms,
            ) {
                SseStep::Continue => {}
                step => return Ok(step),
            }
        }
        Ok(SseStep::Continue)
    };

    // 部分中转/代理忽略 `alt=sse`，直接返回 JSON（单个对象或数组）。
    // 先看 Content-Type，再按首字符兜底，避免把整包 JSON 当 SSE 丢掉。
    let is_event_stream = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.contains("text/event-stream"));

    if is_event_stream {
        pump_sse(
            response,
            cancel,
            |data| {
                let value: Value = match serde_json::from_str(data) {
                    Ok(value) => value,
                    Err(error) => {
                        tracing::warn!("跳过无法解析的 Gemini SSE 数据行：{error}");
                        return Ok(SseStep::Continue);
                    }
                };
                handle_value(&value)
            },
            emitted,
        )
        .await?;
    } else {
        let raw = read_body_capped(response, NON_SSE_BODY_LIMIT).await;
        let trimmed = raw.trim_start();
        if trimmed.starts_with('{') || trimmed.starts_with('[') {
            let value = parse_json_response(trimmed)?;
            let chunks: Vec<&Value> = match &value {
                Value::Array(items) => items.iter().collect(),
                other => vec![other],
            };
            for chunk in chunks {
                if handle_value(chunk)? != SseStep::Continue {
                    break;
                }
            }
        } else {
            // 兜底：按 SSE 逐行处理（某些代理不带 Content-Type）。
            for line in raw.lines() {
                if dispatch_sse_line(line, &mut |data| {
                    let value: Value = match serde_json::from_str(data) {
                        Ok(value) => value,
                        Err(error) => {
                            tracing::warn!("跳过无法解析的 Gemini 数据行：{error}");
                            return Ok(SseStep::Continue);
                        }
                    };
                    handle_value(&value)
                })? != SseStep::Continue
                {
                    break;
                }
            }
        }
    }

    Ok((text, ttft_ms))
}

/// 单个 SSE 事件的处理结果。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SseStep {
    /// 继续读取下一个事件。
    Continue,
    /// 协议层已给出结束标记（如 `[DONE]` / `message_stop`）。
    Done,
    /// 收到取消信号。
    Cancelled,
}

/// 逐行消费 SSE 响应，把每个 `data:` 负载交给 `handle`。
///
/// 空行、注释行与非 `data:` 字段直接跳过；`[DONE]` 统一视为流结束标记
/// （OpenAI 使用，Anthropic / Gemini 不发送）。
///
/// 读取出错时：已输出过文本 → 报「生成中断」（不重试，避免重复内容）；
/// 尚未输出 → 原样向上传递，交给 [`stream`] 判断是否重试。
/// 正常的 EOF 视为结束（部分兼容服务不发 `[DONE]`）。
async fn pump_sse<F>(
    response: reqwest::Response,
    cancel: &AtomicBool,
    mut handle: F,
    emitted: &AtomicUsize,
) -> Result<()>
where
    F: FnMut(&str) -> Result<SseStep>,
{
    let mut stream = response.bytes_stream();
    let mut buffer: Vec<u8> = Vec::new();

    loop {
        if cancel.load(Ordering::Relaxed) {
            return Ok(());
        }
        // 响应头已到、服务端却长时间不再发数据时，`next()` 会一直挂着；
        // 与取消轮询做 select，让「重新生成 / 结束会话」立即生效。
        let next = pin!(stream.next());
        let cancelled = pin!(wait_cancel(cancel));
        let Some(chunk) = (match select(next, cancelled).await {
            Either::Left((item, _)) => item,
            Either::Right(((), _)) => return Ok(()),
        }) else {
            break;
        };
        let chunk = match chunk {
            Ok(chunk) => chunk,
            Err(error) => {
                if emitted.load(Ordering::Relaxed) > 0 {
                    return Err(CoreError::Stream(format!(
                        "生成中断：连接在回答完成前断开（{error}）。已输出的内容可能不完整，请点「重新生成」。"
                    )));
                }
                return Err(CoreError::Http(error));
            }
        };
        buffer.extend_from_slice(&chunk);
        while let Some(position) = buffer.iter().position(|byte| *byte == b'\n') {
            let line_bytes: Vec<u8> = buffer.drain(..=position).collect();
            let line = String::from_utf8_lossy(&line_bytes);
            if !matches!(dispatch_sse_line(&line, &mut handle)?, SseStep::Continue) {
                return Ok(());
            }
        }
        // 完整的行都处理完后，剩余部分是一条尚未收到换行的数据。
        if buffer.len() > MAX_SSE_LINE_BYTES {
            return Err(CoreError::Stream(format!(
                "流式响应的单条数据超过 {} KB，已停止生成。",
                MAX_SSE_LINE_BYTES / 1024
            )));
        }
    }

    // 处理末尾没有换行的最后一行。
    if !buffer.is_empty() {
        let line = String::from_utf8_lossy(&buffer);
        let _ = dispatch_sse_line(&line, &mut handle)?;
    }
    Ok(())
}

/// 解析一行并分发；非 `data:` 行返回 `Continue`。
fn dispatch_sse_line<F>(line: &str, handle: &mut F) -> Result<SseStep>
where
    F: FnMut(&str) -> Result<SseStep>,
{
    let Some(data) = parse_sse_data(line) else {
        return Ok(SseStep::Continue);
    };
    if data.trim() == "[DONE]" {
        return Ok(SseStep::Done);
    }
    handle(data)
}

/// 处理一个增量：首个非空增量记录 TTFT，回调后检查取消标记。
#[allow(clippy::too_many_arguments)]
fn emit_delta(
    chunk: &str,
    text: &mut String,
    ttft_ms: &mut u64,
    started: Instant,
    cancel: &AtomicBool,
    on_delta: &mut impl FnMut(&str),
    emitted: &AtomicUsize,
    last_delta_ms: &AtomicU64,
) -> SseStep {
    if chunk.is_empty() {
        return SseStep::Continue;
    }
    let elapsed_ms = (started.elapsed().as_millis() as u64).max(1);
    if *ttft_ms == 0 {
        // 至少记 1ms：0 保留给「未收到任何增量」。
        *ttft_ms = elapsed_ms;
    }
    // 看门狗用「最近一次增量时刻」判空闲超时，每个非空增量都要刷新。
    last_delta_ms.store(elapsed_ms, Ordering::Relaxed);
    text.push_str(chunk);
    emitted.fetch_add(chunk.chars().count(), Ordering::Relaxed);
    on_delta(chunk);
    if cancel.load(Ordering::Relaxed) {
        SseStep::Cancelled
    } else {
        SseStep::Continue
    }
}

/// 从一行 SSE 文本中提取 `data:` 字段的负载。
///
/// 返回 `None` 的情况：空行、注释行（以 `:` 开头）、非 `data:` 字段、
/// 以及 `data:` 后没有内容。兼容 CRLF 与 `data:` 后的一个可选空格
/// （多余空格会留给 JSON 解析器，JSON 允许前导空白）。
///
/// 该函数只解析单行，不做多行 data 拼接（本模块用到的协议均为单行 JSON）。
pub fn parse_sse_data(line: &str) -> Option<&str> {
    let line = line.trim_end_matches(['\r', '\n']);
    if line.is_empty() || line.starts_with(':') {
        return None;
    }
    let rest = line.strip_prefix("data:")?;
    let rest = rest.strip_prefix(' ').unwrap_or(rest);
    if rest.is_empty() { None } else { Some(rest) }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 「响应中没有可用文本」的错误串必须截断。
    ///
    /// 这条错误经 `模型连接失败：{error}` 一路传到前端并进日志。三方接口异常时
    /// 可能返回整页 HTML / 超大 JSON，全量拼进去会把错误框撑成几屏、把日志灌满。
    ///
    /// 500 字符与 `parse_json_response` 口径一致——同一份响应在不同失败点上给出的
    /// 片段长度不该忽长忽短。
    #[test]
    fn empty_text_error_truncates_raw() {
        // 模拟 8KB 的 HTML 错误页
        let huge = "<html>".repeat(1400);
        assert!(huge.len() > 8000, "样本要够大才有意义");

        let error = ensure_text(None, &huge).expect_err("无文本应报错");
        let message = error.to_string();

        assert!(
            message.contains("响应中没有可用文本"),
            "错误说明要保留：{message}"
        );
        // 截断后应当明显短于原文（加前缀约 500 + 若干）
        assert!(
            message.chars().count() < 700,
            "错误串没截断，长度 {} 字符（原始 {} 字节）",
            message.chars().count(),
            huge.len()
        );
        // 开头的内容要保留，用户能看出这是什么响应
        assert!(message.contains("<html>"), "要保留开头片段：{message}");
    }

    /// 空白文本也走截断分支（不是只有 None 才走）。
    #[test]
    fn whitespace_text_is_treated_as_empty() {
        let huge = " ".repeat(5000);
        let error = ensure_text(Some(&huge), &huge).expect_err("全空白应报错");
        assert!(error.to_string().chars().count() < 700);
    }

    /// 输出 token 上限必须够大，否则「推理模型的思考过程把额度吃光 → 正文为空」
    /// 这个真机缺陷会重现。
    ///
    /// 具体场景（真机）：deepseek-v4.1-flash 整理面试档案时返回
    /// `finish_reason: "length"`、`content: ""`，`reasoning_content` 里是
    /// 「Let me extract facts carefully…」。1024 个 token 全花在思考上。
    #[test]
    fn output_token_budget_is_large_enough() {
        // 用 const block：断言的是编译期常量，clippy 会要求换成 const assert。
        // 1024 是出事时的值；留一倍余量给思考过程 + 正文。
        const {
            assert!(
                MAX_OUTPUT_TOKENS >= 4096,
                "输出上限太小：推理模型的思考过程会先把额度吃光，正文返回空"
            )
        };
    }

    /// 三个 provider 的请求体都要用同一个上限。
    ///
    /// 分开写死会出现「OpenAI 改好了、Gemini 还是 1024」——用户换协议后又踩一次。
    #[test]
    fn all_providers_share_the_same_output_budget() {
        let settings = Settings::default();
        let request = ChatRequest {
            system: "s".into(),
            user: "u".into(),
            ..ChatRequest::default()
        };
        let openai = openai_body(&settings, &request, false);
        assert_eq!(
            openai["max_tokens"].as_u64(),
            Some(u64::from(MAX_OUTPUT_TOKENS)),
            "OpenAI 兼容请求体的 max_tokens 与常量不一致"
        );
        let anthropic = anthropic_body(&settings, &request, false);
        assert_eq!(
            anthropic["max_tokens"].as_u64(),
            Some(u64::from(MAX_OUTPUT_TOKENS)),
            "Anthropic 请求体的 max_tokens 与常量不一致"
        );
        let gemini = gemini_body(&request);
        assert_eq!(
            gemini["generationConfig"]["maxOutputTokens"].as_u64(),
            Some(u64::from(MAX_OUTPUT_TOKENS)),
            "Gemini 请求体的 maxOutputTokens 与常量不一致"
        );
    }

    #[test]
    fn sse_parser_skips_blank_comment_and_non_data_lines() {
        assert_eq!(parse_sse_data(""), None);
        assert_eq!(parse_sse_data("\r"), None);
        assert_eq!(parse_sse_data("   "), None);
        assert_eq!(parse_sse_data(": keep-alive"), None);
        assert_eq!(parse_sse_data("event: content_block_delta"), None);
        assert_eq!(parse_sse_data("id: 7"), None);
        assert_eq!(parse_sse_data("data:"), None);
        assert_eq!(parse_sse_data("data: "), None);
    }

    #[test]
    fn sse_parser_reads_payload_with_optional_space_and_crlf() {
        assert_eq!(parse_sse_data("data: {\"x\":1}"), Some("{\"x\":1}"));
        assert_eq!(parse_sse_data("data:{\"x\":1}"), Some("{\"x\":1}"));
        assert_eq!(parse_sse_data("data: {\"x\":1}\r\n"), Some("{\"x\":1}"));
        // 多余空格仍保留，JSON 解析器会忽略前导空白。
        assert_eq!(parse_sse_data("data:  {\"x\":1}"), Some(" {\"x\":1}"));
    }

    #[test]
    fn sse_parser_recognizes_done_marker() {
        assert_eq!(parse_sse_data("data: [DONE]"), Some("[DONE]"));
        assert_eq!(parse_sse_data("data:[DONE]"), Some("[DONE]"));
    }

    #[test]
    fn openai_url_handles_all_base_url_shapes() {
        // 裸域名：自动补 /v1。
        assert_eq!(
            openai_chat_url("https://api.deepseek.com"),
            "https://api.deepseek.com/v1/chat/completions"
        );
        // 带 /v1（有无尾斜杠）：不重复。
        for base in [
            "https://api.deepseek.com/v1",
            "https://api.deepseek.com/v1/",
        ] {
            assert_eq!(
                openai_chat_url(base),
                "https://api.deepseek.com/v1/chat/completions",
                "base={base}"
            );
        }
        // 用户误填完整端点：原样使用（这正是「测试连接 404」的根因）。
        assert_eq!(
            openai_chat_url("https://tyapi.lxseek.com/v1/chat/completions"),
            "https://tyapi.lxseek.com/v1/chat/completions"
        );
        assert_eq!(
            openai_chat_url("https://gateway.local/chat/completions"),
            "https://gateway.local/chat/completions"
        );
        // 自建网关的非 /v1 版本段保持原样。
        assert_eq!(
            openai_chat_url("https://gateway.local/v2"),
            "https://gateway.local/v2/chat/completions"
        );
        // 路径本身不是版本段时按根处理。
        assert_eq!(
            openai_chat_url("https://gateway.local/api"),
            "https://gateway.local/api/v1/chat/completions"
        );
    }

    #[test]
    fn models_urls_handle_base_url_shapes() {
        // OpenAI：裸域名补 /v1，带版本段不重复，误填 /chat/completions 被剥。
        assert_eq!(
            openai_models_url("https://api.deepseek.com"),
            "https://api.deepseek.com/v1/models"
        );
        assert_eq!(
            openai_models_url("https://api.deepseek.com/v1"),
            "https://api.deepseek.com/v1/models"
        );
        assert_eq!(
            openai_models_url("https://tyapi.lxseek.com/v1/chat/completions"),
            "https://tyapi.lxseek.com/v1/models"
        );
        assert_eq!(
            openai_models_url("https://gateway.local/v2"),
            "https://gateway.local/v2/models"
        );
        // Anthropic：去重复 /v1。
        assert_eq!(
            anthropic_models_url("https://api.anthropic.com"),
            "https://api.anthropic.com/v1/models"
        );
        assert_eq!(
            anthropic_models_url("https://api.anthropic.com/v1"),
            "https://api.anthropic.com/v1/models"
        );
        // 误填完整端点：聊天可用，拉模型也要能工作。
        assert_eq!(
            anthropic_models_url("https://api.anthropic.com/v1/messages"),
            "https://api.anthropic.com/v1/models"
        );
        // Gemini：去重复 /v1beta。
        assert_eq!(
            gemini_models_url("https://generativelanguage.googleapis.com"),
            "https://generativelanguage.googleapis.com/v1beta/models"
        );
        assert_eq!(
            gemini_models_url("https://generativelanguage.googleapis.com/v1beta"),
            "https://generativelanguage.googleapis.com/v1beta/models"
        );
    }

    #[test]
    fn gemini_models_filters_non_chat_models() {
        let value = json!({
            "models": [
                {
                    "name": "models/gemini-2.5-flash",
                    "supportedGenerationMethods": ["generateContent", "countTokens"]
                },
                {
                    "name": "models/embedding-001",
                    "supportedGenerationMethods": ["embedContent"]
                },
                {
                    "name": "models/gemini-2.5-pro",
                    "supportedGenerationMethods": ["generateContent"]
                },
                {
                    "name": "models/legacy-model"
                }
            ]
        });
        assert_eq!(
            models_from_gemini(&value),
            vec![
                "gemini-2.5-flash".to_string(),
                "gemini-2.5-pro".to_string(),
                "legacy-model".to_string(),
            ]
        );
    }

    #[test]
    fn anthropic_url_does_not_duplicate_v1() {
        for base in [
            "https://api.anthropic.com",
            "https://api.anthropic.com/",
            "https://api.anthropic.com/v1",
            "https://api.anthropic.com/v1/",
        ] {
            assert_eq!(
                anthropic_messages_url(base),
                "https://api.anthropic.com/v1/messages",
                "base={base}"
            );
        }
        // 用户误填完整端点时原样使用。
        assert_eq!(
            anthropic_messages_url("https://proxy.local/v1/messages"),
            "https://proxy.local/v1/messages"
        );
    }

    #[test]
    fn gemini_url_does_not_duplicate_v1beta_or_models_prefix() {
        assert_eq!(
            gemini_url(
                "https://generativelanguage.googleapis.com",
                "gemini-2.5-flash",
                true
            ),
            "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse"
        );
        assert_eq!(
            gemini_url(
                "https://generativelanguage.googleapis.com/v1beta/",
                "models/gemini-2.5-flash",
                false
            ),
            "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent"
        );
    }

    fn sample_request() -> ChatRequest {
        ChatRequest {
            system: "系统提示".into(),
            user: "当前问题".into(),
            history: vec![
                Turn {
                    role: TurnRole::Interviewer,
                    text: "上一问".into(),
                },
                Turn {
                    role: TurnRole::Interviewer,
                    text: "补充".into(),
                },
                Turn {
                    role: TurnRole::Me,
                    text: "上一答".into(),
                },
            ],
            images: vec![ImagePart {
                mime: "image/jpeg".into(),
                data_base64: "QUJD".into(),
            }],
        }
    }

    #[test]
    fn openai_body_maps_history_and_images() {
        let settings = Settings::default();
        let body = openai_body(&settings, &sample_request(), true);

        assert_eq!(body["stream"], true);
        let messages = body["messages"].as_array().expect("messages 应为数组");
        // system + 合并后的面试官发言 + 我的上一答 + 当前问题
        assert_eq!(messages.len(), 4);
        assert_eq!(messages[1]["role"], "user");
        assert_eq!(messages[1]["content"], "上一问\n补充");
        assert_eq!(messages[2]["role"], "assistant");
        assert_eq!(messages[3]["content"][0]["text"], "当前问题");
        assert_eq!(
            messages[3]["content"][1]["image_url"]["url"],
            "data:image/jpeg;base64,QUJD"
        );
    }

    #[test]
    fn anthropic_body_merges_consecutive_roles_and_images() {
        let settings = Settings::default();
        let body = anthropic_body(&settings, &sample_request(), true);

        assert_eq!(body["stream"], true);
        let messages = body["messages"].as_array().expect("messages 应为数组");
        assert_eq!(messages.len(), 3);
        assert_eq!(messages[0]["content"], "上一问\n补充");
        assert_eq!(messages[1]["role"], "assistant");
        assert_eq!(messages[2]["content"][1]["type"], "image");
        assert_eq!(
            messages[2]["content"][1]["source"]["media_type"],
            "image/jpeg"
        );
        assert_eq!(messages[2]["content"][1]["source"]["data"], "QUJD");
    }

    #[test]
    fn anthropic_body_merges_final_user_into_previous_user_turn() {
        let request = ChatRequest {
            system: "s".into(),
            user: "当前问题".into(),
            history: vec![Turn {
                role: TurnRole::Interviewer,
                text: "上一问".into(),
            }],
            images: Vec::new(),
        };
        let body = anthropic_body(&Settings::default(), &request, false);
        let messages = body["messages"].as_array().expect("messages 应为数组");
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0]["content"], "上一问\n当前问题");
    }

    #[test]
    fn anthropic_body_inserts_leading_user_when_history_starts_with_me() {
        let request = ChatRequest {
            system: "s".into(),
            user: "当前问题".into(),
            history: vec![
                Turn {
                    role: TurnRole::Me,
                    text: "我先把背景讲完".into(),
                },
                Turn {
                    role: TurnRole::Interviewer,
                    text: "上一问".into(),
                },
            ],
            images: Vec::new(),
        };
        let body = anthropic_body(&Settings::default(), &request, false);
        let messages = body["messages"].as_array().expect("messages 应为数组");
        assert_eq!(messages.len(), 3);
        assert_eq!(messages[0]["role"], "user");
        assert_eq!(messages[0]["content"], LEADING_USER_PLACEHOLDER);
        assert_eq!(messages[1]["role"], "assistant");
        assert_eq!(messages[2]["role"], "user");
        // 首尾都必须是 user。
        assert_eq!(messages.last().unwrap()["role"], "user");
    }

    #[test]
    fn gemini_body_maps_roles_and_inline_data() {
        let body = gemini_body(&sample_request());

        let contents = body["contents"].as_array().expect("contents 应为数组");
        assert_eq!(contents.len(), 3);
        assert_eq!(contents[0]["role"], "user");
        assert_eq!(contents[0]["parts"][0]["text"], "上一问\n补充");
        assert_eq!(contents[1]["role"], "model");
        assert_eq!(contents[2]["parts"][0]["text"], "当前问题");
        assert_eq!(
            contents[2]["parts"][1]["inline_data"]["mime_type"],
            "image/jpeg"
        );
        assert_eq!(contents[2]["parts"][1]["inline_data"]["data"], "QUJD");
    }

    #[test]
    fn gemini_body_inserts_leading_user_when_history_starts_with_model() {
        let request = ChatRequest {
            system: "s".into(),
            user: "当前问题".into(),
            history: vec![
                Turn {
                    role: TurnRole::Me,
                    text: "我先讲".into(),
                },
                Turn {
                    role: TurnRole::Interviewer,
                    text: "上一问".into(),
                },
            ],
            images: Vec::new(),
        };
        let body = gemini_body(&request);
        let contents = body["contents"].as_array().expect("contents 应为数组");
        assert_eq!(contents[0]["role"], "user");
        assert_eq!(contents[0]["parts"][0]["text"], LEADING_USER_PLACEHOLDER);
        assert_eq!(contents[1]["role"], "model");
        assert_eq!(contents.last().unwrap()["role"], "user");
    }

    #[test]
    fn gemini_text_of_skips_thought_parts() {
        let value = json!({
            "candidates": [{
                "content": { "parts": [
                    { "text": "正在分析…", "thought": true },
                    { "text": "先给结论。" }
                ]}
            }]
        });
        assert_eq!(gemini_text_of(&value).as_deref(), Some("先给结论。"));
        let thought_only = json!({
            "candidates": [{ "content": { "parts": [{ "text": "x", "thought": true }] } }]
        });
        assert_eq!(gemini_text_of(&thought_only), None);
    }

    #[test]
    fn retry_only_before_first_token_and_for_retryable_errors() {
        let retryable = CoreError::Stream("超时".into());
        assert_eq!(
            retry_decision(1, 0, false, &retryable),
            RetryDecision::Retry
        );
        // 已经输出过文本：不重试，避免重复内容。
        assert_eq!(retry_decision(1, 1, false, &retryable), RetryDecision::Stop);
        // 已取消：不重试。
        assert_eq!(retry_decision(1, 0, true, &retryable), RetryDecision::Stop);
        // 已经用完尝试次数：不重试。
        assert_eq!(retry_decision(2, 0, false, &retryable), RetryDecision::Stop);
        // 不可重试的错误（如 401）：不重试。
        let unauthorized = CoreError::HttpStatus {
            status: 401,
            advice: "Key 无效".into(),
            body: "".into(),
        };
        assert_eq!(
            retry_decision(1, 0, false, &unauthorized),
            RetryDecision::Stop
        );
    }

    #[test]
    fn status_advice_is_chinese_and_actionable() {
        let settings = Settings {
            base_url: "https://api.deepseek.com/v1".into(),
            model: "deepseek-chat".into(),
            ..Settings::default()
        };
        assert!(status_advice(401, &settings).contains("API Key 无效"));
        assert!(status_advice(403, &settings).contains("权限"));
        let not_found = status_advice(404, &settings);
        assert!(not_found.contains("https://api.deepseek.com/v1"));
        assert!(not_found.contains("deepseek-chat"));
        assert!(status_advice(429, &settings).contains("重新生成"));
        assert!(status_advice(503, &settings).contains("服务端异常"));
    }

    #[test]
    fn http_error_status_is_not_retryable_for_auth_but_is_for_429() {
        let settings = Settings::default();
        let _ = settings;
        let unauthorized = CoreError::HttpStatus {
            status: 401,
            advice: "x".into(),
            body: "y".into(),
        };
        assert!(!unauthorized.is_retryable());
        let limited = CoreError::HttpStatus {
            status: 429,
            advice: "x".into(),
            body: "y".into(),
        };
        assert!(limited.is_retryable());
    }

    /// 流式解析的两个上限不能太小，否则正常响应会被误判成异常。
    ///
    /// 这两条是「改一个字符会不会红」的守卫。`MAX_SSE_LINE_BYTES` 的检查在
    /// 异步流循环里（`buffer.len() > MAX_SSE_LINE_BYTES`），不容易单测；但常量
    /// 本身被改小同样危险——真机上一个几 KB 的 SSE 行很常见（长答案整段包在
    /// 一个 `data:` 里），上限设成几百字节会让所有长回答「生成失败」。
    ///
    /// 用 `const { assert!(…) }`：断言的是编译期常量，clippy 的
    /// `assertions_on_constants` 要求这种写法（普通 `assert!` 会被判成
    /// 「这个断言的值是常量」而报错）。
    #[test]
    fn stream_size_limits_are_large_enough() {
        const {
            assert!(
                MAX_SSE_LINE_BYTES >= 64 * 1024,
                "MAX_SSE_LINE_BYTES 太小：长答案可能整段包在一个 SSE data 行里"
            )
        };
        const {
            assert!(
                ERROR_BODY_LIMIT >= 4 * 1024,
                "ERROR_BODY_LIMIT 太小：非 2xx 响应体被截得太狠，看不到服务端原因"
            )
        };
        // 反向：也不该无限制（内存保护的意义就在于有上限）
        const {
            assert!(
                MAX_SSE_LINE_BYTES <= 16 * 1024 * 1024,
                "MAX_SSE_LINE_BYTES 过大，失去了内存保护的意义"
            )
        };
    }

    /// 单个 SSE 行的解码不会因为边界被切坏 UTF-8。
    ///
    /// `MAX_SSE_LINE_BYTES` 的检查发生在**字节层**（`buffer.len()`），所以理论上
    /// 存在「切在多字节字符中间」的风险。这里验证 `parse_sse_data` 对合法输入
    /// 的处理不受影响——真正的多字节保护在 `String::from_utf8_lossy`（末尾那行）。
    #[test]
    fn sse_line_limit_does_not_corrupt_multibyte_input() {
        let line = "data: 中文回答内容";
        assert_eq!(parse_sse_data(line), Some("中文回答内容"));
        // 中文每字 3 字节：14 个字 = 42 字节，远小于上限
        assert!(line.len() < MAX_SSE_LINE_BYTES, "测试样本本身不该超限");
    }

    /// 流式的两个超时预算必须落在合理区间。
    ///
    /// 首字：实测推理模型 P99 ≈ 120 秒——低于 120 秒会把正常慢响应判死。
    /// 空闲：30–60 秒——太长用户干等，太短会把慢模型的正常停顿判成断线。
    #[test]
    fn stream_timeouts_cover_measured_ttft_and_are_bounded() {
        const {
            assert!(
                STREAM_FIRST_TOKEN_TIMEOUT.as_secs() >= 120,
                "首字超时低于实测 P99（120 秒），慢模型会被误判超时"
            )
        };
        const {
            assert!(
                STREAM_FIRST_TOKEN_TIMEOUT.as_secs() <= 300,
                "首字超时过长：用户要等太久才知道失败"
            )
        };
        const {
            assert!(
                STREAM_IDLE_TIMEOUT.as_secs() >= 30,
                "空闲超时过短：慢模型的正常停顿会被判成断线"
            )
        };
        const {
            assert!(
                STREAM_IDLE_TIMEOUT.as_secs() <= 60,
                "空闲超时过长：连接挂死后用户要干等一分钟以上"
            )
        };
        // 重试间隔要短到用户不觉得卡住，又不能立刻重试导致连续撞限流
        const {
            assert!(
                STREAM_RETRY_DELAY.as_millis() >= 500 && STREAM_RETRY_DELAY.as_secs() <= 5,
                "STREAM_RETRY_DELAY 不在合理区间（0.5–5 秒）"
            )
        };
    }

    /// 超时文案要区分「首字没来」和「输出到一半断了」，并带上实际预算秒数。
    #[test]
    fn stream_timeout_message_distinguishes_first_token_and_idle() {
        let first = stream_timeout_message(0, STREAM_FIRST_TOKEN_TIMEOUT);
        assert!(first.contains("首字"), "首字超时要说明是首字：{first}");
        assert!(
            first.contains(&STREAM_FIRST_TOKEN_TIMEOUT.as_secs().to_string()),
            "要带上实际预算秒数：{first}"
        );
        assert!(
            !first.contains("生成中断"),
            "还没输出任何内容，不该说「生成中断」：{first}"
        );

        let idle = stream_timeout_message(12, STREAM_IDLE_TIMEOUT);
        assert!(idle.contains("生成中断"), "已输出过文本要提示中断：{idle}");
        assert!(idle.contains("重新生成"), "要给出补救动作：{idle}");
        assert!(
            idle.contains(&STREAM_IDLE_TIMEOUT.as_secs().to_string()),
            "要带上空闲预算秒数：{idle}"
        );
    }

    /// 非流式超时按输入规模选择：整理档案（24000 字）必须拿到长预算。
    #[test]
    fn complete_timeout_scales_with_request_size() {
        let short = ChatRequest {
            system: "s".into(),
            user: "u".into(),
            ..ChatRequest::default()
        };
        assert_eq!(complete_timeout(&short), COMPLETE_TIMEOUT);

        // 模拟整理档案：system + user 合计超过 24000 字。
        let long = ChatRequest {
            system: "系统提示".into(),
            user: "资料".repeat(12_000),
            ..ChatRequest::default()
        };
        assert_eq!(complete_timeout(&long), COMPLETE_LONG_TIMEOUT);
        const {
            assert!(
                COMPLETE_LONG_TIMEOUT.as_secs() >= 180,
                "整理档案的输入可达 24000 字，60 秒量级的总超时必然误杀"
            )
        };
        const {
            assert!(
                COMPLETE_LONG_TIMEOUT.as_secs() <= 600,
                "长超时不该超过 10 分钟"
            )
        };
    }

    /// 5xx 是服务端临时异常，必须可重试；4xx 除 429 外都不该重试。
    ///
    /// 边界 `>= 500` 此前没有测试——把它写成 `> 500` 时 500 不再重试，而所有
    /// 测试仍然绿。真机上 500 是最常见的服务端异常之一（网关上游失败），
    /// 少了这条重试用户会看到「生成失败」而不是自动恢复。
    #[test]
    fn http_5xx_is_retryable_and_4xx_is_not() {
        let mk = |status: u16| CoreError::HttpStatus {
            status,
            advice: String::new(),
            body: String::new(),
        };

        // 4xx：只有 429 可重试
        for status in [400, 401, 403, 404, 422, 429] {
            assert_eq!(
                mk(status).is_retryable(),
                status == 429,
                "HTTP {status} 的可重试判据不对"
            );
        }

        // 5xx 边界：499 不可重试，500 起全部可重试
        assert!(!mk(499).is_retryable(), "499 不是服务端异常，不该重试");
        for status in [500, 502, 503, 504, 599] {
            assert!(
                mk(status).is_retryable(),
                "HTTP {status} 是服务端异常，应当重试"
            );
        }
    }

    /// 流式错误一律可重试（是否真的重试由 `retry_decision` 再判）。
    ///
    /// 两者是两个问题：`is_retryable` 说「这种错误值得再试」，
    /// `retry_decision` 说「现在这一刻能不能再试」（未输出、未取消、还有次数）。
    #[test]
    fn stream_errors_are_always_retryable_but_decision_guards() {
        let stream = CoreError::Stream("连接中断".into());
        assert!(stream.is_retryable(), "流式中断应当可重试");

        // 已经输出过文本 → 不能重试（否则会把半截答案重放）
        assert_eq!(
            retry_decision(1, 5, false, &stream),
            RetryDecision::Stop,
            "已输出文本时不该重试"
        );
        // 用户取消 → 不能重试
        assert_eq!(
            retry_decision(1, 0, true, &stream),
            RetryDecision::Stop,
            "已取消时不该重试"
        );
        // 未输出、未取消、还有次数 → 重试
        assert_eq!(
            retry_decision(1, 0, false, &stream),
            RetryDecision::Retry,
            "首字前中断应当重试一次"
        );
    }
}
