//! 把环形缓冲里的帧序列切成语音片段（供断线补录逐段重新识别）。

use crate::stt::ring::PcmFrame;

/// 片段切分参数。
#[derive(Clone, Copy, Debug)]
pub struct ClipOptions {
    /// 判定「有语音」的 RMS 阈值。
    pub speech_rms: f32,
    /// 语音不足此时长的片段视为噪声丢弃。
    pub min_speech_ms: u64,
    /// 静音超过此时长即断句。
    pub break_silence_ms: u64,
    /// 单片段最长时长（超过即强制切分）。
    pub max_clip_ms: u64,
    /// 片段尾部保留的静音（缓解丢字）。
    pub pad_ms: u64,
}

impl Default for ClipOptions {
    fn default() -> Self {
        Self {
            speech_rms: 0.012,
            min_speech_ms: 400,
            break_silence_ms: 800,
            max_clip_ms: 25_000,
            pad_ms: 300,
        }
    }
}

/// 一个语音片段。
#[derive(Clone, Debug)]
pub struct SpeechClip {
    pub samples: Vec<f32>,
    pub start_ms: i64,
    pub end_ms: i64,
    pub speech_ms: u64,
}

/// 把帧序列切成语音片段。
///
/// 连续累积帧，静音超过 `break_silence_ms` 或时长超过 `max_clip_ms` 时切段；
/// 语音不足 `min_speech_ms` 的段被丢弃。成段后只保留语音本体与两侧各
/// 最多 `pad_ms` 的音频：outage 起点可能在长时间静音处，整段送识别会拖慢
/// 补录并诱发幻觉。
pub fn split_into_speech_clips(frames: &[PcmFrame], opts: &ClipOptions) -> Vec<SpeechClip> {
    let mut clips = Vec::new();
    // 只持有帧的引用：旧实现把每一帧整份 clone 进 `current`（含 samples Vec），
    // 成段时再把样本复制进输出——同一段音频在内存里存在三份。现在帧只借不拷，
    // 样本只在最终成段时复制一次。
    let mut current: Vec<&PcmFrame> = Vec::new();
    let mut speech_ms = 0u64;
    let mut silence_ms = 0u64;
    let mut current_ms = 0u64;

    for frame in frames {
        let loud = frame.rms >= opts.speech_rms;
        current.push(frame);
        current_ms += frame.dur_ms;
        if loud {
            speech_ms += frame.dur_ms;
            silence_ms = 0;
        } else {
            silence_ms += frame.dur_ms;
        }
        let too_long = current_ms >= opts.max_clip_ms;
        let broken = silence_ms >= opts.break_silence_ms;
        if too_long || broken {
            flush(
                &mut clips,
                &mut current,
                &mut speech_ms,
                &mut silence_ms,
                &mut current_ms,
                opts,
            );
        }
    }
    flush(
        &mut clips,
        &mut current,
        &mut speech_ms,
        &mut silence_ms,
        &mut current_ms,
        opts,
    );
    clips
}

fn flush(
    clips: &mut Vec<SpeechClip>,
    current: &mut Vec<&PcmFrame>,
    speech_ms: &mut u64,
    silence_ms: &mut u64,
    current_ms: &mut u64,
    opts: &ClipOptions,
) {
    if current.is_empty() {
        return;
    }
    if *speech_ms >= opts.min_speech_ms {
        // 只保留语音本体 + 两侧 pad：outage 可能从长时间静音开始（例如
        // stall 的 quiet_since），整段静音送 SenseVoice 容易产生幻觉。
        let first_loud = current
            .iter()
            .position(|frame| frame.rms >= opts.speech_rms)
            .unwrap_or(0);
        let last_loud = current
            .iter()
            .rposition(|frame| frame.rms >= opts.speech_rms)
            .unwrap_or(current.len().saturating_sub(1));

        let mut start_index = first_loud;
        let mut leading_pad = 0u64;
        while start_index > 0 && leading_pad < opts.pad_ms {
            start_index -= 1;
            leading_pad += current[start_index].dur_ms;
        }
        let mut end_index = (last_loud + 1).min(current.len());
        let mut trailing_pad = 0u64;
        while end_index < current.len() && trailing_pad < opts.pad_ms {
            trailing_pad += current[end_index].dur_ms;
            end_index += 1;
        }

        let picked = &current[start_index..end_index];
        let start_ms = picked.first().map(|frame| frame.start_ms).unwrap_or(0);
        let end_ms = picked
            .last()
            .map(|frame| frame.start_ms + frame.dur_ms as i64)
            .unwrap_or(start_ms);
        let samples: Vec<f32> = picked
            .iter()
            .flat_map(|frame| frame.samples.iter().copied())
            .collect();
        clips.push(SpeechClip {
            samples,
            start_ms,
            end_ms,
            speech_ms: *speech_ms,
        });
    }
    current.clear();
    *speech_ms = 0;
    *silence_ms = 0;
    *current_ms = 0;
}

#[cfg(test)]
mod tests {
    use super::*;

    fn frame(start_ms: i64, dur_ms: u64, rms: f32) -> PcmFrame {
        PcmFrame {
            samples: vec![0.0; dur_ms as usize * 16],
            start_ms,
            dur_ms,
            rms,
        }
    }

    #[test]
    fn silence_only_produces_no_clip() {
        let frames = vec![frame(0, 100, 0.0), frame(100, 100, 0.0)];
        let clips = split_into_speech_clips(&frames, &ClipOptions::default());
        assert!(clips.is_empty());
    }

    #[test]
    fn speech_above_min_produces_clip() {
        let frames = vec![frame(0, 500, 0.5)];
        let clips = split_into_speech_clips(&frames, &ClipOptions::default());
        assert_eq!(clips.len(), 1);
        assert_eq!(clips[0].speech_ms, 500);
    }

    #[test]
    fn long_leading_silence_is_trimmed_to_pad() {
        // 1s 静音 + 500ms 语音 + 500ms 静音，按 100ms 帧模拟真实分块。
        let mut frames: Vec<_> = (0..10).map(|i| frame(i * 100, 100, 0.0)).collect();
        frames.extend((10..15).map(|i| frame(i * 100, 100, 0.5)));
        frames.extend((15..20).map(|i| frame(i * 100, 100, 0.0)));
        let clips = split_into_speech_clips(&frames, &ClipOptions::default());
        assert_eq!(clips.len(), 1);
        // 前 800ms 静音已在断句时被 flush 掉；剩余 200ms 静音全部保留
        // （不足 300ms pad），所以片段从 800ms 开始。
        assert_eq!(clips[0].start_ms, 800);
        // 语音后同样只保留 300ms：到 1800ms 结束。
        assert_eq!(clips[0].end_ms, 1800);
        assert_eq!(clips[0].speech_ms, 500);
    }

    #[test]
    fn short_speech_below_min_is_dropped() {
        let frames = vec![frame(0, 200, 0.5)];
        let clips = split_into_speech_clips(&frames, &ClipOptions::default());
        assert!(clips.is_empty());
    }

    #[test]
    fn long_silence_breaks_clips() {
        // 语音 500 + 静音 900 + 语音 500 → 两段。
        let mut frames = vec![frame(0, 500, 0.5)];
        frames.push(frame(500, 900, 0.0));
        frames.push(frame(1400, 500, 0.5));
        let clips = split_into_speech_clips(&frames, &ClipOptions::default());
        assert_eq!(clips.len(), 2);
    }

    #[test]
    fn max_clip_truncates() {
        let opts = ClipOptions {
            max_clip_ms: 1000,
            ..ClipOptions::default()
        };
        let frames: Vec<_> = (0..30).map(|i| frame(i * 100, 100, 0.5)).collect();
        let clips = split_into_speech_clips(&frames, &opts);
        assert!(clips.len() >= 2);
    }

    /// 强制截断时**不能丢字**。
    ///
    /// 长句说话时用户不停顿，只会被 `max_clip_ms` 硬切成多段。丢字在界面上完全
    /// 看不出来——还是显示若干条转录，只是内容缺了后半句。
    ///
    /// 这条盯的是**段区间首尾相接**：每段起点等于上一段终点，首段从 0 开始。
    /// 若切段错位或漏了中间一段，区间就会出现缺口——那正是"丢字"的可观测形态。
    ///
    /// （不能按样本总数守恒断言：`flush` 会去掉两侧静音 pad，输出样本数本就少于
    /// 输入。那是设计使然，不是丢字。）
    #[test]
    fn max_clip_truncation_preserves_all_samples() {
        let opts = ClipOptions {
            // 100ms 帧、max 500ms → 5 帧成一段
            max_clip_ms: 500,
            break_silence_ms: 650,
            ..ClipOptions::default()
        };
        // 连续 40 帧（4 秒）全是语音，中间没有静音 → 强制截断触发
        let frames: Vec<_> = (0..40).map(|i| frame(i * 100, 100, 0.5)).collect();

        let clips = split_into_speech_clips(&frames, &opts);

        assert!(clips.len() >= 2, "应被切成多段（实际 {}）", clips.len());

        // 首段必须从 0 开始，后续每段起点等于上一段终点
        assert_eq!(
            clips[0].start_ms, 0,
            "首段起点应为 0，实际 {}（帧从 0 开始）",
            clips[0].start_ms
        );
        for (index, clip) in clips.iter().enumerate().skip(1) {
            assert_eq!(
                clip.start_ms,
                clips[index - 1].end_ms,
                "第 {index} 段起点与前段终点不衔接：前段终点 {}，本段起点 {}",
                clips[index - 1].end_ms,
                clip.start_ms
            );
        }

        // 末段终点等于全部帧时长（40 × 100ms）
        assert_eq!(
            clips.last().map(|c| c.end_ms),
            Some(4000),
            "末段终点应等于全部输入时长，实际 {:?}",
            clips.last().map(|c| c.end_ms)
        );
    }

    #[test]
    fn empty_input_produces_no_clip() {
        assert!(split_into_speech_clips(&[], &ClipOptions::default()).is_empty());
    }
}
