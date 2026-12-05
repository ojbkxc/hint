import { useCallback, useEffect, useRef, useState } from "react";
import { isRecord, pickText } from "../lib/data";
import { safeInvoke, safeListen, type InvokeResult } from "../lib/tauri";
import { isSessionActive, type SessionState } from "../overlay/types";

const STATUS_EVENT = "hint://status";

const KNOWN_STATES: ReadonlySet<string> = new Set([
  "idle",
  "connecting",
  "listening",
  "ready",
  "connected",
  "error",
]);

function toSessionState(raw: string): SessionState {
  return (KNOWN_STATES.has(raw) ? raw : "idle") as SessionState;
}

type SessionStatus = { state: SessionState; message: string };

export type SessionControl = {
  state: SessionState;
  message: string;
  running: boolean;
  busy: boolean;
  /** 当前正在执行的操作；用于区分「启动中」与「结束中」的按钮文案。 */
  busyAction: "" | "start" | "stop";
  error: string;
  notice: string;
  sessionId: number | null;
  start: () => void;
  stop: () => void;
};

/**
 * 面试会话控制。状态全部来自 hint://status 事件；
 * 启动失败时命令本身返回中文错误，这里直接展示。
 */
export function useSessionControl(): SessionControl {
  const [status, setStatus] = useState<SessionStatus>({ state: "idle", message: "" });
  const [busyAction, setBusyAction] = useState<"" | "start" | "stop">("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [sessionId, setSessionId] = useState<number | null>(null);
  const disposed = useRef(false);
  // 最新状态的同步镜像：start/stop 的异步响应回来时，用它判断「这期间有没有
  // 更新的事件」。只看 setStatus 的函数式参数做不到——命令回调不是状态更新，
  // 拿不到 current；而事件可能已经先到（listening / 排队停止后的 idle）。
  const statusRef = useRef<SessionStatus>({ state: "idle", message: "" });
  const applyStatus = useCallback((next: SessionStatus) => {
    statusRef.current = next;
    setStatus(next);
  }, []);

  useEffect(() => {
    disposed.current = false;
    let active = true;
    let unlisten: (() => void) | null = null;
    void safeListen<unknown>(STATUS_EVENT, (payload) => {
      if (!active || !isRecord(payload)) return;
      const state = pickText(payload, ["state"]);
      const message = pickText(payload, ["message"]);
      if (!state) return;
      applyStatus({ state: toSessionState(state), message });
      if (state === "listening") {
        setError("");
        setNotice(message || "面试进行中");
      } else if (state === "idle") {
        setNotice(message || "会话已结束");
        setSessionId(null);
      } else if (state === "error") {
        setError(message || "会话状态异常");
      } else if (message) {
        setNotice(message);
      }
    }).then((fn) => {
      if (!active) {
        fn?.();
        return;
      }
      unlisten = fn;
    });
    return () => {
      active = false;
      disposed.current = true;
      unlisten?.();
    };
  }, [applyStatus]);

  const start = useCallback(async () => {
    setBusyAction("start");
    setError("");
    setNotice("");
    // 命令要冷启语音引擎（约 10–30 秒），先切到 connecting，
    // 让界面立刻显示真实阶段，而不是一个没有反馈的「开始面试」。
    // 已经处于运行态（状态事件已到、界面却仍允许点开始）时不做降级：
    // 随后命令若失败（授权门禁/重复启动），error 态会把结束按钮禁掉。
    if (!isSessionActive(statusRef.current.state)) {
      applyStatus({
        state: "connecting",
        message: "正在启动语音引擎（首次加载较慢，请稍候）…",
      });
    }
    let result: InvokeResult<unknown>;
    try {
      result = await safeInvoke<unknown>("start_session");
    } finally {
      if (!disposed.current) setBusyAction("");
    }
    if (disposed.current) return;
    if (!result.ok) {
      setError(result.error);
      // 启动失败时后端会补发 status=error；若命令先于事件返回，这里兜底。
      // 但运行态必须保持：后端对「会话已在跑」的失败刻意不发 error 事件
      // （status=error 会禁用前端的结束按钮），前端也不能自己把它打成 error。
      if (!isSessionActive(statusRef.current.state) && statusRef.current.state !== "error") {
        applyStatus({ state: "error", message: result.error });
      }
      return;
    }
    // 命令成功不回写状态：启动期间到达的 status 事件（listening、或停止已
    // 排队后的 idle）都比这份响应新，覆盖会把界面钉死在 connecting 或把
    // 已结束的会话重新说成启动中。
    const current = statusRef.current.state;
    if (current === "idle" || current === "error") return;
    const id =
      typeof result.data === "number"
        ? result.data
        : Number(result.data);
    if (Number.isFinite(id) && id > 0) setSessionId(id);
    if (current === "connecting") setNotice("会话已启动");
  }, [applyStatus]);

  const stop = useCallback(async () => {
    setBusyAction("stop");
    setError("");
    setNotice("");
    const result = await safeInvoke<unknown>("stop_session");
    if (disposed.current) return;
    setBusyAction("");
    if (!result.ok) {
      setError(`结束会话失败：${result.error}`);
      return;
    }
    // 结束期间若已有新会话进入运行态（热键/托盘先结束再启动），不能把新会话
    // 回写成 idle——旧实现会把它判成已结束，且没有后续事件来纠正。
    if (isSessionActive(statusRef.current.state)) return;
    applyStatus({ state: "idle", message: "会话已结束" });
    setSessionId(null);
    setNotice("会话已结束，可在「会话复盘」里回看转录与问答。");
  }, [applyStatus]);

  // 活跃态判定走共享的 isSessionActive（与浮层同一份集合）；
  // connecting 是启动中的过渡态：按钮同样该显示「结束」，所以显式算进来。
  const running =
    isSessionActive(status.state) || status.state === "connecting";
  const busy = busyAction !== "";

  return {
    state: status.state,
    message: status.message,
    running,
    busy,
    busyAction,
    error,
    notice,
    sessionId,
    start: () => void start(),
    stop: () => void stop(),
  };
}