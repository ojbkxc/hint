import { useCallback, useEffect, useRef, useState } from "react";
import { safeInvoke } from "../lib/tauri";
import {
  EMPTY_SETTINGS,
  normalizeBaseUrl,
  normalizeDevices,
  normalizeSettings,
  type FormAction,
  type Settings,
} from "./types";

/**
 * 「测试连接」的返回。
 *
 * 失败时**不能只返回 null**：结果卡要展示原因（Base URL 错、Key 错、网络不通），
 * 只写进底部固定栏的话用户视线要跳很远才看得到。
 */
export type TestConnectionResult = {
  text: string;
  model: string;
  error?: string;
};

/**
 * 设置表单状态与后端读写。
 * 读取失败时退回默认值并给出中文提示，不阻塞页面渲染。
 */
/**
 * @param sessionRunning 会话是否正在进行。会话启动时会把 settings 快照进
 * `shared.settings`，之后不再刷新——所以**会话中改代理/模型/协议不会影响当前
 * 会话**，要下次开始面试才生效。保存成功时如果会话在跑，必须把这件事说出来，
 * 否则用户改了代理看不到效果，只会以为「保存没用」。
 */
export function useSettingsForm(sessionRunning = false) {
  const [form, setForm] = useState<Settings>(EMPTY_SETTINGS);
  const [apiKey, setApiKey] = useState("");
  const [keySaved, setKeySaved] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const [action, setAction] = useState<FormAction>("");
  const [models, setModels] = useState<string[]>([]);
  // 模型列表请求序号：切换协议/Base URL 后，旧请求的响应必须丢弃。
  const modelsRequest = useRef(0);
  // 当前协议的最新值。保存/测试要等后端几十秒，回来时表单可能已经切到
  // 别的协议；用它可以判断「这次结果还能不能写回 UI」。渲染期赋值保证
  // 同一个事件循环里拿到的就是最新值（effect 会被推迟到下一个任务）。
  const providerRef = useRef<Settings["provider"]>(form.provider);
  providerRef.current = form.provider;
  // 最新表单快照：保存/测试要先等钥匙串与后端（几十毫秒到几百毫秒），回来时
  // 用户可能已经继续编辑。组装保存载荷、回写规范化值都以**发送这一刻**的表单
  // 为准，否则旧快照会把用户刚改的值覆盖掉（界面看起来保存成功，落盘的是旧值）。
  const formRef = useRef<Settings>(form);
  formRef.current = form;
  // 最新 Key 输入：保存/测试期间用户可能重新粘贴了另一把 Key，清空只能针对
  // 「已经提交的那一份」，不能把新粘的也一并清掉。
  const apiKeyRef = useRef(apiKey);
  apiKeyRef.current = apiKey;
  // 当前在途的 loadModels 请求序号：旧请求晚到时只丢弃自己的结果，不能把仍在
  // 途的新请求的 busy / action 一起清掉（否则按钮提前解禁、阶段文案错乱）。
  const modelsAction = useRef(0);

  useEffect(() => {
    let disposed = false;
    void (async () => {
      const settings = await safeInvoke<unknown>("get_settings");
      if (disposed) return;
      if (settings.ok) {
        setForm(normalizeSettings(settings.data));
      } else {
        setStatus(`读取配置失败：${settings.error}。已使用默认值。`);
      }
      // 配置损坏的提示由 Dashboard 统一拉取并渲染 banner（唯一调用点）。
      // 这里曾经也拉一次 config_corruption_notice，但 `settingsCorrupted`
      // 没有任何消费方——启动时白调两次、状态永远是死值，已删除。
      if (!disposed) setLoaded(true);
    })();
    return () => {
      disposed = true;
    };
  }, []);

  // 每个 provider 的 Key 是独立的：切换接口后必须重新查询，不能沿用上一个的结果。
  useEffect(() => {
    let disposed = false;
    setKeySaved(false);
    // 输入框里刚粘贴的 Key 属于旧协议，切协议后必须清空，否则会把 A 的
    // Key 存进 B（或拿去测试 B），必然认证失败。
    setApiKey("");
    // 模型列表来自上一个协议的接口，切换协议后不再适用，清空避免选错。
    modelsRequest.current += 1;
    setModels([]);
    void (async () => {
      const saved = await safeInvoke<unknown>("has_api_key", {
        provider: form.provider,
      });
      if (!disposed && saved.ok) setKeySaved(saved.data === true);
    })();
    return () => {
      disposed = true;
    };
  }, [form.provider]);

  // Base URL 变了（切预设或手改域名）后，上一接口拉到的模型名不再可信。
  //
  // 只在「实质变化」时作废：逐字输入时每个按键的 URL 都不同，但模型列表早已
  // 是空的——每次 setModels([]) 换一个新数组引用，等于每个按键都让设置页全量
  // 重渲染。规范化后相同（如只多/少一个尾斜杠）不视为变化；空列表直接跳过。
  const lastBaseUrl = useRef(form.baseUrl);
  useEffect(() => {
    const previous = lastBaseUrl.current;
    lastBaseUrl.current = form.baseUrl;
    if (
      normalizeBaseUrl(previous, form.provider) ===
      normalizeBaseUrl(form.baseUrl, form.provider)
    ) {
      return;
    }
    modelsRequest.current += 1;
    setModels((current) => (current.length === 0 ? current : []));
  }, [form.baseUrl, form.provider]);

  const patch = useCallback((next: Partial<Settings>) => {
    setForm((current) => ({ ...current, ...next }));
  }, []);

  async function hasKeyFor(provider: Settings["provider"]): Promise<boolean> {
    const saved = await safeInvoke<unknown>("has_api_key", { provider });
    const present = saved.ok && saved.data === true;
    // 查询期间可能已经切了协议：旧协议的结果不能写到新协议的 UI 上，
    // 否则新协议的面板会显示「已保存」，开始面试才发现没有 Key。
    if (providerRef.current === provider) setKeySaved(present);
    return present;
  }

  async function save() {
    setBusy(true);
    setAction("save");
    setStatus("");
    // 本次保存针对的协议；期间切协议后不能再把 Key/状态写到新协议头上。
    const providerAtStart = form.provider;
    // 发起时的快照：期间切了协议就用它（不能把新协议的表单按旧协议发出去）。
    const formAtStart = form;
    try {
      // 表单里填了 Key 就随「保存全部配置」一并保存，避免用户以为还要
      // 单独点一个 Key 保存按钮（该按钮已移除）。
      const pendingKey = apiKey.trim();
      if (pendingKey) {
        const savedKey = await safeInvoke("save_api_key", {
          provider: providerAtStart,
          key: pendingKey,
        });
        if (!savedKey.ok) {
          setStatus(`保存 API Key 失败：${savedKey.error}`);
          return false;
        }
        if (providerRef.current === providerAtStart) {
          // Key 已经落钥匙串：即便随后 save_settings 失败，Key 徽标也不能
          // 还显示「未保存」——那会让用户以为要重填 Key。
          setKeySaved(true);
          // 只清「提交的那一份」：期间用户粘了新 Key 就保留；切了协议时
          // 输入框里是新协议的 Key，更不能清。
          if (apiKeyRef.current.trim() === pendingKey) setApiKey("");
        }
      }
      // 以「发送这一刻」的表单为准：等待钥匙串期间用户改了 Base URL / 模型，
      // 随本次保存一并落盘，避免界面显示已保存、磁盘却还是旧值。期间切了
      // 协议则保持发起时的快照（新协议的表单尚未保存，也不能按旧协议发出去）。
      const formAtSend =
        providerRef.current === providerAtStart ? formRef.current : formAtStart;
      const settings: Settings = {
        ...formAtSend,
        baseUrl:
          normalizeBaseUrl(formAtSend.baseUrl, providerAtStart) ||
          formAtSend.baseUrl,
      };
      // 回写规范化结果的前提：协议没切，且 Base URL 仍是刚才规范化的那一份
      // （期间用户改了就不能用旧结果覆盖他的输入）。
      if (
        settings.baseUrl !== formAtSend.baseUrl &&
        providerRef.current === providerAtStart &&
        formRef.current.baseUrl === formAtSend.baseUrl
      ) {
        patch({ baseUrl: settings.baseUrl });
      }
      const result = await safeInvoke("save_settings", { settings });
      if (!result.ok) {
        // 后端 save_settings 的所有错误都以「保存配置失败：」开头，
        // 这里再拼一次前缀会出现「保存失败：保存配置失败：…」。
        setStatus(result.error);
        return false;
      }
      const present = await hasKeyFor(providerAtStart);
      // 会话在跑时明确说明「本场不生效」：settings 在 start_session 时已快照，
      // 改代理/模型/协议只影响下一次会话。不说清楚，用户会以为保存失败。
      const lateNote = sessionRunning
        ? "；代理、模型、协议与音频设备对正在进行的这场面试不生效（会话启动时已固定），结束后重新开始面试才用新配置"
        : "";
      // 协议可能在 save_settings 或复查 Key 的等待期间被切走：本条提示针对
      // 发起时的协议，不能声称「当前协议已保存」。
      if (providerRef.current !== providerAtStart) {
        setStatus(
          `已按「${providerLabel(providerAtStart)}」保存配置；期间切换了协议，当前协议尚未保存，请再点一次「保存全部配置」。`,
        );
        return true;
      }
      setStatus(
        present
          ? `配置已保存${lateNote}。`
          : `配置已保存${lateNote}。但当前接口还没有保存 API Key，开始面试会失败。请在上方填入 Key 并点「保存全部配置」。`,
      );
      return true;
    } finally {
      setBusy(false);
      setAction("");
    }
  }

  async function loadModels(): Promise<void> {
    setBusy(true);
    setAction("models");
    setStatus("");
    const requestId = ++modelsRequest.current;
    modelsAction.current = requestId;
    try {
      // 用当前表单（含未保存的 baseUrl / Key）直接拉取，不需要先保存。
      const pendingKey = apiKey.trim();
      const result = await safeInvoke<unknown>("fetch_models", {
        settings: {
          ...form,
          baseUrl: normalizeBaseUrl(form.baseUrl, form.provider) || form.baseUrl,
        },
        apiKey: pendingKey,
      });
      // 请求期间切换了协议/Base URL：这批模型不属于当前配置，直接丢弃。
      if (modelsRequest.current !== requestId) return;
      if (!result.ok) {
        // 后端错误已带「拉取模型列表失败：」前缀，避免重复拼接。
        const prefix = "拉取模型列表失败：";
        const detail = result.error.startsWith(prefix)
          ? result.error.slice(prefix.length)
          : result.error;
        setStatus(`拉取模型列表失败：${detail}`);
        return;
      }
      // 后端保证返回字符串数组，但前端仍做类型防御：异常响应不应让设置页报错。
      const raw = Array.isArray(result.data) ? result.data : [];
      const list = Array.from(
        new Set(
          raw
            .filter((item): item is string => typeof item === "string")
            .map((item) => item.trim())
            .filter((item) => item !== ""),
        ),
      );
      setModels(list);
      setStatus(
        list.length
          ? `已获取 ${list.length} 个可用模型，可在模型名处下拉选择`
          : "接口没有返回可用模型，请手动填写模型名",
      );
    } finally {
      // 只有「最新一次」loadModels 才能复位 busy/action：旧请求晚到时如果直接
      // 复位，仍在途的新请求会被误标成空闲（按钮提前解禁、阶段文案消失）。
      if (modelsAction.current === requestId) {
        setBusy(false);
        setAction("");
      }
    }
  }

  async function testConnection(): Promise<TestConnectionResult> {
    setBusy(true);
    setAction("test");
    setStatus("");
    const providerAtStart = form.provider;
    try {
      // 把当前表单一起发过去：改了 baseUrl/model 不保存也能直接测。
      // 表单里刚输入、尚未保存的 Key 也直接带上，不需要先点「保存」。
      const pendingKey = apiKey.trim();
      const result = await safeInvoke<unknown>("test_llm", {
        prompt: "请用一句话介绍你自己，并确认你能正常工作。",
        settings: {
          ...form,
          baseUrl: normalizeBaseUrl(form.baseUrl, form.provider) || form.baseUrl,
        },
        apiKey: pendingKey,
      });
      if (!result.ok) {
        // 后端返回的已是「模型连接失败：…」，去掉外层前缀避免重复。
        const prefix = "模型连接失败：";
        const detail = result.error.startsWith(prefix)
          ? result.error.slice(prefix.length)
          : result.error;
        setStatus(`连接失败：${detail}`);
        // 结果卡需要「为什么失败」：Base URL 错 / Key 错 / 网络不通，用户看底栏
        // 太远。这里把原因一并返回（见 ModelCard 的结果卡）。
        return { text: "", model: "", error: detail };
      }
      const data = result.data as { text?: string; model?: string } | null;
      const text = typeof data?.text === "string" ? data.text : "";
      const model = typeof data?.model === "string" ? data.model : form.model;
      // 测试期间切了协议：这份结果属于旧协议，不能把 Key 状态写到新协议上，
      // 也不能清掉用户为新协议刚粘的 Key。
      if (providerRef.current !== providerAtStart) {
        setStatus(
          `连接成功，模型：${model}（测试用的是「${providerLabel(providerAtStart)}」，期间已切换协议，未自动保存 Key）`,
        );
        return { text, model };
      }
      // 测试成功且表单里有 Key：顺手保存，减少「测通了但没存」的第二次操作。
      if (pendingKey) {
        const savedKey = await safeInvoke("save_api_key", {
          provider: providerAtStart,
          key: pendingKey,
        });
        if (savedKey.ok) {
          // 保存 Key 也可能很慢：只清「提交的那一份」，期间用户重新粘的
          // Key、或切协议后粘的新 Key 都必须保留。
          if (
            providerRef.current === providerAtStart &&
            apiKeyRef.current.trim() === pendingKey
          ) {
            setApiKey("");
          }
          await hasKeyFor(providerAtStart);
          if (providerRef.current !== providerAtStart) {
            // 等待期间切了协议：Key 保存到了发起测试的协议，当前协议没有。
            setStatus(
              `连接成功，模型：${model}；API Key 已保存到「${providerLabel(providerAtStart)}」。期间切换了协议，当前协议未保存 Key。`,
            );
          } else {
            setStatus(`连接成功，模型：${model}；API Key 已保存`);
          }
          return { text, model };
        }
        setStatus(`连接成功，模型：${model}；但保存 API Key 失败：${savedKey.error}`);
        return { text, model };
      }
      setStatus(`连接成功，模型：${model}`);
      return { text, model };
    } finally {
      setBusy(false);
      setAction("");
    }
  }

  async function loadDevices() {
    const result = await safeInvoke<unknown>("list_audio_devices");
    if (!result.ok) {
      return { inputs: [], outputs: [], error: result.error };
    }
    return {
      inputs: normalizeDevices(result.data, "inputs"),
      outputs: normalizeDevices(result.data, "outputs"),
      error: "",
    };
  }

  return {
    form,
    apiKey,
    setApiKey,
    keySaved,
    loaded,
    status,
    setStatus,
    busy,
    action,
    patch,
    save,
    testConnection,
    loadModels,
    models,
    loadDevices,
  };
}

/** 协议中文短名；只在提示文案里用，与设置页下拉的写法保持一致。 */
function providerLabel(provider: Settings["provider"]): string {
  switch (provider) {
    case "anthropic":
      return "Anthropic Messages";
    case "gemini":
      return "Gemini generateContent";
    default:
      return "OpenAI 兼容";
  }
}
