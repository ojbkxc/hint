import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const backend = vi.hoisted(() => {
  const calls: Array<{ command: string; args: unknown }> = [];
  // 注意：mock 的 invoke 返回的是**原始数据**——safeInvoke 会自己包装成
  // {ok, data}。要模拟后端错误用 *Error 字段：mock 在 invoke 调用时才创建
  // 拒绝的 Promise（提前建好 Promise.reject 会先触发 unhandled rejection）。
  const state: {
    importResult: unknown;
    importError: string | null;
    saveResult: unknown;
    saveError: string | null;
    previewResult: unknown;
    previewError: string | null;
  } = {
    importResult: null,
    importError: null,
    saveResult: null,
    saveError: null,
    previewResult: null,
    previewError: null,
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
    if (command === "qa_library_import") {
      if (backend.state.importError) {
        return Promise.reject(backend.state.importError);
      }
      return Promise.resolve().then(() => backend.state.importResult);
    }
    if (command === "qa_library_save") {
      if (backend.state.saveError) {
        return Promise.reject(backend.state.saveError);
      }
      return Promise.resolve().then(() => backend.state.saveResult);
    }
    if (command === "qa_retrieve_preview") {
      if (backend.state.previewError) {
        return Promise.reject(backend.state.previewError);
      }
      return Promise.resolve().then(() => backend.state.previewResult);
    }
    return Promise.resolve(null);
  }),
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: vi.fn(() => Promise.resolve(dialog.state.nextSelection)),
}));

import QaLibraryCard from "./QaLibraryCard";
import { EMPTY_SETTINGS, type Settings } from "./types";

const SUMMARY = {
  docId: "软件测试面试题_最终版",
  sourceFile: "软件测试面试题_最终版.txt",
  sourcePath: "E:\\资料\\软件测试面试题_最终版.txt",
  chunkCount: 135,
  qaPairCount: 133,
  checklistCount: 1,
  headerCount: 1,
  alwaysChars: 360,
  totalChars: 24800,
};

const LIBRARY = {
  docId: "软件测试面试题_最终版",
  sourceFile: "软件测试面试题_最终版.txt",
  chunks: [
    {
      docId: "软件测试面试题_最终版",
      sourceFile: "软件测试面试题_最终版.txt",
      chunkType: "qa_pair",
      chapterName: "接口测试与网络基础",
      chapterIndex: 3,
      questionNo: "29",
      questionText: "接口测试的基本流程是什么？",
      answerText: "先做需求分析，再设计用例。",
      themeTags: ["接口测试", "网络基础"],
      checklistItems: [],
    },
  ],
};

const IMPORT_RESULT = {
  summary: SUMMARY,
  library: LIBRARY,
  previousStale: null,
};

const SUMMARY_B = {
  ...SUMMARY,
  docId: "另一份题库",
  sourceFile: "另一份题库.txt",
  sourcePath: "E:\\资料\\另一份题库.txt",
  chunkCount: 99,
  qaPairCount: 97,
};

const IMPORT_RESULT_B = {
  summary: SUMMARY_B,
  library: { ...LIBRARY, docId: "另一份题库", sourceFile: "另一份题库.txt" },
  previousStale: null,
};

const SAVE_RESULT = {
  summary: SUMMARY,
  path: "E:\\Users\\ex\\AppData\\Roaming\\hint\\qa_index.json",
};

const PREVIEW_RESULT = {
  always: "头部整理原则\n检查清单",
  matched: "Q：接口测试的基本流程是什么？\nA：先做需求分析，再设计用例。",
  matchedIndices: [0],
};

function makeForm(overrides: Partial<Settings> = {}): Settings {
  return { ...EMPTY_SETTINGS, ...overrides };
}

function renderCard(form: Settings = makeForm()) {
  const patch = vi.fn();
  const utils = render(<QaLibraryCard form={form} patch={patch} />);
  return {
    ...utils,
    patch,
    patchLast: () => patch.mock.calls[patch.mock.calls.length - 1]?.[0],
  };
}

function callsTo(command: string) {
  return backend.calls.filter((call) => call.command === command);
}

beforeEach(() => {
  backend.calls.length = 0;
  backend.state.importResult = IMPORT_RESULT;
  backend.state.importError = null;
  backend.state.saveResult = SAVE_RESULT;
  backend.state.saveError = null;
  backend.state.previewResult = PREVIEW_RESULT;
  backend.state.previewError = null;
  dialog.state.nextSelection = null;
});

describe("QaLibraryCard —— 定位文案", () => {
  it("标题与说明讲清「通用题库 ≠ 个人资料」，并与个人档案区分", () => {
    renderCard();
    expect(
      screen.getByText("面试题库（通用参考答案，可选）"),
    ).toBeInTheDocument();
    expect(screen.getByText(/不是你的个人资料/)).toBeInTheDocument();
    expect(screen.getByText(/整理成个人档案/)).toBeInTheDocument();
    expect(screen.getByText(/冲突时以个人档案为准/)).toBeInTheDocument();
  });
});

describe("QaLibraryCard —— 开关与检索参数", () => {
  it("启用题库检索开关 patch qaLibraryEnabled", () => {
    const { patch } = renderCard();
    const toggle = screen.getByLabelText("启用题库检索") as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    fireEvent.click(toggle);
    expect(patch).toHaveBeenLastCalledWith({ qaLibraryEnabled: true });
  });

  it("向量开关 patch qaVectorEnabled", () => {
    const { patch } = renderCard();
    fireEvent.click(screen.getByLabelText("向量检索（v2 预留，暂未实现）"));
    expect(patch).toHaveBeenLastCalledWith({ qaVectorEnabled: true });
  });

  it("预算输入 patch 前先归一：越界值钳位", () => {
    const { patch } = renderCard();
    const input = screen.getByLabelText("QA 命中段字符预算") as HTMLInputElement;
    expect(input.value).toBe("1000");
    fireEvent.change(input, { target: { value: "99999" } });
    expect(patch).toHaveBeenLastCalledWith({ qaMatchedBudget: 4000 });
    fireEvent.change(input, { target: { value: "10" } });
    expect(patch).toHaveBeenLastCalledWith({ qaMatchedBudget: 100 });
  });

  it("top-k 与最小分阈值输入各自 patch 对应字段", () => {
    const { patch } = renderCard();
    fireEvent.change(screen.getByLabelText("QA 检索 top-k"), {
      target: { value: "4" },
    });
    expect(patch).toHaveBeenLastCalledWith({ qaTopK: 4 });
    fireEvent.change(screen.getByLabelText("QA 检索最小分阈值"), {
      target: { value: "0.8" },
    });
    expect(patch).toHaveBeenLastCalledWith({ qaMinScore: 0.8 });
  });

  it("已配置的库路径与开关状态原样展示", () => {
    renderCard(
      makeForm({
        qaLibraryEnabled: true,
        qaLibraryPath: "E:\\qa\\qa_index.json",
      }),
    );
    expect(screen.getByText(/E:\\qa\\qa_index.json/)).toBeInTheDocument();
    expect(
      (screen.getByLabelText("启用题库检索") as HTMLInputElement).checked,
    ).toBe(true);
  });
});

describe("QaLibraryCard —— 导入", () => {
  it("选文件后调 qa_library_import，展示切块数并出现保存按钮", async () => {
    const user = userEvent.setup();
    dialog.state.nextSelection = "E:\\资料\\软件测试面试题_最终版.txt";
    const { patch } = renderCard();

    await user.click(screen.getByRole("button", { name: "导入面试题文档" }));

    await waitFor(() => {
      expect(callsTo("qa_library_import")).toHaveLength(1);
    });
    expect(callsTo("qa_library_import")[0].args).toEqual({
      path: "E:\\资料\\软件测试面试题_最终版.txt",
    });
    await waitFor(() => {
      expect(
        screen.getByText(/共 135 块（一问一答 133 \+ 检查清单 1 \+ 整理原则 1）/),
      ).toBeInTheDocument();
    });
    expect(screen.getByRole("button", { name: "保存题库" })).toBeInTheDocument();
    // 导入本身不改表单字段（库由卡片持有，保存后才落路径）。
    expect(patch).not.toHaveBeenCalled();
  });

  it("导入期间按钮禁用并显示「解析中…」", async () => {
    const user = userEvent.setup();
    dialog.state.nextSelection = "E:\\资料\\a.txt";
    let release!: (value: unknown) => void;
    backend.state.importResult = new Promise((resolve) => {
      release = resolve;
    });
    renderCard();

    await user.click(screen.getByRole("button", { name: "导入面试题文档" }));
    expect(screen.getByRole("button", { name: "解析中…" })).toBeDisabled();

    release(IMPORT_RESULT);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "导入面试题文档" })).toBeEnabled();
    });
    expect(screen.getByRole("button", { name: "保存题库" })).toBeInTheDocument();
  });

  it("后端返回的题库数据不完整或为空：按导入失败处理，不持有坏数据", async () => {
    const user = userEvent.setup();
    dialog.state.nextSelection = "E:\\资料\\坏.json";
    backend.state.importResult = { summary: null, library: null, previousStale: null };
    renderCard();

    await user.click(screen.getByRole("button", { name: "导入面试题文档" }));

    await waitFor(() => {
      expect(
        screen.getByText(/导入失败：后端返回的题库数据不完整或为空/),
      ).toBeInTheDocument();
    });
    expect(screen.queryByRole("button", { name: "保存题库" })).not.toBeInTheDocument();
  });

  it("后端解析失败：状态带「导入失败：」前缀，不展示保存按钮", async () => {
    const user = userEvent.setup();
    dialog.state.nextSelection = "E:\\资料\\坏.txt";
    backend.state.importError = "这份文件里没有解析出任何问答块";
    const { patch } = renderCard();

    await user.click(screen.getByRole("button", { name: "导入面试题文档" }));

    await waitFor(() => {
      expect(screen.getByText(/导入失败：这份文件里没有解析出任何问答块/)).toBeInTheDocument();
    });
    expect(screen.queryByRole("button", { name: "保存题库" })).not.toBeInTheDocument();
    expect(patch).not.toHaveBeenCalled();
  });

  it("用户取消选择时不发命令", async () => {
    const user = userEvent.setup();
    dialog.state.nextSelection = null;
    const { patch } = renderCard();

    await user.click(screen.getByRole("button", { name: "导入面试题文档" }));

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "导入面试题文档" }),
      ).toBeInTheDocument();
    });
    expect(callsTo("qa_library_import")).toHaveLength(0);
    expect(patch).not.toHaveBeenCalled();
  });

  it("已落盘的库过期时导入提示里带过期提醒", async () => {
    const user = userEvent.setup();
    dialog.state.nextSelection = "E:\\资料\\软件测试面试题_最终版.txt";
    backend.state.importResult = { ...IMPORT_RESULT, previousStale: true };
    renderCard();

    await user.click(screen.getByRole("button", { name: "导入面试题文档" }));

    await waitFor(() => {
      expect(screen.getByText(/已过期/)).toBeInTheDocument();
    });
  });
});

describe("QaLibraryCard —— 保存", () => {
  it("点保存题库调 qa_library_save 并把返回路径 patch 进表单", async () => {
    const user = userEvent.setup();
    dialog.state.nextSelection = "E:\\资料\\软件测试面试题_最终版.txt";
    const { patchLast, patch } = renderCard();

    await user.click(screen.getByRole("button", { name: "导入面试题文档" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "保存题库" })).toBeInTheDocument();
    });
    await user.click(screen.getByRole("button", { name: "保存题库" }));

    await waitFor(() => {
      expect(callsTo("qa_library_save")).toHaveLength(1);
    });
    expect(callsTo("qa_library_save")[0].args).toEqual({
      library: LIBRARY,
      sourcePath: SUMMARY.sourcePath,
    });
    await waitFor(() => {
      expect(patchLast()).toEqual({ qaLibraryPath: SAVE_RESULT.path });
    });
    expect(patch).toHaveBeenCalled();
    await waitFor(() => {
      expect(screen.getByText(/已保存 135 块到/)).toBeInTheDocument();
    });
  });

  it("保存失败时状态带「保存失败：」前缀，不 patch 路径", async () => {
    const user = userEvent.setup();
    dialog.state.nextSelection = "E:\\资料\\软件测试面试题_最终版.txt";
    backend.state.saveError = "写入 QA 库文件失败";
    const { patch } = renderCard();

    await user.click(screen.getByRole("button", { name: "导入面试题文档" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "保存题库" })).toBeInTheDocument();
    });
    await user.click(screen.getByRole("button", { name: "保存题库" }));

    await waitFor(() => {
      expect(screen.getByText(/保存失败：写入 QA 库文件失败/)).toBeInTheDocument();
    });
    expect(patch).not.toHaveBeenCalled();
  });

  it("未导入时没有保存按钮", () => {
    renderCard();
    expect(screen.queryByRole("button", { name: "保存题库" })).not.toBeInTheDocument();
  });
});

describe("QaLibraryCard —— 检索预览", () => {
  it("未导入时预览不传 library（后端读磁盘）", async () => {
    const user = userEvent.setup();
    const { patch } = renderCard();

    await user.type(screen.getByLabelText("QA 检索预览问题"), "接口测试的流程");
    await user.click(screen.getByRole("button", { name: "预览" }));

    await waitFor(() => {
      expect(callsTo("qa_retrieve_preview")).toHaveLength(1);
    });
    expect(callsTo("qa_retrieve_preview")[0].args).toEqual({
      library: undefined,
      question: "接口测试的流程",
    });
    await waitFor(() => {
      expect(screen.getByText(/共 \d+ 字/)).toBeInTheDocument();
    });
    expect(patch).not.toHaveBeenCalled();
  });

  it("已导入未保存时预览传当前持有的库（读磁盘会看到旧库）", async () => {
    const user = userEvent.setup();
    dialog.state.nextSelection = "E:\\资料\\软件测试面试题_最终版.txt";
    renderCard();

    await user.click(screen.getByRole("button", { name: "导入面试题文档" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "保存题库" })).toBeInTheDocument();
    });
    await user.type(screen.getByLabelText("QA 检索预览问题"), "接口测试的流程");
    await user.click(screen.getByRole("button", { name: "预览" }));

    await waitFor(() => {
      expect(callsTo("qa_retrieve_preview")).toHaveLength(1);
    });
    expect(callsTo("qa_retrieve_preview")[0].args).toEqual({
      library: LIBRARY,
      question: "接口测试的流程",
    });
  });

  it("预览结果展示常驻 + 命中段与字数", async () => {
    const user = userEvent.setup();
    renderCard();
    await user.type(screen.getByLabelText("QA 检索预览问题"), "接口测试的流程");
    await user.click(screen.getByRole("button", { name: "预览" }));

    await waitFor(() => {
      // 「2 段」在 <strong> 里（getByText 只匹配元素的直接文本节点，
      // 段落里的混排文本要按子元素断言）。
      expect(screen.getByText("2 段")).toBeInTheDocument();
    });
    expect(screen.getByText(/头部整理原则/)).toBeInTheDocument();
    expect(screen.getByText(/Q：接口测试的基本流程是什么？/)).toBeInTheDocument();
  });

  it("预览失败时显示错误且不展示结果", async () => {
    const user = userEvent.setup();
    backend.state.previewError = "还没有导入面试题库";
    renderCard();

    await user.type(screen.getByLabelText("QA 检索预览问题"), "接口测试的流程");
    await user.click(screen.getByRole("button", { name: "预览" }));

    await waitFor(() => {
      expect(screen.getByText(/预览失败：还没有导入面试题库/)).toBeInTheDocument();
    });
    expect(screen.queryByText(/这个问题会注入/)).not.toBeInTheDocument();
  });

  it("问题为空时预览按钮禁用", () => {
    renderCard();
    expect(screen.getByRole("button", { name: "预览" })).toBeDisabled();
  });
});

describe("QaLibraryCard —— 重复导入与失败状态一致性", () => {
  it("再次导入失败时保留之前导入的题库（保存按钮不消失）", async () => {
    const user = userEvent.setup();
    dialog.state.nextSelection = "E:\\资料\\a.txt";
    renderCard();

    await user.click(screen.getByRole("button", { name: "导入面试题文档" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "保存题库" })).toBeInTheDocument();
    });

    backend.state.importError = "这份文件里没有解析出任何问答块";
    await user.click(screen.getByRole("button", { name: "导入面试题文档" }));

    await waitFor(() => {
      expect(
        screen.getByText(/导入失败：这份文件里没有解析出任何问答块/),
      ).toBeInTheDocument();
    });
    // 失败不能把之前已解析、尚未保存的库扔掉。
    expect(screen.getByText(/已保留之前导入的题库：135 块/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "保存题库" })).toBeInTheDocument();
  });

  it("已有未保存题库时再次导入先确认；取消则保留当前库", async () => {
    const user = userEvent.setup();
    dialog.state.nextSelection = "E:\\资料\\a.txt";
    renderCard();
    await user.click(screen.getByRole("button", { name: "导入面试题文档" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "保存题库" })).toBeInTheDocument();
    });

    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(false);
    backend.state.importResult = IMPORT_RESULT_B;
    await user.click(screen.getByRole("button", { name: "导入面试题文档" }));

    await waitFor(() => {
      expect(confirmSpy).toHaveBeenCalledWith(
        expect.stringContaining("尚未保存的题库（135 块）"),
      );
    });
    expect(
      screen.getByText(/已取消导入，保留当前题库（135 块）/),
    ).toBeInTheDocument();
    expect(screen.queryByText(/共 99 块/)).not.toBeInTheDocument();
    confirmSpy.mockRestore();
  });

  it("确认后替换为新库", async () => {
    const user = userEvent.setup();
    dialog.state.nextSelection = "E:\\资料\\a.txt";
    renderCard();
    await user.click(screen.getByRole("button", { name: "导入面试题文档" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "保存题库" })).toBeInTheDocument();
    });

    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
    backend.state.importResult = IMPORT_RESULT_B;
    await user.click(screen.getByRole("button", { name: "导入面试题文档" }));

    await waitFor(() => {
      expect(screen.getByText(/共 99 块/)).toBeInTheDocument();
    });
    expect(screen.queryByText(/已取消导入/)).not.toBeInTheDocument();
    confirmSpy.mockRestore();
  });

  it("已保存的库再导入不弹确认（磁盘上已有副本）", async () => {
    const user = userEvent.setup();
    dialog.state.nextSelection = "E:\\资料\\a.txt";
    renderCard();
    await user.click(screen.getByRole("button", { name: "导入面试题文档" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "保存题库" })).toBeInTheDocument();
    });
    await user.click(screen.getByRole("button", { name: "保存题库" }));
    await waitFor(() => {
      expect(screen.getByText(/已保存 135 块到/)).toBeInTheDocument();
    });

    const confirmSpy = vi.spyOn(window, "confirm");
    backend.state.importResult = IMPORT_RESULT_B;
    await user.click(screen.getByRole("button", { name: "导入面试题文档" }));

    await waitFor(() => {
      expect(screen.getByText(/共 99 块/)).toBeInTheDocument();
    });
    expect(confirmSpy).not.toHaveBeenCalled();
    confirmSpy.mockRestore();
  });
});

describe("QaLibraryCard —— 导入 / 保存互斥的忙碌态", () => {
  it("保存期间导入按钮禁用", async () => {
    const user = userEvent.setup();
    dialog.state.nextSelection = "E:\\资料\\a.txt";
    renderCard();
    await user.click(screen.getByRole("button", { name: "导入面试题文档" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "保存题库" })).toBeInTheDocument();
    });

    let release!: (value: unknown) => void;
    backend.state.saveResult = new Promise((resolve) => {
      release = resolve;
    });
    await user.click(screen.getByRole("button", { name: "保存题库" }));

    expect(screen.getByRole("button", { name: "保存中…" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "导入面试题文档" })).toBeDisabled();

    release(SAVE_RESULT);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "保存题库" })).toBeEnabled();
    });
  });

  it("导入期间保存按钮禁用", async () => {
    const user = userEvent.setup();
    dialog.state.nextSelection = "E:\\资料\\a.txt";
    renderCard();
    await user.click(screen.getByRole("button", { name: "导入面试题文档" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "保存题库" })).toBeInTheDocument();
    });

    let release!: (value: unknown) => void;
    backend.state.importResult = new Promise((resolve) => {
      release = resolve;
    });
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
    await user.click(screen.getByRole("button", { name: "导入面试题文档" }));

    expect(screen.getByRole("button", { name: "解析中…" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "保存题库" })).toBeDisabled();

    release(IMPORT_RESULT);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "导入面试题文档" })).toBeEnabled();
    });
    confirmSpy.mockRestore();
  });
});

describe("QaLibraryCard —— 预览失效与乱序", () => {
  it("导入新库后旧预览结果清空", async () => {
    const user = userEvent.setup();
    renderCard();
    await user.type(screen.getByLabelText("QA 检索预览问题"), "接口测试的流程");
    await user.click(screen.getByRole("button", { name: "预览" }));
    await waitFor(() => {
      expect(screen.getByText(/这个问题会注入/)).toBeInTheDocument();
    });

    dialog.state.nextSelection = "E:\\资料\\另一份题库.txt";
    backend.state.importResult = IMPORT_RESULT_B;
    await user.click(screen.getByRole("button", { name: "导入面试题文档" }));
    await waitFor(() => {
      expect(screen.getByText(/共 99 块/)).toBeInTheDocument();
    });

    expect(screen.queryByText(/这个问题会注入/)).not.toBeInTheDocument();
  });

  it("预览期间导入新库：旧预览响应被丢弃", async () => {
    const user = userEvent.setup();
    let release!: (value: unknown) => void;
    backend.state.previewResult = new Promise((resolve) => {
      release = resolve;
    });
    renderCard();
    await user.type(screen.getByLabelText("QA 检索预览问题"), "接口测试的流程");
    await user.click(screen.getByRole("button", { name: "预览" }));

    dialog.state.nextSelection = "E:\\资料\\另一份题库.txt";
    backend.state.importResult = IMPORT_RESULT_B;
    await user.click(screen.getByRole("button", { name: "导入面试题文档" }));
    await waitFor(() => {
      expect(screen.getByText(/共 99 块/)).toBeInTheDocument();
    });

    await act(async () => {
      release(PREVIEW_RESULT);
    });
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "预览" })).toBeEnabled();
    });
    expect(screen.queryByText(/这个问题会注入/)).not.toBeInTheDocument();
  });

  it("保存成功后「当前持有」提示改为已写入磁盘", async () => {
    const user = userEvent.setup();
    dialog.state.nextSelection = "E:\\资料\\a.txt";
    renderCard();
    await user.click(screen.getByRole("button", { name: "导入面试题文档" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "保存题库" })).toBeInTheDocument();
    });

    await user.click(screen.getByRole("button", { name: "保存题库" }));
    await waitFor(() => {
      expect(screen.getByText(/已保存 135 块到/)).toBeInTheDocument();
    });

    expect(screen.getByText(/已写入磁盘，参与装配/)).toBeInTheDocument();
    expect(
      screen.queryByText(/点「保存题库」写入磁盘后才会参与装配/),
    ).not.toBeInTheDocument();
  });
});
