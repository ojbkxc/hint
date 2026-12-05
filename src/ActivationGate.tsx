import { useCallback, useEffect, useRef, useState } from "react";
import { safeInvoke, type InvokeResult } from "./lib/tauri";

/**
 * 启动时的授权门禁。
 *
 * ## 为什么放在启动路径上
 *
 * 授权状态由后端（hint-core 激活模块）判定，离线也能用：激活码是一次性签名，
 * 验签通过后本地记状态；试用有期限。前端只负责「拦在门口」——状态可用
 * （trial / active）才放行到设置页，其余一律停在激活面板，用户必须输入
 * 激活码或开试用。
 *
 * ## 与更新遮罩（UpdateGate）的区别
 *
 * 更新遮罩检查失败会直接放行（网络不通不能让用户打不开软件）；授权门禁
 * **不能这样**：读不到状态就放行等于没有门禁。所以命令失败时停在面板上，
 * 显示后端返回的中文错误并提供「重试」。唯一的例外是后端根本没有返回状态
 * （`data` 为 null，例如纯浏览器预览、命令未接线）——那不是「授权无效」，
 * 而是「这条链路不存在」，放行避免开发预览被锁死；正式安装包里前后端同包
 * 发布，不存在后端缺席的场景。
 *
 * ## 状态机
 *
 * - checking：挂载后请求 get_license_status，期间显示「正在检查激活状态…」；
 * - 可用（trial/active）→ onDone()，用户看不到本组件；
 * - 不可用 → 激活面板：
 *   - 设备码 + 复制（激活码与设备绑定，用户要把设备码发给销售/客服）；
 *   - 激活码输入（自动转大写，允许不带横线）+ 激活；
 *   - unactivated 时给「免费试用 3 天」；
 *   - network_required 时给「联网核验」（verify_license_now）；
 *   - expired / invalid 显示后端 message，仍可输入新码续期。
 *
 * ## 重装恢复（restore_license）
 *
 * 本地状态是 unactivated / invalid 时，挂载后自动向服务端查一次设备授权：
 * 老设备重装/换目录后本地凭证丢了，但服务端记得这台设备，命中即恢复、
 * 直接放行，用户不必重新输码。恢复是**快捷方式而非必经步骤**——网络失败
 * 或服务端不认识这台设备时静默落回激活面板，不报错、不阻塞手动激活/试用。
 * network_required / expired 不走这条路径（前者走 verify_now，后者需新码）。
 */

/** 后端 `LicenseStatus.state` 的取值（与 Rust 侧序列化一致）。 */
export type LicenseState =
  | "trial"
  | "active"
  | "network_required"
  | "expired"
  | "unactivated"
  | "invalid";

/**
 * 后端 `get_license_status` 等命令的返回形状（camelCase，与 Rust `LicenseStatus`
 * 的 serde 输出一致）。`expireAt`/`lastOnlineOkAt` 是秒级时间戳，0 表示「无」。
 */
export type LicenseStatus = {
  state: LicenseState;
  source: "activation_code" | "trial" | "";
  expireAt: number;
  daysLeft: number;
  deviceId: string;
  deviceIdDisplay: string;
  lastOnlineOkAt: number;
  message: string;
};

const LICENSE_STATES: readonly LicenseState[] = [
  "trial",
  "active",
  "network_required",
  "expired",
  "unactivated",
  "invalid",
];

/** 试用与正式激活都算可用；其余状态都不可用。 */
export function isLicenseUsable(status: LicenseStatus): boolean {
  return status.state === "trial" || status.state === "active";
}

/**
 * 把后端返回值收窄成 LicenseStatus。`null`/形状不符（例如命令未接线时
 * 拿到 null）返回 null，由调用方决定怎么处理。
 */
export function asLicenseStatus(value: unknown): LicenseStatus | null {
  if (!value || typeof value !== "object") return null;
  const candidate = value as Partial<LicenseStatus>;
  if (typeof candidate.state !== "string") return null;
  return LICENSE_STATES.includes(candidate.state as LicenseState)
    ? (candidate as LicenseStatus)
    : null;
}

/** 每种不可用状态的说明文案。 */
const STATE_DESCRIPTION: Record<LicenseState, string> = {
  trial: "试用中，授权有效。",
  active: "已激活，授权有效。",
  network_required: "需要联网核验授权状态。请连接网络后点「联网核验」。",
  expired: "授权已到期。输入新的激活码即可续期。",
  unactivated: "尚未激活。输入激活码，或先免费试用 3 天。",
  invalid: "授权凭证无效。请输入新的激活码。",
};

type Phase = "checking" | "prompt";

type BusyAction = "activate" | "trial" | "verify";

/** 「已复制」反馈保持时长：超时复位，用户再次复制时还能看到状态变化。 */
export const COPY_FEEDBACK_MS = 2000;

/**
 * 复制文本到剪贴板；Clipboard API 不可用或被权限拒绝时回退到临时 textarea。
 * 返回是否复制成功。
 */
export async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // 权限被拒 / 非安全上下文：继续走兜底。
  }
  try {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    document.body.appendChild(textarea);
    try {
      textarea.select();
      return document.execCommand("copy");
    } finally {
      // execCommand 抛异常（或被拒绝）时也要把临时节点摘掉，否则每次
      // 复制失败都会在 body 里留一个不可见 textarea。
      document.body.removeChild(textarea);
    }
  } catch {
    return false;
  }
}

export default function ActivationGate({ onDone }: { onDone: () => void }) {
  const [phase, setPhase] = useState<Phase>("checking");
  const [status, setStatus] = useState<LicenseStatus | null>(null);
  const [code, setCode] = useState("");
  const [busyAction, setBusyAction] = useState<BusyAction | null>(null);
  const [error, setError] = useState("");
  /** 挂载检查本身的失败（不是激活操作的错误）。 */
  const [loadError, setLoadError] = useState("");
  /** 状态里没带设备码时的兜底（get_device_id，32 位 hex）。 */
  const [deviceIdFallback, setDeviceIdFallback] = useState("");
  const [copied, setCopied] = useState(false);

  // 与 UpdateGate 同一教训：onDone 通常是父组件内联箭头函数，每次父级重渲染
  // 都是新引用；用 ref 持有它，让 check 的依赖恒为空、effect 只跑一次。
  const onDoneRef = useRef(onDone);
  onDoneRef.current = onDone;

  /** 卸载守卫：异步响应到达时组件可能已经不在了，不能再写状态或放行。 */
  const mountedRef = useRef(true);
  /** onDone 只放行一次：check / restore / 手动操作可能并发返回可用状态。 */
  const doneRef = useRef(false);
  /** 用户已开始手动激活/试用：后台 restore 的结果视为过期，不再采用。 */
  const manualActionRef = useRef(false);
  /** 输入法是否处于组合输入中（组合期间的 Enter 是上屏，不是提交）。 */
  const composingRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const finish = useCallback(() => {
    if (doneRef.current || !mountedRef.current) return;
    doneRef.current = true;
    onDoneRef.current();
  }, []);

  /** 「已复制」超时复位：否则复制过一次后按钮永远停在「已复制」。 */
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), COPY_FEEDBACK_MS);
    return () => window.clearTimeout(timer);
  }, [copied]);

  /**
   * restore 每次挂载只发起一次。
   *
   * check 可能因「重试」或 StrictMode 双执行 effect 跑多轮；重装恢复是网络
   * 请求（10s 超时），重复发没有意义。ref 在发请求前同步置位，后到的调用
   * 直接跳过（也覆盖了 in-flight 去重）。
   */
  const restoreStartedRef = useRef(false);

  /**
   * 重装恢复：凭设备码向服务端查授权（无需激活码）。
   *
   * - 返回可用（trial/active）→ 直接放行，用户看不到激活面板；
   * - 返回仍不可用（新设备，通常 unactivated）→ 采用服务端返回的最新状态，
   *   面板照常展示；
   * - 失败（网络/5xx）→ 静默忽略。恢复只是快捷方式，不能因此拦住手动激活
   *   或试用——所以不落错误条、不改 phase。
   */
  const tryRestore = useCallback(async () => {
    if (restoreStartedRef.current) return;
    restoreStartedRef.current = true;
    const result = await safeInvoke<LicenseStatus>("restore_license");
    // 卸载后到达，或用户已经手动点了激活/试用：后台恢复的结果已过期——
    // 既不能放行（会与手动操作的结果打架），也不能覆盖面板上刚写入的状态。
    if (!mountedRef.current || manualActionRef.current) return;
    if (!result.ok) return;
    const restored = asLicenseStatus(result.data);
    if (!restored) return;
    if (isLicenseUsable(restored)) {
      finish();
      return;
    }
    setStatus(restored);
  }, [finish]);

  const check = useCallback(async () => {
    setPhase("checking");
    setLoadError("");
    const result = await safeInvoke<LicenseStatus>("get_license_status");
    if (!mountedRef.current) return;
    if (!result.ok) {
      // 读不到状态不能放行：显示原因 + 重试，由用户恢复现场。
      setPhase("prompt");
      setLoadError(`读取激活状态失败：${result.error}`);
      return;
    }
    const next = asLicenseStatus(result.data);
    if (!next) {
      // 后端没有返回状态（浏览器预览 / 命令未接线）：这条链路不存在，
      // 放行避免开发预览被锁死。正式安装包前后端同包发布，不会走到这里。
      finish();
      return;
    }
    if (isLicenseUsable(next)) {
      finish();
      return;
    }
    setStatus(next);
    setPhase("prompt");
    // 重装恢复放到面板展示之后异步跑：restore 要联网（最长 10s），不能把
    // 用户卡在「正在检查激活状态…」里——离线时用户应能立刻手动输码/试用。
    // 命中授权时 tryRestore 会直接 onDone，面板随之卸载。
    if (next.state === "unactivated" || next.state === "invalid") {
      void tryRestore();
    }
  }, [tryRestore, finish]);

  useEffect(() => {
    void check();
  }, [check]);

  /**
   * 设备码兜底：正常情况下 LicenseStatus 自带 deviceIdDisplay；只有后端状态里
   * 两个设备码字段都为空时才补一次 get_device_id（32 位 hex，原样展示）。
   * 激活码与设备绑定，界面上没有设备码用户就没法激活，不能留空。
   */
  useEffect(() => {
    if (phase !== "prompt" || !status) return;
    if (status.deviceIdDisplay || status.deviceId) return;
    let active = true;
    void (async () => {
      const result = await safeInvoke<string>("get_device_id");
      if (active && result.ok && typeof result.data === "string") {
        setDeviceIdFallback(result.data);
      }
    })();
    return () => {
      active = false;
    };
  }, [phase, status]);

  /** 面板上展示 / 复制的设备码：优先格式化 deviceIdDisplay，兜底 hex。 */
  const deviceText = status
    ? status.deviceIdDisplay || status.deviceId || deviceIdFallback
    : "";

  const busy = busyAction !== null;

  const runAction = useCallback(
    async (
      action: BusyAction,
      call: () => Promise<InvokeResult<LicenseStatus>>,
      fallbackError: string,
    ) => {
      manualActionRef.current = true;
      setBusyAction(action);
      setError("");
      const result = await call();
      if (!mountedRef.current) return;
      setBusyAction(null);
      if (!result.ok) {
        setError(result.error);
        return;
      }
      const next = asLicenseStatus(result.data);
      if (next && isLicenseUsable(next)) {
        finish();
        return;
      }
      // 命令成功但状态仍不可用（如激活码无效）：把最新状态与说明落到面板上。
      if (next) setStatus(next);
      setError(next?.message || fallbackError);
    },
    [finish],
  );

  const activate = useCallback(() => {
    const trimmed = code.trim();
    // Enter 键也能触发激活：busy 期间直接忽略，避免重复提交。
    if (!trimmed || busyAction !== null) return;
    setCopied(false);
    // 命令名保持字面量：src/lib/ipcContract.test.ts 静态扫描 safeInvoke("...")
    // 校验「前端调用的命令都已注册」，传变量会让契约守卫误判为死命令。
    void runAction(
      "activate",
      () => safeInvoke<LicenseStatus>("activate_license", { code: trimmed }),
      "激活码未生效，请检查后重试。",
    );
  }, [code, busyAction, runAction]);

  const startTrial = useCallback(() => {
    void runAction(
      "trial",
      () => safeInvoke<LicenseStatus>("start_license_trial"),
      "试用开通失败，请稍后重试。",
    );
  }, [runAction]);

  const verify = useCallback(() => {
    void runAction(
      "verify",
      () => safeInvoke<LicenseStatus>("verify_license_now"),
      "联网核验未通过，请检查网络后重试。",
    );
  }, [runAction]);

  const copyDeviceId = useCallback(async () => {
    if (!deviceText) return;
    // 先复位再复制：连点也能重新触发「已复制」，并重置复位计时。
    setCopied(false);
    const ok = await copyToClipboard(deviceText);
    if (!mountedRef.current) return;
    if (ok) {
      setCopied(true);
      setError("");
    } else {
      setError("复制失败，请手动选择设备码复制。");
    }
  }, [deviceText]);

  if (phase === "checking") {
    return (
      <div className="activation-gate">
        <div className="activation-card">
          <h1>激活 hint</h1>
          <p className="activation-sub">面试实时提词器需要有效授权后才能使用。</p>
          <p className="activation-message" role="status">
            正在检查激活状态…
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="activation-gate">
      <div className="activation-card">
        <h1>激活 hint</h1>
        <p className="activation-sub">面试实时提词器需要有效授权后才能使用。</p>

        {status && (
          <>
            <p className="activation-message">{STATE_DESCRIPTION[status.state]}</p>
            {status.message && <p className="activation-message muted">{status.message}</p>}
            <div className="activation-device">
              <span className="activation-device-label">设备码</span>
              <code className="settings-mono activation-device-code">
                {deviceText || "—"}
              </code>
              <button
                type="button"
                className="ghost"
                onClick={() => void copyDeviceId()}
                disabled={busy}
              >
                {copied ? "已复制" : "复制"}
              </button>
            </div>
          </>
        )}

        {loadError && (
          <p className="activation-error" role="alert">
            {loadError}
          </p>
        )}
        {error && (
          <p className="activation-error" role="alert">
            {error}
          </p>
        )}

        <div className="activation-input-row">
          <input
            className="form-input"
            type="text"
            value={code}
            placeholder="输入激活码（不区分大小写）"
            aria-label="激活码"
            onChange={(event) => {
              // 激活码大小写不敏感，统一转大写；不带横线也接受，由后端归一化。
              // IME 组合期间保持原样：改写 value 会打断输入法的候选流程。
              const value = event.target.value;
              setCode(composingRef.current ? value : value.toUpperCase());
            }}
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            onCompositionEnd={(event) => {
              composingRef.current = false;
              setCode(event.currentTarget.value.toUpperCase());
            }}
            onKeyDown={(event) => {
              // 组合输入中的 Enter 是「上屏候选」，不能当作提交。
              if (event.key === "Enter" && !event.nativeEvent.isComposing) activate();
            }}
          />
          <button
            type="button"
            className="primary"
            onClick={activate}
            disabled={busy || code.trim().length === 0}
          >
            {busyAction === "activate" ? "激活中…" : "激活"}
          </button>
        </div>

        <div className="activation-actions">
          {status?.state === "unactivated" && (
            <button type="button" className="secondary" onClick={startTrial} disabled={busy}>
              {busyAction === "trial" ? "开通中…" : "免费试用 3 天"}
            </button>
          )}
          {status?.state === "network_required" && (
            <button type="button" className="secondary" onClick={verify} disabled={busy}>
              {busyAction === "verify" ? "核验中…" : "联网核验"}
            </button>
          )}
          {loadError && (
            <button type="button" className="secondary" onClick={() => void check()} disabled={busy}>
              重试
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
