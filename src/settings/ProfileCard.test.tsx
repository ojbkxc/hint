import { useState } from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const backend = vi.hoisted(() => {
  const calls: Array<{ command: string; args: unknown }> = [];
  const state: {
    importText: (path: string) => unknown;
    organizeProfile: () => unknown;
    retrievePreview: () => unknown;
  } = {
    importText: () => "",
    organizeProfile: () => null,
    retrievePreview: () => null,
  };
  return { calls, state };
});

const dialog = vi.hoisted(() => {
  const state: { nextSelection: unknown } = { nextSelection: null };
  return { state };
});

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn((command: string, args: unknown) => {
    backend.calls.push({ command, args });
    if (command === "import_document_text") {
      return Promise.resolve().then(() =>
        backend.state.importText((args as { path: string }).path),
      );
    }
    if (command === "organize_profile") {
      return Promise.resolve().then(() => backend.state.organizeProfile());
    }
    if (command === "profile_retrieve_preview") {
      return Promise.resolve().then(() => backend.state.retrievePreview());
    }
    return Promise.resolve(null);
  }),
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: vi.fn(() => Promise.resolve(dialog.state.nextSelection)),
}));

import ProfileCard, { isProfileStale } from "./ProfileCard";
import { EMPTY_SETTINGS, type Settings } from "./types";

const LIMIT = 25000;

function makeForm(overrides: Partial<Settings> = {}): Settings {
  return { ...EMPTY_SETTINGS, resume: "", projects: "", ...overrides };
}

function renderCard(form: Settings = makeForm()) {
  const patch = vi.fn();
  const utils = render(<ProfileCard form={form} patch={patch} />);
  return {
    ...utils,
    patch,
    patchLast: () => patch.mock.calls[patch.mock.calls.length - 1]?.[0],
  };
}

function importCalls() {
  return backend.calls.filter((call) => call.command === "import_document_text");
}

function organizeCalls() {
  return backend.calls.filter((call) => call.command === "organize_profile");
}

beforeEach(() => {
  backend.calls.length = 0;
  backend.state.importText = () => "";
  backend.state.organizeProfile = () => null;
  backend.state.retrievePreview = () => null;
  dialog.state.nextSelection = null;
});

afterEach(() => {
  vi.useRealTimers();
});

describe("ProfileCard —— 两个 textarea 双向绑定", () => {
  it("简历与项目资料分别显示表单值，改动各自 patch 对应字段", () => {
    const { patch } = renderCard(
      makeForm({ resume: "五年后端经验", projects: "订单系统重构" }),
    );

    const resume = screen.getByLabelText("简历") as HTMLTextAreaElement;
    const projects = screen.getByLabelText("项目资料") as HTMLTextAreaElement;
    expect(resume.value).toBe("五年后端经验");
    expect(projects.value).toBe("订单系统重构");

    fireEvent.change(resume, { target: { value: "六年后端经验" } });
    expect(patch).toHaveBeenLastCalledWith({ resume: "六年后端经验" });

    fireEvent.change(projects, { target: { value: "支付网关迁移" } });
    expect(patch).toHaveBeenLastCalledWith({ projects: "支付网关迁移" });
  });

  it("字数提示按当前值与 25000 上限展示", () => {
    renderCard(makeForm({ resume: "abcdef", projects: "12" }));
    expect(screen.getByText("6 / 25000")).toBeInTheDocument();
    expect(screen.getByText("2 / 25000")).toBeInTheDocument();
  });

  it("字数统计不再逐击键播报：aria-live 去抖后才更新", () => {
    // 可见数字即时更新，但读屏播报区要等停手（800ms）才更新一次，
    // 否则打一段字会被「1 / 25000、2 / 25000…」反复打断。
    vi.useFakeTimers();
    const { container, rerender } = render(
      <ProfileCard form={makeForm({ resume: "abc" })} patch={vi.fn()} />,
    );
    const live = container.querySelector(
      ".visually-hidden[aria-live='polite']",
    ) as HTMLElement;
    expect(live).not.toBeNull();
    expect(live.textContent).toContain("3 字");

    rerender(<ProfileCard form={makeForm({ resume: "abcd" })} patch={vi.fn()} />);
    // 可见计数已变，播报区还是旧值
    expect(screen.getByText("4 / 25000")).toBeInTheDocument();
    expect(live.textContent).toContain("3 字");

    act(() => {
      vi.advanceTimersByTime(800);
    });
    expect(live.textContent).toContain("4 字");
    // 可见计数本身不再挂 aria-live
    expect(screen.getByText("4 / 25000")).not.toHaveAttribute("aria-live");
  });
});

describe("ProfileCard —— 字数超限提示", () => {
  it("未超限时字数串不带 is-over", () => {
    const { container } = renderCard(makeForm({ resume: "a".repeat(LIMIT) }));
    expect(screen.getByText(`${LIMIT} / ${LIMIT}`)).not.toHaveClass("is-over");
    expect(container.querySelectorAll(".char-count.is-over")).toHaveLength(0);
  });

  it("超过 20000 字时两个计数字段各自变红（is-over）", () => {
    const { container } = renderCard(
      makeForm({ resume: "a".repeat(LIMIT + 1), projects: "b".repeat(LIMIT + 5) }),
    );
    expect(screen.getByText(`${LIMIT + 1} / ${LIMIT}`)).toHaveClass("is-over");
    expect(screen.getByText(`${LIMIT + 5} / ${LIMIT}`)).toHaveClass("is-over");
    expect(container.querySelectorAll(".char-count.is-over")).toHaveLength(2);
  });

  it("只有一侧超限时另一侧不受影响", () => {
    renderCard(makeForm({ resume: "a".repeat(LIMIT + 1), projects: "短" }));
    expect(screen.getByText(`${LIMIT + 1} / ${LIMIT}`)).toHaveClass("is-over");
    expect(screen.getByText(`1 / ${LIMIT}`)).not.toHaveClass("is-over");
  });
});

describe("ProfileCard —— 从文件导入", () => {
  it("选文件后调 import_document_text 并把文本 patch 进简历", async () => {
    const user = userEvent.setup();
    dialog.state.nextSelection = "D:\\docs\\我的简历.docx";
    backend.state.importText = () => "  导入的简历正文  ";
    const { patchLast } = renderCard();

    await user.click(screen.getAllByRole("button", { name: "从文件导入" })[0]);

    await waitFor(() => {
      expect(importCalls()).toHaveLength(1);
    });
    expect(importCalls()[0].args).toEqual({ path: "D:\\docs\\我的简历.docx" });
    await waitFor(() => {
      expect(patchLast()).toEqual({ resume: "导入的简历正文" });
    });
    expect(
      screen.getByText("已导入 我的简历.docx（7 字）"),
    ).toBeInTheDocument();
  });

  it("第二个导入按钮写入 projects 字段", async () => {
    const user = userEvent.setup();
    dialog.state.nextSelection = "D:\\docs\\项目.md";
    backend.state.importText = () => "项目正文";
    const { patchLast } = renderCard();

    await user.click(screen.getAllByRole("button", { name: "从文件导入" })[1]);

    await waitFor(() => {
      expect(patchLast()).toEqual({ projects: "项目正文" });
    });
    expect(screen.getByText("已导入 项目.md（4 字）")).toBeInTheDocument();
  });

  it("用户取消选择时不发后��命令、不改内容", async () => {
    const user = userEvent.setup();
    dialog.state.nextSelection = null;
    const { patch } = renderCard();

    await user.click(screen.getAllByRole("button", { name: "从文件导入" })[0]);

    await waitFor(() => {
      expect(screen.getAllByRole("button", { name: "从文件导入" })).toHaveLength(2);
    });
    expect(importCalls()).toHaveLength(0);
    expect(patch).not.toHaveBeenCalled();
  });

  it("导入超过 20000 字时截断并附提示，状态里写明原文字数", async () => {
    const user = userEvent.setup();
    dialog.state.nextSelection = "D:\\docs\\长简历.txt";
    backend.state.importText = () => "字".repeat(LIMIT + 500);
    const { patchLast } = renderCard();

    await user.click(screen.getAllByRole("button", { name: "从文件导入" })[0]);

    await waitFor(() => {
      expect(patchLast()).toBeDefined();
    });
    const patched = patchLast() as { resume: string };
    expect(patched.resume.startsWith("字".repeat(LIMIT))).toBe(true);
    expect(patched.resume).toContain(`（导入内容超过 ${LIMIT} 字，已截断）`);
    expect(patched.resume.length).toBe(LIMIT + `\n（导入内容超过 ${LIMIT} 字，已截断）`.length);
    expect(
      screen.getByText(`已导入 长简历.txt：原文 ${LIMIT + 500} 字，已截取前 ${LIMIT} 字`),
    ).toBeInTheDocument();
  });

  it("恰好 20000 字不触发截断", async () => {
    const user = userEvent.setup();
    dialog.state.nextSelection = "C:\\a.txt";
    backend.state.importText = () => "字".repeat(LIMIT);
    const { patchLast } = renderCard();

    await user.click(screen.getAllByRole("button", { name: "从文件导入" })[0]);

    await waitFor(() => {
      expect(patchLast()).toEqual({ resume: "字".repeat(LIMIT) });
    });
    expect(screen.getByText(`已导入 a.txt（${LIMIT} 字）`)).toBeInTheDocument();
  });

  it("后端解析失败：状态带「导入失败：」前缀，不改内容", async () => {
    const user = userEvent.setup();
    dialog.state.nextSelection = "D:\\docs\\坏文件.pdf";
    backend.state.importText = () => Promise.reject("PDF 解析失败");
    const { patch } = renderCard();

    await user.click(screen.getAllByRole("button", { name: "从文件导入" })[0]);

    await waitFor(() => {
      expect(screen.getByText("导入失败：PDF 解析失败")).toBeInTheDocument();
    });
    expect(patch).not.toHaveBeenCalled();
  });

  it("对话框本身抛错时也落到同一状态行", async () => {
    const user = userEvent.setup();
    const { open } = await import("@tauri-apps/plugin-dialog");
    const mocked = vi.mocked(open);
    mocked.mockImplementationOnce(() => Promise.reject(new Error("没有权限打开对话框")));
    const { patch } = renderCard();

    await user.click(screen.getAllByRole("button", { name: "从文件导入" })[0]);

    await waitFor(() => {
      expect(screen.getByText("导入失败：没有权限打开对话框")).toBeInTheDocument();
    });
    expect(patch).not.toHaveBeenCalled();
  });

  it("非 Tauri 环境：点导入直接提示无法打开对话框，不发命令", async () => {
    const user = userEvent.setup();
    const descriptor = Object.getOwnPropertyDescriptor(window, "__TAURI_INTERNALS__");
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    try {
      renderCard();
      await user.click(screen.getAllByRole("button", { name: "从文件导入" })[0]);
      expect(
        screen.getByText("纯浏览器预览无法打开文件对话框；安装版可直接导入。"),
      ).toBeInTheDocument();
      expect(importCalls()).toHaveLength(0);
    } finally {
      if (descriptor) Object.defineProperty(window, "__TAURI_INTERNALS__", descriptor);
    }
  });

  it("导入期间按钮禁用并显示「导入中…」", async () => {
    const user = userEvent.setup();
    let release!: (value: unknown) => void;
    dialog.state.nextSelection = "D:\\docs\\a.txt";
    backend.state.importText = () =>
      new Promise((resolve) => {
        release = resolve;
      });
    renderCard();

    await user.click(screen.getAllByRole("button", { name: "从文件导入" })[0]);
    // 正在导入的那一侧显示「导入中…」，另一侧保持原文案但同样禁用
    const busyButton = screen.getByRole("button", { name: "导入中…" });
    expect(busyButton).toBeDisabled();
    const idleButton = screen.getByRole("button", { name: "从文件导入" });
    expect(idleButton).toBeDisabled();

    release("文本");
    await waitFor(() => {
      expect(screen.getAllByRole("button", { name: "从文件导入" })).toHaveLength(2);
    });
  });
});

describe("ProfileCard —— 档案事实的编辑与删除", () => {
  const profile: Settings["profile"] = {
    organizedAt: 1,
    sources: ["简历.md"],
    facts: [
      { kind: "basics", text: "张三 5年测试开发", tags: ["张三"] },
      { kind: "project", text: "[P1] 自动化平台 回归3天到4小时", tags: ["自动化"] },
      { kind: "qa", text: "离职原因 想做工程化", tags: ["离职"] },
    ],
  };

  it("逐条列出全部事实（不再只显示前 8 条）", () => {
    const { container } = renderCard(makeForm({ profile }));
    const items = container.querySelectorAll(".profile-fact-list li");
    expect(items).toHaveLength(3);
    expect(screen.getByText(/张三 5年测试开发/)).toBeInTheDocument();
  });

  it("点 × 删掉一条，profile 里少一条", async () => {
    const { patchLast } = renderCard(makeForm({ profile }));
    const removes = screen.getAllByLabelText(/删除第 \d+ 条事实/);
    await userEvent.click(removes[1]);

    const next = patchLast() as { profile: Settings["profile"] };
    expect(next.profile?.facts).toHaveLength(2);
    expect(next.profile?.facts.map((f) => f.kind)).toEqual(["basics", "qa"]);
  });

  it("删光后档案置空，退回整段发送", async () => {
    const single = { ...profile, facts: [profile.facts[0]] };
    const { patchLast } = renderCard(makeForm({ profile: single }));
    await userEvent.click(screen.getByLabelText("删除第 1 条事实"));

    const next = patchLast() as { profile: Settings["profile"] };
    expect(next.profile).toBeNull();
  });

  it("点正文进入编辑，保存后 text 更新且 tags 保留", async () => {
    const { patchLast } = renderCard(makeForm({ profile }));
    await userEvent.click(screen.getByText(/回归3天到4小时/));

    const box = screen.getByLabelText("编辑第 2 条事实");
    fireEvent.change(box, { target: { value: "[P1] 自动化平台 回归3天到2小时" } });
    await userEvent.click(screen.getByText("保存"));

    const next = patchLast() as { profile: Settings["profile"] };
    expect(next.profile?.facts[1].text).toBe("[P1] 自动化平台 回归3天到2小时");
    // 只改正文，标签不该被顺手清掉。
    expect(next.profile?.facts[1].tags).toEqual(["自动化"]);
  });

  it("取消编辑不改动任何数据", async () => {
    const { patch } = renderCard(makeForm({ profile }));
    await userEvent.click(screen.getByText(/回归3天到4小时/));
    fireEvent.change(screen.getByLabelText("编辑第 2 条事实"), {
      target: { value: "改了但不保存" },
    });
    await userEvent.click(screen.getByText("取消"));

    expect(patch).not.toHaveBeenCalled();
  });

  it("正文清空时保存按钮不可用（空事实没有意义）", async () => {
    renderCard(makeForm({ profile }));
    await userEvent.click(screen.getByText(/回归3天到4小时/));
    fireEvent.change(screen.getByLabelText("编辑第 2 条事实"), {
      target: { value: "   " },
    });
    expect(screen.getByText("保存")).toBeDisabled();
  });
});

describe("ProfileCard —— 编辑态按对象定位（下标重排不串位）", () => {
  const profile: Settings["profile"] = {
    organizedAt: 1,
    sources: ["简历.md"],
    facts: [
      { kind: "basics", text: "A 第一条", tags: [] },
      { kind: "project", text: "B 第二条 自动化", tags: ["自动化"] },
      { kind: "qa", text: "C 第三条", tags: [] },
    ],
  };

  /** 让 patch 真正回写 props（模拟 Dashboard 的表单状态），重排才会发生。 */
  function StatefulCard({
    initial,
    onForm,
  }: {
    initial: Settings;
    onForm: (form: Settings) => void;
  }) {
    const [form, setForm] = useState(initial);
    onForm(form);
    return (
      <ProfileCard
        form={form}
        patch={(next) => setForm((current) => ({ ...current, ...next }))}
      />
    );
  }

  it("编辑 B 时删除它前面的 A：编辑器跟着 B 走，保存不串到 C", async () => {
    // 旧实现用下标定位编辑态：删掉前面的条目后下标 2 指向了 C，
    // 保存会把 B 的草稿写进 C 的档案。
    let latest = makeForm({ profile });
    render(
      <StatefulCard
        initial={latest}
        onForm={(form) => {
          latest = form;
        }}
      />,
    );

    await userEvent.click(screen.getByText(/B 第二条 自动化/));
    expect(screen.getByLabelText("编辑第 2 条事实")).toHaveValue("B 第二条 自动化");

    await userEvent.click(screen.getByLabelText("删除第 1 条事实"));

    // B 前移成第 1 条：编辑器必须还在 B 上，草稿不丢。
    const editor = screen.getByLabelText("编辑第 1 条事实");
    expect(editor).toHaveValue("B 第二条 自动化");

    fireEvent.change(editor, { target: { value: "B 第二条 改过" } });
    await userEvent.click(screen.getByText("保存"));

    expect(latest.profile?.facts.map((f) => f.text)).toEqual([
      "B 第二条 改过",
      "C 第三条",
    ]);
  });
});

describe("ProfileCard —— 检索标签编辑", () => {
  const profile: Settings["profile"] = {
    organizedAt: 1,
    sources: ["简历.md"],
    facts: [
      { kind: "basics", text: "李四 3年测试", tags: [] },
      { kind: "project", text: "[X1] 内部系统 负责中间件选型", tags: ["kafka"] },
    ],
  };

  it("非编辑态显示标签（可核对自己加了什么）", () => {
    renderCard(makeForm({ profile }));
    expect(screen.getByText(/kafka/)).toBeInTheDocument();
  });

  it("进入编辑时标签输入框带原值", async () => {
    renderCard(makeForm({ profile }));
    await userEvent.click(screen.getByText(/负责中间件选型/));
    const input = screen.getByLabelText("编辑第 2 条事实的标签") as HTMLInputElement;
    expect(input.value).toBe("kafka");
  });

  it("改标签后保存，tags 更新", async () => {
    const { patchLast } = renderCard(makeForm({ profile }));
    await userEvent.click(screen.getByText(/负责中间件选型/));
    const input = screen.getByLabelText("编辑第 2 条事实的标签");
    fireEvent.change(input, { target: { value: "kafka, 消息队列" } });
    await userEvent.click(screen.getByText("保存"));

    const next = patchLast() as { profile: Settings["profile"] };
    expect(next.profile?.facts[1].tags).toEqual(["kafka", "消息队列"]);
  });

  it("中文逗号/顿号/空格都当分隔符", async () => {
    const { patchLast } = renderCard(makeForm({ profile }));
    await userEvent.click(screen.getByText(/负责中间件选型/));
    fireEvent.change(screen.getByLabelText("编辑第 2 条事实的标签"), {
      target: { value: "中间件、选型，压测 kafka" },
    });
    await userEvent.click(screen.getByText("保存"));

    const next = patchLast() as { profile: Settings["profile"] };
    expect(next.profile?.facts[1].tags).toEqual(["中间件", "选型", "压测", "kafka"]);
  });

  it("清空标签得到空数组（不是保留旧值）", async () => {
    const { patchLast } = renderCard(makeForm({ profile }));
    await userEvent.click(screen.getByText(/负责中间件选型/));
    fireEvent.change(screen.getByLabelText("编辑第 2 条事实的标签"), {
      target: { value: "   " },
    });
    await userEvent.click(screen.getByText("保存"));

    const next = patchLast() as { profile: Settings["profile"] };
    expect(next.profile?.facts[1].tags).toEqual([]);
  });

  it("只改标签不动正文", async () => {
    const { patchLast } = renderCard(makeForm({ profile }));
    await userEvent.click(screen.getByText(/负责中间件选型/));
    fireEvent.change(screen.getByLabelText("编辑第 2 条事实的标签"), {
      target: { value: "kafka, mq" },
    });
    await userEvent.click(screen.getByText("保存"));

    const next = patchLast() as { profile: Settings["profile"] };
    expect(next.profile?.facts[1].text).toBe("[X1] 内部系统 负责中间件选型");
    expect(next.profile?.facts[1].tags).toEqual(["kafka", "mq"]);
  });
});


describe("ProfileCard —— 档案过期提示", () => {
  const staleProfile: Settings["profile"] = {
    organizedAt: 1_000,
    sources: ["简历.md"],
    facts: [{ kind: "basics", text: "李四 3年测试", tags: [] }],
  };

  it("资料在整理之后改过时，显示「档案是旧内容」的提示", () => {
    renderCard(
      makeForm({
        profile: staleProfile,
        materialsChangedAt: 2_000,
      }),
    );
    expect(
      screen.getByText(/简历 \/ 项目资料在整理之后改过/),
    ).toBeInTheDocument();
  });

  it("资料没改过（整理时间晚于资料修改）时不提示", () => {
    renderCard(
      makeForm({
        profile: staleProfile,
        materialsChangedAt: 500,
      }),
    );
    expect(
      screen.queryByText(/简历 \/ 项目资料在整理之后改过/),
    ).not.toBeInTheDocument();
  });

  it("旧配置没有 materialsChangedAt（0）时不误报", () => {
    renderCard(
      makeForm({
        profile: staleProfile,
        materialsChangedAt: 0,
      }),
    );
    expect(
      screen.queryByText(/简历 \/ 项目资料在整理之后改过/),
    ).not.toBeInTheDocument();
  });
});

describe("isProfileStale 判据", () => {
  it("整理时间早于资料修改 → 过期", () => {
    expect(isProfileStale(1_000, 2_000)).toBe(true);
  });

  it("整理时间晚于资料修改 → 新鲜", () => {
    expect(isProfileStale(2_000, 1_000)).toBe(false);
  });

  it("同一毫秒 → 新鲜（刚整理完不该提示）", () => {
    expect(isProfileStale(1_000, 1_000)).toBe(false);
  });

  it("没整理过（0）→ 不算过期", () => {
    expect(isProfileStale(0, 9_999)).toBe(false);
  });

  it("资料修改时间未知（0 / 负数）→ 不算过期，不误报", () => {
    expect(isProfileStale(1_000, 0)).toBe(false);
    expect(isProfileStale(1_000, -5)).toBe(false);
  });
});

describe("ProfileCard —— 「个人档案」改名与文案", () => {
  it("区块标题改为「个人档案（整理，可选）」，旧标题不再出现", () => {
    renderCard();
    expect(screen.getByText("个人档案（整理，可选）")).toBeInTheDocument();
    expect(screen.queryByText("面试档案（整理，可选）")).not.toBeInTheDocument();
  });

  it("说明讲清「事实清单（不是题库）」与两条发送路径", () => {
    renderCard();
    expect(
      screen.getByText(/把简历 \/ 项目资料整理成关于你的事实清单（不是题库）/),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/不整理则按上面「简历 \/ 项目资料」整段发送/),
    ).toBeInTheDocument();
  });

  it("项目资料字段说明补充「简历里已包含项目经历时，这里可以留空」", () => {
    renderCard();
    expect(
      screen.getByText(/简历里已包含项目经历时，这里可以留空/),
    ).toBeInTheDocument();
  });

  it("有档案时在事实列表上方提示「已使用档案作答」", () => {
    renderCard(
      makeForm({
        profile: {
          organizedAt: 1,
          sources: ["简历.md"],
          facts: [{ kind: "basics", text: "李四 3年测试", tags: [] }],
        },
      }),
    );
    expect(
      screen.getByText(
        "已使用档案作答：上面的简历 / 项目资料不再整段发送，仅作为重新整理的材料。",
      ),
    ).toBeInTheDocument();
  });

  it("没有档案时不显示「已使用档案作答」提示", () => {
    renderCard(makeForm({ profile: null }));
    expect(screen.queryByText(/已使用档案作答/)).not.toBeInTheDocument();
  });
});

describe("ProfileCard —— 用当前资料整理", () => {
  const organized: Settings["profile"] = {
    organizedAt: 1,
    sources: ["简历", "项目资料"],
    facts: [
      { kind: "basics", text: "张三 5年测试开发", tags: ["张三"] },
      { kind: "project", text: "[P1] 自动化平台", tags: ["自动化"] },
    ],
  };

  it("「用当前资料整理」与原「选择文档并整理」两个入口并存", () => {
    renderCard(makeForm({ resume: "五年后端" }));
    expect(
      screen.getByRole("button", { name: "用当前资料整理" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "选择文档并整理" }),
    ).toBeInTheDocument();
  });

  it("两个文本框都空时「用当前资料整理」禁用；选文件入口不依赖表单内容", () => {
    renderCard(makeForm());
    expect(screen.getByRole("button", { name: "用当前资料整理" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "选择文档并整理" })).toBeEnabled();
  });

  it("纯空白也算空：trim 后无内容即禁用", () => {
    renderCard(makeForm({ resume: "   ", projects: " \n\t " }));
    expect(screen.getByRole("button", { name: "用当前资料整理" })).toBeDisabled();
  });

  it("只填一侧（trim 后有内容）即可启用", () => {
    renderCard(makeForm({ projects: "订单系统" }));
    expect(screen.getByRole("button", { name: "用当前资料整理" })).toBeEnabled();
  });

  it("点击后 organize_profile 收到 documents=[] 与两侧 inlineDocuments，且不开文件对话框", async () => {
    const user = userEvent.setup();
    backend.state.organizeProfile = () => organized;
    const { patchLast } = renderCard(
      makeForm({ resume: "五年后端经验", projects: "订单系统重构" }),
    );
    // 走内联文本路径：不该弹文件选择对话框。open 的 mock 历史跨用例累积，
    // 先清掉再用「本用例内零调用」断言。
    const { open } = await import("@tauri-apps/plugin-dialog");
    const mockedOpen = vi.mocked(open);
    mockedOpen.mockClear();

    await user.click(screen.getByRole("button", { name: "用当前资料整理" }));

    await waitFor(() => {
      expect(organizeCalls()).toHaveLength(1);
    });
    expect(organizeCalls()[0].args).toEqual({
      documents: [],
      inlineDocuments: [
        { name: "简历", text: "五年后端经验" },
        { name: "项目资料", text: "订单系统重构" },
      ],
    });
    expect(mockedOpen).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(patchLast()).toEqual({ profile: organized });
    });
    expect(
      screen.getByText(/已整理出 2 条事实。记得点底部「保存全部配置」写入磁盘。/),
    ).toBeInTheDocument();
  });

  it("只填一侧时 inlineDocuments 只带非空那一项（空白一侧被过滤）", async () => {
    const user = userEvent.setup();
    backend.state.organizeProfile = () => organized;
    renderCard(makeForm({ resume: "五年后端经验", projects: "   " }));

    await user.click(screen.getByRole("button", { name: "用当前资料整理" }));

    await waitFor(() => {
      expect(organizeCalls()).toHaveLength(1);
    });
    expect(organizeCalls()[0].args).toEqual({
      documents: [],
      inlineDocuments: [{ name: "简历", text: "五年后端经验" }],
    });
  });

  it("模型没返回可解析事实时提示失败，不 patch", async () => {
    const user = userEvent.setup();
    backend.state.organizeProfile = () => null;
    const { patch } = renderCard(makeForm({ resume: "五年" }));

    await user.click(screen.getByRole("button", { name: "用当前资料整理" }));

    await waitFor(() => {
      expect(
        screen.getByText("整理失败：模型没有返回可解析的事实。"),
      ).toBeInTheDocument();
    });
    expect(patch).not.toHaveBeenCalled();
  });

  it("organize_profile 被拒绝（如 Key 未保存）时提示带「整理失败：」前缀", async () => {
    const user = userEvent.setup();
    backend.state.organizeProfile = () => Promise.reject("请先保存配置");
    const { patch } = renderCard(makeForm({ resume: "五年" }));

    await user.click(screen.getByRole("button", { name: "用当前资料整理" }));

    await waitFor(() => {
      expect(screen.getByText("整理失败：请先保存配置")).toBeInTheDocument();
    });
    expect(patch).not.toHaveBeenCalled();
  });

  it("整理期间两个入口都禁用、只有正在跑的显示「整理中…」，结束后恢复", async () => {
    const user = userEvent.setup();
    let release!: (value: unknown) => void;
    backend.state.organizeProfile = () =>
      new Promise((resolve) => {
        release = resolve;
      });
    renderCard(makeForm({ resume: "五年" }));

    await user.click(screen.getByRole("button", { name: "用当前资料整理" }));
    // 正在跑的是「用当前资料整理」：它变成「整理中…」并禁用。
    expect(screen.getByRole("button", { name: "整理中…" })).toBeDisabled();
    // 另一个入口「选择文档并整理」保持原文案、同样禁用（防并行整理）。
    expect(
      screen.getByRole("button", { name: "选择文档并整理" }),
    ).toBeDisabled();

    release(organized);
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "用当前资料整理" }),
      ).toBeEnabled();
    });
  });
});

describe("ProfileCard —— 导入覆盖确认与空内容边界", () => {
  it("目标框已有内容时先确认；取消则不再解析文件、原内容保持不变", async () => {
    const user = userEvent.setup();
    dialog.state.nextSelection = "D:\\docs\\新简历.txt";
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(false);
    const { patch } = renderCard(makeForm({ resume: "手工维护的旧简历" }));

    await user.click(screen.getAllByRole("button", { name: "从文件导入" })[0]);

    expect(confirmSpy).toHaveBeenCalledWith(
      expect.stringContaining("覆盖当前「简历」"),
    );
    expect(importCalls()).toHaveLength(0);
    expect(patch).not.toHaveBeenCalled();
    expect(screen.getByText("已取消导入，原内容保持不变。")).toBeInTheDocument();
    confirmSpy.mockRestore();
  });

  it("确认后继续导入并覆盖", async () => {
    const user = userEvent.setup();
    dialog.state.nextSelection = "D:\\docs\\新简历.txt";
    backend.state.importText = () => "新简历正文";
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
    const { patchLast } = renderCard(makeForm({ resume: "旧简历" }));

    await user.click(screen.getAllByRole("button", { name: "从文件导入" })[0]);

    await waitFor(() => {
      expect(patchLast()).toEqual({ resume: "新简历正文" });
    });
    expect(importCalls()).toHaveLength(1);
    confirmSpy.mockRestore();
  });

  it("目标框为空时不弹确认", async () => {
    const user = userEvent.setup();
    dialog.state.nextSelection = "D:\\docs\\a.txt";
    backend.state.importText = () => "正文";
    const confirmSpy = vi.spyOn(window, "confirm");
    renderCard(makeForm());

    await user.click(screen.getAllByRole("button", { name: "从文件导入" })[0]);

    await waitFor(() => {
      expect(screen.getByText("已导入 a.txt（2 字）")).toBeInTheDocument();
    });
    expect(confirmSpy).not.toHaveBeenCalled();
    confirmSpy.mockRestore();
  });

  it("后端返回空文本（解码后无文字）时不覆盖原文，按导入失败处理", async () => {
    const user = userEvent.setup();
    dialog.state.nextSelection = "D:\\docs\\空.txt";
    backend.state.importText = () => "  \n\t ";
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
    const { patch } = renderCard(makeForm({ resume: "原有内容" }));

    await user.click(screen.getAllByRole("button", { name: "从文件导入" })[0]);

    await waitFor(() => {
      expect(
        screen.getByText(
          "导入失败：文件里没有可导入的文字（空文件或无法提取文本）。",
        ),
      ).toBeInTheDocument();
    });
    expect(patch).not.toHaveBeenCalled();
    confirmSpy.mockRestore();
  });

  it("导入状态不挂在「项目资料」分组里（导入简历时也不会显示到别的字段下）", async () => {
    const user = userEvent.setup();
    dialog.state.nextSelection = "D:\\docs\\a.txt";
    backend.state.importText = () => "正文";
    renderCard();

    await user.click(screen.getAllByRole("button", { name: "从文件导入" })[0]);

    const status = await screen.findByText("已导入 a.txt（2 字）");
    expect(status.closest(".field-group")).toBeNull();
  });
});

describe("ProfileCard —— 整理覆盖确认与在途编辑保护", () => {
  const profile: Settings["profile"] = {
    organizedAt: 1,
    sources: ["简历.md"],
    facts: [
      { kind: "basics", text: "张三 5年测试开发", tags: ["张三"] },
      { kind: "project", text: "[P1] 自动化平台", tags: ["自动化"] },
    ],
  };
  const organized: Settings["profile"] = {
    organizedAt: 2,
    sources: ["简历", "项目资料"],
    facts: [
      { kind: "basics", text: "新的基础事实", tags: [] },
      { kind: "project", text: "新的项目事实", tags: [] },
      { kind: "skill", text: "新的技能事实", tags: [] },
    ],
  };

  /** 让 patch 真正回写 props（模拟 Dashboard 的表单状态）。 */
  function StatefulCard({
    initial,
    onForm,
  }: {
    initial: Settings;
    onForm: (form: Settings) => void;
  }) {
    const [form, setForm] = useState(initial);
    onForm(form);
    return (
      <ProfileCard
        form={form}
        patch={(next) => setForm((current) => ({ ...current, ...next }))}
      />
    );
  }

  it("已有档案时重新整理先确认；取消则不调用模型、档案不变", async () => {
    const user = userEvent.setup();
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(false);
    const { patch } = renderCard(makeForm({ resume: "五年", profile }));

    await user.click(screen.getByRole("button", { name: "用当前资料整理" }));

    expect(confirmSpy).toHaveBeenCalledWith(
      expect.stringContaining("覆盖当前档案（2 条事实"),
    );
    expect(organizeCalls()).toHaveLength(0);
    expect(patch).not.toHaveBeenCalled();
    expect(screen.getByText("已取消整理，当前档案保持不变。")).toBeInTheDocument();
    confirmSpy.mockRestore();
  });

  it("选择文档并整理同样先确认；取消则连文件对话框都不打开", async () => {
    const user = userEvent.setup();
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(false);
    const { open } = await import("@tauri-apps/plugin-dialog");
    const mockedOpen = vi.mocked(open);
    mockedOpen.mockClear();
    renderCard(makeForm({ profile }));

    await user.click(screen.getByRole("button", { name: "选择文档并整理" }));

    expect(confirmSpy).toHaveBeenCalled();
    expect(mockedOpen).not.toHaveBeenCalled();
    expect(organizeCalls()).toHaveLength(0);
    expect(screen.getByText("已取消整理，当前档案保持不变。")).toBeInTheDocument();
    confirmSpy.mockRestore();
  });

  it("整理期间用户删除事实：结果丢弃，不覆盖编辑", async () => {
    const user = userEvent.setup();
    let release!: (value: unknown) => void;
    backend.state.organizeProfile = () =>
      new Promise((resolve) => {
        release = resolve;
      });
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
    let latest = makeForm({ resume: "五年", profile });
    render(
      <StatefulCard
        initial={latest}
        onForm={(form) => {
          latest = form;
        }}
      />,
    );

    await user.click(screen.getByRole("button", { name: "用当前资料整理" }));
    expect(screen.getByRole("button", { name: "整理中…" })).toBeInTheDocument();

    // 模型还在跑，用户先删掉一条事实（整理按钮禁用，但事实列表仍可编辑）。
    await user.click(screen.getByLabelText("删除第 1 条事实"));
    expect(latest.profile?.facts).toHaveLength(1);

    await act(async () => {
      release(organized);
    });
    await waitFor(() => {
      expect(
        screen.getByText(/整理期间档案或资料被修改，结果未覆盖你当前的编辑/),
      ).toBeInTheDocument();
    });
    // 整理结果没有把被删掉的事实「复活」。
    expect(latest.profile?.facts).toHaveLength(1);
    expect(latest.profile?.facts[0].text).toBe("[P1] 自动化平台");
    confirmSpy.mockRestore();
  });

  it("整理期间用户修改简历：结果丢弃（结果基于旧资料）", async () => {
    const user = userEvent.setup();
    let release!: (value: unknown) => void;
    backend.state.organizeProfile = () =>
      new Promise((resolve) => {
        release = resolve;
      });
    let latest = makeForm({ resume: "五年" });
    render(
      <StatefulCard
        initial={latest}
        onForm={(form) => {
          latest = form;
        }}
      />,
    );

    await user.click(screen.getByRole("button", { name: "用当前资料整理" }));
    fireEvent.change(screen.getByLabelText("简历"), {
      target: { value: "六年" },
    });
    expect(latest.resume).toBe("六年");

    await act(async () => {
      release(organized);
    });
    await waitFor(() => {
      expect(
        screen.getByText(/整理期间档案或资料被修改，结果未覆盖你当前的编辑/),
      ).toBeInTheDocument();
    });
    expect(latest.profile).toBeNull();
  });
});

describe("ProfileCard —— 检索预览的失效与乱序", () => {
  const profile: Settings["profile"] = {
    organizedAt: 1,
    sources: ["简历.md"],
    facts: [
      { kind: "basics", text: "李四 3年测试", tags: [] },
      { kind: "project", text: "[X1] 中间件选型", tags: ["kafka"] },
    ],
  };
  const PREVIEW = {
    always: "常驻段",
    matched: "命中段：kafka",
    matchedIndices: [1],
  };

  it("预览期间档案被改：旧响应不展示", async () => {
    const user = userEvent.setup();
    let release!: (value: unknown) => void;
    backend.state.retrievePreview = () =>
      new Promise((resolve) => {
        release = resolve;
      });
    const { rerender } = render(
      <ProfileCard form={makeForm({ profile })} patch={vi.fn()} />,
    );

    await user.type(screen.getByLabelText("检索预览问题"), "kafka");
    await user.click(screen.getByRole("button", { name: "预览" }));

    // 预览在途时档案被改（模拟别的入口更新了档案）。
    rerender(
      <ProfileCard
        form={makeForm({
          profile: {
            ...profile,
            facts: [
              ...profile.facts,
              { kind: "skill", text: "新增事实", tags: [] },
            ],
          },
        })}
        patch={vi.fn()}
      />,
    );

    await act(async () => {
      release(PREVIEW);
    });
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "预览" })).toBeEnabled();
    });
    expect(screen.queryByText(/这个问题会发送/)).not.toBeInTheDocument();
    expect(screen.queryByText(/命中段：kafka/)).not.toBeInTheDocument();
  });

  it("清除档案后旧预览不再显示（重新有档案时也不带出来）", async () => {
    const user = userEvent.setup();
    backend.state.retrievePreview = () => PREVIEW;
    const { rerender, patch } = renderCard(makeForm({ profile }));

    await user.type(screen.getByLabelText("检索预览问题"), "kafka");
    await user.click(screen.getByRole("button", { name: "预览" }));
    await waitFor(() => {
      expect(screen.getByText(/这个问题会发送/)).toBeInTheDocument();
    });

    await user.click(screen.getByRole("button", { name: "清除档案" }));
    // 父组件应用 patch 后档案为空，随后又重新整理出档案（同一组件实例，
    // 内部预览 state 保留）——旧预览不能跟着回来。
    rerender(<ProfileCard form={makeForm({ profile })} patch={patch} />);

    expect(screen.queryByText(/这个问题会发送/)).not.toBeInTheDocument();
    expect(screen.queryByText(/命中段：kafka/)).not.toBeInTheDocument();
  });
});
