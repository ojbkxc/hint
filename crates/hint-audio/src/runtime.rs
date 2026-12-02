//! 引擎运行时状态与句柄。
//!
//! [`Runtime`] 由两个采集线程共享：停止标志、运行状态、回调集合与
//! 电平总线。`AudioHandle` 持有运行时与工作线程，`stop` 幂等，
//! `Drop` 时自动停止并回收线程。

use crate::level::LevelsBus;
use crate::lock;
use crate::{AudioChunk, AudioConfig, Channel, Levels};
use hint_core::audio::{
    JointChannel, JointSpeechState, JointSpeechTracker, JointSpeechTransition, PhoneTurnConfig,
    PhoneTurnRole, PhoneTurnTracker, SPEECH_RMS, SpeechEdgeDetector, apply_noise_gate,
};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{JoinHandle, ThreadId};
use std::time::{Duration, Instant};

/// 共享运行时状态。
pub(crate) struct Runtime {
    pub(crate) config: AudioConfig,
    /// 停止请求标志；`stop()` 或任一通道致命失败时置位。
    pub(crate) stop: AtomicBool,
    /// 引擎是否仍在工作（`is_running` 的真实来源）。
    pub(crate) running: AtomicBool,
    pub(crate) levels: LevelsBus,
    on_chunk: Box<dyn Fn(AudioChunk) + Send + Sync>,
    on_levels: Box<dyn Fn(Levels) + Send + Sync>,
    on_error: Box<dyn Fn(String) + Send + Sync>,
    on_speech_edge: Box<dyn Fn(JointSpeechTransition) + Send + Sync>,
    /// 每通道一个迟滞边检测器（索引 0=Interviewer，1=Me）。
    detectors: Mutex<[SpeechEdgeDetector; 2]>,
    /// 双通道联合语音状态机。
    joint: Mutex<JointSpeechTracker>,
    /// 电话模式的单通道静默轮换状态机（视频模式不使用）。
    phone: Mutex<PhoneTurnTracker>,
    /// 引擎时间轴起点，用于计算 speech-edge 的 `at_ms`。
    epoch: Instant,
}

impl Runtime {
    pub(crate) fn new<C, L, E, S>(
        config: AudioConfig,
        on_chunk: C,
        on_levels: L,
        on_error: E,
        on_speech_edge: S,
    ) -> Self
    where
        C: Fn(AudioChunk) + Send + Sync + 'static,
        L: Fn(Levels) + Send + Sync + 'static,
        E: Fn(String) + Send + Sync + 'static,
        S: Fn(JointSpeechTransition) + Send + Sync + 'static,
    {
        Self {
            config,
            stop: AtomicBool::new(false),
            running: AtomicBool::new(true),
            levels: LevelsBus::new(),
            on_chunk: Box::new(on_chunk),
            on_levels: Box::new(on_levels),
            on_error: Box::new(on_error),
            on_speech_edge: Box::new(on_speech_edge),
            detectors: Mutex::new([
                SpeechEdgeDetector::new(SPEECH_RMS),
                SpeechEdgeDetector::new(SPEECH_RMS),
            ]),
            joint: Mutex::new(JointSpeechTracker::new()),
            phone: Mutex::new(PhoneTurnTracker::new(PhoneTurnConfig::default())),
            epoch: Instant::now(),
        }
    }

    /// 是否已请求停止。
    pub(crate) fn should_stop(&self) -> bool {
        self.stop.load(Ordering::Acquire)
    }

    /// 上报非致命警告（以「警告：」前缀走 `on_error` 回调）。
    pub(crate) fn warning(&self, message: impl Into<String>) {
        (self.on_error)(format!("警告：{}", message.into()));
    }

    /// 上报错误。
    pub(crate) fn error(&self, message: impl Into<String>) {
        (self.on_error)(message.into());
    }

    /// 致命失败：明确停止整个引擎，`is_running` 立即变为 false。
    pub(crate) fn fatal(&self) {
        self.running.store(false, Ordering::SeqCst);
        self.stop.store(true, Ordering::SeqCst);
    }

    /// 发布一个定长音频块：噪声门 → RMS → 迟滞边 + 联合状态机 → 电平 → `on_chunk`。
    pub(crate) fn publish_chunk(&self, mut chunk: AudioChunk) {
        // 电话模式走单通道静默轮换；视频模式（含所有既有行为）在此判断之外
        // **字节级不动**——红线要求视频双通道行为完全不变。
        if self.config.mode.is_phone() {
            self.publish_chunk_phone(chunk);
            return;
        }
        // 噪声门（若启用）：压低底噪，减少联合状态误判与 STT 噪声段。
        if let Some(threshold) = self.config.noise_gate_threshold {
            chunk.samples = apply_noise_gate(&chunk.samples, threshold);
        }
        let rms = crate::level::rms(&chunk.samples);
        // 迟滞边 + 联合状态机：只在真实状态迁移时回调 on_speech_edge。
        let now_ms = self.epoch.elapsed().as_millis().min(u128::from(u64::MAX)) as u64;
        let edge = {
            let mut detectors = lock(&self.detectors);
            let detector = match chunk.channel {
                Channel::Interviewer => &mut detectors[0],
                Channel::Me => &mut detectors[1],
            };
            detector.on_rms(rms)
        };
        let transition = edge.and_then(|speaking| {
            let mut joint = lock(&self.joint);
            joint.on_edge(joint_channel(chunk.channel), speaking, now_ms)
        });
        if let Some(transition) = transition {
            (self.on_speech_edge)(transition);
        }
        self.levels
            .update(chunk.channel, rms, self.on_levels.as_ref());
        (self.on_chunk)(chunk);
    }

    /// 电话模式的单通道发布：噪声门 → RMS → 单迟滞检测器喂静默轮换状态机 →
    /// 电平 → `on_chunk`。
    ///
    /// 电话模式只有麦克风通道（`Channel::Me`），双方声音混在同一条信号里。
    /// 这里用**单个**迟滞检测器（Me 索引）判语音边，把逐块的真实说话状态喂给
    /// [`PhoneTurnTracker`]，由它以静默边界轮换判定这一轮归面试官还是我。
    /// `speech-edge` 事件沿用既有的 channel/joint 三态（neither/interviewer/me），
    /// 前端徽章无需改动。
    fn publish_chunk_phone(&self, mut chunk: AudioChunk) {
        // 噪声门与视频模式一致：压低底噪，减少状态机误判与 STT 噪声段。
        if let Some(threshold) = self.config.noise_gate_threshold {
            chunk.samples = apply_noise_gate(&chunk.samples, threshold);
        }
        let rms = crate::level::rms(&chunk.samples);
        let chunk_ms =
            (chunk.samples.len() as u64 * 1_000) / u64::from(self.config.target_sample_rate);
        let now_ms = self.epoch.elapsed().as_millis().min(u128::from(u64::MAX)) as u64;

        // 单迟滞检测器（电话模式只起麦克风，索引 1 = Me）。
        let (edge, speaking) = {
            let mut detectors = lock(&self.detectors);
            let detector = match chunk.channel {
                Channel::Interviewer => &mut detectors[0],
                Channel::Me => &mut detectors[1],
            };
            let edge = detector.on_rms(rms);
            (edge, detector.speaking())
        };

        // 喂静默轮换状态机：逐块用真实说话状态推进，闭段时机与角色由它决定。
        //
        // 角色必须在**同一次加锁**里读回：`set_answering` 会从作答线程并发改
        // 状态，分两次加锁会让这条边用到「on_audio 之后、读角色之前」被改掉的
        // 角色——「我」轮的语音可能被标成面试官段，触发一次无意义的作答。
        let role = {
            let mut phone = lock(&self.phone);
            let _closed = phone.on_audio(chunk_ms, speaking, now_ms);
            phone.current_role()
        };

        // 只在真实状态迁移时回调 speech-edge，channel/joint 取轮换后的角色。
        if let Some(speaking) = edge {
            // 电话模式单通道：角色决定这条边归谁——「我」轮用 Me，其余（含静默
            // 兜底）用 Interviewer。会话层据此更新当前段角色标签。
            let channel = match role {
                Some(PhoneTurnRole::Me) => JointChannel::Me,
                _ => JointChannel::Interviewer,
            };
            let joint = if speaking {
                match role {
                    Some(PhoneTurnRole::Me) => JointSpeechState::MeSpeaking,
                    _ => JointSpeechState::InterviewerSpeaking,
                }
            } else {
                JointSpeechState::Neither
            };
            (self.on_speech_edge)(JointSpeechTransition {
                channel,
                speaking,
                joint,
                at_ms: now_ms,
                // 单通道无「另一通道」，恒为 MAX。
                ms_since_other_edge: u64::MAX,
            });
        }

        // 电平只更新麦克风；系统声恒为 0（电话模式没有系统声通道）。
        self.levels
            .update(Channel::Me, rms, self.on_levels.as_ref());
        (self.on_chunk)(chunk);
    }

    /// 通道退出时把该通道电平清零、重置其迟滞检测器，并让联合状态机标记静默。
    pub(crate) fn finish_channel(&self, channel: Channel) {
        self.levels
            .update_force(channel, 0.0, self.on_levels.as_ref());
        let now_ms = self.epoch.elapsed().as_millis().min(u128::from(u64::MAX)) as u64;
        {
            let mut detectors = lock(&self.detectors);
            let detector = match channel {
                Channel::Interviewer => &mut detectors[0],
                Channel::Me => &mut detectors[1],
            };
            detector.reset();
        }
        // 电话模式：麦克风通道退出时重置静默轮换状态机，避免重连后把上一次
        // 未闭的段残留下来。若退出时仍在一个段里，发一条 Neither 边让会话收尾。
        if self.config.mode.is_phone() && channel == Channel::Me {
            let was_in_segment = {
                let mut phone = lock(&self.phone);
                let in_segment = phone.current_role().is_some();
                phone.reset();
                in_segment
            };
            if was_in_segment {
                (self.on_speech_edge)(JointSpeechTransition {
                    channel: JointChannel::Interviewer,
                    speaking: false,
                    joint: JointSpeechState::Neither,
                    at_ms: now_ms,
                    ms_since_other_edge: u64::MAX,
                });
            }
            return;
        }
        let transition = {
            let mut joint = lock(&self.joint);
            joint.reset_channel(joint_channel(channel), now_ms)
        };
        if let Some(transition) = transition {
            (self.on_speech_edge)(transition);
        }
    }

    /// 可被停止请求打断的退避等待。
    pub(crate) fn sleep_backoff(&self, attempt: u32) {
        let total =
            Duration::from_millis(u64::from(attempt.max(1)) * 300).min(Duration::from_secs(2));
        let deadline = Instant::now() + total;
        while !self.should_stop() {
            let now = Instant::now();
            if now >= deadline {
                break;
            }
            std::thread::sleep((deadline - now).min(Duration::from_millis(50)));
        }
    }
}

/// hint-audio 的 `Channel` → 联合状态机的 `JointChannel`。
fn joint_channel(channel: Channel) -> JointChannel {
    match channel {
        Channel::Interviewer => JointChannel::Interviewer,
        Channel::Me => JointChannel::Me,
    }
}

/// 一个后台采集线程。
pub(crate) struct Worker {
    pub(crate) name: &'static str,
    pub(crate) id: ThreadId,
    pub(crate) handle: JoinHandle<()>,
}

/// 音频引擎句柄。
///
/// - [`AudioHandle::stop`] 幂等；停止后线程被回收；
/// - [`AudioHandle::is_running`] 反映真实状态：用户停止或任一通道
///   连续失败被判定为致命后返回 `false`；
/// - `Drop` 时自动调用 `stop`。
pub struct AudioHandle {
    runtime: Arc<Runtime>,
    workers: Mutex<Vec<Worker>>,
}

impl AudioHandle {
    pub(crate) fn new(runtime: Arc<Runtime>, workers: Vec<Worker>) -> Self {
        Self {
            runtime,
            workers: Mutex::new(workers),
        }
    }

    /// 停止采集并等待线程退出（幂等）。
    ///
    /// 若在 `on_chunk` / `on_levels` 回调内部调用，会跳过对当前线程的
    /// `join`，避免自等待；其余线程仍会被回收。
    pub fn stop(&self) {
        self.runtime.stop.store(true, Ordering::SeqCst);
        self.runtime.running.store(false, Ordering::SeqCst);

        let current = std::thread::current().id();
        let workers = {
            let mut guard = lock(&self.workers);
            std::mem::take(&mut *guard)
        };
        for worker in workers {
            if worker.id == current {
                tracing::debug!("忽略对当前线程 {} 的 join", worker.name);
                continue;
            }
            if worker.handle.join().is_err() {
                tracing::warn!("采集线程 {} 退出时发生 panic", worker.name);
            }
        }
    }

    /// 引擎是否仍在运行。
    pub fn is_running(&self) -> bool {
        self.runtime.running.load(Ordering::SeqCst)
    }

    /// 取一个轻量、可克隆的「作答阶段」控制句柄（共享同一运行时）。
    ///
    /// 会话层的作答 worker 需要在生成开始/结束时通知静默轮换状态机切到「我」轮，
    /// 但 `AudioHandle` 本身不克隆（它持有工作线程的 join 句柄）。这个句柄只共享
    /// `Arc<Runtime>`，可安全传进作答任务。
    pub fn answering_handle(&self) -> AnsweringHandle {
        AnsweringHandle {
            runtime: Arc::clone(&self.runtime),
        }
    }
}

/// 轻量的作答阶段控制句柄：只共享运行时，可克隆、可跨线程传递。
#[derive(Clone)]
pub struct AnsweringHandle {
    runtime: Arc<Runtime>,
}

impl AnsweringHandle {
    /// 通知静默轮换状态机：一轮答案生成开始 / 结束（仅电话模式有意义）。
    ///
    /// 生成开始（`answering = true`）把状态机切到「我」轮，使候选人念答案期间
    /// 的语音归「我」、不触发生成；生成结束（`answering = false`）转回「我」轮
    /// 静默挂起，等静默边界正常闭段。视频模式下调用为无害的空操作。
    pub fn set_answering(&self, answering: bool) {
        if !self.runtime.config.mode.is_phone() {
            return;
        }
        let now_ms = self
            .runtime
            .epoch
            .elapsed()
            .as_millis()
            .min(u128::from(u64::MAX)) as u64;
        let mut phone = lock(&self.runtime.phone);
        phone.set_answering(answering, now_ms);
    }
}

impl Drop for AudioHandle {
    fn drop(&mut self) {
        self.stop();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stop_is_idempotent_and_updates_running_state() {
        let runtime = Arc::new(Runtime::new(
            AudioConfig::default(),
            |_chunk| {},
            |_levels| {},
            |_message| {},
            |_transition| {},
        ));
        let handle = AudioHandle::new(runtime, Vec::new());
        assert!(handle.is_running());
        handle.stop();
        assert!(!handle.is_running());
        // 第二次调用不应 panic，也不改变状态。
        handle.stop();
        assert!(!handle.is_running());
    }

    /// 电话模式：publish_chunk 经单通道状态机产出的 speech-edge 要带正确角色，
    /// 且「我」轮（作答期间）用 Me 通道、不误标面试官。
    ///
    /// ## 为什么需要
    ///
    /// 会话层靠 speech-edge 的 channel 字段判断「这一段归谁」——channel 若恒为
    /// Interviewer（曾经的 bug），「我」轮的语音会被误当面试官段、触发一次无意义
    /// 的作答。这条端到端串起：publish_chunk → 迟滞检测 → 静默轮换 → 事件回调。
    #[test]
    fn phone_mode_speech_edges_carry_roles() {
        use std::sync::Mutex as StdMutex;
        let edges: Arc<StdMutex<Vec<JointSpeechTransition>>> = Arc::new(StdMutex::new(Vec::new()));
        let sink = Arc::clone(&edges);
        let config = AudioConfig {
            mode: crate::AudioMode::Phone,
            ..AudioConfig::default()
        };
        let runtime = Arc::new(Runtime::new(
            config,
            |_chunk| {},
            |_levels| {},
            |_message| {},
            move |t| sink.lock().unwrap().push(t),
        ));

        let loud = vec![0.5f32; 512];
        let quiet = vec![0.0f32; 512];
        let push = |samples: &[f32]| {
            runtime.publish_chunk(AudioChunk {
                channel: Channel::Me,
                samples: samples.to_vec(),
                sample_rate: 16_000,
            });
        };

        // 静默 → 开口：应产生一条面试官轮的开始边。
        push(&quiet);
        push(&loud);
        let first_open = edges
            .lock()
            .unwrap()
            .iter()
            .find(|t| t.speaking)
            .copied()
            .expect("开口应产生开始边");
        assert_eq!(first_open.channel, JointChannel::Interviewer);
        assert_eq!(first_open.joint, JointSpeechState::InterviewerSpeaking);

        // 进入作答：「我」轮。再开口，开始边应标 Me。
        let answering = AudioHandle::new(Arc::clone(&runtime), Vec::new()).answering_handle();
        answering.set_answering(true);
        // 先静默若干块让检测器落到 off，再开口制造一次新的开始边。
        for _ in 0..40 {
            push(&quiet);
        }
        edges.lock().unwrap().clear();
        push(&loud);
        let me_open = edges
            .lock()
            .unwrap()
            .iter()
            .find(|t| t.speaking)
            .copied()
            .expect("作答中开口应产生开始边");
        assert_eq!(
            me_open.channel,
            JointChannel::Me,
            "作答期间的语音必须归「我」，否则会被误当面试官段触发生成"
        );
        assert_eq!(me_open.joint, JointSpeechState::MeSpeaking);
    }

    /// 视频模式默认配置下 publish_chunk 不进入电话分支（红线：视频行为不变）。
    #[test]
    fn video_mode_does_not_touch_phone_tracker() {
        let config = AudioConfig::default();
        assert!(!config.mode.is_phone());
        // 默认配置就是视频模式；这条钉住「默认即视频」这一事实。
        assert_eq!(config.mode, crate::AudioMode::Video);
    }
}
