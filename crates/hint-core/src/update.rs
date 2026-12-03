//! 启动时检查更新（强制）。
//!
//! ## 为什么自己写而不用 `tauri-plugin-updater`
//!
//! 官方插件的 `latest.json` 流程要求每个平台产物配 minisign 签名，且签名必须由
//! 私钥在 CI 里生成、公钥编译进二进制。本项目走的是 NSIS 安装包（`/S` 可静默安装），
//! 用 GitHub Releases 的 assets 直接下载安装包就够，不需要额外维护一对密钥与签名
//! 文件——少一个会在发版时忘掉、然后「自动更新悄悄失效」的环节。
//!
//! ## 与其他网络请求的区别
//!
//! 更新检查访问的是 **github.com / objects.githubusercontent.com**，与模型接口
//! 完全不同路径。用户的代理设置（Clash 等）常常只代理模型域名、不代理 GitHub，
//! 实测过直连 GitHub 反而更快（11.9 秒下完 8.4 MB，走本地代理 120 秒超时）。
//! 所以这里**默认直连**，代理只作为兜底尝试。

use serde::{Deserialize, Serialize};
use std::io::Write;
use std::path::Path;
use std::time::Duration;

/// 仓库坐标（固定，不从配置读——用户改不了自己的更新源才有意义）。
const REPO: &str = "ojbkxc/hint";

/// 检查更新的整体超时。启动路径上不能让用户干等。
const CHECK_TIMEOUT: Duration = Duration::from_secs(12);

/// 下载安装包的超时（8.4 MB 在慢网下也要给足）。
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(180);

/// 安装包大小上限。下载时**逐块**累计校验，超限即中止并删除 `.part`，
/// 避免被指向超大文件时把磁盘写满（命令层还有一道下载后兜底）。
const MAX_INSTALLER_BYTES: u64 = 150 * 1024 * 1024;

/// 更新链路允许访问的主机（精确匹配）。
///
/// 重定向逐跳校验：GitHub Releases 的下载会从 `github.com` 跳转到
/// `objects.githubusercontent.com`（以及若干 `*.githubusercontent.com` 变体）。
/// 只放行这些，即使上游被投毒把 Location 指到攻击者主机也会被拒。
const UPDATE_ALLOWED_HOSTS: &[&str] = &[
    "api.github.com",
    "github.com",
    "objects.githubusercontent.com",
    "release-assets.githubusercontent.com",
    "github-releases.githubusercontent.com",
    "codeload.github.com",
];

/// 主机是否在更新链路的允许集合内。抽成纯函数便于单测。
fn host_allowed(host: Option<&str>) -> bool {
    matches!(host, Some(h) if UPDATE_ALLOWED_HOSTS.contains(&h))
}

/// 逐跳校验重定向目标：只跟随指向允许主机的跳转，且限制跳数。
fn update_redirect_policy() -> reqwest::redirect::Policy {
    reqwest::redirect::Policy::custom(|attempt| {
        if attempt.previous().len() >= 10 {
            return attempt.error("更新下载重定向次数过多");
        }
        if host_allowed(attempt.url().host_str()) {
            attempt.follow()
        } else {
            let url = attempt.url().to_string();
            attempt.error(format!("更新下载拒绝重定向到非允许的主机：{url}"))
        }
    })
}

/// 发现的新版本。
///
/// 需要 `Serialize`：它直接作为 Tauri 命令的返回值过 IPC。字段统一 camelCase
/// 以匹配前端（`installerUrl` / `installerName`）——两端命名不一致时前端会拿到
/// `undefined` 却仍然「请求成功」，是最难查的一类错。
///
/// 同时需要 `Deserialize`：`download_update(info)` 要把前端传回的对象读回来。
/// `rename_all` 对两个方向都生效，所以 derive 一次即可，不必手写 impl。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    /// 最新版本号（去掉前缀 `v`），如 `1.1.32`。
    pub version: String,
    /// 安装包下载地址。
    pub installer_url: String,
    /// 安装包文件名（用于落盘）。
    pub installer_name: String,
    /// 该版本的发布说明（Markdown 原文）。
    #[serde(default)]
    pub notes: String,
}

/// GitHub Releases API 的响应里我们用到的字段。
#[derive(Debug, Deserialize)]
struct Release {
    tag_name: String,
    #[serde(default)]
    body: String,
    #[serde(default)]
    assets: Vec<Asset>,
}

#[derive(Debug, Deserialize)]
struct Asset {
    name: String,
    browser_download_url: String,
}

/// 解析后的版本号：最多四段数字 + 可选预发布后缀。
///
/// ## 为什么不是「三段数字」
///
/// 旧实现只取三段、第三段截数字前缀：`1.2.3.4` 与 `1.2.3` 会判成相等（漏更），
/// `1.2.3-beta` 与 `1.2.3-alpha` 也会判成相等（漏更）。这里按 semver 口径
/// 比较：四段逐段比；预发布后缀按段比较，正式版恒大于同号预发布版。
#[derive(Debug, Clone, PartialEq, Eq)]
struct Version {
    parts: [u64; 4],
    prerelease: Option<String>,
}

impl Version {
    /// 解析 `v1.2.3` / `1.2.3.4` / `1.2.3-beta.1`；解析失败返回 `None`
    /// （调用方据此跳过更新，绝不在版本号格式异常时把用户卡住）。
    fn parse(raw: &str) -> Option<Self> {
        let trimmed = raw.trim().trim_start_matches(['v', 'V']);
        let (core, prerelease) = match trimmed.split_once('-') {
            Some((core, pre)) => (core, Some(pre.to_string())),
            None => (trimmed, None),
        };
        let mut parts = [0u64; 4];
        let mut count = 0usize;
        for (index, segment) in core.split('.').enumerate() {
            // 最多四段；3–4 段纯数字才认（"1.1" 这类残缺版本判为无法解析）。
            if index >= 4 {
                return None;
            }
            if segment.is_empty() || !segment.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            parts[index] = segment.parse().ok()?;
            count += 1;
        }
        if count < 3 {
            return None;
        }
        Some(Self { parts, prerelease })
    }
}

impl Ord for Version {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        use std::cmp::Ordering;
        self.parts
            .cmp(&other.parts)
            .then_with(|| match (&self.prerelease, &other.prerelease) {
                (None, None) => Ordering::Equal,
                // 正式版 > 预发布版：1.2.3 比 1.2.3-beta 新（与 semver 一致）。
                (None, Some(_)) => Ordering::Greater,
                (Some(_), None) => Ordering::Less,
                (Some(a), Some(b)) => compare_prerelease(a, b),
            })
    }
}

impl PartialOrd for Version {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

/// 预发布后缀比较：逐段比，纯数字段按数值、其余按字典序；数字段小于字母段
/// （semver：`alpha.2 < alpha.beta`，`alpha < alpha.1`）。
fn compare_prerelease(a: &str, b: &str) -> std::cmp::Ordering {
    use std::cmp::Ordering;
    let mut a_parts = a.split('.');
    let mut b_parts = b.split('.');
    loop {
        match (a_parts.next(), b_parts.next()) {
            (None, None) => return Ordering::Equal,
            (None, Some(_)) => return Ordering::Less,
            (Some(_), None) => return Ordering::Greater,
            (Some(x), Some(y)) => {
                let order = match (x.parse::<u64>(), y.parse::<u64>()) {
                    (Ok(nx), Ok(ny)) => nx.cmp(&ny),
                    (Ok(_), Err(_)) => Ordering::Less,
                    (Err(_), Ok(_)) => Ordering::Greater,
                    (Err(_), Err(_)) => x.cmp(y),
                };
                if order != Ordering::Equal {
                    return order;
                }
            }
        }
    }
}

/// 新版本是否比当前版本更新。
///
/// 只认「严格更大」：相同或更旧都不更新，避免用户手动装了测试版之后被「降级」
/// 回正式版。
pub fn is_newer(latest: &str, current: &str) -> bool {
    match (Version::parse(latest), Version::parse(current)) {
        (Some(latest), Some(current)) => latest > current,
        // 任何一边解析不出来都不更新（宁可漏更，不可卡死）。
        _ => false,
    }
}

/// 从 release 响应里挑出当前平台的安装包。
///
/// 只认 `_x64-setup.exe`：这是 NSIS 安装包，支持 `/S` 静默安装。`.exe`（裸程序）
/// 与 `.msi` 都不能原地替换正在运行的自身。
fn pick_installer(release: &Release) -> Option<&Asset> {
    release
        .assets
        .iter()
        .find(|asset| asset.name.ends_with("_x64-setup.exe"))
}

/// 把 GitHub 资产名收敛成一个**安全的目标文件名**。
///
/// ## 为什么需要
///
/// `installer_name` 来自 GitHub Releases 的 asset 名，属于**外部输入**。
/// 旧实现把整串直接 `dir.join()`：一个带 `../` 或绝对路径的资产名就能把安装包
/// 写到临时目录**之外**（路径穿越），或替换掉任意路径上的同名文件。
///
/// ## 判据
///
/// 只取路径的**末段**，且末段必须是本程序安装包的命名（`hint_<版本>_x64-setup.exe`）：
/// - `"hint_1.2.0_x64-setup.exe"` → 原样；
/// - `"../evil.exe"` → `"evil.exe"`（穿越被剥掉，但不是本程序命名 → 拒绝）；
/// - `"/abs/path/x.exe"` → `"x.exe"`（绝对路径被剥成末段，非本程序命名 → 拒绝）；
/// - 没有末段（空串、纯分隔符、`"."`/`".."`）→ 报错，拒绝下载。
///
/// 末段必须是本程序命名，才能保证「下载并执行的 exe 一定是我们自己的安装包」，
/// 与 [`prune_stale_installers`] 的归属判据一致。
///
/// 抽成纯函数是为了能被单测钉住：内联在命令层时，「穿越被剥掉」这条判据
/// 没有测试，改错（比如改用 `strip_prefix` 只剥一次）不会让任何测试变红，
/// 而用户拿到的是把安装包写错位置的静默失败。
pub fn installer_dest_name(installer_name: &str) -> Result<String, String> {
    let last = std::path::Path::new(installer_name)
        .file_name()
        .ok_or_else(|| "安装包文件名无效".to_string())?;
    let name = last.to_string_lossy().into_owned();
    if name.is_empty() {
        return Err("安装包文件名无效".to_string());
    }
    // 只接受本项目安装包的命名（`hint_<版本>_x64-setup.exe`）：防止异常 API 资产名
    // 让落盘/执行的文件与本程序无关，且与 `prune_stale_installers` 的归属判据一致。
    if !is_own_installer_file(&name) {
        return Err(format!("安装包文件名不是本程序的安装包：{name}"));
    }
    Ok(name)
}

/// 清理临时目录里上一次留下的安装包。
///
/// ## 为什么需要
///
/// 真机查过 `%TEMP%\hint-update`：**从来没有被清理过**。每次更新都往这儿丢一个
/// 约 8.4MB 的 `hint_x.y.z_x64-setup.exe`，失败的下载还留 `.part`。用户更新十几次
/// 就是 100MB 死重量，而 Temp 目录很少被主动看——只有磁盘满了才会被发现。
///
/// ## 为什么在「下载前」清而不是「安装后」清
///
/// 安装成功后本进程会立即退出（要腾出 exe 让安装器替换），那时再删已经来不及；
/// 而失败重试的路径也走不到「安装成功」。放在下载前是唯一覆盖全部分支的位置。
///
/// ## 只删文件，不递归
///
/// 这是临时目录，正常情况下不该有子目录。万一有（用户误放），留给用户——
/// 清理工具最忌讳「顺手删了不该删的东西」。
///
/// ## 只删自己下载的文件
///
/// 旧实现「是文件就删」：临时目录里任何用户/其它程序的文件都会被顺手清掉。
/// 现在按文件名模式（`hint_*_x64-setup.exe` / `.part`）判断归属，不是本程序
/// 下载的一律不动。
pub fn prune_stale_installers(dir: &Path) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        // 目录不存在是首次运行的正常状态，不是错误。
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
            continue;
        };
        if is_own_installer_file(name) {
            let _ = std::fs::remove_file(&path);
        }
    }
}

/// 文件名是否为本程序下载的安装包 / 半截下载。
///
/// 实际产物形如 `hint_1.1.123_x64-setup.exe`；`download_installer` 的 `.part`
/// 由 `with_extension("part")` 生成，即 `hint_1.1.123_x64-setup.part`
/// （历史版本还可能留下 `.exe.part`）。
fn is_own_installer_file(name: &str) -> bool {
    name.starts_with("hint_")
        && (name.ends_with("_x64-setup.exe")
            || name.ends_with("_x64-setup.part")
            || name.ends_with("_x64-setup.exe.part"))
}

/// 多久之内不重复查更新。
///
/// ## 为什么需要
///
/// GitHub 的匿名 REST API 限流是**每小时 60 次**。本项目每次启动都查一次 latest，
/// 用户反复重启（调设置、试设备）几十分钟就能打满，之后所有检查都返回 403。
/// 真机日志里确实出现过连续两条「检查更新失败：HTTP 403 Forbidden」——
/// 那时的表现是「自动更新悄悄不工作了」，而用户完全看不出原因。
///
/// 6 小时的依据：发版不会比这更频繁（本项目的发版节奏是每天几次到几天一次），
/// 而一天最多 4 次请求，离限流线很远。
pub const CHECK_CACHE_TTL_MS: i64 = 6 * 60 * 60 * 1000;

/// 上次检查的结果，落在配置目录里（与 settings.json 同级）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheckCache {
    /// 上次检查的时间（Unix 毫秒）。
    pub checked_at: i64,
    /// 当次查到的版本号（已是最新时也记，用于「刚发版」的快速比对）。
    pub latest: String,
}

impl UpdateCheckCache {
    /// 缓存是否还新鲜（未到 TTL）。
    pub fn is_fresh(&self, now_ms: i64) -> bool {
        // 未来时间戳（时钟回拨/手改文件）当作过期——宁可多查一次，也不要
        // 因为一个坏值把更新永久卡住。
        if self.checked_at > now_ms {
            return false;
        }
        now_ms - self.checked_at < CHECK_CACHE_TTL_MS
    }
}

/// 构造 HTTP 客户端。默认直连，代理只作兜底。
fn build_client(proxy: Option<&str>) -> Result<reqwest::Client, String> {
    let mut builder = reqwest::Client::builder()
        .timeout(CHECK_TIMEOUT)
        .redirect(update_redirect_policy())
        .user_agent("hint-updater");
    if let Some(url) = proxy.filter(|url| !url.trim().is_empty()) {
        match reqwest::Proxy::all(url) {
            Ok(parsed) => builder = builder.proxy(parsed),
            // 代理地址解析失败就直连——更新网络路径不该因为一条坏配置而失效。
            Err(error) => {
                tracing::warn!(%error, "更新检查的代理地址无法解析，改用直连");
                builder = builder.no_proxy();
            }
        }
    } else {
        builder = builder.no_proxy();
    }
    builder
        .build()
        .map_err(|error| format!("创建网络客户端失败：{error}"))
}

/// 查询 GitHub 上是否有比 `current` 更新的版本。
///
/// 返回 `Ok(None)` 表示「已是最新」或「无法判断」——**所有失败都退化成不更新**，
/// 因为它在启动路径上：网络不通、被墙、GitHub 挂了都不该让用户打不开软件。
pub async fn check_latest(
    current: &str,
    proxy: Option<&str>,
) -> Result<Option<UpdateInfo>, String> {
    let client = build_client(proxy)?;
    let url = format!("https://api.github.com/repos/{REPO}/releases/latest");
    let response = client
        .get(&url)
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
        .map_err(|error| format!("查询更新失败：{error}"))?;
    if !response.status().is_success() {
        let status = response.status().as_u16();
        // 403/429 在 GitHub 上是**匿名限流**（每小时 60 次），不是配置错误。
        // 真机日志里出现过「检查更新失败：HTTP 403 Forbidden」，用户看不出该怎么办。
        // 说清「明天/一小时后自动恢复」比报状态码有用。
        if status == 403 || status == 429 {
            return Err(format!(
                "查询更新失败：HTTP {status}（GitHub 匿名接口限流，每小时 60 次；\
                 稍后会自动恢复，不影响使用）"
            ));
        }
        return Err(format!("查询更新失败：HTTP {status}"));
    }
    let release: Release = response
        .json()
        .await
        .map_err(|error| format!("解析更新信息失败：{error}"))?;

    if !is_newer(&release.tag_name, current) {
        tracing::info!(
            latest = %release.tag_name,
            current,
            "已是最新版本"
        );
        return Ok(None);
    }

    let Some(asset) = pick_installer(&release) else {
        // 有新版但没有可用的安装包：不要卡住用户，只记一条日志。
        tracing::warn!(
            latest = %release.tag_name,
            assets = ?release.assets.iter().map(|a| a.name.as_str()).collect::<Vec<_>>(),
            "发现新版本但没有 x64 安装包，跳过自动更新"
        );
        return Ok(None);
    };

    Ok(Some(UpdateInfo {
        version: release.tag_name.trim_start_matches(['v', 'V']).to_string(),
        installer_url: asset.browser_download_url.clone(),
        installer_name: asset.name.clone(),
        notes: release.body,
    }))
}

/// 下载安装包到 `dest`，返回实际写入的字节数。
///
/// 先写 `.part` 再改名：下载中断留下的半个文件不能被误当成可用安装包。
pub async fn download_installer(
    info: &UpdateInfo,
    dest: &Path,
    proxy: Option<&str>,
) -> Result<u64, String> {
    // 初始 URL 也校验主机：壳层虽已按前缀白名单挡过一次，但本函数是 public，
    // 其它调用点未必挡；下载器自身也要能拒绝非更新链路主机的初始地址。
    let initial_host = reqwest::Url::parse(&info.installer_url)
        .ok()
        .and_then(|url| url.host_str().map(str::to_string));
    if !host_allowed(initial_host.as_deref()) {
        return Err(format!(
            "安装包下载地址不是允许的更新源：{}",
            info.installer_url.trim()
        ));
    }
    let client = build_client(proxy)?;
    let mut response = client
        .get(&info.installer_url)
        // 下载不受检查的超时限制，用单独的读超时。
        .timeout(DOWNLOAD_TIMEOUT)
        .send()
        .await
        .map_err(|error| format!("下载安装包失败：{error}"))?;
    if !response.status().is_success() {
        return Err(format!("下载安装包失败：HTTP {}", response.status()));
    }
    // 服务端若声明了 Content-Length，先按它预判，省得白写一遍再删。
    if let Some(len) = response
        .content_length()
        .filter(|len| *len > MAX_INSTALLER_BYTES)
    {
        return Err(format!(
            "安装包大小 {} MB 超出上限（{} MB），已拒绝下载",
            len / 1024 / 1024,
            MAX_INSTALLER_BYTES / 1024 / 1024
        ));
    }

    if let Some(dir) = dest.parent() {
        std::fs::create_dir_all(dir).map_err(|error| format!("创建下载目录失败：{error}"))?;
    }
    let part = dest.with_extension("part");
    let mut file =
        std::fs::File::create(&part).map_err(|error| format!("创建文件失败：{error}"))?;
    let mut written = 0u64;
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|error| format!("下载中断：{error}"))?
    {
        written += chunk.len() as u64;
        // 逐块校验：Content-Length 可能缺失或撒谎，写盘前就拦住，避免磁盘被填满。
        if written > MAX_INSTALLER_BYTES {
            drop(file);
            let _ = std::fs::remove_file(&part);
            return Err(format!(
                "安装包大小超出上限（{} MB），下载已中止",
                MAX_INSTALLER_BYTES / 1024 / 1024
            ));
        }
        file.write_all(&chunk)
            .map_err(|error| format!("写入安装包失败：{error}"))?;
    }
    file.flush()
        .map_err(|error| format!("刷新安装包失败：{error}"))?;
    drop(file);

    // 空文件说明服务端给了 0 字节：绝不能当成下载成功。
    if written == 0 {
        let _ = std::fs::remove_file(&part);
        return Err("下载到的安装包是空文件".to_string());
    }
    std::fs::rename(&part, dest).map_err(|error| format!("保存安装包失败：{error}"))?;
    Ok(written)
}
#[cfg(test)]
mod tests {
    use super::*;

    /// 重定向目标主机白名单：只放行 GitHub 更新链路的主机，其余一律拒绝。
    ///
    /// ## 为什么需要
    ///
    /// 更新包 URL 由前端回传，重定向目标壳层拿不到。若不在下载器里逐跳校验，
    /// 一个把 Location 指到攻击者主机的响应就能让客户端下载并安装任意 exe。
    #[test]
    fn redirect_host_allowlist_is_exact() {
        // GitHub 更新链路会经过的主机都应放行
        for ok in [
            "github.com",
            "objects.githubusercontent.com",
            "release-assets.githubusercontent.com",
            "api.github.com",
        ] {
            assert!(host_allowed(Some(ok)), "应放行：{ok}");
        }
        // 攻击者/相似域名/缺失主机名一律拒绝
        for bad in [
            "evil.example.com",
            "github.com.evil.net",
            "notgithub.com",
            "raw.githubusercontent.com",
        ] {
            assert!(!host_allowed(Some(bad)), "必须拒绝：{bad}");
        }
        assert!(!host_allowed(None), "缺失主机名必须拒绝");
    }

    /// 安装包目标文件名的校验：穿越被剥掉、绝对路径被剥成末段、空名被拒绝。
    ///
    /// ## 为什么需要
    ///
    /// 资产名是**外部输入**。旧实现把整串直接 `dir.join()`——一个 `../` 开头的
    /// 资产名能把安装包写到临时目录之外，或覆盖任意路径上的同名文件。
    ///
    /// 这条判据此前内联在命令层、**零测试**：改错（比如用 `strip_prefix` 只剥一次，
    /// `../..` 这种多段穿越就漏了）不会有任何测试变红，而用户拿到的是安装包写错
    /// 位置的**静默失败**。
    #[test]
    fn installer_dest_name_strips_traversal_and_rejects_empty() {
        // 正常名：原样保留
        assert_eq!(
            installer_dest_name("hint_1.2.0_x64-setup.exe").unwrap(),
            "hint_1.2.0_x64-setup.exe"
        );

        // 带穿越前缀但末段是本程序安装包：剥成末段后仍合法
        assert_eq!(
            installer_dest_name("../hint_1.2.0_x64-setup.exe").unwrap(),
            "hint_1.2.0_x64-setup.exe",
            "../ 必须被剥掉，否则安装包会写到临时目录之外"
        );
        assert_eq!(
            installer_dest_name("../../../etc/hint_1.2.0_x64-setup.exe").unwrap(),
            "hint_1.2.0_x64-setup.exe",
            "多段穿越必须全部剥掉，只 strip_prefix 一次会漏"
        );
        assert_eq!(
            installer_dest_name("C:\\Windows\\hint_1.2.0_x64-setup.exe").unwrap(),
            "hint_1.2.0_x64-setup.exe",
            "Windows 路径分隔符也要剥掉"
        );

        // 末段不是本程序安装包命名：拒绝，绝不下载/执行非本项目文件
        assert!(
            installer_dest_name("../evil.exe").is_err(),
            "非本程序命名的 exe 必须拒绝"
        );
        assert!(
            installer_dest_name("/abs/path/x.exe").is_err(),
            "非本程序命名的绝对路径也要拒绝"
        );

        // 空名 / 无末段：拒绝下载，而不是写出空文件
        assert!(
            installer_dest_name("").is_err(),
            "空资产名必须拒绝，不能写出空路径"
        );
        assert!(installer_dest_name("..").is_err(), "只有 .. 的也必须拒绝");
        assert!(installer_dest_name("/").is_err(), "只有分隔符的也必须拒绝");
    }

    /// 缓存必须能经 JSON 往返——写盘用 camelCase，读盘也必须是 camelCase。
    ///
    /// 真机现象：缓存文件已经写出（`{"checkedAt":...,"latest":"..."}`），但下次启动
    /// 仍然真实请求了 api.github.com，日志里没有「命中缓存」。两侧 rename 不一致
    /// 是最可能的原因，这条测试把它钉死。
    #[test]
    fn cache_roundtrips_through_json() {
        let original = UpdateCheckCache {
            checked_at: 1_795_727_419_699,
            latest: "1.1.46".into(),
        };
        let text = serde_json::to_string(&original).expect("serialize");
        assert!(
            text.contains("checkedAt"),
            "写盘键名必须是 checkedAt（camelCase）：{text}"
        );
        assert!(!text.contains("checked_at"), "不该出现下划线键名：{text}");

        let back: UpdateCheckCache = serde_json::from_str(&text).expect("deserialize");
        assert_eq!(back, original, "往返后必须完全相同");
        assert!(
            back.is_fresh(original.checked_at + 1000),
            "刚写的缓存应新鲜"
        );
    }

    /// 清理旧安装包：只删文件，保留子目录。
    ///
    /// 真机查过 `%TEMP%\hint-update` **从来没被清理过**——每次更新丢一个 8.4MB
    /// 的安装包，失败的下载还留 `.part`。用户更新十几次就是 100MB 死重量。
    ///
    /// 这里测的是纯逻辑（`prune_stale_installers`），真删盘的部分由命令层调它。
    #[test]
    fn prune_stale_installers_removes_files_only() {
        let dir =
            std::env::temp_dir().join(format!("hint-update-prune-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("建目录");

        let setup = dir.join("hint_1.0.0_x64-setup.exe");
        let part = dir.join("hint_1.1.0_x64-setup.exe.part");
        let keep = dir.join("我的重要文件");
        // 目录里不属于本程序的文件：绝不能被顺手删掉。
        let foreign = dir.join("别人的文件.txt");
        std::fs::write(&setup, b"fake installer").expect("写 setup");
        std::fs::write(&part, b"half").expect("写 part");
        std::fs::write(&foreign, b"user data").expect("写无关文件");
        // 子目录不该被递归删——万一是用户误放的
        std::fs::create_dir_all(&keep).expect("建子目录");
        std::fs::write(keep.join("inside.txt"), b"x").expect("写子目录文件");

        prune_stale_installers(&dir);

        assert!(!setup.exists(), "旧安装包该被删掉：{setup:?}");
        assert!(!part.exists(), "半截下载该被删掉：{part:?}");
        assert!(keep.exists(), "子目录不该被删：{keep:?}");
        assert!(keep.join("inside.txt").exists(), "子目录里的文件不该被动");
        assert!(
            foreign.exists(),
            "只该删自己下载的安装包，无关文件必须保留：{foreign:?}"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 归属判据：本程序产物删，其它文件一律不删。
    #[test]
    fn installer_file_pattern_only_matches_own_downloads() {
        for own in [
            "hint_1.1.123_x64-setup.exe",
            "hint_1.1.123_x64-setup.part",
            "hint_1.1.123_x64-setup.exe.part",
        ] {
            assert!(is_own_installer_file(own), "{own} 应判为本程序产物");
        }
        for foreign in [
            "别人的文件.txt",
            "hint.exe",
            "setup.exe",
            "other_1.0.0_x64-setup.exe",
            "hint_notes.md",
        ] {
            assert!(!is_own_installer_file(foreign), "{foreign} 不该被判为归属");
        }
    }

    /// 目录不存在时不能 panic（首次运行就是这个状态）。
    #[test]
    fn prune_stale_installers_tolerates_missing_dir() {
        let dir = std::env::temp_dir().join("hint-update-never-existed-xyz-9999");
        let _ = std::fs::remove_dir_all(&dir);
        prune_stale_installers(&dir); // 不该 panic
        assert!(!dir.exists(), "不该凭空建目录");
    }

    /// 缓存只在 TTL 内新鲜；未来时间戳当作过期。
    ///
    /// 依据：GitHub 匿名接口限流每小时 60 次，本命令每次启动都跑。真机日志里
    /// 出现过连续 403（限流打满），表现是「自动更新悄悄不工作」。
    #[test]
    fn cache_is_fresh_only_within_ttl() {
        let now = 1_800_000_000_000i64;
        let mk = |checked_at: i64| UpdateCheckCache {
            checked_at,
            latest: "1.1.99".into(),
        };

        // 刚查过 → 新鲜
        assert!(mk(now - 1000).is_fresh(now));
        // 差 1 毫秒到 TTL → 仍新鲜
        assert!(mk(now - CHECK_CACHE_TTL_MS + 1).is_fresh(now));
        // 恰好 TTL → 过期（边界取开区间，宁可多查一次）
        assert!(!mk(now - CHECK_CACHE_TTL_MS).is_fresh(now));
        // 超过 TTL → 过期
        assert!(!mk(now - CHECK_CACHE_TTL_MS - 1).is_fresh(now));

        // 未来时间戳（时钟回拨 / 手改文件）→ 当作过期，不让坏值永久卡住更新
        assert!(!mk(now + 1000).is_fresh(now));
    }

    /// TTL 必须是小时量级：太短会打满限流，太长会错过发版。
    #[test]
    fn cache_ttl_is_hours_not_minutes() {
        const {
            assert!(
                CHECK_CACHE_TTL_MS >= 3_600_000,
                "TTL 至少 1 小时，否则频繁启动会打满 GitHub 限流"
            )
        };
        const {
            assert!(
                CHECK_CACHE_TTL_MS <= 24 * 3_600_000,
                "TTL 不该超过 24 小时，否则发版后一天才看到"
            )
        };
    }

    /// 403 的说明要提到「限流」与「稍后恢复」——只说状态码用户不知道怎么办。
    #[test]
    fn rate_limit_error_message_is_actionable() {
        // 这条断言的是措辞约定：出现 403/429 时必须说清是限流而非配置错误。
        let source = include_str!("update.rs");
        // 找 403 分支附近的文本
        let idx = source
            .find("403 || status == 429")
            .expect("应有 403/429 分支");
        let nearby = &source[idx..(idx + 400).min(source.len())];
        assert!(
            nearby.contains("限流"),
            "403 提示要说明是限流，而不是只报状态码"
        );
        assert!(
            nearby.contains("不影响使用"),
            "要说明不影响使用，否则用户以为软件坏了"
        );
    }

    #[test]
    fn version_compare_basic() {
        assert!(is_newer("1.1.32", "1.1.31"));
        assert!(is_newer("v1.2.0", "1.1.99"));
        assert!(is_newer("2.0.0", "1.99.99"));
        assert!(!is_newer("1.1.31", "1.1.31"));
        // 更旧的不更新（用户手动装了测试版不该被降级）。
        assert!(!is_newer("1.1.30", "1.1.31"));
    }

    #[test]
    fn version_compare_handles_prerelease_suffix() {
        // 第三段带后缀时取数字前缀。
        assert!(is_newer("1.1.32-beta", "1.1.31"));
        assert!(!is_newer("1.1.32-beta", "1.1.32"));
    }

    /// 四段版本号必须逐段比较（`1.2.3.4` > `1.2.3`）。
    ///
    /// 旧实现只取前三段：`1.2.3.4` 与 `1.2.3` 判成相等 → 漏更。
    #[test]
    fn version_compare_handles_four_segments() {
        assert!(is_newer("1.2.3.4", "1.2.3"));
        assert!(is_newer("1.2.4.0", "1.2.3.9"));
        assert!(!is_newer("1.2.3.0", "1.2.3"));
        assert!(!is_newer("1.2.3.4", "1.2.3.4"));
        // 五段不认（无法判断 → 不更新）。
        assert!(!is_newer("1.2.3.4.5", "1.2.3"));
    }

    /// 预发布后缀按段比较：alpha < alpha.1 < beta；正式版 > 同号预发布版。
    #[test]
    fn version_compare_orders_prerelease_suffixes() {
        assert!(is_newer("1.2.3-beta", "1.2.3-alpha"));
        assert!(is_newer("1.2.3-alpha.2", "1.2.3-alpha"));
        assert!(is_newer("1.2.3", "1.2.3-beta"));
        assert!(!is_newer("1.2.3-beta", "1.2.3"));
    }

    #[test]
    fn version_compare_rejects_garbage() {
        // 解析不出来一律不更新——启动路径上不能因为格式异常卡住用户。
        assert!(!is_newer("abc", "1.1.31"));
        assert!(!is_newer("1.1.32", "def"));
        assert!(!is_newer("", "1.1.31"));
        assert!(!is_newer("1.1", "1.1.31"));
    }

    #[test]
    fn picks_only_nsis_installer() {
        let release = Release {
            tag_name: "v1.1.32".into(),
            body: "notes".into(),
            assets: vec![
                Asset {
                    name: "hint.exe".into(),
                    browser_download_url: "https://example.com/hint.exe".into(),
                },
                Asset {
                    name: "hint_1.1.32_x64-setup.exe".into(),
                    browser_download_url: "https://example.com/setup.exe".into(),
                },
            ],
        };
        let asset = pick_installer(&release).expect("应挑到 setup");
        assert_eq!(asset.name, "hint_1.1.32_x64-setup.exe");
    }

    #[test]
    fn no_installer_means_no_update() {
        let release = Release {
            tag_name: "v1.1.32".into(),
            body: String::new(),
            assets: vec![Asset {
                name: "hint.exe".into(),
                browser_download_url: "https://example.com/hint.exe".into(),
            }],
        };
        assert!(pick_installer(&release).is_none());
    }

    #[test]
    fn installer_name_is_reported_for_saving() {
        let release = Release {
            tag_name: "v1.1.32".into(),
            body: "## 更新".into(),
            assets: vec![Asset {
                name: "hint_1.1.32_x64-setup.exe".into(),
                browser_download_url: "https://example.com/x".into(),
            }],
        };
        let asset = pick_installer(&release).unwrap();
        assert_eq!(asset.name, "hint_1.1.32_x64-setup.exe");
    }
}
