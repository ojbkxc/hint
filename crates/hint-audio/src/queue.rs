//! 采集回调与处理线程之间的单声道样本队列。
//!
//! cpal 的数据回调运行在音频线程上，不能做重采样等重活；回调只把
//! 降混后的单声道 f32 样本推入本队列，由通道处理线程消费。
//! 队列有容量上限，溢出时丢弃最旧的数据，绝不阻塞音频回调。

use crate::lock;
use std::collections::VecDeque;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Condvar, Mutex};
use std::time::Duration;

struct QueueInner {
    data: VecDeque<f32>,
    closed: bool,
}

/// 有界单声道样本队列（多生产者单消费者）。
pub(crate) struct SampleQueue {
    inner: Mutex<QueueInner>,
    cond: Condvar,
    capacity: usize,
    /// 因容量上限被丢弃的样本总数。
    ///
    /// 溢出在旧实现里是**完全静默**的：采集端照常推、消费端照常取，只是中间
    /// 少了一段音频——表现为「转录莫名丢了一句」，日志里没有任何线索。计数器
    /// 让「消费端跟不上采集」变成可观测事件。
    dropped: AtomicU64,
}

impl SampleQueue {
    pub(crate) fn new(capacity: usize) -> Self {
        Self {
            inner: Mutex::new(QueueInner {
                data: VecDeque::new(),
                closed: false,
            }),
            cond: Condvar::new(),
            capacity: capacity.max(1),
            dropped: AtomicU64::new(0),
        }
    }

    /// 累计被丢弃的样本数（诊断 / 测试用）。
    ///
    /// 生产路径的溢出已经由 `push` 内的 WARN 日志暴露；这个访问器给测试与
    /// 后续诊断面板留的读出口。
    #[cfg_attr(not(test), allow(dead_code))]
    pub(crate) fn dropped_samples(&self) -> u64 {
        self.dropped.load(Ordering::Relaxed)
    }

    /// 推入样本；队列已关闭时静默丢弃。溢出时丢弃最旧的样本。
    pub(crate) fn push(&self, samples: &[f32]) {
        if samples.is_empty() {
            return;
        }
        let mut guard = lock(&self.inner);
        if guard.closed {
            return;
        }
        guard.data.extend(samples.iter().copied());
        if guard.data.len() > self.capacity {
            let overflow = guard.data.len() - self.capacity;
            guard.data.drain(..overflow);
            let previous = self.dropped.fetch_add(overflow as u64, Ordering::Relaxed);
            let total = previous + overflow as u64;
            // 音频线程上不能刷日志：只在首次溢出和每跨过 10 万样本时各记一条。
            if previous == 0 || previous / 100_000 != total / 100_000 {
                tracing::warn!(
                    dropped = total,
                    capacity = self.capacity,
                    "音频样本队列溢出，已丢弃最旧数据（消费端跟不上采集）"
                );
            }
        }
        drop(guard);
        self.cond.notify_one();
    }

    /// 等待最多 `timeout`，取走当前所有可用样本并写入 `out`。
    ///
    /// 返回 `false` 表示队列已关闭且已排空，调用方应结束处理循环。
    pub(crate) fn take(&self, timeout: Duration, out: &mut Vec<f32>) -> bool {
        let mut guard = lock(&self.inner);
        if guard.data.is_empty() && !guard.closed {
            let (next, _) = self
                .cond
                .wait_timeout(guard, timeout)
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard = next;
        }
        out.clear();
        out.extend(guard.data.drain(..));
        !guard.closed
    }

    /// 关闭队列并唤醒等待方；之后推入的数据会被丢弃。
    pub(crate) fn close(&self) {
        let mut guard = lock(&self.inner);
        guard.closed = true;
        guard.data.clear();
        drop(guard);
        self.cond.notify_all();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 溢出时丢最旧的样本，并且丢弃数量可观测（不再静默）。
    #[test]
    fn overflow_drops_oldest_and_is_counted() {
        let queue = SampleQueue::new(4);
        queue.push(&[1.0, 2.0, 3.0]);
        queue.push(&[4.0, 5.0, 6.0]);
        assert_eq!(queue.dropped_samples(), 2, "容量 4 推入 6 个应丢 2 个");
        let mut out = Vec::new();
        assert!(queue.take(Duration::from_millis(1), &mut out));
        assert_eq!(out, vec![3.0, 4.0, 5.0, 6.0], "应保留最新的 4 个样本");
    }

    /// 关闭后推入被丢弃，take 返回 false（调用方据此结束处理循环）。
    #[test]
    fn closed_queue_rejects_push_and_reports_end() {
        let queue = SampleQueue::new(8);
        queue.push(&[1.0]);
        queue.close();
        queue.push(&[2.0]);
        let mut out = Vec::new();
        assert!(!queue.take(Duration::from_millis(1), &mut out));
        assert!(out.is_empty());
        assert_eq!(queue.dropped_samples(), 0, "关闭导致的丢弃不计入溢出");
    }
}
