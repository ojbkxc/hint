import { useCallback, useEffect, useRef, useState } from "react";
// 别名避开同名冲突：本文件里 `open` 已经是「打开某个会话详情」的 useCallback，
// 直接用 dialog 的 `open` 会被它遮蔽——调到的其实是打开会话。
import { open as openDialog, save } from "@tauri-apps/plugin-dialog";
import { safeInvoke } from "../lib/tauri";
import {
  normalizeSessionDetail,
  normalizeSessions,
  type SessionDetail,
  type SessionSummary,
} from "./types";

export function useSessions(enabled: boolean) {
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [loading, setLoading] = useState(false);
  /**
   * 搜索词（按转录内容搜）。
   *
   * 空串 = 不过滤。命中集合为 `null` 表示「没有在搜索」，与「搜索了但没命中」
   * （空数组）必须区分——否则搜不到结果时界面会显示全部会话，看起来像没搜。
   */
  const [query, setQuery] = useState("");
  const [matchedIds, setMatchedIds] = useState<string[] | null>(null);
  /**
   * 后端总数与「是否被截断」。
   *
   * 列表接口有上限（200 条），超过之后必须告诉用户——否则界面上看不出记录被
   * 截断，用户会以为早先的会话丢了。
   */
  const [total, setTotal] = useState(0);
  const [limited, setLimited] = useState(false);
  const [searching, setSearching] = useState(false);
  /**
   * 搜索失败的原因（与列表错误 `error` 分开）。
   *
   * 搜索失败不能写进 `error`：那是「列表读不出来」的专用状态，界面见到它就
   * 只渲染错误、把整个列表藏起来——用户搜错一个词就把可翻的会话全丢了。
   * 搜索错误只在搜索框下方展示，列表照常可用。
   */
  const [searchError, setSearchError] = useState("");
  const [error, setError] = useState("");
  /**
   * 搜索重跑序号：刷新列表后命中集合必须重算，搜索失败也要借刷新自愈。
   */
  const [searchNonce, setSearchNonce] = useState(0);
  const [selectedId, setSelectedId] = useState("");
  const [detail, setDetail] = useState<SessionDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState("");
  const [notice, setNotice] = useState("");
  // 详情请求序号：快速连点两条会话时，只接受最后一次的结果。
  const detailRequest = useRef(0);
  // 列表请求序号：切 Tab 与手动刷新可能并发，旧响应不能覆盖新列表。
  const listRequest = useRef(0);

  const refresh = useCallback(async () => {
    const requestId = ++listRequest.current;
    setLoading(true);
    setError("");
    setSearchError("");
    const result = await safeInvoke<unknown>("list_sessions");
    if (listRequest.current !== requestId) return;
    if (!result.ok) {
      setSessions([]);
      setTotal(0);
      setLimited(false);
      setError(`读取会话失败：${result.error}`);
    } else {
      // 只归一一次：total 的兜底也要用同一份结果，重复归一既浪费又可能
      // 产生两份不一致的列表。
      const list = normalizeSessions(result.data);
      setSessions(list);
      // 后端把 { sessions, total, limited } 一起返回；老格式（纯数组）没有这两个
      // 字段时退回「总数 = 当前条数、未截断」。
      const payload = result.data as { total?: unknown; limited?: unknown } | unknown[] | null;
      const fromPayload =
        payload && !Array.isArray(payload) && typeof payload === "object"
          ? Number((payload as { total?: unknown }).total)
          : NaN;
      setTotal(Number.isFinite(fromPayload) ? fromPayload : list.length);
      setLimited(
        payload && !Array.isArray(payload) && typeof payload === "object"
          ? (payload as { limited?: unknown }).limited === true
          : false,
      );
    }
    setLoading(false);
    // 列表变了，搜索命中集合要重算；上一次搜索失败也在这里自动重试。
    setSearchNonce((nonce) => nonce + 1);
  }, []);

  useEffect(() => {
    if (enabled) void refresh();
  }, [enabled, refresh]);

  // 搜索：防抖 250ms。每次按键都打一次后端没有意义，而 250ms 用户感觉不到延迟。
  // `searchNonce` 由 refresh 递增：刷新后重算命中集合，失败过的搜索也自动重试。
  useEffect(() => {
    const trimmed = query.trim();
    if (trimmed === "") {
      setMatchedIds(null);
      setSearchError("");
      setSearching(false);
      return;
    }
    setSearching(true);
    // 新一轮搜索开始：上一轮的失败提示先撤掉，结果落定后再按需重建。
    setSearchError("");
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void (async () => {
        const result = await safeInvoke<string[]>("search_sessions", { query: trimmed });
        if (cancelled) return;
        if (result.ok && Array.isArray(result.data)) {
          setMatchedIds(result.data.map((id) => String(id)));
          // 成功后必须清掉旧错误：否则一次网络抖动会让「搜索失败」永远挂着。
          setSearchError("");
        } else {
          // 搜索失败不要把列表清空——用户至少还能按时间翻。错误只进
          // `searchError`（搜索框下方展示），不参与列表分支。
          setMatchedIds(null);
          setSearchError(`搜索失败：${result.ok ? "返回格式异常" : result.error}`);
        }
        setSearching(false);
      })();
    }, 250);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [query, searchNonce]);

  const open = useCallback(async (id: string) => {
    const requestId = ++detailRequest.current;
    setSelectedId(id);
    setDetail(null);
    setDetailError("");
    setNotice("");
    setDetailLoading(true);
    const result = await safeInvoke<unknown>("session_detail", { id });
    // 期间用户又点了别的会话：旧响应不能覆盖新选择。
    if (detailRequest.current !== requestId) return;
    if (!result.ok) {
      setDetailError(`加载会话失败：${result.error}`);
    } else {
      setDetail(normalizeSessionDetail(result.data, id));
    }
    setDetailLoading(false);
  }, []);

  const exportMarkdown = useCallback(async () => {
    if (!selectedId) return;
    setNotice("");

    // 让用户先选保存位置，再由后端直接写盘。
    //
    // 为什么不用浏览器 Blob 下载（原实现）：真机验证过，WebView2 里
    // `a.download` 会走完「开始 → completed」，但文件在用户下载目录、
    // AppData、Temp 里**全都找不到**，而界面已经提示「已导出」——用户以为
    // 存好了，实际什么都没有。改由后端写盘，成败都是确定的。
    let target: string | null = null;
    try {
      target = await save({
        title: "导出面试记录",
        defaultPath: `${safeFilename(selectedId)}.md`,
        filters: [{ name: "Markdown", extensions: ["md"] }],
      });
    } catch (error) {
      setNotice(`导出失败：无法打开保存对话框（${String(error)}）`);
      return;
    }
    // 用户取消：不提示成功，也不报错。
    if (!target) return;

    const result = await safeInvoke("export_session_file", { id: selectedId, path: target });
    if (!result.ok) {
      setNotice(`导出失败：${stripPrefix(result.error, "导出失败：")}`);
      return;
    }
    setNotice("已导出 Markdown 文件");
  }, [selectedId]);

  const remove = useCallback(async () => {
    if (!selectedId) return;
    const current = sessions.find((item) => item.id === selectedId);
    const label = current?.startedAt ? `「${current.startedAt}」` : "这条会话";
    const confirmed = window.confirm(
      `确定删除${label}吗？\n它的转录与问答会被永久删除，无法恢复。`,
    );
    if (!confirmed) return;
    setNotice("");
    const result = await safeInvoke<unknown>("delete_session", { id: selectedId });
    if (!result.ok) {
      // 后端错误是「删除会话失败：…」，这里的前缀是「删除失败：」。
      setNotice(`删除失败：${stripPrefix(result.error, "删除会话失败：")}`);
      return;
    }
    setNotice("会话已删除");
    setDetail(null);
    setSelectedId("");
    await refresh();
  }, [selectedId, sessions, refresh]);

  const removeAll = useCallback(async () => {
    // 用 total 而不是 sessions.length：列表最多加载 200 条，超过时确认框若显示
    // sessions.length 会少于实际删除量（delete_all_sessions 删的是全部）。
    const count = total > 0 ? total : sessions.length;
    if (count === 0) return;
    const first = window.confirm(
      `确定清空全部 ${count} 条会话记录吗？\n所有转录与问答都会被永久删除，无法恢复。`,
    );
    if (!first) return;
    const second = window.confirm(
      `再次确认：将永久删除 ${count} 条会话记录，删除后无法撤销。`,
    );
    if (!second) return;
    setNotice("");
    const result = await safeInvoke<unknown>("delete_all_sessions");
    if (!result.ok) {
      setNotice(`清空失败：${result.error}`);
      return;
    }
    setNotice(`全部 ${count} 条会话记录已清空`);
    setDetail(null);
    setSelectedId("");
    await refresh();
  }, [total, sessions, refresh]);

  /** 空会话条数：界面据此决定要不要显示「清理空会话」按钮。 */
  const [emptyCount, setEmptyCount] = useState(0);

  const refreshEmptyCount = useCallback(async () => {
    const result = await safeInvoke<number>("count_empty_sessions");
    setEmptyCount(result.ok && typeof result.data === "number" ? result.data : 0);
  }, []);

  useEffect(() => {
    if (enabled) void refreshEmptyCount();
  }, [enabled, refreshEmptyCount]);

  /**
   * 清理没有任何内容的会话。
   *
   * 先问条数再删：用户要知道会丢多少。
   */
  const cleanEmpty = useCallback(async () => {
    if (emptyCount <= 0) return;
    if (!window.confirm(`确定清理 ${emptyCount} 条没有任何内容的会话吗？\n只删除「没有转录也没有答案」的记录，有内容的不会动。`)) {
      return;
    }
    setNotice("");
    const result = await safeInvoke<number>("clean_empty_sessions");
    if (!result.ok) {
      setNotice(`清理失败：${result.error}`);
      return;
    }
    const removed = typeof result.data === "number" ? result.data : 0;
    setNotice(`已清理 ${removed} 条空会话`);
    setDetail(null);
    setSelectedId("");
    await refresh();
    await refreshEmptyCount();
  }, [emptyCount, refresh, refreshEmptyCount]);

  /**
   * 把全部会话导出到一个目录（批量备份）。
   *
   * 与单条导出的区别：只选**一次目录**，由后端一次写完。前端循环调单条导出会让
   * 用户点几十次保存框——备份是「一次性把能拿的都拿走」的场景。
   */
  const exportAllSessions = useCallback(async () => {
    setNotice("");
    let dir: string | null = null;
    try {
      dir = await openDialog({ directory: true, multiple: false, title: "选择导出目录" });
    } catch (reason) {
      setNotice(`导出失败：${String(reason)}`);
      return;
    }
    if (!dir || typeof dir !== "string") return;
    const result = await safeInvoke<string>("export_all_sessions", { dir });
    if (!result.ok) {
      setNotice(`导出失败：${result.error}`);
      return;
    }
    setNotice(result.data);
  }, []);

  /**
   * 保存会话备注（空串 = 清除，回落到时间戳）。
   *
   * 需要同时更新两处，否则界面会不一致：
   * - `sessions`：列表标题优先取 note，不改列表就还是旧标题；
   * - `detail`：详情页的输入框绑的是它，不改会被 useEffect 回滚成旧值。
   *
   * 失败时**抛出**而不是吞掉：输入框要把原因显示出来（保存失败静默回滚会让用户
   * 以为已经存上了）。
   */
  const rename = useCallback(async (id: string, note: string) => {
    const result = await safeInvoke("rename_session", { id, note });
    if (!result.ok) {
      throw new Error(result.error || "保存备注失败");
    }
    const trimmed = note.trim();
    setSessions((prev) =>
      prev.map((item) => (item.id === id ? { ...item, note: trimmed } : item)),
    );
    setDetail((prev) =>
      prev && prev.summary.id === id
        ? { ...prev, summary: { ...prev.summary, note: trimmed } }
        : prev,
    );
  }, []);

  /**
   * 界面上实际显示的会话：没搜索时是全部，搜索时按命中 id 过滤（保持原顺序）。
   *
   * 用 `matchedIds === null` 判断「不在搜索」，而不是「命中集为空」——
   * 后者代表搜了但没结果，界面要显示「没有匹配的会话」而不是退回全部列表。
   */
  const visibleSessions =
    matchedIds === null
      ? sessions
      : sessions.filter((session) => matchedIds.includes(session.id));

  /**
   * 搜索命中了、但命中项落在「未加载的更早会话」里的条数。
   *
   * 列表最多加载 200 条，而 `search_sessions` 在全部会话里搜。命中若落在更早
   * 未加载的会话上，会被上面的 `filter` 全部滤掉，界面显示「没有匹配」——
   * 但实际是有的。这里单独算出来，界面据此提示「另有 N 条命中在更早的会话里，
   * 可导出全部查看」，而不是谎报「没有匹配」。
   */
  const matchedNotLoaded =
    matchedIds === null
      ? 0
      : matchedIds.filter((id) => !sessions.some((session) => session.id === id)).length;

  return {
    sessions: visibleSessions,
    /** 会话总数（不受搜索影响），用于「共 N 条」这类文案。 */
    totalCount: total,
    query,
    setQuery,
    searching,
    /** 搜索失败的原因（与列表错误分开；只在搜索框下展示，不影响列表）。 */
    searchError,
    /** 是否处于搜索状态（区分「没搜」与「搜了没结果」）。 */
    isSearching: matchedIds !== null,
    /** 搜索命中的、但落在未加载的更早会话里的条数（界面据此避免误报「没有匹配」）。 */
    matchedNotLoaded,
    /** 是否因为条数上限被截断（界面据此提示「只显示最近 200 条」）。 */
    limited,
    loading,
    error,
    selectedId,
    detail,
    detailLoading,
    detailError,
    notice,
    refresh,
    open,
    exportMarkdown,
    remove,
    removeAll,
    rename,
    exportAllSessions,
    emptyCount,
    cleanEmpty,
  };
}

function safeFilename(id: string): string {
  const cleaned = id.replace(/[\\/:*?"<>|\s]+/g, "-").replace(/^-+|-+$/g, "");
  return cleaned || "hint-session";
}

/** 后端错误里已含同名中文前缀时剥掉，避免「导出失败：导出失败：…」。 */
function stripPrefix(text: string, prefix: string): string {
  const stripped = text.startsWith(prefix) ? text.slice(prefix.length) : text;
  return stripped.trim() || text.trim();
}
