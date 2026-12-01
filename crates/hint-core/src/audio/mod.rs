//! 音频层纯逻辑：双通道联合状态机、噪声门、带迟滞的语音边缘检测，
//! 以及电话面试模式的单通道静默轮换状态机。
pub mod joint_state;
pub mod noise_gate;
pub mod phone_turn;

pub use joint_state::{JointChannel, JointSpeechState, JointSpeechTracker, JointSpeechTransition};
pub use noise_gate::{SPEECH_RMS, SpeechEdgeDetector, apply_noise_gate, audio_metrics};
pub use phone_turn::{PhoneTurnConfig, PhoneTurnRole, PhoneTurnSegment, PhoneTurnTracker};
