import { isRecord } from "../lib/data";

export type Provider = "openai" | "anthropic" | "gemini";
export type AnswerStyle = "pointed" | "concise" | "outline";
export type TriggerMode = "auto" | "manual";

/**
 * 面试采集模式：视频 / 电话。
 *
 * - 视频（默认）：双通道采集——系统声（面试官）+ 麦克风（我）物理分离。
 * - 电话：单通道采集，双方声音混在一个麦克风里，靠静默轮换判断这一轮归谁。
 *
 * 与 Rust 侧 `settings::InterviewMode` 一一对应，小写字面量。
 */
export type InterviewMode = "video" | "phone";
export const INTERVIEW_MODES: InterviewMode[] = ["video", "phone"];
export const DEFAULT_INTERVIEW_MODE: InterviewMode = "video";

/** 出网代理模式：直连 / 跟随系统 / 手填。 */
export type ProxyMode = "direct" | "system" | "manual";
export const PROXY_MODES: ProxyMode[] = ["direct", "system", "manual"];

/**
 * 界面主题：配置页与浮层共用一份设置。
 *
 * 浅色 = 白底黑字（现状），深色 = 黑底白字。默认浅色：老配置里没有这个
 * 字段，读到就按浅色渲染，观感与升级前完全一致。
 */
export type Theme = "light" | "dark";
export const DEFAULT_THEME: Theme = "light";

/**
 * 语音识别语言提示——**兼容字段，已不对用户暴露**。
 *
 * 实测该参数对 SenseVoice 基本无效：同一段中文音频，auto/zh/en/ja/ko/yue
 * 六个值输出逐字相同，强制 ja/ko 也照样输出中文。所以设置页那个下拉框已移除，
 * 这里保留类型只为让配置读写不丢字段（后端字段也在）。
 */
export type SttLanguage = "zh" | "en" | "ja" | "ko" | "yue" | "auto";
export const STT_LANGUAGES: SttLanguage[] = ["zh", "en", "ja", "ko", "yue", "auto"];
export const DEFAULT_STT_LANGUAGE: SttLanguage = "zh";

/** 设置页当前正在进行的操作，用于给对应按钮显示准确的阶段文案。 */
export type FormAction = "" | "save" | "test" | "models";

/** 浮层位置与大小（逻辑像素）。与 Rust 侧 `OverlayBounds` 一一对应。 */
export type OverlayBounds = {
  x: number;
  y: number;
  width: number;
  height: number;
};

/** 一条整理好的事实（与 Rust 侧 `profile::Fact` 一一对应）。 */
export type ProfileFact = {
  kind: "basics" | "skill" | "project" | "story" | "qa";
  text: string;
  tags: string[];
};

/** 整理后的个人档案。`null` = 没整理过，走「简历/项目资料整段发送」的老路径。 */
export type Profile = {
  organizedAt: number;
  sources: string[];
  facts: ProfileFact[];
};

/** 检索预览结果（与 Rust 侧 `profile::Retrieval` 对应）。 */
export type ProfileRetrieval = {
  always: string;
  matched: string;
  matchedIndices: number[];
};

/** QA 块类型：与 Rust 侧 `QaChunkType` 对应。`checklist` / `header` 是常驻块（固定注入、不检索）。 */
export type QaChunkType = "qa_pair" | "checklist" | "header";

/**
 * 题库解析一致性统计（与 Rust 侧 `QaParseStats` 一一对应，camelCase）。
 *
 * 解析器切块出错时不会报错，只会安静地切出错误的块；这组统计是界面上
 * 「提示用户检查源文档格式」的唯一依据（编号断点、空答案比例）。
 */
export type QaParseStats = {
  numberingContinuous: boolean;
  numberingGaps: number;
  emptyAnswers: number;
  emptyAnswerRatio: number;
};

/** 一个 QA 块：一问一答，或常驻的检查清单 / 整理原则。 */
export type QaChunk = {
  docId: string;
  sourceFile: string;
  chunkType: QaChunkType;
  chapterName: string;
  chapterIndex: number;
  questionNo: string;
  questionText: string;
  answerText: string;
  themeTags: string[];
  checklistItems: { key: string; text: string }[];
};

/** QA 库：一份面试题文档的确定性解析产物（无 LLM 环节）。 */
export type QaLibrary = {
  docId: string;
  sourceFile: string;
  chunks: QaChunk[];
  /** 解析一致性统计；旧库文件没有该字段时后端补默认值（视为连续、无空答案）。 */
  parseStats: QaParseStats;
};

/** QA 检索预览结果：与 Rust 侧 `QaRetrieval` 对应（常驻 + 命中两段式）。 */
export type QaRetrieval = {
  always: string;
  matched: string;
  matchedIndices: number[];
};

/** QA 库摘要（导入 / 保存结果的展示数据）。 */
export type QaLibrarySummary = {
  docId: string;
  sourceFile: string;
  sourcePath: string;
  chunkCount: number;
  qaPairCount: number;
  checklistCount: number;
  headerCount: number;
  alwaysChars: number;
  totalChars: number;
  /** 解析一致性统计（编号连续性 / 空答案比例），界面据此提示检查源文档。 */
  parseStats: QaParseStats;
};

/** 面试题文件导入结果：摘要 + 解析出的库（表单持有，确认后保存落盘）。 */
export type QaLibraryImport = {
  summary: QaLibrarySummary;
  library: QaLibrary;
  /** 已落盘的 QA 库相对本次源文件是否过期；null = 没有已落盘的库。 */
  previousStale: boolean | null;
};

/** QA 库保存结果。 */
export type QaLibrarySaved = {
  summary: QaLibrarySummary;
  /** 实际写入的 qa_index 文件路径（已回写进配置）。 */
  path: string;
};

export type Settings = {
  provider: Provider;
  baseUrl: string;
  model: string;
  resume: string;
  projects: string;
  /** 简历/项目资料最后一次修改的时间（毫秒时间戳）；0 表示未知。 */
  materialsChangedAt: number;
  answerStyle: AnswerStyle;
  triggerMode: TriggerMode;
  /** 面试采集模式：视频（双通道，默认）/ 电话（单通道静默轮换）。下次会话启动生效。 */
  interviewMode: InterviewMode;
  /** 后端尚未实现时保留空字符串。 */
  micDevice: string;
  outputDevice: string;
  /** 浮层背景不透明度，0.2–1.0（默认 0.88）。文字始终不透明。 */
  overlayOpacity: number;
  /** 浮层字号缩放，0.8–3（默认 1.0）。只缩放答案（含历史答案），转录与问题行固定大小。 */
  overlayFontScale: number;
  /**
   * 浮层是否从屏幕捕获中排除（**默认 false**）。
   *
   * 开启后部分会议软件共享屏幕时会显示成黑块（比被看到更尴尬），还有一类
   * 捕获方式完全拦不住，所以默认关；需要时由用户在设置页自行开启并先自测。
   */
  overlayContentProtected: boolean;
  /**
   * 界面主题：配置页与浮层都跟随（**默认 light**）。
   *
   * 浅色 = 白底黑字（升级前的观感），深色 = 黑底白字。浮层是透明置顶窗口，
   * 两套主题各自给自己的底色与文字色，答案压在任何视频画面上都要能照着念。
   */
  theme: Theme;
  /** 出网代理模式。装代理软件的用户要靠它连模型接口。 */
  proxyMode: ProxyMode;
  /** 手填代理地址（仅 manual 生效），如 http://127.0.0.1:7890。 */
  proxyUrl: string;
  /** 语音识别语言提示（默认 zh）。 */
  sttLanguage: SttLanguage;
  /**
   * 配置结构版本（后端迁移用）。
   *
   * **必须原样透传**：后端靠它判断要不要跑一次性的旧值修正。前端若把它丢掉，
   * 保存后版本变 0，下次加载会重新迁移一遍——用户手动打开的内容保护会被
   * 强行关掉（真机验证时发现过这个连带问题）。
   */
  /**
   * 用户调整过的浮层位置与大小（逻辑像素）。`null` = 没调整过，按默认几何摆。
   *
   * 前端只透传、不编辑：这是窗口层自己记的状态。但**必须带在类型与
   * normalizeSettings 里**——否则保存配置时会被整体重建的对象丢掉，
   * 用户调过的浮层位置下次启动就白丢了（`schemaVersion` 踩过同样的坑）。
   */
  overlayBounds: OverlayBounds | null;
  /**
   * 整理后的个人档案。
   *
   * 与 `overlayBounds` 同理：前端**只透传、不编辑**，但必须带在类型与
   * normalizeSettings 里——保存配置时用整个对象覆盖，丢了它就白整理了。
   */
  profile: Profile | null;
  /**
   * QA 题库开关（**默认关**）。
   *
   * 关（或库文件缺失/损坏/为空）时不注入任何 QA 段，装配行为与升级前逐字节一致。
   * 开启后：profile 非空走「header + QA 常驻段 + 相关经历 + 参考问答」分层拼接；
   * profile 空时用 QA 检索替代全量注入（首字延迟最大单点收益）。
   */
  qaLibraryEnabled: boolean;
  /** QA 库文件（qa_index.json）路径，由后端 `qa_library_save` 写入并回写。空串 = 未导入。 */
  qaLibraryPath: string;
  /** QA 检索段（命中问答）字符预算，默认 1000（报告口径 900–1100）。 */
  qaMatchedBudget: number;
  /** QA 检索 top-k，默认 5（报告口径 4–5）。 */
  qaTopK: number;
  /** QA 检索最小分阈值，默认 0.5：低于该分的块不注入（宁可 0 命中自答）。 */
  qaMinScore: number;
  /** 向量检索开关（**v2 预留，默认关**）：v1 是纯关键词检索，此开关当前不改变检索行为。 */
  qaVectorEnabled: boolean;
  schemaVersion: number;
};

export type ChatResponse = { text: string; model: string };

export type AudioDevice = { id: string; name: string };
export type AudioDevices = { inputs: AudioDevice[]; outputs: AudioDevice[] };

export const PRESETS: Array<{
  label: string;
  provider: Provider;
  baseUrl: string;
  model: string;
}> = [
  {
    label: "DeepSeek",
    provider: "openai",
    baseUrl: "https://api.deepseek.com/v1",
    model: "deepseek-chat",
  },
  {
    label: "OpenAI",
    provider: "openai",
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-4o-mini",
  },
  {
    label: "通义千问",
    provider: "openai",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    model: "qwen-plus",
  },
  {
    label: "Claude",
    provider: "anthropic",
    baseUrl: "https://api.anthropic.com",
    model: "claude-sonnet-5-5",
  },
  {
    label: "Gemini",
    provider: "gemini",
    baseUrl: "https://generativelanguage.googleapis.com",
    model: "gemini-2.5-flash",
  },
];

export const DEFAULT_OVERLAY_OPACITY = 0.88;
export const MIN_OVERLAY_OPACITY = 0.2;
export const MAX_OVERLAY_OPACITY = 1;

/** 浮层字号缩放的默认值与上下限（1.0 = 现状大小）。 */
export const DEFAULT_OVERLAY_FONT_SCALE = 1;
export const MIN_OVERLAY_FONT_SCALE = 0.8;
export const MAX_OVERLAY_FONT_SCALE = 3;

/**
 * 浮层内容保护默认**关**。
 *
 * 真机实测三条捕获路径行为完全不同：GDI 下正确排除；PrintWindow+
 * PW_RENDERFULLCONTENT 下变成**纯黑块**（腾讯会议类软件共享屏幕时看到的就是
 * 这个黑框）；旧式 PrintWindow 完全绕过保护、内容原样可见。
 * 开了反而暴露「在用工具」，所以默认关；需要时用户自己开并先在本地试过。
 */
export const DEFAULT_OVERLAY_CONTENT_PROTECTED = false;

/**
 * QA 检索参数默认值与上下限。
 *
 * 默认值与 Rust 侧检索内置口径同源（`QA_MATCHED_CHAR_BUDGET` /
 * `DEFAULT_QA_TOP_K` / `MIN_SCORE`），保证「配置缺省」与「检索内置默认」不漂移；
 * 归一函数把脏值钳回合法区间，不让非法值进表单、更不让它们进配置。
 */
export const DEFAULT_QA_MATCHED_BUDGET = 1000;
export const MIN_QA_MATCHED_BUDGET = 100;
export const MAX_QA_MATCHED_BUDGET = 4000;

export const DEFAULT_QA_TOP_K = 5;
export const MIN_QA_TOP_K = 1;
export const MAX_QA_TOP_K = 10;

export const DEFAULT_QA_MIN_SCORE = 0.5;
export const MIN_QA_MIN_SCORE = 0;
export const MAX_QA_MIN_SCORE = 5;

/** QA 检索段预算归一：非有限数回落默认，越界钳位，小数取整。 */
export function normalizeQaBudget(raw: unknown): number {
  const parsed =
    typeof raw === "number"
      ? raw
      : typeof raw === "string" && raw.trim() !== ""
        ? Number(raw)
        : Number.NaN;
  if (!Number.isFinite(parsed)) return DEFAULT_QA_MATCHED_BUDGET;
  return Math.min(
    MAX_QA_MATCHED_BUDGET,
    Math.max(MIN_QA_MATCHED_BUDGET, Math.round(parsed)),
  );
}

/** QA top-k 归一：非有限数回落默认，越界钳位，小数取整。 */
export function normalizeQaTopK(raw: unknown): number {
  const parsed =
    typeof raw === "number"
      ? raw
      : typeof raw === "string" && raw.trim() !== ""
        ? Number(raw)
        : Number.NaN;
  if (!Number.isFinite(parsed)) return DEFAULT_QA_TOP_K;
  return Math.min(
    MAX_QA_TOP_K,
    Math.max(MIN_QA_TOP_K, Math.round(parsed)),
  );
}

/** QA 最小分阈值归一：非有限数回落默认，越界钳位（保留一位小数以内的精度）。 */
export function normalizeQaMinScore(raw: unknown): number {
  const parsed =
    typeof raw === "number"
      ? raw
      : typeof raw === "string" && raw.trim() !== ""
        ? Number(raw)
        : Number.NaN;
  if (!Number.isFinite(parsed)) return DEFAULT_QA_MIN_SCORE;
  return Math.min(MAX_QA_MIN_SCORE, Math.max(MIN_QA_MIN_SCORE, parsed));
}

/**
 * Base URL 规范化：把用户常见的各种写法统一成后端能直接拼接的形态。
 *
 * - 缺协议头时补 `https://`；
 * - 误贴完整端点（`/chat/completions`、`/messages`、`:generateContent`）时剥掉；
 * - OpenAI 兼容协议在没有版本段时补 `/v1`；
 * - Anthropic / Gemini 保持域名（后端会自动补 `/v1`、`/v1beta`）。
 */
export function normalizeBaseUrl(raw: string, provider: Provider): string {
  let url = raw.trim();
  if (!url) return "";
  if (!/^https?:\/\//i.test(url)) url = `https://${url}`;
  url = url.replace(/\/+$/, "");
  url = url
    .replace(/\/chat\/completions$/i, "")
    .replace(/\/messages$/i, "")
    .replace(/:(stream)?generateContent$/i, "")
    .replace(/\/models\/[^/]*$/i, "");
  url = url.replace(/\/+$/, "");
  if (!url) return "";
  if (provider === "openai" && !hasVersionSuffix(url)) {
    return `${url}/v1`;
  }
  return url;
}

/** 路径最后一段是否形如 v1 / v2 / v1beta 的版本段。 */
function hasVersionSuffix(url: string): boolean {
  const last = url.split("/").pop() ?? "";
  return /^v\d/i.test(last);
}

/**
 * 根据域名自动识别协议；识别不出来时返回 null（保持用户当前选择）。
 * 只识别特征明确的域名，避免把自建网关误判成其他协议。
 */
export function detectProvider(raw: string): Provider | null {
  const url = raw.trim();
  if (!url) return null;
  let host = "";
  try {
    host = new URL(/^https?:\/\//i.test(url) ? url : `https://${url}`).hostname;
  } catch {
    return null;
  }
  const hostname = host.toLowerCase();
  if (matchesHost(hostname, "anthropic.com")) return "anthropic";
  if (matchesHost(hostname, "generativelanguage.googleapis.com")) return "gemini";
  const openaiHosts = [
    "openai.com",
    "deepseek.com",
    "dashscope.aliyuncs.com",
    "bigmodel.cn",
    "moonshot.cn",
    "siliconflow.cn",
    "localhost",
    "127.0.0.1",
  ];
  if (openaiHosts.some((domain) => matchesHost(hostname, domain))) return "openai";
  return null;
}

function matchesHost(hostname: string, domain: string): boolean {
  return hostname === domain || hostname.endsWith(`.${domain}`);
}

/** 不透明度统一 clamp；非数字或越界值一律回落默认值。 */
export function normalizeOpacity(raw: unknown): number {
  const parsed =
    typeof raw === "number"
      ? raw
      : typeof raw === "string" && raw.trim() !== ""
        ? Number(raw)
        : Number.NaN;
  if (!Number.isFinite(parsed)) return DEFAULT_OVERLAY_OPACITY;
  return Math.min(MAX_OVERLAY_OPACITY, Math.max(MIN_OVERLAY_OPACITY, parsed));
}

/** 浮层字号缩放归一：非法值回落 1.0，越界钳到 0.8–3。 */
/**
 * 把配置里的浮层几何归一成可用值。
 *
 * 与 Rust 侧 `OverlayBounds::is_sane()` 同一套判据：非有限数、尺寸过小都当作
 * 「没有记录」。两边判据不一致会出现「Rust 认为可用、前端认为不可用」的漂移。
 */
export function normalizeOverlayBounds(raw: unknown): OverlayBounds | null {
  if (!isRecord(raw)) return null;
  const num = (key: string): number | null => {
    const v = raw[key];
    return typeof v === "number" && Number.isFinite(v) ? v : null;
  };
  const x = num("x");
  const y = num("y");
  const width = num("width");
  const height = num("height");
  if (x === null || y === null || width === null || height === null) return null;
  if (width < 120 || height < 80) return null;
  return { x, y, width, height };
}

export function normalizeFontScale(raw: unknown): number {
  const parsed =
    typeof raw === "number"
      ? raw
      : typeof raw === "string" && raw.trim() !== ""
        ? Number(raw)
        : Number.NaN;
  if (!Number.isFinite(parsed)) return DEFAULT_OVERLAY_FONT_SCALE;
  return Math.min(
    MAX_OVERLAY_FONT_SCALE,
    Math.max(MIN_OVERLAY_FONT_SCALE, parsed),
  );
}

/**
 * 主题归一：只认 `"light"` / `"dark"`，其余（含字段缺失）回落浅色。
 *
 * 这里不做「跟随系统」的猜测：默认值必须与 README 和产品负责人的口径一致，
 * 系统偏好随时间变化会让同一份配置在两个窗口上渲染出不同主题。
 */
export function normalizeTheme(raw: unknown): Theme {
  return raw === "dark" ? "dark" : DEFAULT_THEME;
}

export const EMPTY_SETTINGS: Settings = {
  provider: "openai",
  baseUrl: "",
  model: "",
  resume: "",
  projects: "",
  materialsChangedAt: 0,
  answerStyle: "pointed",
  triggerMode: "auto",
  interviewMode: DEFAULT_INTERVIEW_MODE,
  micDevice: "",
  outputDevice: "",
  overlayOpacity: DEFAULT_OVERLAY_OPACITY,
  overlayFontScale: DEFAULT_OVERLAY_FONT_SCALE,
  overlayContentProtected: DEFAULT_OVERLAY_CONTENT_PROTECTED,
  theme: DEFAULT_THEME,
  proxyMode: "system",
  proxyUrl: "",
  sttLanguage: DEFAULT_STT_LANGUAGE,
  overlayBounds: null,
  profile: null,
  // QA 题库默认全关：不启用、无路径，预算/top-k/阈值走检索内置默认，向量开关为 v2 预留。
  qaLibraryEnabled: false,
  qaLibraryPath: "",
  qaMatchedBudget: DEFAULT_QA_MATCHED_BUDGET,
  qaTopK: DEFAULT_QA_TOP_K,
  qaMinScore: DEFAULT_QA_MIN_SCORE,
  qaVectorEnabled: false,
  schemaVersion: 1,
};

/** 后端返回的 settings 可能还是 M0 形状，缺设备字段时补空。 */
export function normalizeSettings(raw: unknown): Settings {
  if (typeof raw !== "object" || raw === null) return { ...EMPTY_SETTINGS };
  const value = raw as Record<string, unknown>;
  const str = (key: string) =>
    typeof value[key] === "string" ? (value[key] as string) : "";
  /** 非负有限数；缺省或非法时取 `fallback`（时间戳字段用）。 */
  const stamp = (key: string, fallback: number): number => {
    const v = value[key];
    return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : fallback;
  };
  const provider =
    value.provider === "anthropic" || value.provider === "gemini"
      ? value.provider
      : "openai";
  return {
    provider,
    baseUrl: str("baseUrl"),
    model: str("model"),
    resume: str("resume"),
    projects: str("projects"),
    materialsChangedAt: stamp("materialsChangedAt", 0),
    answerStyle:
      value.answerStyle === "outline"
        ? "outline"
        : value.answerStyle === "concise"
          ? "concise"
          : "pointed",
    triggerMode: value.triggerMode === "manual" ? "manual" : "auto",
    // 白名单校验：只认 video / phone，字段缺失（老配置）= 视频，行为与升级前一致。
    interviewMode: value.interviewMode === "phone" ? "phone" : "video",
    micDevice: str("micDevice"),
    outputDevice: str("outputDevice"),
    overlayOpacity: normalizeOpacity(
      value.overlayOpacity ?? value.overlay_opacity,
    ),
    overlayFontScale: normalizeFontScale(
      value.overlayFontScale ?? value.overlay_font_scale,
    ),
    // 白名单校验：只有显式 true 才开启。缺字段（老配置）回落默认值 false，
    // 与 DEFAULT_OVERLAY_CONTENT_PROTECTED / EMPTY_SETTINGS 保持一致——
    // 旧写法 `!== false` 会把「缺字段」当成 true，与默认值自相矛盾。
    overlayContentProtected:
      (value.overlayContentProtected ?? value.overlay_content_protected) === true,
    // 主题字段缺失（老配置）= 浅色，与升级前的观感一致。
    theme: normalizeTheme(value.theme),
    // 默认跟随系统：装了代理软件的机器不用手动配就能连上。
    // 只有显式 "direct" 才算直连；字段缺失（老配置）= 跟随系统，
    // 而没装代理软件的机器上「跟随系统」探测不到代理，实际等价于直连。
    proxyMode:
      value.proxyMode === "direct" || value.proxyMode === "manual"
        ? value.proxyMode
        : "system",
    proxyUrl: str("proxyUrl"),
    // 白名单校验：后端只接受这几种，前端也不让脏值进表单。
    sttLanguage: (STT_LANGUAGES as string[]).includes(str("sttLanguage"))
      ? (str("sttLanguage") as SttLanguage)
      : DEFAULT_STT_LANGUAGE,
    // 原样透传：丢了这个值，保存后后端会重新迁移一遍。
    schemaVersion:
      typeof value.schemaVersion === "number" ? value.schemaVersion : 1,
    // 同样原样透传：这是窗口层记下的用户调整，前端不编辑，但**不能丢**——
    // 保存配置时会用这个对象整体覆盖，丢了用户调过的浮层位置下次启动就白丢。
    overlayBounds: normalizeOverlayBounds(
      value.overlayBounds ?? value.overlay_bounds,
    ),
    // 同理原样透传：丢了它，保存配置后整理好的档案就没了。
    profile: normalizeProfile(value.profile),
    // QA 题库字段：默认全关（行为与升级前一致）；预算/top-k/阈值做白名单钳位，
    // 脏值（字符串脏输入、越界、NaN）一律回落默认，不让非法值进表单与配置。
    qaLibraryEnabled:
      (value.qaLibraryEnabled ?? value.qa_library_enabled) === true,
    qaLibraryPath: str("qaLibraryPath") || str("qa_library_path"),
    qaMatchedBudget: normalizeQaBudget(
      value.qaMatchedBudget ?? value.qa_matched_budget,
    ),
    qaTopK: normalizeQaTopK(value.qaTopK ?? value.qa_top_k),
    qaMinScore: normalizeQaMinScore(value.qaMinScore ?? value.qa_min_score),
    qaVectorEnabled: (value.qaVectorEnabled ?? value.qa_vector_enabled) === true,
  };
}

/**
 * 把后端返回的档案归一成可用值。
 *
 * 判据与 Rust 侧保持一致（不认识的 kind 直接丢、空正文丢），否则会出现
 * 「Rust 认为有 12 条、前端只显示 9 条」的漂移。
 */
export function normalizeProfile(raw: unknown): Profile | null {
  if (!isRecord(raw)) return null;
  const rawFacts = raw.facts;
  if (!Array.isArray(rawFacts)) return null;
  const kinds = new Set(["basics", "skill", "project", "story", "qa"]);
  const facts: ProfileFact[] = [];
  for (const item of rawFacts) {
    if (!isRecord(item)) continue;
    const kind = typeof item.kind === "string" ? item.kind : "";
    const text = typeof item.text === "string" ? item.text.trim() : "";
    if (!kinds.has(kind) || !text) continue;
    const tags = Array.isArray(item.tags)
      ? item.tags.filter((tag): tag is string => typeof tag === "string")
      : [];
    facts.push({ kind: kind as ProfileFact["kind"], text, tags });
  }
  if (facts.length === 0) return null;
  const sources = Array.isArray(raw.sources)
    ? raw.sources.filter((name): name is string => typeof name === "string")
    : [];
  return {
    organizedAt: typeof raw.organizedAt === "number" ? raw.organizedAt : 0,
    sources,
    facts,
  };
}

/** list_audio_devices 的返回值可能是 {inputs,outputs} 或纯数组，统一成数组。 */
export function normalizeDevices(
  raw: unknown,
  kind: "inputs" | "outputs",
): AudioDevice[] {
  if (Array.isArray(raw)) return normalizeDeviceList(raw);
  if (typeof raw !== "object" || raw === null) return [];
  return normalizeDeviceList((raw as Record<string, unknown>)[kind]);
}

function normalizeDeviceList(raw: unknown): AudioDevice[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((item, index) => {
      if (typeof item === "string") return { id: item, name: item };
      if (typeof item === "object" && item !== null) {
        const value = item as Record<string, unknown>;
        const id =
          typeof value.id === "string"
            ? value.id
            : typeof value.deviceId === "string"
              ? value.deviceId
              : "";
        const name =
          typeof value.name === "string"
            ? value.name
            : typeof value.label === "string"
              ? value.label
              : id;
        return { id: id || `device-${index}`, name: name || `设备 ${index + 1}` };
      }
      return { id: `device-${index}`, name: `设备 ${index + 1}` };
    })
    .filter((device) => device.id !== "");
}