import { describe, expect, it } from "vitest";
import {
  DEFAULT_OVERLAY_CONTENT_PROTECTED,
  DEFAULT_QA_MATCHED_BUDGET,
  DEFAULT_QA_MIN_SCORE,
  DEFAULT_QA_TOP_K,
  MIN_QA_MATCHED_BUDGET,
  DEFAULT_STT_LANGUAGE,
  DEFAULT_OVERLAY_FONT_SCALE,
  DEFAULT_OVERLAY_OPACITY,
  DEFAULT_THEME,
  MAX_OVERLAY_OPACITY,
  MIN_OVERLAY_OPACITY,
  normalizeBaseUrl,
  normalizeOpacity,
  normalizeQaBudget,
  normalizeQaMinScore,
  normalizeQaTopK,
  normalizeSettings,
} from "./types";

describe("normalizeOpacity", () => {
  it("区间内的值原样通过", () => {
    expect(normalizeOpacity(0.2)).toBe(0.2);
    expect(normalizeOpacity(0.88)).toBe(0.88);
    expect(normalizeOpacity(1)).toBe(1);
    expect(normalizeOpacity(0.5)).toBe(0.5);
  });

  it("越界值被钳到边界", () => {
    expect(normalizeOpacity(0)).toBe(MIN_OVERLAY_OPACITY);
    expect(normalizeOpacity(-5)).toBe(MIN_OVERLAY_OPACITY);
    expect(normalizeOpacity(1.5)).toBe(MAX_OVERLAY_OPACITY);
    expect(normalizeOpacity(100)).toBe(MAX_OVERLAY_OPACITY);
  });

  it("NaN / Infinity 回落默认值而不是钳到边界", () => {
    expect(normalizeOpacity(Number.NaN)).toBe(DEFAULT_OVERLAY_OPACITY);
    expect(normalizeOpacity(Number.POSITIVE_INFINITY)).toBe(
      DEFAULT_OVERLAY_OPACITY,
    );
    expect(normalizeOpacity(Number.NEGATIVE_INFINITY)).toBe(
      DEFAULT_OVERLAY_OPACITY,
    );
  });

  it("非空数字字符串会被解析后再钳位", () => {
    expect(normalizeOpacity("0.5")).toBe(0.5);
    expect(normalizeOpacity(" 0.9 ")).toBe(0.9);
    expect(normalizeOpacity("9")).toBe(MAX_OVERLAY_OPACITY);
    expect(normalizeOpacity("0")).toBe(MIN_OVERLAY_OPACITY);
  });

  it("空串 / 脏字符串 / null / undefined / 对象回落默认值", () => {
    expect(normalizeOpacity("")).toBe(DEFAULT_OVERLAY_OPACITY);
    expect(normalizeOpacity("   ")).toBe(DEFAULT_OVERLAY_OPACITY);
    expect(normalizeOpacity("abc")).toBe(DEFAULT_OVERLAY_OPACITY);
    expect(normalizeOpacity(null)).toBe(DEFAULT_OVERLAY_OPACITY);
    expect(normalizeOpacity(undefined)).toBe(DEFAULT_OVERLAY_OPACITY);
    expect(normalizeOpacity(true)).toBe(DEFAULT_OVERLAY_OPACITY);
    expect(normalizeOpacity({})).toBe(DEFAULT_OVERLAY_OPACITY);
  });

  it("默认值本身落在合法区间内", () => {
    expect(DEFAULT_OVERLAY_OPACITY).toBeGreaterThanOrEqual(
      MIN_OVERLAY_OPACITY,
    );
    expect(DEFAULT_OVERLAY_OPACITY).toBeLessThanOrEqual(MAX_OVERLAY_OPACITY);
  });
});

describe("normalizeSettings", () => {
  it("null / undefined / 非对象输入返回空设置副本", () => {
    for (const raw of [null, undefined, "text", 42, true]) {
      expect(normalizeSettings(raw)).toEqual({
        provider: "openai",
        baseUrl: "",
        model: "",
        resume: "",
        projects: "",
        materialsChangedAt: 0,
        answerStyle: "pointed",
        triggerMode: "auto",
        // 新增 interviewMode 字段（视频默认）：整对象断言必须补上。
        interviewMode: "video",
        micDevice: "",
        outputDevice: "",
        overlayOpacity: DEFAULT_OVERLAY_OPACITY,
        overlayFontScale: DEFAULT_OVERLAY_FONT_SCALE,
        overlayContentProtected: DEFAULT_OVERLAY_CONTENT_PROTECTED,
        // 新增 overlayBounds 字段（窗口几何）：同样必须补上。
        overlayBounds: null,
        profile: null,
        // 新增 theme 字段：期望对象必须补上，否则这条整对象断言会漏掉字段
        // （toEqual 对多余属性会报错，是故意的——字段遗漏要能被抓到）。
        theme: DEFAULT_THEME,
        proxyMode: "system",
        proxyUrl: "",
        sttLanguage: DEFAULT_STT_LANGUAGE,
        // 新增 QA 题库字段（默认全关）：整对象断言必须补上。
        qaLibraryEnabled: false,
        qaLibraryPath: "",
        qaMatchedBudget: DEFAULT_QA_MATCHED_BUDGET,
        qaTopK: DEFAULT_QA_TOP_K,
        qaMinScore: DEFAULT_QA_MIN_SCORE,
        qaVectorEnabled: false,
        schemaVersion: 1,
      });
    }
  });

  it("空对象补齐全部默认字段", () => {
    const settings = normalizeSettings({});
    expect(settings.provider).toBe("openai");
    expect(settings.answerStyle).toBe("pointed");
    expect(settings.triggerMode).toBe("auto");
    expect(settings.overlayOpacity).toBe(DEFAULT_OVERLAY_OPACITY);
    expect(settings.micDevice).toBe("");
  });

  it("overlayContentProtected 缺字段回落默认值 false（与 EMPTY_SETTINGS 一致）", () => {
    // 旧实现用 `!== false`：缺字段（老配置）被当成 true，与默认值自相矛盾。
    expect(normalizeSettings({}).overlayContentProtected).toBe(
      DEFAULT_OVERLAY_CONTENT_PROTECTED,
    );
    expect(normalizeSettings({}).overlayContentProtected).toBe(false);
    // 只有显式 true（驼峰或蛇形）才开启。
    expect(
      normalizeSettings({ overlayContentProtected: true }).overlayContentProtected,
    ).toBe(true);
    expect(
      normalizeSettings({ overlay_content_protected: true }).overlayContentProtected,
    ).toBe(true);
    expect(
      normalizeSettings({ overlayContentProtected: "yes" }).overlayContentProtected,
    ).toBe(false);
  });

  it("合法字段全部透传", () => {
    const settings = normalizeSettings({
      provider: "anthropic",
      baseUrl: "https://api.anthropic.com",
      model: "claude-sonnet-5-5",
      resume: "简历",
      projects: "项目",
      materialsChangedAt: 0,
      answerStyle: "outline",
      triggerMode: "manual",
      micDevice: "mic-1",
      outputDevice: "spk-2",
      overlayOpacity: 0.5,
      overlayBounds: { x: 100, y: 50, width: 600, height: 300 },
      profile: { organizedAt: 1, sources: ["简历.md"], facts: [{ kind: "basics", text: "张三 5年", tags: ["张三"] }] },
      overlayFontScale: DEFAULT_OVERLAY_FONT_SCALE,
        overlayContentProtected: DEFAULT_OVERLAY_CONTENT_PROTECTED,
        proxyMode: "system",
        proxyUrl: "",
        sttLanguage: DEFAULT_STT_LANGUAGE,
        schemaVersion: 1,
        // QA 题库字段：合法值应原样透传。
        qaLibraryEnabled: true,
        qaLibraryPath: "E:\\qa\\qa_index.json",
        qaMatchedBudget: 900,
        qaTopK: 4,
        qaMinScore: 0.8,
        qaVectorEnabled: true,
    });
    expect(settings).toEqual({
      provider: "anthropic",
      baseUrl: "https://api.anthropic.com",
      model: "claude-sonnet-5-5",
      resume: "简历",
      projects: "项目",
      materialsChangedAt: 0,
      answerStyle: "outline",
      triggerMode: "manual",
      interviewMode: "video",
      micDevice: "mic-1",
      outputDevice: "spk-2",
      overlayOpacity: 0.5,
      overlayFontScale: DEFAULT_OVERLAY_FONT_SCALE,
        overlayContentProtected: DEFAULT_OVERLAY_CONTENT_PROTECTED,
        // 同上：新增字段后整对象断言必须同步，否则会报「多出 theme」。
        theme: DEFAULT_THEME,
        // overlayBounds 也要原样透传（窗口几何由后端记，前端只搬运）。
        overlayBounds: { x: 100, y: 50, width: 600, height: 300 },
        profile: { organizedAt: 1, sources: ["简历.md"], facts: [{ kind: "basics", text: "张三 5年", tags: ["张三"] }] },
        proxyMode: "system",
        proxyUrl: "",
        sttLanguage: DEFAULT_STT_LANGUAGE,
        schemaVersion: 1,
        qaLibraryEnabled: true,
        qaLibraryPath: "E:\\qa\\qa_index.json",
        qaMatchedBudget: 900,
        qaTopK: 4,
        qaMinScore: 0.8,
        qaVectorEnabled: true,
    });
  });

  it("provider 非法值回落 openai，gemini 保留", () => {
    expect(normalizeSettings({ provider: "gemini" }).provider).toBe("gemini");
    expect(normalizeSettings({ provider: "xxx" }).provider).toBe("openai");
    expect(normalizeSettings({ provider: 1 }).provider).toBe("openai");
  });

  it("字符串字段传了非字符串类型时回落空串而不是抛错", () => {
    const settings = normalizeSettings({
      baseUrl: 42,
      model: { nested: true },
      resume: null,
      projects: ["a"],
    });
    expect(settings.baseUrl).toBe("");
    expect(settings.model).toBe("");
    expect(settings.resume).toBe("");
    expect(settings.projects).toBe("");
  });

  it("answerStyle / triggerMode 非法值回落合法枚举", () => {
    expect(normalizeSettings({ answerStyle: "fancy" }).answerStyle).toBe(
      "pointed",
    );
    expect(normalizeSettings({ answerStyle: 1 }).answerStyle).toBe("pointed");
    expect(normalizeSettings({ triggerMode: "both" }).triggerMode).toBe(
      "auto",
    );
  });

  it("interviewMode：只认 video/phone，缺失或非法回落 video", () => {
    expect(normalizeSettings({ interviewMode: "phone" }).interviewMode).toBe(
      "phone",
    );
    expect(normalizeSettings({ interviewMode: "video" }).interviewMode).toBe(
      "video",
    );
    // 字段缺失（老配置）= 视频，行为与升级前一致。
    expect(normalizeSettings({}).interviewMode).toBe("video");
    // 非法值也回落 video。
    expect(normalizeSettings({ interviewMode: "zoom" }).interviewMode).toBe(
      "video",
    );
    expect(normalizeSettings({ interviewMode: 1 }).interviewMode).toBe("video");
  });

  it("蛇形 overlay_opacity 也被识别并钳位", () => {
    const snake = normalizeSettings({ overlay_opacity: 9 });
    expect(snake.overlayOpacity).toBe(MAX_OVERLAY_OPACITY);
    const both = normalizeSettings({ overlayOpacity: 0.5, overlay_opacity: 0.9 });
    expect(both.overlayOpacity).toBe(0.5);
  });

  it("overlayOpacity 非数字回落默认值", () => {
    expect(normalizeSettings({ overlayOpacity: "abc" }).overlayOpacity).toBe(
      DEFAULT_OVERLAY_OPACITY,
    );
    expect(normalizeSettings({ overlayOpacity: null }).overlayOpacity).toBe(
      DEFAULT_OVERLAY_OPACITY,
    );
  });

  it("主题默认浅色，只认 light / dark", () => {
    // 老配置里没有 theme 字段：必须回落浅色（不是深色、也不是空串）。
    expect(normalizeSettings({}).theme).toBe("light");
    expect(normalizeSettings({ provider: "openai" }).theme).toBe("light");
    // 显式值必须被尊重——默认浅色不等于用户不能选深色。
    expect(normalizeSettings({ theme: "dark" }).theme).toBe("dark");
    expect(normalizeSettings({ theme: "light" }).theme).toBe("light");
    // 脏值一律回落浅色，不能让浮层停在半黑状态。
    expect(normalizeSettings({ theme: "midnight" }).theme).toBe("light");
    expect(normalizeSettings({ theme: 1 }).theme).toBe("light");
    expect(normalizeSettings({ theme: null }).theme).toBe("light");
    expect(DEFAULT_THEME).toBe("light");
  });
});

describe("normalizeBaseUrl", () => {
  it("空输入返回空串", () => {
    expect(normalizeBaseUrl("", "openai")).toBe("");
    expect(normalizeBaseUrl("   ", "openai")).toBe("");
  });

  it("缺协议头补 https://，openai 缺版本段补 /v1", () => {
    expect(normalizeBaseUrl("api.deepseek.com", "openai")).toBe(
      "https://api.deepseek.com/v1",
    );
  });

  it("误贴完整端点时剥掉再补版本段", () => {
    expect(
      normalizeBaseUrl("https://api.openai.com/v1/chat/completions", "openai"),
    ).toBe("https://api.openai.com/v1");
  });

  it("anthropic / gemini 保持域名", () => {
    expect(normalizeBaseUrl("https://api.anthropic.com", "anthropic")).toBe(
      "https://api.anthropic.com",
    );
    expect(
      normalizeBaseUrl(
        "https://generativelanguage.googleapis.com/v1beta/models/gemini:generateContent",
        "gemini",
      ),
    ).toBe("https://generativelanguage.googleapis.com/v1beta");
  });
});

describe("QA 结构与 Rust serde 契约", () => {
  /**
   * QA 库/摘要经 Tauri IPC 从 Rust 结构直接序列化（camelCase）。
   *
   * ## 为什么需要
   *
   * 后端 `QaLibrarySummary` / `QaLibrary` 有 `parseStats`（解析一致性统计：
   * 编号断点、空答案比例），注释写明「暴露给界面提示用户检查源文档格式」。
   * 前端类型漏了它，TS 消费方（题库卡片）读不到，导入统计异常时无法提示——
   * 用户只会看到「导入成功 N 条」，不知道切坏了。这类字段级缺失不会让单测
   * 变红，只能靠结构性对等检查发现（与 `settingsFieldParity` 同一思路）。
   */
  const qaRust = Object.values(
    import.meta.glob("../../crates/hint-core/src/qa_index.rs", {
      query: "?raw",
      import: "default",
      eager: true,
    }) as Record<string, string>,
  )[0] ?? "";
  const tsSource = Object.values(
    import.meta.glob("./types.ts", {
      query: "?raw",
      import: "default",
      eager: true,
    }) as Record<string, string>,
  )[0] ?? "";

  function rustStructFields(source: string, name: string): string[] {
    const start = source.indexOf(`pub struct ${name} `);
    if (start < 0) return [];
    const end = source.indexOf("\n}", start);
    const body = source.slice(start, end);
    const camel = /#\[serde\(rename_all = "camelCase"\)\]/.test(
      source.slice(Math.max(0, start - 240), start),
    );
    const fields: string[] = [];
    for (const match of body.matchAll(/^\s+pub (\w+):/gm)) {
      fields.push(
        camel
          ? match[1].replace(/_([a-z])/g, (_, c: string) => c.toUpperCase())
          : match[1],
      );
    }
    return fields;
  }

  function tsTypeFields(source: string, name: string): string[] {
    const start = source.indexOf(`export type ${name} = {`);
    if (start < 0) return [];
    const end = source.indexOf("\n};", start);
    const body = source.slice(start, end);
    const fields: string[] = [];
    for (const match of body.matchAll(/^\s+(\w+)\??:/gm)) fields.push(match[1]);
    return fields;
  }

  it("读到两侧定义（正向对照：解析失败会让后面的断言恒真）", () => {
    expect(rustStructFields(qaRust, "QaLibrarySummary").length).toBeGreaterThan(5);
    expect(tsTypeFields(tsSource, "QaLibrarySummary").length).toBeGreaterThan(5);
    expect(rustStructFields(qaRust, "QaLibrarySummary")).toContain("chunkCount");
  });

  it("后端 QA 结构的每个字段前端类型都有", () => {
    const missing: string[] = [];
    for (const name of ["QaLibrarySummary", "QaLibrary", "QaChunk", "QaParseStats"]) {
      const fe = new Set(tsTypeFields(tsSource, name));
      for (const field of rustStructFields(qaRust, name)) {
        if (!fe.has(field)) missing.push(`${name}.${field}`);
      }
    }
    expect(
      missing,
      `这些后端字段前端类型里没有，TS 消费方读不到：\n${missing.join("\n")}`,
    ).toEqual([]);
  });
});

describe("事件与容量契约", () => {
  it("事件名都是 hint:// 前缀且不含非法字符", async () => {
    const { HINT_EVENTS } = await import("../overlay/types");
    for (const name of Object.values(HINT_EVENTS)) {
      expect(name.startsWith("hint://")).toBe(true);
      expect(name).toMatch(/^[a-z0-9:/-]+$/);
    }
  });

  it("不透明度边界常量与浮层契约一致", () => {
    expect(MIN_OVERLAY_OPACITY).toBe(0.2);
    expect(MAX_OVERLAY_OPACITY).toBe(1);
  });

  it("代理默认跟随系统；显式 direct / manual 仍然生效", () => {
    // 默认 system：装了代理软件的机器不用手动配就能连上。
    expect(normalizeSettings({}).proxyMode).toBe("system");
    // 老配置里没有这个字段，同样按 system 处理。
    expect(normalizeSettings({ provider: "openai" }).proxyMode).toBe("system");
    // 显式选择必须被尊重——默认值改了不等于用户不能选直连。
    expect(normalizeSettings({ proxyMode: "direct" }).proxyMode).toBe("direct");
    expect(normalizeSettings({ proxyMode: "manual" }).proxyMode).toBe("manual");
    // 非法值回落默认。
    expect(normalizeSettings({ proxyMode: "bogus" }).proxyMode).toBe("system");
  });

  it("schemaVersion 必须原样透传（丢了会让后端重复迁移）", () => {
    // 后端靠它判断要不要跑一次性旧值修正；前端丢掉会让版本归零，
    // 下次加载重新迁移，把用户手动打开的内容保护强行关掉。
    expect(normalizeSettings({ schemaVersion: 1 }).schemaVersion).toBe(1);
    expect(normalizeSettings({ schemaVersion: 7 }).schemaVersion).toBe(7);
    // 缺失时给当前版本（1），而不是 0——0 会触发迁移。
    expect(normalizeSettings({}).schemaVersion).toBe(1);
    // 脏值同样回落当前版本。
    expect(normalizeSettings({ schemaVersion: "bad" }).schemaVersion).toBe(1);
  });

  it("QA 题库开关与路径：默认关/空，显式开启与路径原样透传", () => {
    expect(normalizeSettings({}).qaLibraryEnabled).toBe(false);
    expect(normalizeSettings({}).qaLibraryPath).toBe("");
    expect(normalizeSettings({ qaLibraryEnabled: true }).qaLibraryEnabled).toBe(
      true,
    );
    expect(
      normalizeSettings({ qaLibraryPath: "E:\\qa\\qa_index.json" }).qaLibraryPath,
    ).toBe("E:\\qa\\qa_index.json");
    // 向量开关 v2 预留：默认关，显式开可透传。
    expect(normalizeSettings({}).qaVectorEnabled).toBe(false);
    expect(normalizeSettings({ qaVectorEnabled: true }).qaVectorEnabled).toBe(
      true,
    );
  });

  it("normalizeQaBudget：合法值透传，越界钳位，脏值回落默认", () => {
    expect(normalizeQaBudget(1000)).toBe(1000);
    expect(normalizeQaBudget(900)).toBe(900);
    expect(normalizeQaBudget(100)).toBe(MIN_QA_MATCHED_BUDGET);
    expect(normalizeQaBudget(50)).toBe(MIN_QA_MATCHED_BUDGET);
    expect(normalizeQaBudget(9999)).toBe(4000);
    expect(normalizeQaBudget("1200")).toBe(1200);
    expect(normalizeQaBudget(Number.NaN)).toBe(DEFAULT_QA_MATCHED_BUDGET);
    expect(normalizeQaBudget("bad")).toBe(DEFAULT_QA_MATCHED_BUDGET);
    expect(normalizeQaBudget(null)).toBe(DEFAULT_QA_MATCHED_BUDGET);
    // normalizeSettings 走同一归一。
    expect(normalizeSettings({ qaMatchedBudget: 900 }).qaMatchedBudget).toBe(900);
    expect(normalizeSettings({ qaMatchedBudget: -5 }).qaMatchedBudget).toBe(
      MIN_QA_MATCHED_BUDGET,
    );
  });

  it("normalizeQaTopK：合法值透传，越界钳位，脏值回落默认", () => {
    expect(normalizeQaTopK(5)).toBe(5);
    expect(normalizeQaTopK(4)).toBe(4);
    expect(normalizeQaTopK(0)).toBe(1);
    expect(normalizeQaTopK(99)).toBe(10);
    expect(normalizeQaTopK(3.6)).toBe(4);
    expect(normalizeQaTopK(Number.NaN)).toBe(DEFAULT_QA_TOP_K);
    expect(normalizeQaTopK("bad")).toBe(DEFAULT_QA_TOP_K);
    expect(normalizeSettings({ qaTopK: 4 }).qaTopK).toBe(4);
  });

  it("normalizeQaMinScore：合法值透传，越界钳位，脏值回落默认", () => {
    expect(normalizeQaMinScore(0.5)).toBe(0.5);
    expect(normalizeQaMinScore(0.8)).toBe(0.8);
    expect(normalizeQaMinScore(-1)).toBe(0);
    expect(normalizeQaMinScore(99)).toBe(5);
    expect(normalizeQaMinScore(Number.NaN)).toBe(DEFAULT_QA_MIN_SCORE);
    expect(normalizeQaMinScore("bad")).toBe(DEFAULT_QA_MIN_SCORE);
    expect(normalizeSettings({ qaMinScore: 0.8 }).qaMinScore).toBe(0.8);
  });
});