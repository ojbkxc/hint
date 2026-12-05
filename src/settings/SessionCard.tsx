import { useState } from "react";
import { safeInvoke } from "../lib/tauri";
import type { SessionControl } from "./useSessionControl";
import type { InterviewMode, Settings } from "./types";

type Props = {
  control: SessionControl;
  /**
   * 当前配置表单与字段更新函数（用于「面试模式」分段选择）。
   *
   * 这两个是可选 prop：SessionCard 的会话控制/手动提问不依赖配置表单，
   * 单独渲染（如组件测试只验证状态文案）时可不传，此时不显示模式选择器。
   */
  form?: Settings;
  patch?: (next: Partial<Settings>) => void;
};

/** 状态中文短名；Dashboard 的 titlebar 与卡片内部共用同一份映射。 */
export const SESSION_STATE_LABEL: Record<string, string> = {
  idle: "未开始",
  connecting: "正在启动语音引擎…",
  listening: "面试进行中",
  ready: "已就绪",
  connected: "已连接",
  error: "启动失败",
};

export default function SessionCard({ control, form, patch }: Props) {
  const { state, message, running, busy, busyAction, error, notice, sessionId } = control;
  const connecting = state === "connecting";
  // 能否手动提问按「会话是否在跑」判定，与共享状态机 isSessionActive 同口径：
  // ready / connected 也是运行中，只认 listening 会让这两种状态下输入框被禁用。
  // connecting 例外——引擎还没就绪，后端 ask_question 会直接报「还没有开始面试会话」。
  const canAsk = running && !connecting;

  const interviewMode: InterviewMode = form?.interviewMode ?? "video";
  const showModeSelector = Boolean(form && patch);

  // 手动提问：给一条绕开语音识别的兜底路径。
  // 识别不准时用户仍然能拿到答案——模型与流式链路本身是好的（截图问答走
  // 同一份 stream_chat 已实测正常），坏的只可能是识别这一环。
  const [manualQuestion, setManualQuestion] = useState("");
  const [asking, setAsking] = useState(false);
  const [askStatus, setAskStatus] = useState("");

  async function askManual() {
    const text = manualQuestion.trim();
    if (!text) {
      setAskStatus("请先输入问题。");
      return;
    }
    setAsking(true);
    setAskStatus("");
    const result = await safeInvoke("ask_question", { question: text });
    setAsking(false);
    if (!result.ok) {
      setAskStatus(result.error);
      return;
    }
    setAskStatus("已提交，答案会流式出现在浮层。");
    setManualQuestion("");
  }

  const startLabel = connecting
    ? "正在启动…"
    : busyAction === "start"
      ? "启动中…"
      : state === "error"
        ? "重新开始面试"
        : "开始面试";

  return (
    <section className="settings-block">
      {showModeSelector && (
        <div className="field-group">
          <p className="field-group-title">面试模式</p>
          <div className="field">
            <span className="field-label" id="interview-mode-label">
              采集方式
            </span>
            <div
              className="segment-bar"
              role="group"
              aria-labelledby="interview-mode-label"
            >
              <button
                type="button"
                className={`segment${interviewMode === "video" ? " active" : ""}`}
                aria-pressed={interviewMode === "video"}
                onClick={() => patch?.({ interviewMode: "video" })}
              >
                视频面试
              </button>
              <button
                type="button"
                className={`segment${interviewMode === "phone" ? " active" : ""}`}
                aria-pressed={interviewMode === "phone"}
                onClick={() => patch?.({ interviewMode: "phone" })}
              >
                电话面试
              </button>
            </div>
            <p className="muted small">
              {interviewMode === "phone"
                ? "电话面试：双方声音混在一个麦克风里，靠静默轮换判断这一轮是谁在说。只采集麦克风，不采集系统声。两人同时说话时无法切分；作答过程中对方的追问会被抑制，可随时用下方「手动提问」兜底。"
                : "视频面试：系统声（对方）与麦克风（我）双通道分开采集，能精确区分谁在说话。需在会议软件外放对方声音。"}
            </p>
            <p className="muted small">
              切换后点「保存全部配置」，下次开始面试时生效（当前进行中的会话不变）。
            </p>
          </div>
        </div>
      )}

      <div className="field-group">
        <p className="field-group-title">会话控制</p>
        <p className="muted small">
          开始后面板会启动
          {interviewMode === "phone" ? "麦克风采集（电话模式单通道）" : "双通道采集"}
          与本地识别，转录和答案实时显示在浮层。
          快捷键 Ctrl+Shift+R 也可开始 / 结束。
        </p>

        {connecting && (
          <p className="muted small">
            正在加载本地语音模型，首次启动可能需要 10–30 秒，期间请勿重复点击。
          </p>
        )}

        {message && !error && !connecting && <p className="muted small">当前状态：{message}</p>}
        {sessionId !== null && canAsk && (
          <p className="muted small">本次会话编号：{sessionId}</p>
        )}

        <div className="action-row">
          <button
            type="button"
            className="primary"
            onClick={control.start}
            disabled={busy || running}
          >
            {startLabel}
          </button>
          <button
            type="button"
            className="secondary"
            onClick={control.stop}
            disabled={busy || !running}
          >
            {busyAction === "stop" ? "正在结束…" : "结束面试"}
          </button>
        </div>
      </div>

      <div className="field-group">
        <p className="field-group-title">手动提问</p>
        <p className="muted small">
          识别不准或听不清时，直接把问题打在这里回车，答案照样会流式出现在浮层。
          这条路径不经过语音识别，只调模型。
        </p>
        <div className="field">
          <label className="field-label" htmlFor="manual-question">
            要回答的问题
          </label>
          <div className="inline-row">
            <input
              id="manual-question"
              className="form-input"
              type="text"
              placeholder="例如：请介绍一下你在上一个项目里负责的部分"
              value={manualQuestion}
              onChange={(event) => setManualQuestion(event.target.value)}
              onKeyDown={(event) => {
                // 中文输入法组词中回车是「确认候选词」而不是「提交」：
                // 只看 key === "Enter" 会把半截问题发出去并清空输入框。
                // isComposing 是标准标记，keyCode 229 是组词中按键的兼容标记。
                const native = event.nativeEvent;
                if (
                  event.key === "Enter" &&
                  !native.isComposing &&
                  native.keyCode !== 229 &&
                  !asking
                ) {
                  void askManual();
                }
              }}
              disabled={!canAsk}
            />
            <button
              type="button"
              className="secondary"
              onClick={() => void askManual()}
              disabled={!canAsk || asking || !manualQuestion.trim()}
            >
              {asking ? "提交中…" : "提问"}
            </button>
          </div>
        </div>
        {askStatus && <p className="muted small">{askStatus}</p>}
        {!canAsk && (
          <p className="muted small">
            {connecting ? "会话启动完成后才能提问。" : "开始面试后才能提问。"}
          </p>
        )}
      </div>

      <div className="field-group">
        <p className="field-group-title">状态来源</p>
        <div className="settings-kv">
          <span className="settings-kv-key">当前状态</span>
          <span className="settings-kv-val">
            {SESSION_STATE_LABEL[state] ?? state}
          </span>
          <span className="settings-kv-key">会话编号</span>
          <span className="settings-kv-val settings-mono">
            {sessionId !== null ? sessionId : "—"}
          </span>
          <span className="settings-kv-key">界面焦点</span>
          <span className="settings-kv-val">{running ? "浮层已接管" : "设置页空闲"}</span>
        </div>
        {error && (
          <>
            <p className="error-text">{error}</p>
            <p className="muted small">可检查「模型接口」的 API Key 与「语音模型」状态后重新开始。</p>
          </>
        )}
        {notice && !error && <p className="status-info">{notice}</p>}
      </div>
    </section>
  );
}