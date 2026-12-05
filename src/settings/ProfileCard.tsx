import { useEffect, useRef, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { describeError, isTauri, safeInvoke } from "../lib/tauri";
import type { InvokeResult } from "../lib/tauri";
import type { ProfileFact, ProfileRetrieval, Settings } from "./types";
import { deriveStatusTone, statusToneClass } from "./statusTone";

/** 与后端提示词截断保持一致：简历与项目资料各最多 25000 字。 */
const IMPORT_LIMIT = 25000;

type Props = {
  form: Settings;
  patch: (next: Partial<Settings>) => void;
};

type ImportField = "resume" | "projects";

/**
 * 发起整理时的表单快照，用于识别「整理期间用户改过东西」。
 *
 * `resume` / `projects` 只在「用当前资料整理」时记录：选文件整理的结果基于
 * 磁盘文档，与文本框无关，不应因为用户顺手改简历就丢弃结果。
 */
type OrganizeSnapshot = {
  profile: Settings["profile"];
  resume?: string;
  projects?: string;
};

/**
 * 字数统计。
 *
 * 可见数字每击键都更新（用户要即时反馈），但 `aria-live` 不能跟着每击键
 * 播报——读屏用户打一段字会被「1 / 25000、2 / 25000…」反复打断。播报区
 * 单独做 800ms 去抖：停手后才读一次当前字数与超限状态。
 */
function CharCount({
  label,
  value,
  limit,
}: {
  label: string;
  value: number;
  limit: number;
}) {
  const [announced, setAnnounced] = useState(value);
  useEffect(() => {
    const timer = window.setTimeout(() => setAnnounced(value), 800);
    return () => window.clearTimeout(timer);
  }, [value]);
  return (
    <>
      <p className={`char-count${value > limit ? " is-over" : ""}`}>
        {value} / {limit}
      </p>
      <span className="visually-hidden" aria-live="polite">
        {label} {announced} 字，上限 {limit} 字
        {announced > limit ? "，已超出上限，超出部分会被截断" : ""}
      </span>
    </>
  );
}

/**
 * 把 `organizedAt` 渲染成「上次整理于 …」。
 *
 * `organizedAt` 的语义是 **0 = 未知**（旧档案没有这个字段时前端归一成 0），
 * 不是「1970 年整理」。所以 0 时返回空串，调用方据此不显示这一行——
 * 显示「整理于 1970 年」会让用户以为档案是坏的。
 */
export function organizedLabel(organizedAt: number, now = Date.now()): string {
  if (!Number.isFinite(organizedAt) || organizedAt <= 0) return "";
  const when = new Date(organizedAt);
  if (Number.isNaN(when.getTime())) return "";
  const days = Math.floor((now - organizedAt) / 86_400_000);
  const stamp = `${when.getFullYear()}-${String(when.getMonth() + 1).padStart(2, "0")}-${String(when.getDate()).padStart(2, "0")}`;
  if (days <= 0) return `上次整理于今天（${stamp}）`;
  if (days === 1) return `上次整理于昨天（${stamp}）`;
  return `上次整理于 ${days} 天前（${stamp}）`;
}

/**
 * 档案是否早于当前资料（资料改过、档案没跟着重整理）。
 *
 * ## 为什么要在界面提示
 *
 * 后端 `Profile::is_stale_against` 判据已经有了，但界面不显示的话等于没有——
 * 用户改完简历/项目资料，档案还是旧的，答案继续基于过期内容，而界面上只写着
 * 「上次整理于 N 天前」，看不出问题。用户会以为「整理没用」或「模型不行」。
 *
 * ## 判据与后端一致
 *
 * - 没整理过（`organizedAt <= 0`）→ 不算过期
 * - 资料修改时间未知（`materialsChangedAt <= 0`）→ 不算过期（旧配置无此字段，
 *   不能误报）
 * - `organizedAt < materialsChangedAt` → 过期
 *
 * 时间戳都是毫秒。
 */
export function isProfileStale(
  organizedAt: number,
  materialsChangedAt: number,
): boolean {
  if (!Number.isFinite(organizedAt) || organizedAt <= 0) return false;
  if (!Number.isFinite(materialsChangedAt) || materialsChangedAt <= 0) {
    return false;
  }
  return organizedAt < materialsChangedAt;
}

export default function ProfileCard({ form, patch }: Props) {
  const [importing, setImporting] = useState<ImportField | "">("");
  const [status, setStatus] = useState("");
  /**
   * 正在跑的整理入口："" = 没在整理。要区分入口而不是共用一个布尔：共用会让
   * 「用当前资料整理」和「选择文档并整理」同时显示「整理中…」，用户分不清
   * 哪个在跑；区分后只有正在跑的那个变文案，另一个保持原文案、只禁用。
   */
  const [organizing, setOrganizing] = useState<"" | "form" | "files">("");
  const [organizeStatus, setOrganizeStatus] = useState("");
  /**
   * 正在编辑的事实（按对象引用定位，不用下标）。
   *
   * 用下标会串位：编辑第 2 条时删掉第 1 条，下标 2 还在、但它现在指向原来的
   * 第 3 条——保存会把 A 的草稿写进 B 的档案。对象引用在数组重排/删除后仍指向
   * 同一条事实（后端没有给事实发 id，引用就是最稳的身份）。
   */
  const [editingFact, setEditingFact] = useState<ProfileFact | null>(null);
  const [editingText, setEditingText] = useState("");
  const [editingTags, setEditingTags] = useState("");
  /**
   * 事实列表的稳定 key。
   *
   * 后端事实没有 id；用数组下标当 key 时，删掉前面一条会让后面所有条目复用
   * 错位的 DOM。用对象引用做 WeakMap 键：未被编辑的事实对象在 patch 之间
   * 保持同一引用，key 就稳定；被编辑后产生的新对象会拿到新 key（只重挂它自己）。
   */
  const factIds = useRef(new WeakMap<ProfileFact, string>());
  const nextFactId = useRef(0);
  function factKey(fact: ProfileFact): string {
    let id = factIds.current.get(fact);
    if (!id) {
      nextFactId.current += 1;
      id = `fact-${nextFactId.current}`;
      factIds.current.set(fact, id);
    }
    return id;
  }

  /**
   * 把用户输入的标签串解析成数组。
   *
   * 中文逗号、顿号、空格都当分隔符：用户不会记得「必须英文逗号」，而漏分隔会让
   * 整个「kafka 消息队列」变成一个永远匹配不上的标签。
   */
  function parseTags(raw: string): string[] {
    return raw
      .split(/[,，、\s]+/)
      .map((tag) => tag.trim().toLowerCase())
      .filter((tag) => tag.length > 0)
      .slice(0, 20);
  }
  const [previewQuestion, setPreviewQuestion] = useState("");
  const [previewing, setPreviewing] = useState(false);
  const [previewError, setPreviewError] = useState("");
  const [preview, setPreview] = useState<ProfileRetrieval | null>(null);

  /**
   * 最新表单值，每次渲染同步。
   *
   * 整理是几十秒的异步动作，期间用户仍可编辑事实与资料。响应落地前拿它与
   * 发起时的快照比对，不一致就丢弃结果——否则会把这段时间里的编辑静默覆盖。
   * 在渲染期同步（而不是 useEffect）是有意的：useEffect 提交后才跑，响应恰好
   * 在提交前落地时比对会读到旧值、防线失效；渲染期同步最多把「未提交的渲染值」
   * 当成最新，结果只是多丢弃一次（安全侧，不会丢用户数据）。
   */
  const latest = useRef({
    profile: form.profile,
    resume: form.resume,
    projects: form.projects,
  });
  latest.current = {
    profile: form.profile,
    resume: form.resume,
    projects: form.projects,
  };

  /** 预览请求序号：新请求发出后，旧响应（乱序返回）一律丢弃。 */
  const previewSeq = useRef(0);

  /**
   * 档案变了，上一次预览的结论就不再成立（它基于旧的事实列表）。
   * 清掉展示；在途响应由 `runPreview` 里的档案引用比对负责作废。
   */
  function invalidatePreview() {
    setPreview(null);
    setPreviewError("");
  }

  /** 跑一次检索预览。纯本地字符串运算，不调模型。 */
  async function runPreview() {
    const question = previewQuestion.trim();
    if (!question) return;
    const seq = previewSeq.current + 1;
    previewSeq.current = seq;
    const profileAtStart = form.profile;
    setPreviewing(true);
    setPreviewError("");
    try {
      const result = await safeInvoke<ProfileRetrieval>("profile_retrieve_preview", {
        // 传当前表单里的档案：用户可能刚改完标签还没保存，读磁盘会看到旧结果。
        profile: form.profile,
        question,
      });
      // 又发起了新的预览：本次响应已过期，乱序返回时不能覆盖新结果。
      if (seq !== previewSeq.current) return;
      // 档案在预览期间被改过：结论基于旧档案，展示出来会误导命中判断。
      if (latest.current.profile !== profileAtStart) return;
      if (!result.ok) {
        setPreview(null);
        setPreviewError(`预览失败：${result.error}`);
        return;
      }
      setPreview(result.data);
    } catch (error) {
      if (seq !== previewSeq.current) return;
      if (latest.current.profile !== profileAtStart) return;
      setPreview(null);
      setPreviewError(`预览失败：${describeError(error)}`);
    } finally {
      if (seq === previewSeq.current) setPreviewing(false);
    }
  }

  /**
   * 改一条事实的正文。
   *
   * `patch` 是**浅合并**，所以必须重建整个 profile 对象——直接改 `form.profile.facts`
   * 里的元素等于原地改传入的 props，React 不会重渲染，保存时也未必带上。
   * 定位用对象引用而不是下标：编辑期间前面的条目被删掉也不会写错档案。
   */
  function updateFact(fact: ProfileFact, next: Partial<{ text: string; tags: string[] }>) {
    if (!form.profile) return;
    const text = next.text ?? fact.text;
    if (!text.trim()) return; // 空正文没有意义，也不该进 prompt
    const facts = form.profile.facts.map((item) =>
      item === fact ? { ...item, ...next, text: text.trim() } : item,
    );
    patch({ profile: { ...form.profile, facts } });
    invalidatePreview();
  }

  /** 删一条事实。删光则整个档案置空，退回「整段发送」路径。 */
  function removeFact(fact: ProfileFact) {
    if (!form.profile) return;
    // 删的正好是正在编辑的那条：关掉编辑器；删别的条目时编辑态跟着对象走，
    // 不会因为下标前移而串到另一条档案上。
    if (editingFact === fact) setEditingFact(null);
    invalidatePreview();
    const facts = form.profile.facts.filter((item) => item !== fact);
    if (facts.length === 0) {
      patch({ profile: null });
      setOrganizeStatus("已删除全部事实，档案清空；之后按「简历 / 项目资料」整段发送。");
      return;
    }
    patch({ profile: { ...form.profile, facts } });
  }

  /**
   * 重新整理会整体替换档案（包括用户逐条改过 / 删过的事实），且无法撤销。
   * 已有档案时先确认，避免一次误点丢掉手工修订；没有档案时不用问。
   */
  function confirmReplaceProfile(): boolean {
    if (!form.profile) return true;
    return window.confirm(
      `重新整理会覆盖当前档案（${form.profile.facts.length} 条事实，包含你手动修改过的内容），确定继续吗？`,
    );
  }

  /**
   * 两个整理入口（选文档 / 用当前资料）共用的结果处理：失败与空档案都给出
   * 明确提示；成功则 patch 进表单，并提醒「保存全部配置」才落盘。
   *
   * ## 为什么带快照
   *
   * 整理是模型调用，可能几十秒。请求期间用户仍可编辑事实、改资料——直接
   * patch 会把这段时间里的编辑静默覆盖（整理结果基于旧内容，用户的新编辑
   * 消失）。响应落地前与发起时的快照比对，不一致就丢弃结果并说明原因：
   * 宁可让用户再点一次，也不能无声吞掉编辑。
   */
  function applyOrganizeResult(
    result: InvokeResult<Settings["profile"]>,
    snapshot: OrganizeSnapshot,
  ): void {
    if (!result.ok) {
      setOrganizeStatus(`整理失败：${result.error}`);
      return;
    }
    const profile = result.data;
    if (!profile || !Array.isArray(profile.facts) || profile.facts.length === 0) {
      setOrganizeStatus("整理失败：模型没有返回可解析的事实。");
      return;
    }
    const current = latest.current;
    const editedDuringOrganize =
      current.profile !== snapshot.profile ||
      (snapshot.resume !== undefined && current.resume !== snapshot.resume) ||
      (snapshot.projects !== undefined && current.projects !== snapshot.projects);
    if (editedDuringOrganize) {
      setOrganizeStatus(
        `整理已完成（${profile.facts.length} 条事实），但整理期间档案或资料被修改，结果未覆盖你当前的编辑；如需按最新内容整理，请再点一次。`,
      );
      return;
    }
    invalidatePreview();
    patch({ profile });
    setOrganizeStatus(
      `已整理出 ${profile.facts.length} 条事实。记得点底部「保存全部配置」写入磁盘。`,
    );
  }

  /**
   * 选多份文档 → 交给后端整理成事实列表。
   *
   * 只传文档路径，配置与 Key 用**已保存**的：整理是一次性离线动作，不追求
   * 「表单里刚粘的 Key 立刻可用」——那需要额外把 apiKey 透到这一层。Key 没
   * 保存时后端会明确提示「请先保存」而不是静默失败。
   */
  async function organize() {
    if (!isTauri()) {
      setOrganizeStatus("纯浏览器预览无法打开文件对话框；安装版可直接整理。");
      return;
    }
    if (!confirmReplaceProfile()) {
      setOrganizeStatus("已取消整理，当前档案保持不变。");
      return;
    }
    const snapshot: OrganizeSnapshot = { profile: form.profile };
    setOrganizing("files");
    setOrganizeStatus("");
    try {
      const selected = await open({
        multiple: true,
        directory: false,
        title: "选择要整理的资料（可多选）",
        filters: [
          {
            name: "资料文件（TXT / MD / DOCX / PDF）",
            extensions: ["txt", "md", "markdown", "docx", "pdf"],
          },
        ],
      });
      const paths = Array.isArray(selected) ? selected : selected ? [selected] : [];
      if (paths.length === 0) return;

      setOrganizeStatus(`正在整理 ${paths.length} 份文档…（模型调用，可能需要几十秒）`);
      applyOrganizeResult(
        await safeInvoke<Settings["profile"]>("organize_profile", {
          documents: paths,
        }),
        snapshot,
      );
    } catch (error) {
      setOrganizeStatus(`整理失败：${describeError(error)}`);
    } finally {
      setOrganizing("");
    }
  }

  /**
   * 用表单里已填的简历 / 项目资料直接整理（不开文件对话框）。
   *
   * 「整理还得先选文件」是道多余的门槛：资料就在上面的两个文本框里。这里把它们
   * 作为 `inlineDocuments` 传给同一个 `organize_profile`，`documents` 传空数组
   * ——后端两条路径（选文件 / 内联文本）共用同一套整理逻辑。
   *
   * 空白文本框不传（trim 后无内容即剔除）：空材料没有整理价值，还会让模型以为
   * 用户交了白卷。两个文本框都空时按钮已按同一口径禁用，这里是双保险。
   */
  async function organizeFromForm() {
    const inlineDocuments = [
      { name: "简历", text: form.resume },
      { name: "项目资料", text: form.projects },
    ].filter((doc) => doc.text.trim().length > 0);
    if (inlineDocuments.length === 0) return;
    if (!confirmReplaceProfile()) {
      setOrganizeStatus("已取消整理，当前档案保持不变。");
      return;
    }
    const snapshot: OrganizeSnapshot = {
      profile: form.profile,
      resume: form.resume,
      projects: form.projects,
    };
    setOrganizing("form");
    setOrganizeStatus("正在整理当前资料…（模型调用，可能需要几十秒）");
    try {
      applyOrganizeResult(
        await safeInvoke<Settings["profile"]>("organize_profile", {
          documents: [],
          inlineDocuments,
        }),
        snapshot,
      );
    } catch (error) {
      setOrganizeStatus(`整理失败：${describeError(error)}`);
    } finally {
      setOrganizing("");
    }
  }

  async function importFile(field: ImportField) {
    if (!isTauri()) {
      setStatus("纯浏览器预览无法打开文件对话框；安装版可直接导入。");
      return;
    }
    setImporting(field);
    setStatus("");
    try {
      const selected = await open({
        multiple: false,
        directory: false,
        title: field === "resume" ? "选择简历文件" : "选择项目资料文件",
        filters: [
          {
            name: "资料文件（TXT / MD / DOCX / PDF）",
            extensions: ["txt", "md", "markdown", "docx", "pdf"],
          },
        ],
      });
      if (typeof selected !== "string") return;
      const fieldLabel = field === "resume" ? "简历" : "项目资料";
      // 覆盖确认：目标框里已有内容时先问一句，避免误点导入把手工维护的文本
      // 整段换掉。用 latest 而不是闭包里的 form：文件对话框打开期间用户仍可能
      // 在文本框里输入，按旧值判断会漏掉这段新内容。
      const currentText =
        field === "resume" ? latest.current.resume : latest.current.projects;
      if (currentText.trim() !== "") {
        const confirmed = window.confirm(
          `导入会覆盖当前「${fieldLabel}」的内容，确定继续吗？`,
        );
        if (!confirmed) {
          setStatus("已取消导入，原内容保持不变。");
          return;
        }
      }
      const result = await safeInvoke<string>("import_document_text", {
        path: selected,
      });
      if (!result.ok) {
        setStatus(`导入失败：${result.error}`);
        return;
      }
      const fullText =
        typeof result.data === "string" ? result.data.trim() : "";
      // 后端对空文件 / 提取不到文字会直接报错，这里再兜一层：契约漂移或解码后
      // 只剩空白时，「成功导入空内容」会清空用户原文——按失败处理并保留原内容。
      if (!fullText) {
        setStatus("导入失败：文件里没有可导入的文字（空文件或无法提取文本）。");
        return;
      }
      const clipped =
        fullText.length > IMPORT_LIMIT
          ? `${fullText.slice(0, IMPORT_LIMIT)}\n（导入内容超过 ${IMPORT_LIMIT} 字，已截断）`
          : fullText;
      patch({ [field]: clipped } as Partial<Settings>);
      const name = selected.split(/[\\/]/).pop() ?? selected;
      setStatus(
        fullText.length > IMPORT_LIMIT
          ? `已导入 ${name}：原文 ${fullText.length} 字，已截取前 ${IMPORT_LIMIT} 字`
          : `已导入 ${name}（${fullText.length} 字）`,
      );
    } catch (error) {
      setStatus(`导入失败：${describeError(error)}`);
    } finally {
      setImporting("");
    }
  }

  /** 两个文本框里是否有可整理的材料（trim 后非空才算，与传给后端的过滤同口径）。 */
  const hasInlineMaterials =
    form.resume.trim() !== "" || form.projects.trim() !== "";

  return (
    <section className="settings-block">
      <div className="field-group">
        <p className="field-group-title">简历</p>
        <div className="field">
          <div className="field-head">
            <span className="field-label">对方会围绕这里提问</span>
            <button
              type="button"
              className="ghost mini-import"
              onClick={() => void importFile("resume")}
              disabled={importing !== ""}
            >
              {importing === "resume" ? "导入中…" : "从文件导入"}
            </button>
          </div>
          <textarea
            id="profile-resume"
            className="form-input form-textarea"
            rows={8}
            value={form.resume}
            onChange={(event) => patch({ resume: event.target.value })}
            aria-label="简历"
            placeholder="粘贴简历文本，或点右上角「从文件导入」选择 TXT / MD / DOCX / PDF。简历与项目资料各最多 25000 字，超出部分会截断，并在给模型的提示词里标注「内容过长已截断」。"
          />
          <CharCount label="简历" value={form.resume.length} limit={IMPORT_LIMIT} />
        </div>
      </div>

      <div className="field-group">
        <p className="field-group-title">项目资料</p>
        <div className="field">
          <div className="field-head">
            <span className="field-label">
              背景、技术栈、你负责的部分与量化结果；简历里已包含项目经历时，这里可以留空。
            </span>
            <button
              type="button"
              className="ghost mini-import"
              onClick={() => void importFile("projects")}
              disabled={importing !== ""}
            >
              {importing === "projects" ? "导入中…" : "从文件导入"}
            </button>
          </div>
          <textarea
            id="profile-projects"
            className="form-input form-textarea"
            rows={7}
            value={form.projects}
            onChange={(event) => patch({ projects: event.target.value })}
            aria-label="项目资料"
            placeholder="项目背景、技术栈、你负责的部分、难点与量化结果。也可从 TXT / MD / DOCX / PDF 导入；最多 25000 字，超出会截断并标注。"
          />
          <CharCount label="项目资料" value={form.projects.length} limit={IMPORT_LIMIT} />
        </div>

        <p className="muted small">
          导入的文件只在本机解析（PDF / Word 文本提取全部离线完成），资料不会上传到
          除你所选模型接口以外的任何地方。
        </p>
      </div>

      {/* 导入状态放在两个字段组之外：导入简历时消息显示在「项目资料」组里会
          让人以为出错的是项目资料那一栏。 */}
      {status && <p className={statusToneClass(deriveStatusTone(status))}>{status}</p>}

      {/* 整理：把简历 / 项目资料（或另选文档）压成可检索的紧凑档案。
          为什么值得单独一步——见 docs：不整理时简历+项目各最多 25000 字每次请求
          全量发送，中文两万五千字约 18–25k tokens，首字延迟与 prompt 长度近似成正比。
          整理之后每轮只发常驻段 + 命中片段（约 2600 字）。 */}
      <div className="field-group">
        <p className="field-group-title">个人档案（整理，可选）</p>
        <p className="muted small">
          把简历 / 项目资料整理成关于你的事实清单（不是题库）。整理后提问只按问题检索相关几条发送，首字更快；不整理则按上面「简历 / 项目资料」整段发送。
        </p>

        <div className="profile-organize-row">
          {/* 主入口：不选文件，直接整理上面两个文本框里的内容。 */}
          <button
            type="button"
            className="primary"
            onClick={() => void organizeFromForm()}
            disabled={organizing !== "" || !hasInlineMaterials}
          >
            {organizing === "form" ? "整理中…" : "用当前资料整理"}
          </button>
          <button
            type="button"
            className="primary"
            onClick={() => void organize()}
            disabled={organizing !== ""}
          >
            {organizing === "files" ? "整理中…" : "选择文档并整理"}
          </button>
          {form.profile && (
            <button
              type="button"
              className="ghost"
              onClick={() => {
                invalidatePreview();
                patch({ profile: null });
                setOrganizeStatus("已清除档案；之后按「简历 / 项目资料」整段发送。");
              }}
              disabled={organizing !== ""}
            >
              清除档案
            </button>
          )}
        </div>

        {organizeStatus && (
          <p className={statusToneClass(deriveStatusTone(organizeStatus))}>{organizeStatus}</p>
        )}

        {form.profile && form.profile.facts.length > 0 && (
          <div className="profile-facts">
            <p className="muted small">
              {organizedLabel(form.profile.organizedAt) !== "" && (
                <>
                  {organizedLabel(form.profile.organizedAt)}
                  <br />
                </>
              )}
              共 {form.profile.facts.length} 条事实
              {form.profile.sources.length > 0 &&
                `，基于 ${form.profile.sources.join("、")}`}
              。提问时按关键词挑相关几条发送。
              <br />
              整理难免有偏差（写错数字、编出不存在的细节），逐条可改可删——留下
              不准确的条目，面试时会被直接念出去。
            </p>
            {isProfileStale(form.profile.organizedAt, form.materialsChangedAt) && (
              <p className="status-warning small">
                简历 / 项目资料在整理之后改过，当前档案还是旧内容——答案会基于过期
                资料作答。建议点上方「用当前资料整理」重新整理一次。
              </p>
            )}
            {/* 档案生效后发送路径就变了：上面填的资料不再整段进 prompt，只是
                重新整理的材料。这句放在事实列表上方——用户最常在这里疑惑
                「上面的简历 / 项目资料还有没有用」。 */}
            <p className="muted small">
              已使用档案作答：上面的简历 / 项目资料不再整段发送，仅作为重新整理的材料。
            </p>
            <ul className="profile-fact-list">
              {form.profile.facts.map((fact, index) => (
                <li key={factKey(fact)}>
                  <span className="profile-fact-kind">{fact.kind}</span>
                  {editingFact === fact ? (
                    <span className="profile-fact-edit">
                      <textarea
                        className="form-input profile-fact-input"
                        rows={2}
                        value={editingText}
                        onChange={(event) => setEditingText(event.target.value)}
                        autoFocus
                        aria-label={`编辑第 ${index + 1} 条事实`}
                      />
                      {/* 标签是检索的主要信号（精确命中 +3，正文命中只有 +1）。
                          正文里没写到的同义词得靠它，否则「用过 kafka 吗」这种问法
                          永远命中不到只写了「中间件选型」的条目。 */}
                      <input
                        type="text"
                        className="form-input profile-fact-tags"
                        value={editingTags}
                        onChange={(event) => setEditingTags(event.target.value)}
                        placeholder="检索标签，英文逗号分隔（如 kafka,消息队列）"
                        aria-label={`编辑第 ${index + 1} 条事实的标签`}
                      />
                      <button
                        type="button"
                        className="ghost mini-import"
                        onClick={() => {
                          updateFact(fact, {
                            text: editingText.trim(),
                            tags: parseTags(editingTags),
                          });
                          setEditingFact(null);
                        }}
                        disabled={!editingText.trim()}
                      >
                        保存
                      </button>
                      <button
                        type="button"
                        className="ghost mini-import"
                        onClick={() => setEditingFact(null)}
                      >
                        取消
                      </button>
                    </span>
                  ) : (
                    <span className="profile-fact-body">
                      <span className="profile-fact-textwrap">
                        <button
                          type="button"
                          className="profile-fact-text"
                          onClick={() => {
                            setEditingFact(fact);
                            setEditingText(fact.text);
                            setEditingTags(fact.tags.join(", "));
                          }}
                          title="点击修改这条（正文与检索标签）"
                        >
                          {fact.text}
                        </button>
                        {fact.tags.length > 0 && (
                          <span className="profile-fact-taglist" aria-hidden="true">
                            {fact.tags.join(" · ")}
                          </span>
                        )}
                      </span>
                      <button
                        type="button"
                        className="profile-fact-remove"
                        onClick={() => removeFact(fact)}
                        title="删除这条（不进 prompt）"
                        aria-label={`删除第 ${index + 1} 条事实`}
                      >
                        ×
                      </button>
                    </span>
                  )}
                </li>
              ))}
            </ul>

            {/* 检索预览：验证「某个问题会发送哪几条」。
                「按问题检索」是省 token 的核心机制，但此前是黑盒——关键词错了会
                悄悄漏掉最该说的经历，用户无从判断。这里用同一个
                Profile::retrieve，预览与实际发送不可能不一致。 */}
            <div className="profile-preview">
              <div className="profile-organize-row">
                <input
                  type="text"
                  className="form-input profile-preview-input"
                  value={previewQuestion}
                  onChange={(event) => setPreviewQuestion(event.target.value)}
                  placeholder="输入一个问题，看会命中哪几条（例如：介绍一下你的项目）"
                  aria-label="检索预览问题"
                />
                <button
                  type="button"
                  className="ghost"
                  onClick={() => void runPreview()}
                  disabled={previewing || !previewQuestion.trim()}
                >
                  {previewing ? "检索中…" : "预览"}
                </button>
              </div>
              {previewError && (
                <p className={statusToneClass(deriveStatusTone(previewError))}>{previewError}</p>
              )}
              {preview && (
                <div className="profile-preview-result">
                  <p className="muted small">
                    这个问题会发送{" "}
                    <strong>
                      {preview.matchedIndices.length +
                        (preview.always ? 1 : 0)}{" "}
                      条
                    </strong>
                    （常驻 {preview.always ? "1 段" : "无"} + 命中{" "}
                    {preview.matchedIndices.length} 条），共{" "}
                    {(preview.always.length + preview.matched.length).toLocaleString()} 字。
                  </p>
                  <pre className="profile-preview-text">
                    {[preview.always, preview.matched].filter(Boolean).join("\n\n") ||
                      "（没有命中任何事实：这个问题与档案内容没有共同关键词）"}
                  </pre>
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </section>
  );
}