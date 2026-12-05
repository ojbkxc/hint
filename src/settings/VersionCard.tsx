import { useCallback, useEffect, useState } from "react";
import { safeInvoke } from "../lib/tauri";

/**
 * 设置页「版本与更新」卡片：当前版本号 + 检查更新按钮。
 *
 * ## 版本号为什么从后端读
 *
 * 版本号走 `app_version` 命令（`env!("CARGO_PKG_VERSION")`，即**正在运行的二进制**
 * 的版本），不读 `package.json`——前端产物是打包进安装包的，`package.json` 里那份
 * 是构建时的值；用户装的是旧版时，只有后端知道真相。**不在前端硬编码版本号**。
 *
 * ## 检查更新的四态
 *
 * 手动检查走后端 `check_update_now`：查询核心与启动时的 `check_update` 同源
 * （`hint_core::check_latest`），区别是启动路径把失败折成「无更新」（保证永远能打开
 * 软件），而设置页需要把失败**如实展示**，让用户看到原因（如 GitHub 限流）。
 *
 * 发现新版本后的「跳转更新」复用启动强制更新的同一条链路：`download_update` 下载安装
 * 包、`install_update` 静默安装并退出进程，不新增任何命令、不引入新依赖。
 *
 * ## 与启动强制更新（UpdateGate）的关系
 *
 * 本卡片只是给用户一个**手动确认**的入口，不改变启动时的强制更新行为。
 */

/** 后端 `check_update_now` / `check_update` 的返回形状（与 Rust `UpdateInfo` 一致）。 */
type UpdateInfo = {
  version: string;
  installerUrl: string;
  installerName: string;
  notes: string;
};

/** 检查的四态：未检查 / 检查中 / 无更新 / 有新版本。失败单独用 error 表达。 */
type CheckPhase = "idle" | "checking" | "upToDate" | "available" | "error";

/** 跳转更新的流程态：空闲 / 下载中 / 安装中 / 出错 / 已启动安装程序。 */
type UpdatePhase = "idle" | "downloading" | "installing" | "error" | "done";

export default function VersionCard() {
  /** 后端返回的当前版本号；null = 尚未拿到。 */
  const [appVersion, setAppVersion] = useState<string | null>(null);
  /** 版本号拉取失败（非 Tauri 环境 / IPC 异常）：显示「读取失败」而不是永远「读取中」。 */
  const [versionFailed, setVersionFailed] = useState(false);
  const [checkPhase, setCheckPhase] = useState<CheckPhase>("idle");
  const [info, setInfo] = useState<UpdateInfo | null>(null);
  /** 检查失败的原因（成功时为空）。 */
  const [checkError, setCheckError] = useState("");
  const [updatePhase, setUpdatePhase] = useState<UpdatePhase>("idle");
  const [updateMessage, setUpdateMessage] = useState("");

  // 挂载即拉版本号。命令无副作用，失败也要落一个明确状态，
  // 不能让界面永远停在「读取中…」——用户会以为界面坏了。
  useEffect(() => {
    let active = true;
    void (async () => {
      const result = await safeInvoke<string>("app_version");
      if (!active) return;
      if (result.ok && typeof result.data === "string" && result.data) {
        setAppVersion(result.data);
      } else {
        // 非字符串 / 空串同样视为读取失败：否则界面永远停在「读取中…」，
        // 用户会以为界面坏了。
        setVersionFailed(true);
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  /**
   * 更新流程进行中（或安装程序已启动）：检查与更新按钮都不再接受点击。
   *
   * 失败（error）**不算**进行中：下载/安装失败后必须让用户能重试，
   * 否则两个按钮会永久禁用，只能重启软件。
   */
  const updateRunning =
    updatePhase === "downloading" ||
    updatePhase === "installing" ||
    updatePhase === "done";
  /** 检查进行中、或更新流程未结束时，检查按钮都不再接受点击。 */
  const busy = checkPhase === "checking" || updateRunning;

  const runCheck = useCallback(async () => {
    setCheckPhase("checking");
    setCheckError("");
    setUpdatePhase("idle");
    setUpdateMessage("");
    const result = await safeInvoke<UpdateInfo | null>("check_update_now");
    if (!result.ok) {
      // 失败态：原因直接上屏（core 对限流的文案已说明「稍后自动恢复，不影响使用」）。
      setCheckPhase("error");
      setCheckError(result.error);
      return;
    }
    if (result.data) {
      setInfo(result.data);
      setCheckPhase("available");
    } else {
      setInfo(null);
      setCheckPhase("upToDate");
    }
  }, []);

  /** 「跳转更新」：下载安装包 → 静默安装。与启动强制更新同一条后端链路。 */
  const runUpdate = useCallback(async () => {
    if (!info) return;
    setUpdatePhase("downloading");
    setUpdateMessage("");
    const downloaded = await safeInvoke<string>("download_update", { info });
    if (!downloaded.ok) {
      setUpdatePhase("error");
      setUpdateMessage(`下载失败：${downloaded.error}`);
      return;
    }
    setUpdatePhase("installing");
    const installed = await safeInvoke("install_update", { path: downloaded.data });
    if (!installed.ok) {
      setUpdatePhase("error");
      setUpdateMessage(`安装失败：${installed.error}`);
      return;
    }
    // install_update 启动安装程序后本进程即退出，正常情况走不到渲染这一行。
    setUpdatePhase("done");
    setUpdateMessage("安装程序已启动，本窗口即将关闭。");
  }, [info]);

  return (
    <section className="settings-block">
      <div className="field-group">
        <p className="field-group-title">当前版本</p>
        <div className="settings-kv">
          <span className="settings-kv-key">版本</span>
          <span className="settings-kv-val settings-mono">
            {appVersion ? `v${appVersion}` : versionFailed ? "读取失败" : "读取中…"}
          </span>
        </div>
        <p className="muted small">
          启动时会自动检查更新并直接升级到最新版，也可以在下方手动确认。反馈问题时请带上
          这个版本号：同一个缺陷在不同版本上是否已修，全看这个数。
        </p>
      </div>

      <div className="field-group">
        <p className="field-group-title">检查更新</p>
        <div className="action-row">
          <button
            type="button"
            className="secondary"
            onClick={() => void runCheck()}
            disabled={busy}
          >
            {checkPhase === "checking" ? (
              <>
                <span className="loading-dot" aria-hidden="true" />
                检查中…
              </>
            ) : (
              "检查更新"
            )}
          </button>
        </div>

        {checkPhase === "upToDate" && (
          <p className="muted small" role="status">
            已是最新版本。
          </p>
        )}

        {checkPhase === "available" && info && (
          <div className="test-result is-ok" role="status" aria-live="polite">
            <div className="test-result-head">
              <span className="badge badge-success">发现新版本</span>
              <span className="test-result-meta">
                最新版本 <strong>v{info.version}</strong>
              </span>
            </div>
            <p className="muted small">
              点「更新」会下载安装包并静默安装，安装完成后本窗口自动关闭，下次启动即为新版。
            </p>
            <div className="action-row">
              <button
                type="button"
                className="primary"
                onClick={() => void runUpdate()}
                disabled={updateRunning}
              >
                {updatePhase === "downloading"
                  ? "下载中…"
                  : updatePhase === "installing"
                    ? "安装中…"
                    : `更新到 v${info.version}`}
              </button>
            </div>
            {updatePhase === "error" && (
              <p className="status-error test-result-error">{updateMessage}</p>
            )}
            {updatePhase === "done" && <p className="muted small">{updateMessage}</p>}
          </div>
        )}

        {checkPhase === "error" && (
          <p className="status-error" role="status">
            检查失败：{checkError}
          </p>
        )}
      </div>
    </section>
  );
}
