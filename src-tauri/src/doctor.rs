//! `hint --doctor`：不启动界面的自助诊断。
//!
//! 用户在反馈「打不开 / 没声音 / 又要下模型」时，最需要的是把环境事实一次性
//! 收集齐：版本、数据目录、模型就绪态、配置与 Key、数据库版本、音频设备、
//! 最近日志错误。全部结果同时打印到控制台（若能附上父控制台）并写入
//! `<app_data_dir>/doctor-report.txt`——release 构建是 windows 子系统、
//! 默认没有控制台，文件是唯一可靠出口。
//!
//! 只读：不下载、不改配置、不创建会话。

use std::fmt::Write as _;
use std::path::{Path, PathBuf};

/// 诊断报告落盘文件名。
const REPORT_NAME: &str = "doctor-report.txt";

/// 读取最近日志错误的最大行数（从尾部回看）。
const LOG_TAIL_LINES: usize = 200;

/// 运行诊断并把报告写到 `app_data_dir`；返回进程退出码（0 正常，1 有阻塞项）。
pub(crate) fn run(app_data_dir: &Path) -> i32 {
    let report = collect(app_data_dir);
    let _ = attach_parent_console();
    print!("{report}");
    let path = app_data_dir.join(REPORT_NAME);
    // 全新机器（或刚被卸载重装、数据目录被清）上 app_data_dir 还不存在，
    // 直接 write 会失败——而 `--doctor` 恰恰最该在这种机器上可用。
    // 先建目录，失败才如实报错。
    let dir_ready = std::fs::create_dir_all(app_data_dir).is_ok();
    let saved = dir_ready && std::fs::write(&path, &report).is_ok();
    if saved {
        println!("\n报告已保存：{}", path.display());
    } else {
        eprintln!("\n报告写入失败（目录不可写）：{}", path.display());
    }
    if report.contains("[阻塞]") { 1 } else { 0 }
}

/// 收集全部诊断信息，返回可直接打印的文本。
///
/// pub(crate)：GUI 的「环境自检」也用它，保证屏幕上看到的内容与
/// --doctor 写进报告的文件完全一致——两处各写一份判据是最容易漂的。
pub(crate) fn collect(app_data_dir: &Path) -> String {
    let mut out = String::new();
    let mut blocking = 0usize;

    let _ = writeln!(out, "hint 诊断报告");
    let _ = writeln!(out, "版本：{}", env!("CARGO_PKG_VERSION"));
    let _ = writeln!(
        out,
        "时间：{}",
        chrono::Local::now().format("%Y-%m-%d %H:%M:%S")
    );
    let _ = writeln!(out, "数据目录：{}", app_data_dir.display());
    let _ = writeln!(out);

    // —— 语音模型 ——
    // 模型根与实际安装位置：1.0.12 起放在 %LOCALAPPDATA%\hint-models，
    // 旧版在数据目录下的 voice/。两个都探，便于判断「升级后是否需要重下」。
    let model_root = model_root_for_report(app_data_dir);
    let manager = hint_stt::ModelManager::new(model_root.clone());
    let _ = writeln!(out, "【语音模型】");
    // 状态里已经带了安装目录，不再单独打一行免得两份路径看着像不一致。
    match manager.status() {
        hint_stt::ModelStatus::Ready { model_dir } => {
            let _ = writeln!(out, "  状态：已就绪");
            let _ = writeln!(out, "  安装位置：{model_dir}");
        }
        hint_stt::ModelStatus::Downloading {
            step,
            resource,
            completed_bytes,
            total_bytes,
        } => {
            let _ = writeln!(
                out,
                "  状态：下载中（{} {}，{} / {}）",
                step.label(),
                resource,
                hint_core::diagnostics::format_mb(completed_bytes),
                hint_core::diagnostics::format_mb(total_bytes)
            );
        }
        hint_stt::ModelStatus::Unprepared {
            downloaded_bytes,
            total_bytes,
        } => {
            let _ = writeln!(
                out,
                "  状态：未就绪（已下载 {} / 共 {}）",
                hint_core::diagnostics::format_mb(downloaded_bytes),
                hint_core::diagnostics::format_mb(total_bytes)
            );
            if downloaded_bytes == 0 {
                let _ = writeln!(out, "  [阻塞] 语音模型尚未下载，无法开始面试");
                blocking += 1;
            } else {
                let _ = writeln!(out, "  提示：有断点续传数据，可在设置页继续下载");
            }
        }
    }
    // 旧位置残留（升级后未迁移或迁移失败）单独提示。
    // 区分「空壳目录」（迁移成功后的残留，删了无损失）与「仍有模型」（迁移
    // 没跑或失败，里面可能还有 241 MB），两种情况该说的话不一样。
    let legacy = app_data_dir.join("voice");
    if legacy.is_dir() && legacy != model_root {
        let legacy_model_dir = legacy.join(hint_stt::assets::DIR_NAME);
        let leftover_bytes = if legacy_model_dir.is_dir() {
            dir_size(&legacy_model_dir)
        } else {
            0
        };
        if leftover_bytes > 0 {
            let _ = writeln!(
                out,
                "  提示：旧模型目录仍有数据（{}，{}），当前使用的是新位置；确认新位置可用后可删除旧目录",
                legacy.display(),
                hint_core::diagnostics::format_mb(leftover_bytes)
            );
        } else {
            let _ = writeln!(
                out,
                "  提示：旧模型目录只剩空壳（{}），可安全删除",
                legacy.display()
            );
        }
    }
    let _ = writeln!(out);

    // —— 配置与凭据 ——
    let settings_path = app_data_dir.join("settings.json");
    // 用 load_reporting 而不是 load：`load` 在配置损坏时会**静默**把文件改名成
    // `.json.bad` 并回退默认值，诊断报告里就只剩「协议：openai / Base URL：未填写」
    // ——看起来像用户没配过，实际是他填的简历、项目、接口全被重置了。
    // 这类「报告本身看不出异常」的情况必须显式点出来。
    let (settings, settings_corrupted) =
        hint_core::settings::Settings::load_reporting(&settings_path);
    let _ = writeln!(out, "【配置】");
    let _ = writeln!(
        out,
        "  配置文件：{}{}",
        settings_path.display(),
        if settings_path.exists() {
            ""
        } else if settings_corrupted {
            "（损坏，已备份为 settings.json.bad，当前是默认值）"
        } else {
            "（不存在，使用默认值）"
        }
    );
    if settings_corrupted {
        let _ = writeln!(
            out,
            "  [阻塞] 配置文件损坏，已回退默认值；简历与项目资料需重新填写（原文件已备份为 settings.json.bad）"
        );
        blocking += 1;
    }
    let provider = settings.provider.as_str();
    let _ = writeln!(out, "  协议：{provider}");
    let has_key = hint_core::secret::has(provider);
    let _ = writeln!(
        out,
        "  API Key：{}",
        if has_key {
            "已保存（Windows 凭据管理器）"
        } else {
            "未保存"
        }
    );
    if !has_key {
        let _ = writeln!(out, "  [阻塞] 当前协议没有 API Key，无法生成答案");
        blocking += 1;
    }
    // Base URL / 模型名只报「是否填写」，不打印内容——避免把用户的自建网关域名
    // 或账号信息写进随手转发的报告。
    let _ = writeln!(
        out,
        "  Base URL：{}",
        if settings.base_url.trim().is_empty() {
            "未填写"
        } else {
            "已填写"
        }
    );
    let _ = writeln!(
        out,
        "  模型名：{}",
        if settings.model.trim().is_empty() {
            "未填写"
        } else {
            "已填写"
        }
    );
    if settings.base_url.trim().is_empty() || settings.model.trim().is_empty() {
        let _ = writeln!(out, "  [阻塞] Base URL 或模型名为空");
        blocking += 1;
    }
    let _ = writeln!(
        out,
        "  浮层不透明度：{:.0}%",
        settings.overlay_opacity * 100.0
    );
    let _ = writeln!(
        out,
        "  浮层字号：{:.0}%",
        settings.overlay_font_scale * 100.0
    );
    // 内容保护直接决定「共享屏幕时对方能不能看到浮层」，是用户最关心的
    // 一项，必须能在报告里自查；同时点明生效的系统门槛。
    let _ = writeln!(
        out,
        "  浮层内容保护（共享屏幕时隐藏）：{}",
        if settings.overlay_content_protected {
            "开（Win10 2004+ 生效）"
        } else {
            "关（共享屏幕时对方能看到浮层）"
        }
    );
    // 代理只报模式与「是否填了地址」，不打印地址本身：代理 URL 可能带
    // 用户名密码（user:pass@host），报告是随手转发的东西。
    let proxy_mode = settings.proxy_mode.as_str();
    let proxy_desc = match proxy_mode {
        "manual" => {
            if settings.proxy_url.trim().is_empty() {
                "手动指定（但地址为空，等同直连）"
            } else {
                "手动指定（地址已填写）"
            }
        }
        "system" => "跟随系统",
        _ => "直连",
    };
    let _ = writeln!(out, "  出网代理：{proxy_desc}");
    let _ = writeln!(
        out,
        "  麦克风：{}",
        hint_core::diagnostics::device_label(&settings.mic_device, "系统默认")
    );
    let _ = writeln!(
        out,
        "  系统输出：{}",
        hint_core::diagnostics::device_label(&settings.output_device, "系统默认")
    );
    let _ = writeln!(out);

    // —— 会话数据库 ——
    let db_path = app_data_dir.join("hint.db");
    let _ = writeln!(out, "【会话数据库】");
    let _ = writeln!(out, "  文件：{}", db_path.display());
    if db_path.exists() {
        // **只读打开**：诊断不能触发迁移。用 `Store::open` 会在旧库上顺带
        // 执行 schema 升级——把「诊断」变成有副作用的操作，而且恰好是迁移
        // 失败的库最需要诊断，打开报告就等于把失败再重演一遍。
        match hint_store::Store::open_read_only(&db_path) {
            Ok(store) => {
                let version: i64 = store
                    .connection()
                    .query_row("PRAGMA user_version", [], |row| row.get(0))
                    .unwrap_or(-1);
                let integrity: String = store
                    .connection()
                    .query_row("PRAGMA integrity_check", [], |row| row.get(0))
                    .unwrap_or_else(|error| format!("检查失败：{error}"));
                let _ = writeln!(out, "  结构版本：{version}");
                let _ = writeln!(out, "  完整性：{integrity}");
                if integrity != "ok" {
                    let _ = writeln!(out, "  [阻塞] 数据库完整性检查未通过");
                    blocking += 1;
                }
                // 数据健康摘要：`integrity_check` 只查文件结构，查不出「结构完好
                // 但内容不对」——孤儿数据、未结束会话、空会话都要单独数。
                match store.data_health() {
                    Ok(h) => {
                        let _ = writeln!(
                            out,
                            "  记录：{} 场会话 / {} 段转录 / {} 条答案",
                            h.sessions, h.segments, h.answers
                        );
                        // 孤儿数据正常应恒为 0（外键级联会清）。非 0 说明库被外部
                        // 改动过、或某条删除路径漏了级联——它会占空间、拖慢查询，
                        // 且永远显示不出来。
                        if h.orphan_segments > 0 || h.orphan_answers > 0 {
                            let _ = writeln!(
                                out,
                                "  [注意] {} 段转录、{} 条答案找不到所属会话（孤儿数据，不影响读但会占空间）",
                                h.orphan_segments, h.orphan_answers
                            );
                        }
                        if h.unfinished > 0 {
                            let _ = writeln!(
                                out,
                                "  未结束的会话：{} 场（正常情况：进程被强杀或崩溃时留下）",
                                h.unfinished
                            );
                        }
                        if h.empty > 0 {
                            let _ = writeln!(
                                out,
                                "  空会话：{} 场（开了会话但没有转录也没有答案，可在复盘页「清理空会话」）",
                                h.empty
                            );
                        }
                    }
                    Err(error) => {
                        let _ = writeln!(out, "  数据健康检查失败：{error}");
                    }
                }
            }
            Err(error) => {
                let _ = writeln!(out, "  打开失败：{error}");
                let _ = writeln!(out, "  [阻塞] 会话数据库无法打开");
                blocking += 1;
            }
        }
    } else {
        let _ = writeln!(out, "  尚无记录（首次启动会创建）");
    }
    let _ = writeln!(out);

    // —— 音频设备 ——
    let _ = writeln!(out, "【音频设备】");
    match hint_audio::list_input_devices() {
        Ok(devices) => {
            let _ = writeln!(out, "  输入设备：{} 个", devices.len());
            for device in devices.iter().take(8) {
                let _ = writeln!(
                    out,
                    "    - {}{}",
                    device.name,
                    if device.is_default {
                        "（默认）"
                    } else {
                        ""
                    }
                );
            }
            if devices.is_empty() {
                let _ = writeln!(out, "  [阻塞] 未检测到麦克风");
                blocking += 1;
            }
        }
        Err(error) => {
            let _ = writeln!(out, "  输入设备枚举失败：{error}");
            let _ = writeln!(out, "  [阻塞] 无法枚举麦克风");
            blocking += 1;
        }
    }
    match hint_audio::list_output_devices() {
        Ok(devices) => {
            let _ = writeln!(out, "  输出设备：{} 个", devices.len());
            for device in devices.iter().take(8) {
                let _ = writeln!(
                    out,
                    "    - {}{}",
                    device.name,
                    if device.is_default {
                        "（默认）"
                    } else {
                        ""
                    }
                );
            }
            if devices.is_empty() {
                let _ = writeln!(out, "  [阻塞] 未检测到系统输出设备，听不到面试官");
                blocking += 1;
            }
        }
        Err(error) => {
            let _ = writeln!(out, "  输出设备枚举失败：{error}");
            let _ = writeln!(out, "  [阻塞] 无法枚举输出设备");
            blocking += 1;
        }
    }
    let _ = writeln!(out);

    // —— 磁盘空间 ——
    //
    // ## 为什么需要
    //
    // 磁盘不够时，用户遇到的是**具体的失败**：模型下载到一半失败、导出写不进去、
    // 配置保存失败——而且每个失败的提示都只针对那一次操作。用户得一个一个试，
    // 试完才知道「原来是磁盘满了」。
    //
    // `--doctor` 的职责是**在用户操作之前**把环境事实说清。磁盘是其中一项，
    // 且有明确的判据：可用空间是否够模型下载（约 300MB 配额）。
    //
    // ## 判据
    //
    // - 可用空间 < 模型下载配额 → `[阻塞]`，并说明具体影响；
    // - 可用空间够但偏紧（< 配额的 2 倍）→ `[注意]`，提示后续操作可能失败；
    // - 拿不到可用空间 → 如实说明，不瞎猜。
    //
    // 配额与 `hint-stt` 的 `REQUIRED_DISK_BYTES` 保持一致：模型下载的预检
    // 用的是同一个数，诊断报告不能再写一套。
    let _ = writeln!(out, "【磁盘空间】");
    let disk_base = app_data_dir;
    match hint_stt::download::disk::free_bytes(disk_base) {
        Some(free) => {
            let required = hint_stt::assets::REQUIRED_DISK_BYTES;
            let free_mb = free / 1024 / 1024;
            let required_mb = required / 1024 / 1024;
            let _ = writeln!(
                out,
                "  数据目录所在卷可用：{} MB（模型下载需约 {} MB）",
                free_mb, required_mb
            );
            if free < required {
                let _ = writeln!(
                    out,
                    "  [阻塞] 磁盘空间不足：无法下载语音模型（约需 {} MB，当前仅 {} MB）。\
                     请清理磁盘后重试。",
                    required_mb, free_mb
                );
                blocking += 1;
            } else if free < required * 2 {
                let _ = writeln!(
                    out,
                    "  [注意] 磁盘空间偏紧（仅够一次模型下载）：导出、配置保存等\
                     写入操作可能因空间不足失败。"
                );
            } else {
                let _ = writeln!(out, "  空间充足");
            }
        }
        None => {
            let _ = writeln!(out, "  无法获取磁盘可用空间（平台或权限限制），跳过检查");
        }
    }
    let _ = writeln!(out);

    // —— 最近日志 ——
    let _ = writeln!(out, "【最近日志】");
    let log_path = app_data_dir.join("logs").join("hint.log");
    let _ = writeln!(out, "  文件：{}", log_path.display());
    match tail_warnings(&log_path, LOG_TAIL_LINES) {
        Ok(lines) if lines.is_empty() => {
            let _ = writeln!(out, "  最近 {LOG_TAIL_LINES} 行内没有 WARN/ERROR");
        }
        Ok(lines) => {
            let _ = writeln!(out, "  最近 {} 条 WARN/ERROR：", lines.len());
            for line in lines {
                let _ = writeln!(out, "    {line}");
            }
        }
        Err(message) => {
            // 「文件不存在」是全新安装的正常状态，不是错误——报「读取失败」
            // 会让用户以为程序坏了（CI 上的冒烟测试正是被这句话误导过一次）。
            if log_path.exists() {
                let _ = writeln!(out, "  读取失败：{message}");
            } else {
                let _ = writeln!(out, "  尚无日志文件（首次启动后会创建）");
            }
        }
    }
    let _ = writeln!(out);

    let _ = writeln!(
        out,
        "结论：{}",
        if blocking == 0 {
            "未发现阻塞项。若仍是「没有声音 / 答不出来」，请连同本报告与 logs/hint.log 一起反馈。"
                .to_string()
        } else {
            format!("发现 {blocking} 个阻塞项，见上文 [阻塞] 行。")
        }
    );
    out
}

/// 目录下所有文件的字节总数（不跟随符号链接，读不到就按 0 算）。
///
/// 只用于报告里「旧目录还剩多少」这一句，精度不重要、绝不能因为权限问题中断诊断。
fn dir_size(path: &Path) -> u64 {
    let mut total = 0u64;
    let Ok(entries) = std::fs::read_dir(path) else {
        return 0;
    };
    for entry in entries.flatten() {
        let Ok(metadata) = entry.metadata() else {
            continue;
        };
        if metadata.is_file() {
            total = total.saturating_add(metadata.len());
        } else if metadata.is_dir() {
            total = total.saturating_add(dir_size(&entry.path()));
        }
    }
    total
}

/// 从日志尾部取 WARN/ERROR 行。
///
/// 筛选与截断规则在 `hint_core::diagnostics::tail_warnings`（那边有单测，
/// 壳层这边只在 CI 上过 clippy/编译，测不了）；取出的每一行再经过
/// [`redact_log_line`] 脱敏。
fn tail_warnings(path: &Path, max_lines: usize) -> Result<Vec<String>, String> {
    let text = std::fs::read_to_string(path).map_err(|error| error.to_string())?;
    Ok(hint_core::diagnostics::tail_warnings(&text, max_lines)
        .into_iter()
        .map(|line| redact_log_line(&line))
        .collect())
}

/// 日志行里需要脱敏的标记（大小写不敏感匹配，匹配后**保留标记本身**、
/// 值替换成 `***`，这样报告里还能看出是哪个字段被隐藏了）。
const SENSITIVE_MARKERS: [&str; 8] = [
    "bearer ",
    "sk-",
    "api_key=",
    "apikey=",
    "access_token=",
    "token=",
    "secret=",
    "key=",
];

/// 值终止符：空白或常见的标点/引号（日志里的值总是被这些包围）。
fn is_value_end(c: char) -> bool {
    c.is_whitespace()
        || matches!(
            c,
            '"' | '\'' | ')' | ']' | '}' | '>' | ',' | ';' | '&' | '，' | '。' | '、' | '；'
        )
}

/// 把日志尾部的一行做脱敏，再进诊断报告。
///
/// ## 为什么必须做
///
/// 报告是「随手转发给支持」的东西，而日志行里可能带：
/// - **完整请求 URL**：reqwest 的错误 Display 会内嵌
///   `https://内网网关.example/v1/chat/completions`——自建网关域名本身
///   就是内部信息（设置区已经只报「是否填写」，日志区不能漏）；
/// - **密钥类片段**：`Authorization: Bearer <token>`、`?key=<API key>`
///   （部分厂商把 Key 放 query）等。
///
/// ## 规则
///
/// - `http(s)://…` → 只留协议前缀，其余替换成 `***`；
/// - 敏感标记（Bearer / sk- / *_key= / token= / secret=）后的值 → `***`；
/// - 标记要求左边界（前一字符不是字母/数字），避免 `hotkey=` 命中 `key=`、
///   `task-` 命中 `sk-` 这类误伤。
fn redact_log_line(line: &str) -> String {
    let masked = mask_urls(line);
    let lower = masked.to_ascii_lowercase();
    let mut out = String::with_capacity(masked.len());
    let mut cursor = 0usize;
    while cursor < masked.len() {
        let next = SENSITIVE_MARKERS
            .iter()
            .copied()
            .filter_map(|marker| find_marker(&lower, marker, cursor).map(|index| (index, marker)))
            .min_by_key(|(index, _)| *index);
        let Some((start, marker)) = next else {
            out.push_str(&masked[cursor..]);
            break;
        };
        out.push_str(&masked[cursor..start]);
        let value_start = start + marker.len();
        // 保留标记本身（含原始大小写，如 `Bearer` / `key=`），只隐藏值。
        out.push_str(&masked[start..value_start]);
        let value_end = masked[value_start..]
            .find(is_value_end)
            .map(|offset| value_start + offset)
            .unwrap_or(masked.len());
        if value_end > value_start {
            out.push_str("***");
        }
        cursor = value_end;
    }
    out
}

/// URL 的终止符：空白或收尾标点。与 [`is_value_end`] 的区别是**不含 `&`**——
/// URL 的 query 由 `&` 串联多个参数，遇 `&` 停会把 `&next=…` 这段漏在报告里。
fn is_url_end(c: char) -> bool {
    c.is_whitespace()
        || matches!(
            c,
            '"' | '\'' | ')' | ']' | '}' | '>' | ',' | ';' | '，' | '。' | '、' | '；'
        )
}

/// 把 `line` 里所有 `http(s)://` 开头的 URL 替换成 `协议://***`。
fn mask_urls(line: &str) -> String {
    let mut out = String::with_capacity(line.len());
    let mut rest = line;
    loop {
        let https = rest.find("https://");
        let http = rest.find("http://");
        let Some(index) = https.into_iter().chain(http).min() else {
            out.push_str(rest);
            return out;
        };
        out.push_str(&rest[..index]);
        let after = &rest[index..];
        let scheme_len = if after.starts_with("https://") { 8 } else { 7 };
        out.push_str(&after[..scheme_len]);
        out.push_str("***");
        let tail = &after[scheme_len..];
        let end = tail.find(is_url_end).unwrap_or(tail.len());
        rest = &tail[end..];
    }
}

/// 在 `lower` 里从 `from` 开始找 `marker`，且要求左边界干净
/// （前一字符不是字母/数字，避免子串误命中）。
fn find_marker(lower: &str, marker: &str, from: usize) -> Option<usize> {
    let mut cursor = from;
    while let Some(offset) = lower[cursor..].find(marker) {
        let index = cursor + offset;
        let boundary_ok = index == 0
            || !lower[..index]
                .chars()
                .next_back()
                .is_some_and(|c| c.is_ascii_alphanumeric());
        if boundary_ok {
            return Some(index);
        }
        cursor = index + marker.len();
    }
    None
}

/// 尝试把输出挂到调用方控制台。
///
/// release 构建带 `windows_subsystem = "windows"`，**进程启动时没有控制台**，
/// 进程的 stdout/stderr 句柄是无效的（指向 NUL 或干脆为 NULL）。这时只调
/// `AttachConsole(ATTACH_PARENT_PROCESS)` 是不够的——控制台附加上了，但
/// CRITICAL 的是：Rust 的 `std::io::stdout()` 仍然指向那个无效句柄，
/// `print!` 继续静默丢弃。实测（1.0.19 真机，cmd 与 PowerShell 都试过）
/// 输出恒为空，报告文件能写。所以必须再 `CreateFileW("CONOUT$")` 拿到
/// 新控制台的句柄并用 `SetStdHandle` 重新绑定。
///
/// 失败不算错误：报告文件仍会写盘，用户至少有文件可看。
#[cfg(windows)]
fn attach_parent_console() -> bool {
    const ATTACH_PARENT_PROCESS: u32 = 0xFFFF_FFFF;
    const STD_OUTPUT_HANDLE: u32 = 0xFFFF_FFF5;
    const STD_ERROR_HANDLE: u32 = 0xFFFF_FFF4;
    const GENERIC_WRITE: u32 = 0x4000_0000;
    const FILE_SHARE_READ: u32 = 0x0000_0001;
    const FILE_SHARE_WRITE: u32 = 0x0000_0002;
    const OPEN_EXISTING: u32 = 3;

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn AttachConsole(dwProcessId: u32) -> i32;
        fn CreateFileW(
            lpFileName: *const u16,
            dwDesiredAccess: u32,
            dwShareMode: u32,
            lpSecurityAttributes: *mut core::ffi::c_void,
            dwCreationDisposition: u32,
            dwFlagsAndAttributes: u32,
            hTemplateFile: *mut core::ffi::c_void,
        ) -> *mut core::ffi::c_void;
        fn SetStdHandle(nStdHandle: u32, hHandle: *mut core::ffi::c_void) -> i32;
        fn GetStdHandle(nStdHandle: u32) -> *mut core::ffi::c_void;
    }

    // SAFETY: 全部是 Win32 控制台句柄操作；句柄由系统释放（进程退出时），
    // 这里不要手动 CloseHandle——之后 stdout 还要用它写数据。
    unsafe {
        // 已经是控制台进程（比如从 cmd 直接跑 debug 版）就别重复附加。
        let already = !GetStdHandle(STD_OUTPUT_HANDLE).is_null();
        if !already {
            let _ = AttachConsole(ATTACH_PARENT_PROCESS);
        }
        // "CONOUT$" 的 UTF-16 字面量（含结尾 NUL）。
        let conout: [u16; 8] = [
            b'C' as u16,
            b'O' as u16,
            b'N' as u16,
            b'O' as u16,
            b'U' as u16,
            b'T' as u16,
            b'$' as u16,
            0,
        ];
        let handle = CreateFileW(
            conout.as_ptr(),
            GENERIC_WRITE,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            core::ptr::null_mut(),
            OPEN_EXISTING,
            0,
            core::ptr::null_mut(),
        );
        // INVALID_HANDLE_VALUE 是 -1。
        if handle.is_null() || handle as isize == -1 {
            return false;
        }
        // 两个流都要绑：诊断报告走 stdout，失败提示走 stderr。
        let ok_out = SetStdHandle(STD_OUTPUT_HANDLE, handle) != 0;
        let ok_err = SetStdHandle(STD_ERROR_HANDLE, handle) != 0;
        ok_out && ok_err
    }
}

#[cfg(not(windows))]
fn attach_parent_console() -> bool {
    true
}

/// 供 `--doctor` 探测模型根目录：与主程序同一规则，但**不触发迁移**。
///
/// 抽出来是因为诊断要在不启动 Tauri 的前提下跑，且必须是只读的——
/// 收集信息时顺手搬 241 MB 会让「诊断」变成有副作用的操作。
pub(crate) fn model_root_for_report(app_data_dir: &Path) -> PathBuf {
    crate::model_root_path(app_data_dir).unwrap_or_else(|| app_data_dir.join("voice"))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// URL 整体脱敏：只留协议，路径/域名/query 都不进报告。
    ///
    /// 报告会被用户随手转发；自建网关域名（内网地址）与 query 里的 Key
    /// 都属于「不该出现在别人屏幕上」的信息。
    #[test]
    fn redaction_masks_full_urls() {
        let line = "2026-01-01T00:00:00Z  WARN 请求失败 error sending request for url (https://gw.internal.example/v1/chat?key=abc123)";
        let redacted = redact_log_line(line);
        assert!(
            !redacted.contains("gw.internal.example"),
            "网关域名不得出现在报告里：{redacted}"
        );
        assert!(!redacted.contains("abc123"), "URL 里的 key 参数同样要隐藏");
        assert!(
            redacted.contains("https://***"),
            "应保留协议便于判断直连/加密"
        );
        assert!(redacted.contains("请求失败"), "正文其余部分原样保留");

        // 多个 URL、http 与 https 混排
        let line = "http://a.example/x 与 https://b.example/y";
        let redacted = redact_log_line(line);
        assert_eq!(redacted, "http://*** 与 https://***");

        // query 的 `&` 不是终止符：`&z=2` 这段不能漏出报告
        let line = "https://a.example/x?y=1&z=2 完成";
        let redacted = redact_log_line(line);
        assert_eq!(redacted, "https://*** 完成");
    }

    /// 密钥类片段：Bearer token、sk- key、*_key=/token= 的值全部替换成 ***。
    #[test]
    fn redaction_masks_secret_fragments() {
        let cases = [
            ("Authorization: Bearer sk-live-abcdef123456", "abcdef123456"),
            ("key=sk-proj-9f8e7d6c5b4a", "9f8e7d6c5b4a"),
            ("api_key=topsecretvalue", "topsecretvalue"),
            ("access_token=ya29.tokenvalue", "ya29.tokenvalue"),
            ("secret=hidden-value", "hidden-value"),
        ];
        for (line, secret) in cases {
            let redacted = redact_log_line(line);
            assert!(
                !redacted.contains(secret),
                "密钥片段不得出现在报告里：{line} → {redacted}"
            );
            assert!(
                redacted.contains("***"),
                "应替换成 ***：{line} → {redacted}"
            );
        }
    }

    /// 不误伤：`hotkey=` 不能被当成 `key=`、普通英文单词里的 `sk-`/`task-`
    /// 不能被当成密钥。
    #[test]
    fn redaction_keeps_false_positive_candidates() {
        assert_eq!(
            redact_log_line("全局 hotkey=ctrl+shift+h 注册成功"),
            "全局 hotkey=ctrl+shift+h 注册成功",
            "hotkey= 不是 key="
        );
        assert_eq!(
            redact_log_line("task-oriented 模式正常"),
            "task-oriented 模式正常",
            "单词内部的 sk- 不是密钥前缀"
        );
        assert_eq!(
            redact_log_line("普通日志没有敏感内容"),
            "普通日志没有敏感内容"
        );
    }

    /// 尾巴截断在脱敏前完成：超长行截断后仍是合法 UTF-8、且不含秘密。
    #[test]
    fn redaction_applies_after_tail_truncation() {
        let dir = std::env::temp_dir().join(format!("hint-doctor-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("建目录");
        let log = dir.join("hint.log");
        std::fs::write(
            &log,
            "2026-01-01T00:00:00Z  WARN 请求 https://gw.internal.example/v1 失败 key=supersecret\n",
        )
        .expect("写日志");

        let lines = tail_warnings(&log, 100).expect("读日志");
        assert_eq!(lines.len(), 1);
        assert!(!lines[0].contains("gw.internal.example"));
        assert!(!lines[0].contains("supersecret"));

        let _ = std::fs::remove_dir_all(&dir);
    }
}
