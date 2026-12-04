import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 后端 contract 由 shell 侧（Tauri 命令）实现，这里 mock `src/lib/tauri` 的
 * safeInvoke：返回与真实实现一致的 {ok,data} | {ok:false,error} 形状。
 */
const backend = vi.hoisted(() => {
  const calls: Array<{ command: string; args?: Record<string, unknown> }> = [];
  const state: Record<string, unknown> = {};
  return { calls, state };
});

vi.mock("./lib/tauri", () => ({
  safeInvoke: vi.fn((command: string, args?: Record<string, unknown>) => {
    backend.calls.push({ command, args });
    const value = backend.state[command];
    if (typeof value === "function") return (value as () => unknown)();
    return Promise.resolve(value ?? { ok: true, data: null });
  }),
}));

import ActivationGate, { type LicenseStatus } from "./ActivationGate";

function makeStatus(overrides: Partial<LicenseStatus> = {}): LicenseStatus {
  return {
    state: "unactivated",
    source: "",
    expireAt: 0,
    daysLeft: 0,
    deviceId: "0123456789abcdef0123456789abcdef",
    deviceIdDisplay: "0123-4567-89AB-CDEF",
    lastOnlineOkAt: 0,
    message: "",
    ...overrides,
  };
}

const ok = (status: LicenseStatus) => ({ ok: true as const, data: status });
const fail = (error: string) => ({ ok: false as const, error });

/** 可控 resolve 时机的 promise：钉住「检查中 / 激活中」中间态，不依赖真实定时器。 */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

beforeEach(() => {
  backend.calls.length = 0;
  for (const key of Object.keys(backend.state)) delete backend.state[key];
});

function commandsCalled() {
  return backend.calls.map((call) => call.command);
}

describe("ActivationGate —— 启动检查", () => {
  it("检查阶段显示「正在检查激活状态…」", async () => {
    const pending = deferred<unknown>();
    backend.state.get_license_status = () => pending.promise;
    render(<ActivationGate onDone={vi.fn()} />);

    expect(screen.getByText("正在检查激活状态…")).toBeInTheDocument();

    await act(async () => {
      pending.resolve(ok(makeStatus({ state: "active" })));
    });
  });

  it("state=active 直接放行，不显示激活面板", async () => {
    backend.state.get_license_status = ok(makeStatus({ state: "active" }));
    const onDone = vi.fn();
    render(<ActivationGate onDone={onDone} />);

    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole("textbox", { name: "激活码" })).toBeNull();
  });

  it("state=trial 也算可用，直接放行", async () => {
    backend.state.get_license_status = ok(makeStatus({ state: "trial", daysLeft: 2 }));
    const onDone = vi.fn();
    render(<ActivationGate onDone={onDone} />);

    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
  });

  it("后端未返回状态（浏览器预览等）时放行，避免开发预览被锁死", async () => {
    backend.state.get_license_status = { ok: true, data: null };
    const onDone = vi.fn();
    render(<ActivationGate onDone={onDone} />);

    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
  });

  it("读取状态失败时显示中文错误，提供「重试」而不是放行", async () => {
    let attempt = 0;
    backend.state.get_license_status = () => {
      attempt += 1;
      return Promise.resolve(
        attempt === 1 ? fail("IPC 连接中断") : ok(makeStatus({ state: "active" })),
      );
    };
    const onDone = vi.fn();
    render(<ActivationGate onDone={onDone} />);

    await waitFor(() =>
      expect(screen.getByText(/读取激活状态失败：IPC 连接中断/)).toBeInTheDocument(),
    );
    expect(onDone).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    expect(commandsCalled().filter((c) => c === "get_license_status")).toHaveLength(2);
  });
});

describe("ActivationGate —— 激活面板", () => {
  it("未激活时显示设备码、激活码输入与「免费试用 3 天」", async () => {
    backend.state.get_license_status = ok(makeStatus({ state: "unactivated" }));
    render(<ActivationGate onDone={vi.fn()} />);

    expect(await screen.findByText("0123-4567-89AB-CDEF")).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "激活码" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "免费试用 3 天" })).toBeInTheDocument();
    // 空激活码时「激活」按钮不可点。
    expect(screen.getByRole("button", { name: "激活" })).toBeDisabled();
  });

  it("输入自动转大写且允许不带横线；激活成功调用命令并放行", async () => {
    const user = userEvent.setup();
    backend.state.get_license_status = ok(makeStatus({ state: "unactivated" }));
    backend.state.activate_license = ok(makeStatus({ state: "active", source: "activation_code" }));
    const onDone = vi.fn();
    render(<ActivationGate onDone={onDone} />);

    const input = await screen.findByRole("textbox", { name: "激活码" });
    await user.type(input, "abcd1234efgh5678");
    expect((input as HTMLInputElement).value).toBe("ABCD1234EFGH5678");

    await user.click(screen.getByRole("button", { name: "激活" }));

    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    const activateCall = backend.calls.find((call) => call.command === "activate_license");
    expect(activateCall?.args).toEqual({ code: "ABCD1234EFGH5678" });
  });

  it("激活中按钮显示 busy 态", async () => {
    const user = userEvent.setup();
    backend.state.get_license_status = ok(makeStatus({ state: "unactivated" }));
    const pending = deferred<unknown>();
    backend.state.activate_license = () => pending.promise;
    render(<ActivationGate onDone={vi.fn()} />);

    await user.type(await screen.findByRole("textbox", { name: "激活码" }), "ABC");
    await user.click(screen.getByRole("button", { name: "激活" }));
    expect(screen.getByRole("button", { name: "激活中…" })).toBeDisabled();

    await act(async () => {
      pending.resolve(ok(makeStatus({ state: "active" })));
    });
  });

  it("激活失败时显示命令返回的中文错误，仍留在激活面板", async () => {
    const user = userEvent.setup();
    backend.state.get_license_status = ok(makeStatus({ state: "unactivated" }));
    backend.state.activate_license = fail("激活码已被其他设备使用");
    const onDone = vi.fn();
    render(<ActivationGate onDone={onDone} />);

    await user.type(await screen.findByRole("textbox", { name: "激活码" }), "BADCODE");
    await user.click(screen.getByRole("button", { name: "激活" }));

    expect(await screen.findByText("激活码已被其他设备使用")).toBeInTheDocument();
    expect(onDone).not.toHaveBeenCalled();
    // 失败后恢复可操作状态，允许改码重试。
    expect(screen.getByRole("button", { name: "激活" })).toBeInTheDocument();
  });

  it("state=network_required 显示说明与「联网核验」，核验成功放行", async () => {
    const user = userEvent.setup();
    backend.state.get_license_status = ok(makeStatus({ state: "network_required" }));
    backend.state.verify_license_now = ok(makeStatus({ state: "active" }));
    const onDone = vi.fn();
    render(<ActivationGate onDone={onDone} />);

    expect(await screen.findByText(/需要联网核验授权状态/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "联网核验" }));

    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    expect(commandsCalled()).toContain("verify_license_now");
  });

  it("「免费试用 3 天」调用 start_license_trial，成功后放行", async () => {
    const user = userEvent.setup();
    backend.state.get_license_status = ok(makeStatus({ state: "unactivated" }));
    backend.state.start_license_trial = ok(makeStatus({ state: "trial", daysLeft: 3 }));
    const onDone = vi.fn();
    render(<ActivationGate onDone={onDone} />);

    await user.click(await screen.findByRole("button", { name: "免费试用 3 天" }));

    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    expect(commandsCalled()).toContain("start_license_trial");
  });

  it("state=expired 显示后端 message，且仍可输入新码续期", async () => {
    backend.state.get_license_status = ok(
      makeStatus({ state: "expired", message: "授权已于 2026-01-01 到期" }),
    );
    render(<ActivationGate onDone={vi.fn()} />);

    expect(await screen.findByText("授权已于 2026-01-01 到期")).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "激活码" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "免费试用 3 天" })).toBeNull();
  });

  it("复制设备码：写入剪贴板并给出「已复制」反馈", async () => {
    const user = userEvent.setup();
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    backend.state.get_license_status = ok(makeStatus({ state: "unactivated" }));
    render(<ActivationGate onDone={vi.fn()} />);

    await user.click(await screen.findByRole("button", { name: "复制" }));

    expect(writeText).toHaveBeenCalledWith("0123-4567-89AB-CDEF");
    expect(screen.getByRole("button", { name: "已复制" })).toBeInTheDocument();
  });

  it("状态未带设备码时回退调用 get_device_id", async () => {
    backend.state.get_license_status = ok(
      makeStatus({ state: "unactivated", deviceId: "", deviceIdDisplay: "" }),
    );
    backend.state.get_device_id = { ok: true, data: "aabbccddeeff00112233445566778899" };
    render(<ActivationGate onDone={vi.fn()} />);

    expect(
      await screen.findByText("aabbccddeeff00112233445566778899"),
    ).toBeInTheDocument();
    expect(commandsCalled()).toContain("get_device_id");
  });
});

describe("ActivationGate —— 重装恢复（restore_license）", () => {
  it("unactivated 时自动调 restore_license，命中授权直接放行", async () => {
    backend.state.get_license_status = ok(makeStatus({ state: "unactivated" }));
    backend.state.restore_license = ok(
      makeStatus({ state: "active", source: "activation_code" }),
    );
    const onDone = vi.fn();
    render(<ActivationGate onDone={onDone} />);

    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    expect(commandsCalled().filter((c) => c === "restore_license")).toHaveLength(1);
  });

  it("invalid 也会尝试恢复，恢复为 trial 同样放行", async () => {
    backend.state.get_license_status = ok(makeStatus({ state: "invalid" }));
    backend.state.restore_license = ok(makeStatus({ state: "trial", daysLeft: 2 }));
    const onDone = vi.fn();
    render(<ActivationGate onDone={onDone} />);

    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    expect(commandsCalled()).toContain("restore_license");
  });

  it("恢复失败静默：面板照常可见、无错误条、不拦手动激活/试用", async () => {
    backend.state.get_license_status = ok(makeStatus({ state: "unactivated" }));
    backend.state.restore_license = fail("网络错误：连接超时");
    const onDone = vi.fn();
    render(<ActivationGate onDone={onDone} />);

    // 面板立刻可用（restore 在后台跑，不把用户卡在检查态）。
    expect(await screen.findByRole("textbox", { name: "激活码" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "免费试用 3 天" })).toBeInTheDocument();

    await waitFor(() => expect(commandsCalled()).toContain("restore_license"));
    // 失败静默：错误不上屏，也不放行。
    expect(screen.queryByText(/网络错误/)).toBeNull();
    expect(screen.queryByText(/读取激活状态失败/)).toBeNull();
    expect(onDone).not.toHaveBeenCalled();
  });

  it("恢复返回仍不可用的状态（新设备）时采用服务端最新状态展示", async () => {
    backend.state.get_license_status = ok(makeStatus({ state: "unactivated" }));
    backend.state.restore_license = ok(
      makeStatus({ state: "unactivated", message: "该设备没有可恢复的授权" }),
    );
    render(<ActivationGate onDone={vi.fn()} />);

    expect(await screen.findByText("该设备没有可恢复的授权")).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "激活码" })).toBeInTheDocument();
  });

  it("network_required / expired 不自动调用 restore_license", async () => {
    for (const state of ["network_required", "expired"] as const) {
      backend.calls.length = 0;
      for (const key of Object.keys(backend.state)) delete backend.state[key];
      backend.state.get_license_status = ok(makeStatus({ state }));
      const { unmount } = render(<ActivationGate onDone={vi.fn()} />);

      // 面板出现即说明 get_license_status 的后续分支已执行完；restore 若会被
      // 误调，调用记录在同一个同步片段里已经写入。
      expect(await screen.findByRole("textbox", { name: "激活码" })).toBeInTheDocument();
      expect(commandsCalled()).not.toContain("restore_license");
      unmount();
    }
  });

  it("StrictMode 双执行 effect 下恢复也只发起一次（防重复调用）", async () => {
    backend.state.get_license_status = ok(makeStatus({ state: "unactivated" }));
    backend.state.restore_license = ok(makeStatus({ state: "unactivated" }));
    render(
      <StrictMode>
        <ActivationGate onDone={vi.fn()} />
      </StrictMode>,
    );

    await screen.findByRole("textbox", { name: "激活码" });
    await waitFor(() => expect(commandsCalled()).toContain("restore_license"));
    expect(commandsCalled().filter((c) => c === "restore_license")).toHaveLength(1);
  });
});
