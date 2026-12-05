import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
// @ts-expect-error 测试环境没有 @types/node；vitest 运行在 Node 里，运行时可用。
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * CSS 守卫：jsdom 不加载样式表，Vitest 又把 .css 模块替成空串（?raw 也一样），
 * 所以直接从磁盘读源文件。只断言关键规则存在，避免视觉 bug 悄悄回归。
 */
// @ts-expect-error 测试环境没有 @types/node（process 由 vitest 的 Node 运行时提供）
const APP_CSS = readFileSync(`${process.cwd()}/src/App.css`, "utf8");

const backend = vi.hoisted(() => {
  const calls: Array<{ command: string; args: unknown }> = [];
  const state: {
    appVersion: unknown;
    checkResult: unknown;
    downloadResult: unknown;
    installResult: unknown;
  } = {
    appVersion: "1.1.121",
    checkResult: null,
    downloadResult: "/tmp/setup.exe",
    installResult: null,
  };
  return { calls, state };
});

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn((command: string, args: unknown) => {
    backend.calls.push({ command, args });
    if (command === "app_version") {
      return typeof backend.state.appVersion === "function"
        ? (backend.state.appVersion as () => unknown)()
        : Promise.resolve(backend.state.appVersion);
    }
    if (command === "check_update_now") {
      return typeof backend.state.checkResult === "function"
        ? (backend.state.checkResult as () => unknown)()
        : Promise.resolve(backend.state.checkResult);
    }
    if (command === "download_update") {
      return typeof backend.state.downloadResult === "function"
        ? (backend.state.downloadResult as () => unknown)()
        : Promise.resolve(backend.state.downloadResult);
    }
    if (command === "install_update") {
      return typeof backend.state.installResult === "function"
        ? (backend.state.installResult as () => unknown)()
        : Promise.resolve(backend.state.installResult);
    }
    return Promise.resolve(null);
  }),
}));

import VersionCard from "./VersionCard";

const UPDATE = {
  version: "1.1.130",
  installerUrl: "https://example.com/x.exe",
  installerName: "hint_1.1.130_x64-setup.exe",
  notes: "## 更新",
};

beforeEach(() => {
  backend.calls.length = 0;
  backend.state.appVersion = "1.1.121";
  backend.state.checkResult = null;
  backend.state.downloadResult = "/tmp/setup.exe";
  backend.state.installResult = null;
});

function commandsCalled() {
  return backend.calls.map((call) => call.command);
}

/**
 * 手动控制 resolve 时机的 promise。
 *
 * 不用 setTimeout(20ms) 制造「检查中 / 下载中」的中间态：真实定时器在 CI
 * 高负载时可能先于断言落定（flake），而 deferred 让中间态一直保持到我们
 * 主动 resolve 为止。
 */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe("VersionCard —— 版本号显示", () => {
  it("版本号来自 app_version 命令，不硬编码", async () => {
    // 用一个前端不可能硬编码的探测值：卡片若写死了版本号，这里必然显示不出来。
    backend.state.appVersion = "9.9.9-probe";
    render(<VersionCard />);

    await waitFor(() => expect(screen.getByText("v9.9.9-probe")).toBeInTheDocument());
    expect(commandsCalled()).toContain("app_version");
  });

  it("版本号拉取失败时显示「读取失败」，而不是永远停在「读取中…」", async () => {
    backend.state.appVersion = () => Promise.reject("not in tauri");
    render(<VersionCard />);

    await waitFor(() => expect(screen.getByText("读取失败")).toBeInTheDocument());
  });

  it("命令返回空串时也按读取失败处理，不会永远停在「读取中…」", async () => {
    // `appVersion ? … : versionFailed ? … : "读取中…"`：空串是假值，
    // 旧逻辑把它当成功存下来，两个分支都不显示，界面永远「读取中…」。
    backend.state.appVersion = "";
    render(<VersionCard />);

    await waitFor(() => expect(screen.getByText("读取失败")).toBeInTheDocument());
    expect(screen.queryByText("读取中…")).not.toBeInTheDocument();
  });
});

describe("VersionCard —— 检查更新四态", () => {
  it("未检查时不显示任何检查结论", async () => {
    render(<VersionCard />);
    await screen.findByText("v1.1.121");

    expect(screen.getByRole("button", { name: "检查更新" })).toBeInTheDocument();
    expect(screen.queryByText("已是最新版本。")).not.toBeInTheDocument();
    expect(screen.queryByText("发现新版本")).not.toBeInTheDocument();
  });

  it("检查中显示「检查中…」并禁用按钮，无更新时给出结论", async () => {
    const user = userEvent.setup();
    // 用可控 deferred 钉住「检查中」阶段，不依赖真实定时器。
    const pendingCheck = deferred<unknown>();
    backend.state.checkResult = () => pendingCheck.promise;
    render(<VersionCard />);
    await screen.findByText("v1.1.121");

    await user.click(screen.getByRole("button", { name: "检查更新" }));
    expect(screen.getByRole("button", { name: "检查中…" })).toBeDisabled();

    await act(async () => {
      pendingCheck.resolve(null);
    });
    await waitFor(() => expect(screen.getByText("已是最新版本。")).toBeInTheDocument());
    expect(screen.getByRole("button", { name: "检查更新" })).toBeEnabled();
  });

  it("有新版本时显示新版本号，并提供跳转更新入口", async () => {
    const user = userEvent.setup();
    backend.state.checkResult = UPDATE;
    render(<VersionCard />);
    await screen.findByText("v1.1.121");

    await user.click(screen.getByRole("button", { name: "检查更新" }));

    await waitFor(() => expect(screen.getByText("发现新版本")).toBeInTheDocument());
    // 新版本号明确展示，更新入口带上目标版本。
    expect(screen.getByText("v1.1.130")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "更新到 v1.1.130" }),
    ).toBeInTheDocument();
  });

  it("检查失败时显示错误原因，不伪装成「无更新」", async () => {
    const user = userEvent.setup();
    backend.state.checkResult = () =>
      Promise.reject(
        "查询更新失败：HTTP 403（GitHub 匿名接口限流，每小时 60 次；稍后会自动恢复，不影响使用）",
      );
    render(<VersionCard />);
    await screen.findByText("v1.1.121");

    await user.click(screen.getByRole("button", { name: "检查更新" }));

    await waitFor(() => expect(screen.getByText(/检查失败/)).toBeInTheDocument());
    expect(screen.getByText(/GitHub 匿名接口限流/)).toBeInTheDocument();
    expect(screen.queryByText("已是最新版本。")).not.toBeInTheDocument();
  });
});

describe("VersionCard —— 跳转更新", () => {
  it("点「更新」依次调用下载与安装，参数按契约传递，期间检查按钮禁用", async () => {
    const user = userEvent.setup();
    backend.state.checkResult = UPDATE;
    // 下载也用 deferred 钉住中间态，避免真实定时器在慢机器上先落定。
    const pendingDownload = deferred<string>();
    backend.state.downloadResult = () => pendingDownload.promise;
    render(<VersionCard />);
    await screen.findByText("v1.1.121");

    await user.click(screen.getByRole("button", { name: "检查更新" }));
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "更新到 v1.1.130" }),
      ).toBeInTheDocument(),
    );

    await user.click(screen.getByRole("button", { name: "更新到 v1.1.130" }));
    // 下载未落定前：更新流程进行中，检查按钮不能再点，更新按钮显示「下载中…」。
    expect(screen.getByRole("button", { name: "检查更新" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "下载中…" })).toBeDisabled();
    expect(commandsCalled()).toContain("download_update");
    expect(commandsCalled()).not.toContain("install_update");

    await act(async () => {
      pendingDownload.resolve("/tmp/setup.exe");
    });
    await waitFor(() => expect(commandsCalled()).toContain("install_update"));

    const downloadCall = backend.calls.find((call) => call.command === "download_update");
    expect(downloadCall?.args).toEqual({ info: UPDATE });
    const installCall = backend.calls.find((call) => call.command === "install_update");
    expect(installCall?.args).toEqual({ path: "/tmp/setup.exe" });
  });

  it("下载失败时显示原因，且不继续安装", async () => {
    const user = userEvent.setup();
    backend.state.checkResult = UPDATE;
    backend.state.downloadResult = () => Promise.reject("下载中断：连接重置");
    render(<VersionCard />);
    await screen.findByText("v1.1.121");

    await user.click(screen.getByRole("button", { name: "检查更新" }));
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "更新到 v1.1.130" }),
      ).toBeInTheDocument(),
    );
    await user.click(screen.getByRole("button", { name: "更新到 v1.1.130" }));

    await waitFor(() => expect(screen.getByText(/下载失败/)).toBeInTheDocument());
    expect(screen.getByText(/下载中断/)).toBeInTheDocument();
    expect(commandsCalled()).not.toContain("install_update");
  });

  it("安装启动成功后提示窗口即将关闭", async () => {
    const user = userEvent.setup();
    backend.state.checkResult = UPDATE;
    render(<VersionCard />);
    await screen.findByText("v1.1.121");

    await user.click(screen.getByRole("button", { name: "检查更新" }));
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "更新到 v1.1.130" }),
      ).toBeInTheDocument(),
    );
    await user.click(screen.getByRole("button", { name: "更新到 v1.1.130" }));

    await waitFor(() =>
      expect(screen.getByText("安装程序已启动，本窗口即将关闭。")).toBeInTheDocument(),
    );
  });
});

describe("VersionCard —— 失败后可以重试", () => {
  /** 检查 → 发现新版本 → 点更新，返回等待下载失败的公共前置。 */
  async function reachUpdateFailure() {
    const user = userEvent.setup();
    backend.state.checkResult = UPDATE;
    backend.state.downloadResult = () => Promise.reject("下载中断：连接重置");
    render(<VersionCard />);
    await screen.findByText("v1.1.121");

    await user.click(screen.getByRole("button", { name: "检查更新" }));
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "更新到 v1.1.130" }),
      ).toBeInTheDocument(),
    );
    await user.click(screen.getByRole("button", { name: "更新到 v1.1.130" }));
    await waitFor(() => expect(screen.getByText(/下载失败/)).toBeInTheDocument());
    return user;
  }

  it("下载失败不是终态：检查与更新按钮恢复可用，重试会再次下载", async () => {
    const user = await reachUpdateFailure();

    // 旧实现把 error 也算作「更新流程未结束」，两个按钮永久禁用，
    // 用户只能重启软件。
    expect(screen.getByRole("button", { name: "更新到 v1.1.130" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "检查更新" })).toBeEnabled();

    backend.state.downloadResult = "/tmp/setup.exe";
    await user.click(screen.getByRole("button", { name: "更新到 v1.1.130" }));
    await waitFor(() =>
      expect(
        commandsCalled().filter((command) => command === "download_update"),
      ).toHaveLength(2),
    );
  });

  it("安装失败后同样可以重试", async () => {
    const user = userEvent.setup();
    backend.state.checkResult = UPDATE;
    backend.state.installResult = () => Promise.reject("安装程序启动失败");
    render(<VersionCard />);
    await screen.findByText("v1.1.121");

    await user.click(screen.getByRole("button", { name: "检查更新" }));
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "更新到 v1.1.130" }),
      ).toBeInTheDocument(),
    );
    await user.click(screen.getByRole("button", { name: "更新到 v1.1.130" }));
    await waitFor(() => expect(screen.getByText(/安装失败/)).toBeInTheDocument());

    expect(screen.getByRole("button", { name: "更新到 v1.1.130" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "检查更新" })).toBeEnabled();
  });
});

describe("VersionCard —— 错误提示样式", () => {
  it(".status-error 有定义（失败提示显示为红色而不是正文色）", () => {
    // 这两个类名只在 JSX 里出现过、样式表里没有规则：检查失败/下载失败
    // 会以正文色显示，与普通说明没有视觉区别。
    const rule = APP_CSS.match(/\.status-error\s*\{[^}]*\}/)?.[0] ?? "";
    expect(rule).toContain("var(--danger-text)");
  });

  it(".test-result-error 与结论行留出间距", () => {
    const rule = APP_CSS.match(/\.test-result-error\s*\{[^}]*\}/)?.[0] ?? "";
    expect(rule).toContain("margin-top");
  });
});
