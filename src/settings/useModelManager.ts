import { useCallback, useEffect, useRef, useState } from "react";
import { isRecord } from "../lib/data";
import { safeInvoke, safeListen } from "../lib/tauri";
import {
  INITIAL_MODEL_VIEW,
  applyProgress,
  normalizeModelStatus,
  type ModelView,
} from "./modelTypes";

const MODEL_EVENT = "hint://model-progress";

/**
 * 语音模型状态 + 下载编排。
 * prepare_model 是 async 命令且内部 spawn_blocking，可能阻塞数十秒：
 * 点击后先本地置 downloading，不等 Promise 返回。
 */
export function useModelManager() {
  const [view, setView] = useState<ModelView>(INITIAL_MODEL_VIEW);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const disposed = useRef(false);
  const fetching = useRef(false);
  /** 刷新进行中又收到刷新请求：等当前这次结束后再补跑一次（尾随刷新）。 */
  const refreshQueued = useRef(false);
  /**
   * `prepare_model` 在途标记。
   *
   * 1. 进度事件只在这段时间内有效：命令返回后，迟到的进度事件不能把已由
   *    `model_status` 落定的 phase 拉回「下载中」——否则界面会永远停在下载中
   *    （就绪判断、rail 徽标也跟着错），实际下载早已结束。
   * 2. 兼作重复提交保护：在途时后端会拒绝第二个任务（「模型下载已在进行中」），
   *    前端不该先切界面再弹一条红字。
   */
  const preparing = useRef(false);
  /** 「取消后延迟回读」的定时器；卸载时必须清掉，否则会在组件外触发一次刷新。 */
  const refreshTimer = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (refreshTimer.current !== null) {
        window.clearTimeout(refreshTimer.current);
        refreshTimer.current = null;
      }
    };
  }, []);

  const refresh = useCallback(async () => {
    // 已有一次刷新在途：不并发打第二个请求，但记下「结束后再补一次」——
    // 否则下载/取消结束后触发的刷新会被直接丢弃，视图停在旧 phase。
    if (fetching.current) {
      refreshQueued.current = true;
      return;
    }
    fetching.current = true;
    const result = await safeInvoke<unknown>("model_status");
    fetching.current = false;
    if (disposed.current) return;
    if (!result.ok) {
      setView((current) =>
        // 只有下载命令确实还在途时才保留「下载中」；命令已结束（成功/失败/取消）
        // 后读状态失败，继续停在 downloading 会让界面卡死一个不存在的下载。
        preparing.current
          ? current
          : { ...current, phase: "error", error: `读取模型状态失败：${result.error}` },
      );
    } else {
      setView(normalizeModelStatus(result.data));
    }
    // 尾随刷新：进行期间被丢弃的请求，在这里补跑一次（拿到最新状态）。
    if (refreshQueued.current) {
      refreshQueued.current = false;
      void refresh();
    }
  }, []);

  useEffect(() => {
    disposed.current = false;
    void refresh();
    return () => {
      disposed.current = true;
    };
  }, [refresh]);

  // 进度事件只覆盖展示态，且只在下载命令在途时接受；
  // 真正的 phase 落定由命令返回后的 refresh 决定。
  useEffect(() => {
    let active = true;
    let unlisten: (() => void) | null = null;
    void safeListen<unknown>(MODEL_EVENT, (payload) => {
      // 命令返回后到达的迟到进度事件直接丢弃：它描述的是已经结束的下载，
      // 应用下去会把 phase 从 ready/error 拉回 downloading 并永远卡住。
      if (!active || !preparing.current || !isRecord(payload)) return;
      setView((current) => applyProgress(current, payload));
    }).then((fn) => {
      if (!active) {
        fn?.();
        return;
      }
      unlisten = fn;
    });
    return () => {
      active = false;
      unlisten?.();
    };
  }, []);

  const download = useCallback(async () => {
    // 重复提交保护：prepare_model 在途时直接忽略（按钮通常已切成「取消下载」，
    // 这里是兜底：后端对并发任务只会回一条「模型下载已在进行中」的错误）。
    if (preparing.current) return;
    preparing.current = true;
    // 前端在 ready 态复用同一个按钮做「校验」；校验只读，不需要二次确认。
    setNotice("");
    setBusy(true);
    // 先切到下载中，避免 spawn_blocking 期间按钮仍可点。
    setView((current) => ({
      ...current,
      phase: "downloading",
      error: "",
      step: current.phase === "ready" ? "verifying" : "model",
      resource: "",
      source: "",
      completedBytes: current.completedBytes,
    }));

    const result = await safeInvoke<boolean>("prepare_model");
    // 命令已返回：从这一刻起进度事件不再可信（可能还有一条在途的迟到事件）。
    preparing.current = false;
    setBusy(false);
    if (disposed.current) return;

    if (!result.ok) {
      // 用户主动取消时后端返回错误，期间 phase 可能仍是 downloading；
      // 用最新状态覆盖，并给出中文提示。
      // 后端错误已带「模型下载失败：」前缀，剥掉后再拼，避免双重前缀。
      const prefix = "模型下载失败：";
      const detail = result.error.startsWith(prefix)
        ? result.error.slice(prefix.length)
        : result.error;
      await refresh();
      if (disposed.current) return;
      setView((current) => ({
        ...current,
        phase: current.phase === "ready" ? "ready" : current.phase,
        error: current.phase === "ready" ? "" : `模型下载失败：${detail}`,
      }));
      setNotice(`模型下载未完成：${detail}`);
      return;
    }

    // 后端返回 false 表示用户主动取消（不是失败）；已下载部分会保留。
    if (result.data === false) {
      setNotice("已取消语音模型下载，已下载部分会保留，可稍后继续。");
      await refresh();
      return;
    }

    setNotice("模型文件检查完成，可以开始面试。");
    await refresh();
  }, [refresh]);

  const cancel = useCallback(async () => {
    setNotice("");
    const result = await safeInvoke<boolean>("cancel_prepare");
    if (disposed.current) return;
    if (!result.ok) {
      setNotice(`取消下载失败：${result.error}`);
      return;
    }
    if (result.data === false) {
      setNotice("当前没有正在进行的下载。");
      await refresh();
      return;
    }
    setNotice("已请求取消下载，稍后状态会自动更新。");
    // 给下载线程一点时间收尾，再回读真实状态。
    if (refreshTimer.current !== null) window.clearTimeout(refreshTimer.current);
    refreshTimer.current = window.setTimeout(() => {
      refreshTimer.current = null;
      void refresh();
    }, 1500);
  }, [refresh]);

  const remove = useCallback(async () => {
    const confirmed = window.confirm(
      "确定删除语音模型吗？\n\n模型约 241MB，删除后语音识别不可用，需要重新完整下载才能开始面试。",
    );
    if (!confirmed) return;
    setNotice("");
    setBusy(true);
    const result = await safeInvoke<unknown>("remove_model");
    setBusy(false);
    if (disposed.current) return;
    if (!result.ok) {
      setNotice(`删除模型失败：${result.error}`);
      return;
    }
    setNotice("语音模型已删除。");
    await refresh();
  }, [refresh]);

  /**
   * 重算三个模型文件的 sha256（真校验）。
   *
   * 与 `download()` 的区别：`prepare_model` 走快路径，只比对 verified.json 里的
   * 摘要 + 文件大小，**不重算 sha256**。真机验证过：把 model.int8.onnx 中间 4KB
   * 改成垃圾、大小不变，`model_status` 仍报 ready —— 界面会说「可以开始面试」，
   * 而识别实际会失败。
   *
   * 这个动作只在用户怀疑模型损坏时用（240MB 重算约几秒，不适合每次启动跑）。
   */
  const verify = useCallback(async () => {
    setNotice("");
    setBusy(true);
    const result = await safeInvoke<unknown>("verify_model_files");
    setBusy(false);
    if (disposed.current) return;
    if (!result.ok) {
      setNotice(`模型文件校验未通过：${result.error}`);
      await refresh();
      return;
    }
    setNotice("模型文件校验通过（sha256 一致）。");
    await refresh();
  }, [refresh]);

  return { view, busy, notice, download, cancel, remove, refresh, verify };
}