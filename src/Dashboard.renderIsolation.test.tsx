import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 设置区块渲染隔离的集成测试。
 *
 * Dashboard 顶层持有表单状态：任意输入框每击键都会让 Dashboard 重渲染。
 * 本文件用一个「渲染计数器」替身替换 BehaviorCard，验证在简历输入框打字时
 * 其它区块不会跟着重渲染；同时验证「切换区块保留状态」的既有设计没被破坏。
 */

const backend = vi.hoisted(() => {
  const calls: Array<{ command: string; args: unknown }> = [];
  const routes = new Map<string, (args: unknown) => unknown>();
  return { calls, routes };
});

const bus = vi.hoisted(() => {
  type Handler = (payload: unknown) => void;
  const handlers = new Map<string, Handler[]>();
  return {
    handlers,
    emit(event: string, payload: unknown) {
      for (const handler of handlers.get(event) ?? []) handler(payload);
    },
  };
});

/** BehaviorCard 的渲染次数探针：memo 生效时，改简历不应让它重渲染。 */
const behaviorRenders = vi.hoisted(() => ({ count: 0 }));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn((command: string, args: unknown) => {
    backend.calls.push({ command, args });
    const handler = backend.routes.get(command);
    return Promise.resolve().then(() => (handler ? handler(args) : null));
  }),
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn((event: string, handler: (incoming: { payload: unknown }) => void) => {
    const wrapped = (payload: unknown) => handler({ payload });
    const list = bus.handlers.get(event) ?? [];
    list.push(wrapped);
    bus.handlers.set(event, list);
    return Promise.resolve(() => {
      bus.handlers.set(
        event,
        (bus.handlers.get(event) ?? []).filter((item) => item !== wrapped),
      );
    });
  }),
}));

/**
 * 有状态的 useSettingsForm 替身：patch 真正回写 form，模拟真实 hook 的
 * 「输入 → 状态更新 → 全页重渲染」链路（其它 hook 保持静态替身）。
 */
vi.mock("./settings/useSettingsForm", async () => {
  const React = await import("react");
  const { EMPTY_SETTINGS } = await import("./settings/types");
  return {
    useSettingsForm: () => {
      const [form, setForm] = React.useState({
        ...EMPTY_SETTINGS,
        baseUrl: "https://api.deepseek.com/v1",
        model: "deepseek-chat",
      });
      const patch = React.useCallback(
        (next: Record<string, unknown>) =>
          setForm((current) => ({ ...current, ...next })),
        [],
      );
      return {
        form,
        apiKey: "",
        setApiKey: React.useCallback(() => {}, []),
        keySaved: true,
        loaded: true,
        status: "",
        setStatus: React.useCallback(() => {}, []),
        busy: false,
        action: "",
        patch,
        save: async () => true,
        testConnection: async () => null,
        loadModels: async () => {},
        models: [],
        loadDevices: async () => ({ inputs: [], outputs: [], error: "" }),
      };
    },
  };
});

vi.mock("./settings/useModelManager", async () => {
  const { INITIAL_MODEL_VIEW } = await import("./settings/modelTypes");
  return {
    useModelManager: () => ({
      view: { ...INITIAL_MODEL_VIEW, phase: "ready", totalBytes: 1024 },
      busy: false,
      notice: "",
      download: async () => {},
      cancel: async () => {},
      remove: async () => {},
      refresh: async () => {},
      verify: async () => {},
    }),
  };
});

vi.mock("./settings/useSessionControl", () => ({
  useSessionControl: () => ({
    state: "idle",
    message: "",
    running: false,
    busy: false,
    busyAction: "",
    error: "",
    notice: "",
    sessionId: null,
    start: () => {},
    stop: () => {},
  }),
}));

vi.mock("./sessions/useSessions", () => ({
  useSessions: () => ({
    sessions: [],
    totalCount: 0,
    query: "",
    setQuery: () => {},
    searching: false,
    searchError: "",
    isSearching: false,
    limited: false,
    loading: false,
    error: "",
    selectedId: "",
    detail: null,
    detailLoading: false,
    detailError: "",
    notice: "",
    refresh: async () => {},
    open: async () => {},
    exportMarkdown: async () => {},
    remove: async () => {},
    removeAll: async () => {},
    rename: async () => {},
    exportAllSessions: async () => {},
    emptyCount: 0,
    cleanEmpty: async () => {},
  }),
}));

// 渲染计数替身：只关心「有没有被重渲染」，不关心内容。
vi.mock("./settings/BehaviorCard", () => ({
  default: () => {
    behaviorRenders.count += 1;
    return <div data-testid="behavior-card-stub" />;
  },
}));

import Dashboard from "./Dashboard";

async function mount() {
  let utils!: ReturnType<typeof render>;
  await act(async () => {
    utils = render(<Dashboard />);
  });
  return utils;
}

function railItem(name: string): HTMLElement {
  return screen.getByRole("button", { name: new RegExp(name) });
}

beforeEach(() => {
  backend.calls.length = 0;
  backend.routes.clear();
  bus.handlers.clear();
  behaviorRenders.count = 0;
});

describe("Dashboard —— 设置区块渲染隔离", () => {
  it("在简历输入框打字不会重渲染其它区块（BehaviorCard 探针）", async () => {
    await mount();
    const afterMount = behaviorRenders.count;
    expect(afterMount).toBe(1);

    // ProfileCard 常挂载（hidden 收起），可直接找到简历输入框。
    fireEvent.change(screen.getByLabelText("简历"), {
      target: { value: "五年测试开发经验" },
    });

    // Dashboard 自己重渲染了（输入值已回写表单），但 BehaviorCard 的
    // 比较字段（答案风格/主题/滑块/代理）都没变，memo 必须拦住。
    expect(
      (screen.getByLabelText("简历") as HTMLTextAreaElement).value,
    ).toBe("五年测试开发经验");
    expect(behaviorRenders.count).toBe(afterMount);
  });

  it("切换区块保留输入状态（不卸载、不重置）", async () => {
    const user = userEvent.setup();
    await mount();

    fireEvent.change(screen.getByLabelText("简历"), {
      target: { value: "未保存的简历草稿" },
    });

    // 切到「回答行为」再切回来：ProfileCard 一直挂载，草稿仍在。
    await user.click(railItem("回答行为"));
    await user.click(railItem("简历与项目资料"));

    const resume = screen.getByLabelText("简历") as HTMLTextAreaElement;
    expect(resume.value).toBe("未保存的简历草稿");
  });
});
