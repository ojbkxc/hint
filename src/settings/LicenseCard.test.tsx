import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

/** 与 ActivationGate.test 同一套 mock 策略：mock safeInvoke，形状对齐真实实现。 */
const backend = vi.hoisted(() => {
  const calls: Array<{ command: string; args?: Record<string, unknown> }> = [];
  const state: Record<string, unknown> = {};
  return { calls, state };
});

vi.mock("../lib/tauri", () => ({
  safeInvoke: vi.fn((command: string, args?: Record<string, unknown>) => {
    backend.calls.push({ command, args });
    const value = backend.state[command];
    if (typeof value === "function") return (value as () => unknown)();
    return Promise.resolve(value ?? { ok: true, data: null });
  }),
}));

import { COPY_FEEDBACK_MS, type LicenseStatus } from "../ActivationGate";
import LicenseCard from "./LicenseCard";

function makeStatus(overrides: Partial<LicenseStatus> = {}): LicenseStatus {
  return {
    state: "active",
    source: "activation_code",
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

beforeEach(() => {
  backend.calls.length = 0;
  for (const key of Object.keys(backend.state)) delete backend.state[key];
});

function commandsCalled() {
  return backend.calls.map((call) => call.command);
}

describe("LicenseCard —— 状态渲染", () => {
  it.each([
    ["trial", "试用中"],
    ["active", "已激活"],
    ["network_required", "需联网核验"],
    ["expired", "已到期"],
    ["unactivated", "未激活"],
    ["invalid", "凭证无效"],
  ] as const)("state=%s 显示「%s」", async (state, label) => {
    backend.state.get_license_status = ok(makeStatus({ state }));
    render(<LicenseCard />);

    expect(await screen.findByText(label)).toBeInTheDocument();
    expect(commandsCalled()).toContain("get_license_status");
  });

  it("显示到期时间（按 expireAt 换算）与剩余天数", async () => {
    const expireAt = 1_735_689_600; // 2025-01-01 00:00:00 UTC
    backend.state.get_license_status = ok(makeStatus({ state: "active", expireAt, daysLeft: 30 }));
    render(<LicenseCard />);

    const expected = new Date(expireAt * 1000).toLocaleString();
    expect(await screen.findByText(expected)).toBeInTheDocument();
    expect(screen.getByText("30 天")).toBeInTheDocument();
  });

  it("显示设备码，复制按钮写入剪贴板并给出反馈", async () => {
    const user = userEvent.setup();
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    backend.state.get_license_status = ok(makeStatus());
    render(<LicenseCard />);

    expect(await screen.findByText("0123-4567-89AB-CDEF")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "复制" }));

    expect(writeText).toHaveBeenCalledWith("0123-4567-89AB-CDEF");
    expect(screen.getByRole("button", { name: "已复制" })).toBeInTheDocument();
  });

  it("读取失败时显示错误原因，而不是伪造成「未激活」", async () => {
    backend.state.get_license_status = fail("IPC 连接中断");
    render(<LicenseCard />);

    expect(await screen.findByText(/读取激活状态失败：IPC 连接中断/)).toBeInTheDocument();
    expect(screen.getByText("读取失败")).toBeInTheDocument();
    expect(screen.queryByText("未激活")).toBeNull();
  });
});

describe("LicenseCard —— 刷新与续期", () => {
  it("「刷新状态」重新拉取并更新展示", async () => {
    const user = userEvent.setup();
    let attempt = 0;
    backend.state.get_license_status = () => {
      attempt += 1;
      return Promise.resolve(
        attempt === 1
          ? ok(makeStatus({ state: "active" }))
          : ok(makeStatus({ state: "expired", message: "授权已到期" })),
      );
    };
    render(<LicenseCard />);

    expect(await screen.findByText("已激活")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "刷新状态" }));

    await waitFor(() => expect(screen.getByText("已到期")).toBeInTheDocument());
    expect(screen.getByText("授权已到期")).toBeInTheDocument();
    expect(commandsCalled().filter((c) => c === "get_license_status")).toHaveLength(2);
  });

  it("输入新激活码续期：自动转大写、调用 activate_license、成功后更新状态", async () => {
    const user = userEvent.setup();
    backend.state.get_license_status = ok(makeStatus({ state: "expired" }));
    backend.state.activate_license = ok(
      makeStatus({ state: "active", source: "activation_code", expireAt: 1_767_225_600, daysLeft: 365 }),
    );
    render(<LicenseCard />);

    expect(await screen.findByText("已到期")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "输入新激活码" }));

    const input = screen.getByRole("textbox", { name: "新激活码" });
    await user.type(input, "renew-1234-abcd");
    expect((input as HTMLInputElement).value).toBe("RENEW-1234-ABCD");
    await user.click(screen.getByRole("button", { name: "激活" }));

    await waitFor(() => expect(screen.getByText("已激活")).toBeInTheDocument());
    const activateCall = backend.calls.find((call) => call.command === "activate_license");
    expect(activateCall?.args).toEqual({ code: "RENEW-1234-ABCD" });
    expect(screen.getByText("激活成功，授权已更新。")).toBeInTheDocument();
    // 激活成功后收起续期输入。
    expect(screen.queryByRole("textbox", { name: "新激活码" })).toBeNull();
  });

  it("激活失败显示命令返回的中文错误", async () => {
    const user = userEvent.setup();
    backend.state.get_license_status = ok(makeStatus({ state: "expired" }));
    backend.state.activate_license = fail("激活码已被其他设备使用");
    render(<LicenseCard />);

    await user.click(await screen.findByRole("button", { name: "输入新激活码" }));
    await user.type(screen.getByRole("textbox", { name: "新激活码" }), "BADCODE");
    await user.click(screen.getByRole("button", { name: "激活" }));

    expect(await screen.findByText("激活码已被其他设备使用")).toBeInTheDocument();
    expect(screen.queryByText("激活成功，授权已更新。")).toBeNull();
  });

  it("未激活时提供「免费试用 3 天」，开通后显示试用中", async () => {
    const user = userEvent.setup();
    backend.state.get_license_status = ok(makeStatus({ state: "unactivated" }));
    backend.state.start_license_trial = ok(
      makeStatus({ state: "trial", source: "trial", daysLeft: 3 }),
    );
    render(<LicenseCard />);

    await user.click(await screen.findByRole("button", { name: "免费试用 3 天" }));

    await waitFor(() => expect(screen.getByText("试用中")).toBeInTheDocument());
    expect(commandsCalled()).toContain("start_license_trial");
    expect(screen.getByText("试用已开通。")).toBeInTheDocument();
  });

  it("需联网核验时提供「联网核验」，通过后状态更新", async () => {
    const user = userEvent.setup();
    backend.state.get_license_status = ok(makeStatus({ state: "network_required" }));
    backend.state.verify_license_now = ok(makeStatus({ state: "active" }));
    render(<LicenseCard />);

    await user.click(await screen.findByRole("button", { name: "联网核验" }));

    await waitFor(() => expect(screen.getByText("已激活")).toBeInTheDocument());
    expect(commandsCalled()).toContain("verify_license_now");
  });

  it("刷新状态清掉上一次操作的成功提示", async () => {
    const user = userEvent.setup();
    let attempt = 0;
    backend.state.get_license_status = () => {
      attempt += 1;
      return Promise.resolve(
        attempt === 1
          ? ok(makeStatus({ state: "unactivated" }))
          : ok(makeStatus({ state: "expired", message: "授权已到期" })),
      );
    };
    backend.state.start_license_trial = ok(
      makeStatus({ state: "trial", source: "trial", daysLeft: 3 }),
    );
    render(<LicenseCard />);

    await user.click(await screen.findByRole("button", { name: "免费试用 3 天" }));
    expect(await screen.findByText("试用已开通。")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "刷新状态" }));
    await waitFor(() => expect(screen.getByText("已到期")).toBeInTheDocument());
    // 旧的成功提示与刷新后的真实状态矛盾，必须随刷新清掉。
    expect(screen.queryByText("试用已开通。")).toBeNull();
  });
});

describe("LicenseCard —— 复制反馈", () => {
  it("「已复制」超时后复位，再次复制仍给出反馈", async () => {
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    backend.state.get_license_status = ok(makeStatus());
    render(<LicenseCard />);

    const copyButton = await screen.findByRole("button", { name: "复制" });
    vi.useFakeTimers();
    try {
      fireEvent.click(copyButton);
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(screen.getByRole("button", { name: "已复制" })).toBeInTheDocument();

      act(() => {
        vi.advanceTimersByTime(COPY_FEEDBACK_MS);
      });
      expect(screen.getByRole("button", { name: "复制" })).toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: "复制" }));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(screen.getByRole("button", { name: "已复制" })).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("LicenseCard —— 输入法（IME）边界", () => {
  it("组合输入中的 Enter 是上屏，不触发激活", async () => {
    const user = userEvent.setup();
    backend.state.get_license_status = ok(makeStatus({ state: "expired" }));
    const activateCmd = vi.fn(() => ok(makeStatus({ state: "active" })));
    backend.state.activate_license = activateCmd;
    render(<LicenseCard />);

    await user.click(await screen.findByRole("button", { name: "输入新激活码" }));
    const input = screen.getByRole("textbox", { name: "新激活码" });
    fireEvent.change(input, { target: { value: "ABCD1234" } });

    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    expect(activateCmd).not.toHaveBeenCalled();

    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(activateCmd).toHaveBeenCalledTimes(1));
  });

  it("组合输入期间保持原样，组合结束统一转大写", async () => {
    const user = userEvent.setup();
    backend.state.get_license_status = ok(makeStatus({ state: "expired" }));
    render(<LicenseCard />);

    await user.click(await screen.findByRole("button", { name: "输入新激活码" }));
    const input = screen.getByRole("textbox", { name: "新激活码" }) as HTMLInputElement;
    fireEvent.compositionStart(input);
    fireEvent.change(input, { target: { value: "abcd" } });
    expect(input.value).toBe("abcd");

    fireEvent.compositionEnd(input, { target: { value: "abcd" } });
    expect(input.value).toBe("ABCD");
  });
});
