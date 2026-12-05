import { useCallback, useEffect, useRef, useState } from "react";
import {
  asLicenseStatus,
  COPY_FEEDBACK_MS,
  copyToClipboard,
  isLicenseUsable,
  type LicenseState,
  type LicenseStatus,
} from "../ActivationGate";
import { safeInvoke, type InvokeResult } from "../lib/tauri";

/**
 * 设置页「授权与激活」卡片。
 *
 * ## 职责
 *
 * 启动门禁（ActivationGate）只负责拦人；用户进来之后，查看授权详情、刷新
 * 状态、续期换码都在这里。两者数据同源（后端 license 模块），命令失败时
 * 卡片**如实展示错误**而不是伪装成「未激活」。
 *
 * ## 为什么同时有「刷新状态」和「联网核验」
 *
 * 刷新只是重新读本地状态（get_license_status），不会发起网络请求；
 * network_required 表示本地状态需要联网确认，卡片在这种状态下额外给
 * 「联网核验」（verify_license_now），否则用户看到「需联网核验」却无处可点。
 */

const STATE_LABEL: Record<LicenseState, string> = {
  trial: "试用中",
  active: "已激活",
  network_required: "需联网核验",
  expired: "已到期",
  unactivated: "未激活",
  invalid: "凭证无效",
};

const STATE_BADGE: Record<LicenseState, string> = {
  trial: "badge-info",
  active: "badge-success",
  network_required: "badge-warning",
  expired: "badge-danger",
  unactivated: "badge-warning",
  invalid: "badge-danger",
};

type BusyAction = "activate" | "trial" | "verify";

/** 到期时间：expireAt 是秒级时间戳，0 = 无到期时间。 */
function formatExpire(status: LicenseStatus | null): string {
  if (!status || !status.expireAt) return "—";
  return new Date(status.expireAt * 1000).toLocaleString();
}

/** 剩余天数：0/负数（无期限或已过期）统一显示「—」，具体原因看状态。 */
function formatDaysLeft(status: LicenseStatus | null): string {
  if (!status || status.daysLeft <= 0) return "—";
  return `${status.daysLeft} 天`;
}

export default function LicenseCard() {
  const [status, setStatus] = useState<LicenseStatus | null>(null);
  const [refreshing, setRefreshing] = useState(true);
  const [busyAction, setBusyAction] = useState<BusyAction | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  /** 「输入新激活码」内联续期区是否展开。 */
  const [renewOpen, setRenewOpen] = useState(false);
  const [code, setCode] = useState("");
  const [copied, setCopied] = useState(false);

  /** 卸载守卫：异步响应到达时不再写状态。 */
  const mountedRef = useRef(true);
  /** 输入法是否处于组合输入中（组合期间的 Enter 是上屏，不是提交）。 */
  const composingRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  /** 「已复制」超时复位：否则复制过一次后按钮永远停在「已复制」。 */
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), COPY_FEEDBACK_MS);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const loadStatus = useCallback(async () => {
    setRefreshing(true);
    setError("");
    // 刷新后旧的成功提示（如「试用已开通。」）不再成立，先清掉。
    setNotice("");
    const result = await safeInvoke<LicenseStatus>("get_license_status");
    if (!mountedRef.current) return;
    setRefreshing(false);
    if (!result.ok) {
      setError(`读取激活状态失败：${result.error}`);
      return;
    }
    const next = asLicenseStatus(result.data);
    if (!next) {
      setError("读取激活状态失败：后端未返回有效状态。");
      return;
    }
    setStatus(next);
  }, []);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  const runAction = useCallback(
    async (
      action: BusyAction,
      call: () => Promise<InvokeResult<LicenseStatus>>,
      successNotice: string,
      fallbackError: string,
    ) => {
      setBusyAction(action);
      setError("");
      setNotice("");
      const result = await call();
      if (!mountedRef.current) return;
      setBusyAction(null);
      if (!result.ok) {
        setError(result.error);
        return;
      }
      const next = asLicenseStatus(result.data);
      if (!next) {
        setError("后端未返回有效的激活状态。");
        return;
      }
      setStatus(next);
      if (isLicenseUsable(next)) {
        setNotice(successNotice);
        setRenewOpen(false);
        setCode("");
      } else {
        setError(next.message || fallbackError);
      }
    },
    [],
  );

  const activate = useCallback(() => {
    const trimmed = code.trim();
    if (!trimmed || busyAction !== null) return;
    // 命令名保持字面量：ipcContract 守卫静态扫描 safeInvoke("...") 的调用面。
    void runAction(
      "activate",
      () => safeInvoke<LicenseStatus>("activate_license", { code: trimmed }),
      "激活成功，授权已更新。",
      "激活码未生效，请检查后重试。",
    );
  }, [code, busyAction, runAction]);

  const startTrial = useCallback(() => {
    void runAction(
      "trial",
      () => safeInvoke<LicenseStatus>("start_license_trial"),
      "试用已开通。",
      "试用开通失败，请稍后重试。",
    );
  }, [runAction]);

  const verify = useCallback(() => {
    void runAction(
      "verify",
      () => safeInvoke<LicenseStatus>("verify_license_now"),
      "联网核验通过，授权有效。",
      "联网核验未通过，请检查网络后重试。",
    );
  }, [runAction]);

  const copyDeviceId = useCallback(async () => {
    if (!status) return;
    const text = status.deviceIdDisplay || status.deviceId;
    if (!text) return;
    // 先复位再复制：连点也能重新触发「已复制」，并重置复位计时。
    setCopied(false);
    const ok = await copyToClipboard(text);
    if (!mountedRef.current) return;
    if (ok) {
      setCopied(true);
      setError("");
    } else {
      setError("复制失败，请手动选择设备码复制。");
    }
  }, [status]);

  const busy = refreshing || busyAction !== null;

  return (
    <section className="settings-block">
      <div className="field-group">
        <p className="field-group-title">授权与激活</p>
        <div className="settings-kv">
          <span className="settings-kv-key">状态</span>
          <span className="settings-kv-val">
            {status ? (
              <span className={`badge ${STATE_BADGE[status.state]}`}>
                {STATE_LABEL[status.state]}
              </span>
            ) : refreshing ? (
              "读取中…"
            ) : error ? (
              "读取失败"
            ) : (
              "—"
            )}
          </span>
          <span className="settings-kv-key">到期时间</span>
          <span className="settings-kv-val">{formatExpire(status)}</span>
          <span className="settings-kv-key">剩余天数</span>
          <span className="settings-kv-val">{formatDaysLeft(status)}</span>
          <span className="settings-kv-key">设备码</span>
          <span className="settings-kv-val license-device-row">
            <code className="settings-mono">
              {status ? status.deviceIdDisplay || status.deviceId || "—" : "—"}
            </code>
            <button
              type="button"
              className="ghost"
              onClick={() => void copyDeviceId()}
              disabled={!status || busy}
            >
              {copied ? "已复制" : "复制"}
            </button>
          </span>
        </div>

        {status?.message && <p className="muted small">{status.message}</p>}
        {error && (
          <p className="license-error" role="alert">
            {error}
          </p>
        )}
        {notice && (
          <p className="muted small" role="status">
            {notice}
          </p>
        )}

        <div className="action-row">
          <button
            type="button"
            className="secondary"
            onClick={() => void loadStatus()}
            disabled={busy}
          >
            {refreshing ? "刷新中…" : "刷新状态"}
          </button>
          <button
            type="button"
            className="secondary"
            onClick={() => {
              setRenewOpen((open) => !open);
              setError("");
            }}
            disabled={busy}
          >
            {renewOpen ? "取消续期" : "输入新激活码"}
          </button>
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
        </div>

        {renewOpen && (
          <div className="action-row">
            <input
              className="form-input license-code-input"
              type="text"
              value={code}
              placeholder="输入新激活码（不区分大小写）"
              aria-label="新激活码"
              onChange={(event) => {
                // 与启动门禁一致：统一大写，允许不带横线，后端负责归一化。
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
        )}

        <p className="muted small">
          激活码与设备绑定，更换设备后需要重新激活。反馈授权问题时请附上设备码。
        </p>
      </div>
    </section>
  );
}
