import { act, renderHook } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useStickToBottom } from "./useStickToBottom";
import type { TranscriptLine } from "./types";

function makeLine(overrides: Partial<TranscriptLine> = {}): TranscriptLine {
  return {
    id: 1,
    channel: "interviewer",
    text: "第一句",
    isEcho: false,
    ...overrides,
  };
}

/** 渲染一个可控高度的滚动容器：jsdom 不做布局，scrollHeight/clientHeight 手动定义。 */
function setup(initial: TranscriptLine[] = []) {
  const node = document.createElement("div");
  let scrollHeight = 1000;
  Object.defineProperty(node, "scrollHeight", {
    configurable: true,
    get: () => scrollHeight,
  });
  Object.defineProperty(node, "clientHeight", {
    configurable: true,
    get: () => 100,
  });
  document.body.appendChild(node);

  const utils = renderHook(
    ({ lines }: { lines: TranscriptLine[] }) => {
      const ref = useRef<HTMLDivElement | null>(node);
      return useStickToBottom(ref, lines);
    },
    { initialProps: { lines: initial } },
  );

  return {
    node,
    ...utils,
    setScrollHeight: (next: number) => {
      scrollHeight = next;
    },
    cleanupNode: () => document.body.removeChild(node),
  };
}

let rafSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  // 同步执行 rAF 回调：断言不必等真实帧（CI 高负载下也不会 flake）。
  rafSpy = vi
    .spyOn(window, "requestAnimationFrame")
    .mockImplementation((callback: FrameRequestCallback) => {
      callback(0);
      return 1;
    });
  vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => undefined);
});

afterEach(() => {
  rafSpy.mockRestore();
  vi.restoreAllMocks();
});

describe("useStickToBottom —— 贴底跟随", () => {
  it("追加新行后滚到底部", () => {
    const { node, rerender, cleanupNode } = setup([makeLine({ id: 1, text: "第一句" })]);
    expect(node.scrollTop).toBe(1000);

    node.scrollTop = 0;
    rerender({
      lines: [makeLine({ id: 1, text: "第一句" }), makeLine({ id: 2, text: "第二句" })],
    });
    expect(node.scrollTop).toBe(1000);
    cleanupNode();
  });

  it("窗口满 6 条后（长度不变）最后一条变化仍贴底", () => {
    // 回归：只依赖 lines.length 时，第 7 条进来会挤掉最早一条、长度恒为 6，
    // effect 不重跑 → 新行永远滚不出视野。
    const six = Array.from({ length: 6 }, (_, index) =>
      makeLine({ id: index + 1, text: `行${index + 1}` }),
    );
    const { node, rerender, cleanupNode } = setup(six);
    expect(node.scrollTop).toBe(1000);

    node.scrollTop = 0;
    const seven = [...six.slice(1), makeLine({ id: 7, text: "行7" })];
    rerender({ lines: seven });
    expect(node.scrollTop).toBe(1000);
    cleanupNode();
  });

  it("同一行文本流式增长（id 不变）也贴底", () => {
    const { node, rerender, cleanupNode } = setup([
      makeLine({ id: 1, text: "第一" }),
    ]);
    node.scrollTop = 0;

    rerender({ lines: [makeLine({ id: 1, text: "第一句继续增长" })] });
    expect(node.scrollTop).toBe(1000);
    cleanupNode();
  });

  it("用户上翻后不再抢回底部；回到底部附近恢复跟随", () => {
    const { node, result, rerender, cleanupNode } = setup([
      makeLine({ id: 1, text: "第一句" }),
    ]);
    node.scrollTop = 0;
    act(() => {
      result.current.onScroll();
    });

    rerender({
      lines: [makeLine({ id: 1, text: "第一句" }), makeLine({ id: 2, text: "第二句" })],
    });
    expect(node.scrollTop).toBe(0);

    // 滚回底部 24px 内：恢复自动贴底
    node.scrollTop = 950;
    act(() => {
      result.current.onScroll();
    });
    rerender({
      lines: [
        makeLine({ id: 1, text: "第一句" }),
        makeLine({ id: 2, text: "第二句" }),
        makeLine({ id: 3, text: "第三句" }),
      ],
    });
    expect(node.scrollTop).toBe(1000);
    cleanupNode();
  });

  it("行数变少（会话切换/清空）后重新贴底", () => {
    const { node, rerender, cleanupNode } = setup([
      makeLine({ id: 1, text: "第一句" }),
      makeLine({ id: 2, text: "第二句" }),
    ]);
    node.scrollTop = 0;
    rerender({ lines: [] });
    expect(node.scrollTop).toBe(1000);
    cleanupNode();
  });
});
