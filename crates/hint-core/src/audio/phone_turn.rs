//! 电话面试模式的「静默轮换」状态机：单通道混声下判断「这一轮是谁在说」。
//!
//! # 为什么需要它
//!
//! 视频面试有两条独立的采集通道（系统声 = 面试官、麦克风 = 我），联合状态机
//! 直接就知道谁在说话。**电话面试没有系统声通道**：双方的声音都混在同一个麦克风
//! 信号里，无法靠物理通道区分。盲源分离（BSS）在单麦、两人近讲、电话窄带的条件下
//! 不可行；纯 VAD 也不行——候选人自己念叨、自问自答会被当成面试官提问，触发一
//! 次无意义的生成。
//!
//! 电话沟通有一个稳定的结构信号可以借用：**轮次交替**。正常电话面试里是
//! 「面试官问 → 候选人答 → 面试官问 …」，中间靠一段静默切换。本状态机就用这个
//! 静默边界来判定当前段归谁：
//!
//! - 静默 → 出现语音边：进入**面试官轮**（默认把「先开口的那一方」当面试官）；
//! - 静默挂起一段时间后闭段：把这一段送去 STT，判为问题才生成答案；
//! - 生成答案期间是**「我」轮**：这段时间里的语音归「我」（候选人在念答案），
//!   不触发生成。
//!
//! 已知限制（设计上接受，不是 bug）：
//! - 两人**重叠发言**无法切分——混声里分不开，谁压过谁就归谁；
//! - 候选人在面试官轮里插话也会被并进面试官段；
//! - 作答过程中面试官追问会被「我轮」抑制，用户需按手动提问兜底。
//!
//! # 纯逻辑、时钟注入
//!
//! 整个状态机不碰线程、不读系统时钟：每次喂入都带 `now_ms`（引擎时间轴毫秒）。
//! 这样可以在单测里精确构造静默/语音序列，不需要真跑音频设备。

/// 一次闭段的结果：一段已结束的音频该归谁、是否需要生成。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PhoneTurnSegment {
    /// 这一段的角色：面试官轮 or 我轮。
    pub role: PhoneTurnRole,
    /// 段的起始时刻（引擎时间轴毫秒）。
    pub start_ms: u64,
    /// 段的结束时刻（静默边界时刻）。
    pub end_ms: u64,
    /// 这段是「闭段」产生的（静默挂起达到阈值），还是「段长上限」强制切出的。
    /// 强制切出的长段通常是单人长发言，不应被当成问题（见 `should_generate`）。
    pub forced: bool,
}

/// 段角色。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PhoneTurnRole {
    /// 面试官在说。
    Interviewer,
    /// 我在说（含作答期间的语音）。
    Me,
}

/// 静默轮换状态机的阶段。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Phase {
    /// 静默：等下一次语音边。
    Silent,
    /// 面试官轮中（有语音）。
    Interviewer,
    /// 面试官轮后的静默挂起（静默计时中，达到阈值即闭段）。
    InterviewerHangover,
    /// 「我」轮中（生成期间或候选人发言）。
    Me,
    /// 「我」轮后的静默挂起。
    MeHangover,
}

/// 静默轮换状态机的可调参数。
///
/// 全部以毫秒计；默认值面向电话混声场景，**需真实电话混声录音实测调参**——
/// 这里的常量是起点，不是结论。
#[derive(Clone, Copy, Debug)]
pub struct PhoneTurnConfig {
    /// 静默挂起时长：一段语音结束后静默多久算「这一轮说完了」。
    /// 太短会把一句话从中间切断，太长会拖慢生成。
    pub silence_hangover_ms: u64,
    /// 单段最长时长：超过即强制闭段，避免单人长发言永远不结束、延迟越来越高。
    pub max_segment_ms: u64,
    /// 有效语音最短时长：更短的语音段判为噪声/咳嗽，闭段后丢弃、不送 STT。
    pub min_speech_ms: u64,
    /// 语音起点前回补的时长：闭段时把段首之前的一小段静默也带上，避免吞掉首字。
    /// 由采集侧的 Segmenter 负责真正的样本回补；这里只记录逻辑起点。
    pub preroll_ms: u64,
}

impl Default for PhoneTurnConfig {
    fn default() -> Self {
        Self {
            // 与视频模式 SILENCE_HANGOVER_MS 对齐（650ms）：同一套断句手感。
            silence_hangover_ms: 650,
            // 与视频模式 MAX_SEGMENT_MS 对齐（12s）。
            max_segment_ms: 12_000,
            // 与视频模式 MIN_SPEECH_MS 对齐（250ms）。
            min_speech_ms: 250,
            // 与视频模式 PREROLL_MS 对齐（300ms）。
            preroll_ms: 300,
        }
    }
}

/// 静默轮换状态机。
///
/// 调用方（采集侧）每块音频喂一个 [`Self::on_audio`]，拿到「是否有段结束」。
/// 段结束后由会话层送去 STT；识别出的文本是否为问题，再决定要不要生成。
pub struct PhoneTurnTracker {
    config: PhoneTurnConfig,
    phase: Phase,
    /// 当前段（若在进行中）的起点（逻辑起点，已含 preroll）。
    segment_start_ms: Option<u64>,
    /// 当前段内累计的有效语音时长。
    speech_ms: u64,
    /// 当前段内累计的静默时长（仅 hangover 阶段使用）。
    silence_ms: u64,
    /// 最近一次「语音→静默」边界发生的时刻。
    last_voice_end_ms: Option<u64>,
    /// 是否处于「作答中」：为真时，任何新开的段都归「我」轮。
    ///
    /// ## 为什么需要独立的 sticky 标志
    ///
    /// 只看 `phase` 不够：作答期间候选人有停顿，静默挂起会把「我」段闭掉并回到
    /// 静默；此时若再开口，仅凭 phase 会把新段当成面试官轮——可实际上作答还没
    /// 结束，这段语音仍是候选人在念答案。`answering` 在整个作答周期内保持为真，
    /// 让「作答中从静默重新开口」也归「我」。
    answering: bool,
}

impl PhoneTurnTracker {
    pub fn new(config: PhoneTurnConfig) -> Self {
        Self {
            config,
            phase: Phase::Silent,
            segment_start_ms: None,
            speech_ms: 0,
            silence_ms: 0,
            last_voice_end_ms: None,
            answering: false,
        }
    }

    /// 当前是否处于「我」轮（含其静默挂起）：用于决定语音是否归「我」、不触发生成。
    pub fn is_me_turn(&self) -> bool {
        matches!(self.phase, Phase::Me | Phase::MeHangover)
    }

    /// 当前段角色（进行中时）；静默时为 `None`。
    pub fn current_role(&self) -> Option<PhoneTurnRole> {
        match self.phase {
            Phase::Interviewer | Phase::InterviewerHangover => Some(PhoneTurnRole::Interviewer),
            Phase::Me | Phase::MeHangover => Some(PhoneTurnRole::Me),
            Phase::Silent => None,
        }
    }

    /// 外部通知：一轮答案生成开始 / 结束。
    ///
    /// 生成期间把状态机切到「我」轮：这段时间的语音归「我」，不触发生成。
    /// 生成结束（`answering = false`）后，若当前仍是「我」轮，转入「我」轮静默挂起，
    /// 等静默边界正常闭段——不能直接跳回静默，否则候选人在念答案末尾的语音会
    /// 被误当成新的面试官轮。
    pub fn set_answering(&mut self, answering: bool, now_ms: u64) {
        self.answering = answering;
        if answering {
            // 进入「我」轮：若当前没有进行中的段，从这里起算一个「我」段。
            if self.segment_start_ms.is_none() {
                self.segment_start_ms = Some(now_ms.saturating_sub(self.config.preroll_ms));
            }
            self.phase = Phase::Me;
            self.speech_ms = 0;
            self.silence_ms = 0;
        } else if matches!(self.phase, Phase::Me) {
            // 生成结束：转入「我」轮静默挂起，从此刻开始静默计时。
            self.phase = Phase::MeHangover;
            self.silence_ms = 0;
        }
    }

    /// 强制回到静默：用于通道退出/重连等需要丢弃未闭段的场景。
    pub fn reset(&mut self) {
        self.phase = Phase::Silent;
        self.segment_start_ms = None;
        self.speech_ms = 0;
        self.silence_ms = 0;
        self.last_voice_end_ms = None;
        // 不清 `answering`：它是会话级的作答周期标志，由 set_answering 维护，
        // 通道重连不应把「正在作答」误清掉。
    }

    /// 喂入一块音频。
    ///
    /// * `chunk_ms`：本块时长（毫秒）；
    /// * `speech`：本块是否判为有效语音（采集侧的迟滞边检测器给出）；
    /// * `now_ms`：本块结束时刻（引擎时间轴毫秒）。
    ///
    /// 返回 `Some(segment)` 表示这一段结束了，调用方应送 STT。返回 `None` 表示
    /// 段仍在进行、或闭段后因语音过短被丢弃。
    pub fn on_audio(
        &mut self,
        chunk_ms: u64,
        speech: bool,
        now_ms: u64,
    ) -> Option<PhoneTurnSegment> {
        match self.phase {
            Phase::Silent => {
                if speech {
                    // 静默后的第一个语音边：新段开始。作答中归「我」，否则默认
                    // 归面试官轮（正常电话面试里先开口的是提问方）。
                    self.phase = if self.answering {
                        Phase::Me
                    } else {
                        Phase::Interviewer
                    };
                    self.segment_start_ms = Some(now_ms.saturating_sub(self.config.preroll_ms));
                    self.speech_ms = chunk_ms;
                    self.silence_ms = 0;
                }
                None
            }
            Phase::Interviewer | Phase::Me => {
                if speech {
                    self.speech_ms = self.speech_ms.saturating_add(chunk_ms);
                    self.silence_ms = 0;
                    // 段长上限：单人长发言强制闭段（标记 forced）。
                    let elapsed = self
                        .segment_start_ms
                        .map(|start| now_ms.saturating_sub(start))
                        .unwrap_or(0);
                    if elapsed >= self.config.max_segment_ms {
                        return self.close(now_ms, true);
                    }
                    None
                } else {
                    // 语音→静默：转入 hangover 阶段开始计时。
                    self.last_voice_end_ms = Some(now_ms);
                    self.phase = match self.phase {
                        Phase::Interviewer => Phase::InterviewerHangover,
                        _ => Phase::MeHangover,
                    };
                    self.silence_ms = chunk_ms;
                    self.maybe_close_on_silence(now_ms)
                }
            }
            Phase::InterviewerHangover | Phase::MeHangover => {
                if speech {
                    // 静默没达到阈值又响了：同一轮继续（不闭段）。
                    self.phase = match self.phase {
                        Phase::InterviewerHangover => Phase::Interviewer,
                        _ => Phase::Me,
                    };
                    self.speech_ms = self.speech_ms.saturating_add(chunk_ms);
                    self.silence_ms = 0;
                    let elapsed = self
                        .segment_start_ms
                        .map(|start| now_ms.saturating_sub(start))
                        .unwrap_or(0);
                    if elapsed >= self.config.max_segment_ms {
                        return self.close(now_ms, true);
                    }
                    None
                } else {
                    self.silence_ms = self.silence_ms.saturating_add(chunk_ms);
                    self.maybe_close_on_silence(now_ms)
                }
            }
        }
    }

    /// hangover 阶段：静默达到阈值就闭段。
    fn maybe_close_on_silence(&mut self, now_ms: u64) -> Option<PhoneTurnSegment> {
        if self.silence_ms >= self.config.silence_hangover_ms {
            self.close(now_ms, false)
        } else {
            None
        }
    }

    /// 闭段：算出角色与区间，重置回静默；语音过短的段丢弃（返回 `None`）。
    fn close(&mut self, now_ms: u64, forced: bool) -> Option<PhoneTurnSegment> {
        let role = match self.phase {
            Phase::Interviewer | Phase::InterviewerHangover => PhoneTurnRole::Interviewer,
            Phase::Me | Phase::MeHangover => PhoneTurnRole::Me,
            Phase::Silent => return None,
        };
        let start_ms = self.segment_start_ms.unwrap_or(now_ms);
        let speech_ms = self.speech_ms;
        // 段尾对齐到「最后一段语音结束」而非闭段时刻：静默挂起的几百毫秒
        // 不应算进段里（送 STT 多几百毫秒静音会拖慢识别）。
        let end_ms = if forced {
            now_ms
        } else {
            self.last_voice_end_ms.unwrap_or(now_ms).max(start_ms)
        };

        // 重置回静默。
        self.phase = Phase::Silent;
        self.segment_start_ms = None;
        self.speech_ms = 0;
        self.silence_ms = 0;
        self.last_voice_end_ms = None;

        // 有效语音过短：噪声/咳嗽，丢弃。
        if !forced && speech_ms < self.config.min_speech_ms {
            return None;
        }
        Some(PhoneTurnSegment {
            role,
            start_ms,
            end_ms,
            forced,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 块时长 32ms（与 512 samples @16k 对齐），便于构造时序。
    const CHUNK: u64 = 32;

    fn tracker() -> PhoneTurnTracker {
        PhoneTurnTracker::new(PhoneTurnConfig::default())
    }

    /// 连续喂 `ms` 毫秒的「语音/静默」，返回这期间闭出的段。
    fn feed(
        tracker: &mut PhoneTurnTracker,
        now: &mut u64,
        duration_ms: u64,
        speech: bool,
    ) -> Vec<PhoneTurnSegment> {
        let mut out = Vec::new();
        let mut remaining = duration_ms;
        while remaining > 0 {
            let step = remaining.min(CHUNK);
            *now += step;
            if let Some(seg) = tracker.on_audio(step, speech, *now) {
                out.push(seg);
            }
            remaining -= step;
        }
        out
    }

    #[test]
    fn initial_state_is_silent_and_no_role() {
        let t = tracker();
        assert!(!t.is_me_turn());
        assert_eq!(t.current_role(), None);
    }

    #[test]
    fn silence_then_speech_starts_interviewer_segment() {
        let mut t = tracker();
        let mut now = 0;
        // 先静默 1 秒：不产生任何段。
        let segs = feed(&mut t, &mut now, 1_000, false);
        assert!(segs.is_empty());
        // 开口：进入面试官轮。
        let segs = feed(&mut t, &mut now, 1_000, true);
        assert!(segs.is_empty(), "语音进行中不该闭段");
        assert_eq!(t.current_role(), Some(PhoneTurnRole::Interviewer));
        assert!(!t.is_me_turn());
    }

    #[test]
    fn interviewer_segment_closes_after_silence_hangover() {
        let mut t = tracker();
        let mut now = 0;
        // 面试官说 1 秒。
        feed(&mut t, &mut now, 1_000, true);
        let voice_end = now;
        // 静默超过挂起阈值（650ms）→ 闭段。
        let segs = feed(&mut t, &mut now, 800, false);
        assert_eq!(segs.len(), 1, "静默达到阈值应闭出一个段");
        let seg = segs[0];
        assert_eq!(seg.role, PhoneTurnRole::Interviewer);
        assert!(!seg.forced, "静默闭段不是强制切出的");
        // 段尾应落在最后一段语音附近，而不是把挂起的静默也算进去。
        assert!(
            seg.end_ms <= voice_end + CHUNK,
            "段尾应贴近最后语音（voice_end={voice_end}, end={}）",
            seg.end_ms
        );
        // 段起点带 preroll：应早于第一个语音块的结束时刻。
        assert!(seg.start_ms < seg.end_ms);
        // 闭段后回到静默。
        assert_eq!(t.current_role(), None);
    }

    #[test]
    fn short_blip_below_min_speech_is_dropped() {
        let mut t = tracker();
        let mut now = 0;
        // 只有 100ms 语音（低于 250ms 门槛）。
        let segs_speech = feed(&mut t, &mut now, 100, true);
        assert!(segs_speech.is_empty());
        // 静默闭段：因语音过短被丢弃。
        let segs = feed(&mut t, &mut now, 800, false);
        assert!(segs.is_empty(), "语音过短的段应被丢弃，不送 STT");
        assert_eq!(t.current_role(), None);
    }

    #[test]
    fn brief_pause_within_segment_does_not_split() {
        let mut t = tracker();
        let mut now = 0;
        // 说 500ms → 停 300ms（低于 650ms 挂起）→ 再说 500ms。
        feed(&mut t, &mut now, 500, true);
        let mid = feed(&mut t, &mut now, 300, false);
        assert!(mid.is_empty(), "短暂停顿不该切段");
        // 期间仍处于面试官轮。
        assert_eq!(t.current_role(), Some(PhoneTurnRole::Interviewer));
        let resumed = feed(&mut t, &mut now, 500, true);
        assert!(resumed.is_empty());
        // 最终静默闭段：应是一整段。
        let segs = feed(&mut t, &mut now, 800, false);
        assert_eq!(segs.len(), 1);
        assert_eq!(segs[0].role, PhoneTurnRole::Interviewer);
    }

    #[test]
    fn long_speech_is_force_split_at_max_segment() {
        let mut t = tracker();
        let mut now = 0;
        // 持续语音超过 12 秒上限：应在中途强制闭段。
        let segs = feed(&mut t, &mut now, 13_000, true);
        assert!(!segs.is_empty(), "超过段长上限应强制闭段");
        let first = segs[0];
        assert!(first.forced, "段长上限切出的是 forced 段");
        assert_eq!(first.role, PhoneTurnRole::Interviewer);
    }

    #[test]
    fn me_turn_suppresses_generation_and_tags_me() {
        let mut t = tracker();
        let mut now = 0;
        // 面试官问完闭段。
        feed(&mut t, &mut now, 1_000, true);
        let _ = feed(&mut t, &mut now, 800, false);
        // 进入作答：切到「我」轮。
        t.set_answering(true, now);
        assert!(t.is_me_turn());
        assert_eq!(t.current_role(), Some(PhoneTurnRole::Me));
        // 作答期间候选人的语音归「我」。
        let during = feed(&mut t, &mut now, 1_500, true);
        assert!(during.is_empty(), "作答中的语音不该闭出面试官段");
        // 作答结束 + 静默：闭出一个「我」段。
        t.set_answering(false, now);
        let segs = feed(&mut t, &mut now, 800, false);
        assert_eq!(segs.len(), 1);
        assert_eq!(segs[0].role, PhoneTurnRole::Me);
    }

    #[test]
    fn answering_end_without_silence_stays_me_until_hangover() {
        let mut t = tracker();
        let mut now = 0;
        t.set_answering(true, now);
        feed(&mut t, &mut now, 1_000, true);
        t.set_answering(false, now);
        // 生成刚结束、还没静默：仍是「我」轮（在念答案末尾）。
        assert!(t.is_me_turn());
        // 静默挂起闭段后回静默。
        let segs = feed(&mut t, &mut now, 800, false);
        assert_eq!(segs.len(), 1);
        assert_eq!(segs[0].role, PhoneTurnRole::Me);
        assert!(!t.is_me_turn());
    }

    #[test]
    fn next_speech_after_me_segment_becomes_interviewer_again() {
        let mut t = tracker();
        let mut now = 0;
        // 完整一轮：面试官问 → 闭段 → 我答（生成）→ 作答结束 + 静默闭出「我」段
        // → 静默后面试官再开口。
        feed(&mut t, &mut now, 800, true);
        let q = feed(&mut t, &mut now, 800, false);
        assert_eq!(q.len(), 1);
        t.set_answering(true, now);
        feed(&mut t, &mut now, 1_000, true);
        // 作答结束：清除 sticky 标志，「我」段随静默闭出。
        t.set_answering(false, now);
        let a = feed(&mut t, &mut now, 800, false);
        assert_eq!(a.len(), 1);
        assert_eq!(a[0].role, PhoneTurnRole::Me);
        // 作答已结束、静默后再开口：回到面试官轮。
        let again = feed(&mut t, &mut now, 800, true);
        assert!(again.is_empty());
        assert_eq!(t.current_role(), Some(PhoneTurnRole::Interviewer));
    }

    /// 作答中从静默重新开口仍归「我」——这是 sticky 标志的意义所在。
    ///
    /// 只看 phase 会把「作答中停顿后重新开口」误判成面试官轮，触发一次无意义
    /// 的作答（候选人还在念答案）。
    #[test]
    fn reopen_during_answering_stays_me() {
        let mut t = tracker();
        let mut now = 0;
        t.set_answering(true, now);
        // 念一段 → 停顿超过挂起阈值（「我」段闭出）→ 再念。
        feed(&mut t, &mut now, 1_000, true);
        let closed = feed(&mut t, &mut now, 800, false);
        assert_eq!(closed.len(), 1);
        assert_eq!(closed[0].role, PhoneTurnRole::Me);
        // 仍作答中：重新开口应归「我」，不是面试官。
        feed(&mut t, &mut now, 800, true);
        assert_eq!(
            t.current_role(),
            Some(PhoneTurnRole::Me),
            "作答中停顿后重新开口必须仍是「我」轮"
        );
    }

    #[test]
    fn forced_segment_end_is_close_time_not_voice_end() {
        let mut t = tracker();
        let mut now = 0;
        // 持续语音：在 12s 段长上限处触发强制闭段（此刻仍在说话，没有独立
        // 的「语音结束」时刻，段尾就取闭段时刻）。
        let segs = feed(&mut t, &mut now, 12_500, true);
        assert_eq!(
            segs.len(),
            1,
            "超过上限后剩余语音会另起一段，这里只取第一段"
        );
        let seg = segs[0];
        assert!(seg.forced);
        // 段尾就是强制闭段的时刻（12s 上限处），不是喂入的末尾。
        assert_eq!(seg.end_ms, 12_000);
        assert_eq!(now, 12_500, "喂入未结束，确认 12000 是中途闭段时刻");
    }

    #[test]
    fn config_is_used_for_thresholds() {
        // 用自定义配置验证阈值可调（而非写死）。
        let cfg = PhoneTurnConfig {
            silence_hangover_ms: 200,
            min_speech_ms: 50,
            ..PhoneTurnConfig::default()
        };
        let mut t = PhoneTurnTracker::new(cfg);
        let mut now = 0;
        feed(&mut t, &mut now, 100, true);
        // 200ms 静默即闭段（比默认 650 短）。
        let segs = feed(&mut t, &mut now, 220, false);
        assert_eq!(segs.len(), 1);
    }
}
