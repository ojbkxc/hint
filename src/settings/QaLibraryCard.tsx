import { useRef, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { describeError, isTauri, safeInvoke } from "../lib/tauri";
import type {
  QaLibraryImport,
  QaLibrarySaved,
  QaRetrieval,
  Settings,
} from "./types";
import {
  DEFAULT_QA_MATCHED_BUDGET,
  DEFAULT_QA_MIN_SCORE,
  DEFAULT_QA_TOP_K,
  MAX_QA_MATCHED_BUDGET,
  MAX_QA_MIN_SCORE,
  MAX_QA_TOP_K,
  MIN_QA_MATCHED_BUDGET,
  MIN_QA_MIN_SCORE,
  MIN_QA_TOP_K,
  normalizeQaBudget,
  normalizeQaMinScore,
  normalizeQaTopK,
} from "./types";
import { deriveStatusTone, statusToneClass } from "./statusTone";

type Props = {
  form: Settings;
  patch: (next: Partial<Settings>) => void;
};

/**
 * 面试题库（通用参考答案）管理卡片：导入 → 切块数展示 → 保存 → 检索预览 → 检索参数。
 *
 * ## 与个人档案（ProfileCard）的关系
 *
 * 两套 RAG 入口分层不合并：个人档案走 LLM 整理，题库是**确定性规则解析**（无 LLM、
 * 零成本、无编造风险）。装配时按「prompt_header → QA 常驻段 → 相关经历 →
 * 参考问答」分层拼接（见 `Settings::system_prompt_for` 三态注入）。
 *
 * ## 交互口径（镜像 ProfileCard）
 *
 * - 导入只解析不落盘：解析产物（库 + 摘要）由本卡片持有，用户看切块数确认后
 *   点「保存题库」写入 qa_index 文件（后端同时回写配置里的库路径）。
 * - 检索预览与实际发送同口径：预览用当前表单里的库（刚导入未保存时不会看到
 *   旧库），检索参数（预算 / top-k / 最小分阈值）全部取自配置，与装配处一致。
 */
export default function QaLibraryCard({ form, patch }: Props) {
  // 导入后、保存前持有的库（与 ProfileCard 持有 profile 同思路）。
  const [imported, setImported] = useState<QaLibraryImport | null>(null);
  const [importing, setImporting] = useState(false);
  const [status, setStatus] = useState("");
  const [saving, setSaving] = useState(false);
  /** 当前持有的库是否已写入磁盘（决定「当前持有」提示与替换确认口径）。 */
  const [saved, setSaved] = useState(false);

  const [previewQuestion, setPreviewQuestion] = useState("");
  const [previewing, setPreviewing] = useState(false);
  const [previewError, setPreviewError] = useState("");
  const [preview, setPreview] = useState<QaRetrieval | null>(null);

  /**
   * 最新持有的库，每次渲染同步。
   *
   * 预览是异步动作，期间用户可能导入新库。响应落地前与发起时的库比对，
   * 不一致就丢弃——否则会展示「基于旧库」的命中结论，与实际装配不一致。
   * 渲染期同步的理由同 ProfileCard 的 `latest`：提交后才更新会留时间窗。
   */
  const latestImported = useRef(imported);
  latestImported.current = imported;

  /** 预览请求序号：新请求发出后，旧响应（乱序返回）一律丢弃。 */
  const previewSeq = useRef(0);

  /** 库变了，上一次预览的结论就不再成立。 */
  function invalidatePreview() {
    setPreview(null);
    setPreviewError("");
  }

  /**
   * 选面试题文档 → 后端确定性解析成库。
   *
   * 纯本地解析不调模型，几十 KB 的文档瞬间完成；解析出 0 块时后端直接报错
   * （文档格式不对，不是「空库」）。
   */
  async function importLibrary() {
    if (!isTauri()) {
      setStatus("纯浏览器预览无法打开文件对话框；安装版可直接导入。");
      return;
    }
    setImporting(true);
    setStatus("");
    try {
      const selected = await open({
        multiple: false,
        directory: false,
        title: "选择面试题文档（TXT / MD）",
        filters: [
          { name: "面试题文档（TXT / MD）", extensions: ["txt", "md", "markdown"] },
        ],
      });
      if (typeof selected !== "string") return;
      const result = await safeInvoke<QaLibraryImport>("qa_library_import", {
        path: selected,
      });
      if (!result.ok) {
        // 失败不能把之前已解析、尚未保存的库扔掉：那份库仍然有效，用户还能
        // 保存它。旧实现 `setImported(null)` 会让「保存题库」按钮凭空消失，
        // 用户之前确认过的切块数也一起丢失。
        setStatus(
          `导入失败：${result.error}` +
            (imported
              ? `（已保留之前导入的题库：${imported.summary.chunkCount} 块）`
              : ""),
        );
        return;
      }
      const payload = result.data;
      // 先验形状再持有：坏数据一旦 setImported，渲染摘要时会直接抛错，
      // 整张卡片白屏；而且它还会占住「当前持有」，让用户以为导入成功了。
      if (
        !payload ||
        !payload.summary ||
        !payload.library ||
        !Array.isArray(payload.library.chunks) ||
        payload.library.chunks.length === 0
      ) {
        setStatus(
          "导入失败：后端返回的题库数据不完整或为空。" +
            (imported
              ? `（已保留之前导入的题库：${imported.summary.chunkCount} 块）`
              : ""),
        );
        return;
      }
      // 重复导入会替换当前持有的库。已落盘的库有磁盘副本、替换无损失；
      // 尚未保存的库一旦被替换就找不回来，先确认。
      if (imported && !saved) {
        const confirmed = window.confirm(
          `导入新文档会替换当前尚未保存的题库（${imported.summary.chunkCount} 块），确定继续吗？`,
        );
        if (!confirmed) {
          setStatus(
            `已取消导入，保留当前题库（${imported.summary.chunkCount} 块）。`,
          );
          return;
        }
      }
      setImported(payload);
      setSaved(false);
      invalidatePreview();
      const summary = payload.summary;
      let message = `已解析 ${summary.sourceFile}：共 ${summary.chunkCount} 块（一问一答 ${summary.qaPairCount} + 检查清单 ${summary.checklistCount} + 整理原则 ${summary.headerCount}）。点「保存题库」写入磁盘。`;
      if (payload.previousStale === true) {
        message += " 注意：已落盘的题库相对这份源文件已过期，保存后以新库为准。";
      }
      setStatus(message);
    } catch (error) {
      setStatus(
        `导入失败：${describeError(error)}` +
          (imported
            ? `（已保留之前导入的题库：${imported.summary.chunkCount} 块）`
            : ""),
      );
    } finally {
      setImporting(false);
    }
  }

  /**
   * 保存题库：把导入的库写入 qa_index 文件。
   *
   * 后端写完文件会把解析出的路径回写进配置；这里把返回的路径 patch 进表单，
   * 与后端保持一致（否则「保存成功但配置里路径还是空」会让装配侧找不到库）。
   */
  async function saveLibrary() {
    if (!imported) return;
    setSaving(true);
    setStatus("");
    try {
      const result = await safeInvoke<QaLibrarySaved>("qa_library_save", {
        library: imported.library,
        sourcePath: imported.summary.sourcePath,
      });
      if (!result.ok) {
        setStatus(`保存失败：${result.error}`);
        return;
      }
      patch({ qaLibraryPath: result.data.path });
      setSaved(true);
      setStatus(
        `已保存 ${result.data.summary.chunkCount} 块到 ${result.data.path}。\
记得打开「启用题库」开关并点底部「保存全部配置」生效。`,
      );
    } catch (error) {
      setStatus(`保存失败：${describeError(error)}`);
    } finally {
      setSaving(false);
    }
  }

  /** 跑一次 QA 检索预览。纯本地字符串运算，不调模型。 */
  async function runPreview() {
    const question = previewQuestion.trim();
    if (!question) return;
    const seq = previewSeq.current + 1;
    previewSeq.current = seq;
    const libraryAtStart = imported?.library;
    setPreviewing(true);
    setPreviewError("");
    try {
      const result = await safeInvoke<QaRetrieval>("qa_retrieve_preview", {
        // 传当前持有的库：用户可能刚导入还没保存，读磁盘会看到旧库。
        library: imported?.library ?? undefined,
        question,
      });
      // 又发起了新的预览：本次响应已过期，乱序返回时不能覆盖新结果。
      if (seq !== previewSeq.current) return;
      // 预览期间导入了新库：结论基于旧库，展示会误导「会注入哪几块」。
      if (latestImported.current?.library !== libraryAtStart) return;
      if (!result.ok) {
        setPreview(null);
        setPreviewError(`预览失败：${result.error}`);
        return;
      }
      setPreview(result.data);
    } catch (error) {
      if (seq !== previewSeq.current) return;
      if (latestImported.current?.library !== libraryAtStart) return;
      setPreview(null);
      setPreviewError(`预览失败：${describeError(error)}`);
    } finally {
      if (seq === previewSeq.current) setPreviewing(false);
    }
  }

  return (
    <section className="settings-block">
      <div className="field-group">
        <p className="field-group-title">面试题库（通用参考答案，可选）</p>
        <p className="muted small">
          这里导入的是「题目 + 参考答案」文档（通用题库），不是你的个人资料；
          你的简历与项目请在上面的「简历与项目资料」里整理成个人档案。两者可同时启用：
          个人档案提供你的经历事实，题库提供通用答法参考（冲突时以个人档案为准）。
          导入后按「一问一答 = 一个检索块」确定性切块（无模型环节，零成本、
          无编造风险）。提问时按关键词检索相关问答注入提示词，首字更快；
          个人档案为空时题库检索还能替代「简历 / 项目资料整段发送」的全量注入。
          未启用或库为空时不注入任何 QA 段，行为与不装题库完全一致。
        </p>

        <div className="field">
          <label
            className="field-label field-label-row"
            htmlFor="qa-library-enabled"
          >
            启用题库检索
            <input
              id="qa-library-enabled"
              type="checkbox"
              checked={form.qaLibraryEnabled}
              onChange={(event) =>
                patch({ qaLibraryEnabled: event.target.checked })
              }
            />
          </label>
          {form.qaLibraryEnabled && (
            <p className="muted small">
              启用后：有个人档案时按「常驻要点 → 相关经历 → 参考问答」分层注入；
              没有个人档案时只发题库检索段（绕开全量注入，首字延迟收益最大）。
            </p>
          )}
          {form.qaLibraryPath && (
            <p className="muted small">
              库文件：<span className="settings-mono">{form.qaLibraryPath}</span>
            </p>
          )}
        </div>

        <div className="profile-organize-row">
          <button
            type="button"
            className="primary"
            onClick={() => void importLibrary()}
            disabled={importing || saving}
          >
            {importing ? "解析中…" : "导入面试题文档"}
          </button>
          {imported && (
            <button
              type="button"
              className="ghost"
              onClick={() => void saveLibrary()}
              disabled={saving || importing}
            >
              {saving ? "保存中…" : "保存题库"}
            </button>
          )}
        </div>

        {imported && (
          <p className="muted small">
            当前持有：{imported.summary.chunkCount} 块（一问一答{" "}
            {imported.summary.qaPairCount} + 检查清单 {imported.summary.checklistCount}{" "}
            + 整理原则 {imported.summary.headerCount}），常驻段{" "}
            {imported.summary.alwaysChars} 字，全库 {imported.summary.totalChars} 字。
            {saved
              ? "已写入磁盘，参与装配；重新导入并保存可替换。"
              : "点「保存题库」写入磁盘后才会参与装配。"}
          </p>
        )}

        {status && <p className={statusToneClass(deriveStatusTone(status))}>{status}</p>}
      </div>

      <div className="field-group">
        <p className="field-group-title">检索参数</p>
        <p className="muted small">
          预览与实际发送用同一套参数；改动后点「保存全部配置」生效。
        </p>

        <div className="field">
          <div className="field-head">
            <span className="field-label">命中段字符预算</span>
          </div>
          <div className="inline-row">
            <input
              type="number"
              className="form-input"
              min={MIN_QA_MATCHED_BUDGET}
              max={MAX_QA_MATCHED_BUDGET}
              value={form.qaMatchedBudget}
              onChange={(event) =>
                patch({ qaMatchedBudget: normalizeQaBudget(event.target.value) })
              }
              aria-label="QA 命中段字符预算"
            />
            <span className="muted small" style={{ whiteSpace: "nowrap" }}>
              字（{MIN_QA_MATCHED_BUDGET}–{MAX_QA_MATCHED_BUDGET}，默认{" "}
              {DEFAULT_QA_MATCHED_BUDGET}）
            </span>
          </div>
        </div>

        <div className="field">
          <div className="field-head">
            <span className="field-label">Top-k（最多注入条数）</span>
          </div>
          <div className="inline-row">
            <input
              type="number"
              className="form-input"
              min={MIN_QA_TOP_K}
              max={MAX_QA_TOP_K}
              value={form.qaTopK}
              onChange={(event) =>
                patch({ qaTopK: normalizeQaTopK(event.target.value) })
              }
              aria-label="QA 检索 top-k"
            />
            <span className="muted small" style={{ whiteSpace: "nowrap" }}>
              条（{MIN_QA_TOP_K}–{MAX_QA_TOP_K}，默认 {DEFAULT_QA_TOP_K}）
            </span>
          </div>
        </div>

        <div className="field">
          <div className="field-head">
            <span className="field-label">最小分阈值</span>
          </div>
          <div className="inline-row">
            <input
              type="number"
              className="form-input"
              min={MIN_QA_MIN_SCORE}
              max={MAX_QA_MIN_SCORE}
              step={0.1}
              value={form.qaMinScore}
              onChange={(event) =>
                patch({ qaMinScore: normalizeQaMinScore(event.target.value) })
              }
              aria-label="QA 检索最小分阈值"
            />
            <span className="muted small" style={{ whiteSpace: "nowrap" }}>
              （{MIN_QA_MIN_SCORE}–{MAX_QA_MIN_SCORE}，默认{" "}
              {DEFAULT_QA_MIN_SCORE}；低于阈值不注入，宁可 0 命中自答）
            </span>
          </div>
        </div>

        <div className="field">
          <label
            className="field-label field-label-row"
            htmlFor="qa-vector-enabled"
          >
            向量检索（v2 预留，暂未实现）
            <input
              id="qa-vector-enabled"
              type="checkbox"
              checked={form.qaVectorEnabled}
              onChange={(event) =>
                patch({ qaVectorEnabled: event.target.checked })
              }
            />
          </label>
          <p className="muted small">
            当前为纯关键词检索（零依赖、离线、毫秒级）；向量路径实现后此开关才会生效。
          </p>
        </div>
      </div>

      {/* 检索预览：验证「某个问题会注入哪几块」。
          与实际发送用同一个检索实现与同一套参数，预览与装配不可能不一致。 */}
      <div className="field-group">
        <p className="field-group-title">检索预览</p>
        <div className="profile-preview">
          <div className="profile-organize-row">
            <input
              type="text"
              className="form-input profile-preview-input"
              value={previewQuestion}
              onChange={(event) => setPreviewQuestion(event.target.value)}
              placeholder="输入一个问题，看会命中哪几块（例如：接口测试的流程）"
              aria-label="QA 检索预览问题"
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
            <p className={statusToneClass(deriveStatusTone(previewError))}>
              {previewError}
            </p>
          )}
          {preview && (
            <div className="profile-preview-result">
              <p className="muted small">
                这个问题会注入{" "}
                <strong>
                  {preview.matchedIndices.length +
                    (preview.always ? 1 : 0)}{" "}
                  段
                </strong>
                （常驻 {preview.always ? "1 段" : "无"} + 命中{" "}
                {preview.matchedIndices.length} 条），共{" "}
                {(preview.always.length + preview.matched.length).toLocaleString()} 字。
              </p>
              <pre className="profile-preview-text">
                {[preview.always, preview.matched].filter(Boolean).join("\n\n") ||
                  "（没有命中任何问答块：这个问题与题库没有共同关键词，将不注入命中段）"}
              </pre>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
