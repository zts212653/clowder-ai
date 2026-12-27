import { dispatchByline } from "../lib/messagePresentation";
import {
  Archive,
  ArrowLeft,
  ChevronRight,
  FileText,
  Hash,
  MessageSquare,
  RotateCcw,
  Search,
  X,
} from "lucide-react";
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  api,
  STATUS_META,
  type Agent,
  type Locale,
  type MessageSearchHit,
  type Project,
  type SearchResult,
  type Topic,
  type TopicSearchHit,
  type WorkSearchHit,
} from "../lib/api";
import { isImeComposing } from "../lib/ime";
import { formatLocaleTag, useI18n } from "../lib/i18n";
import {
  buildSearchDisplayItems,
  buildSearchScopeKey,
  formatDrillCountLabel,
  mergePaginatedMessages,
  resolveSearchKeyAction,
  SEARCH_DRILL_LIMIT,
  SEARCH_GROUPED_LIMIT,
  type FlatSearchItem,
  type SearchDrillTopic,
} from "../lib/searchModal";
import { getTopicDisplayTitle } from "../lib/topicTitle";
import { WorkingIndicator } from "../ui/WorkingIndicator";
import "./SearchModal.css";

interface SearchModalProps {
  initialQuery?: string;
  projects: Project[];
  agents: Agent[];
  onJump: (topicId: string, messageId?: string, targetSeq?: number) => void;
  onOpenWork?: (workId: string, version?: number | null) => void;
  onClose: () => void;
}

const EMPTY_RESULT: SearchResult = { query: "", topics: [], messages: [], works: [], hasMoreMessages: false };

function formatShortTime(iso: string, locale: Locale): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const now = new Date();
  const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  const tag = formatLocaleTag(locale);
  return sameDay
    ? d.toLocaleTimeString(tag, { hour: "2-digit", minute: "2-digit" })
    : d.toLocaleDateString(tag, { month: "numeric", day: "numeric" });
}

function highlightText(text: string, query: string) {
  const terms = query.trim().split(/\s+/).filter(Boolean).sort((a, b) => b.length - a.length);
  if (terms.length === 0) return text;
  const re = new RegExp(`(${terms.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`, "gi");
  return text.split(re).map((part, idx) =>
    idx % 2 === 1 ? <mark className="search-mark" key={idx}>{part}</mark> : <Fragment key={idx}>{part}</Fragment>,
  );
}

function buildSearchRequestParams(q: string, projectId: string, archivedOnly: boolean, drillId: string, offset: number) {
  return {
    q,
    projectId: drillId ? undefined : projectId || undefined,
    topicId: drillId || undefined,
    archived: !drillId && archivedOnly ? ("only" as const) : undefined,
    limit: drillId ? SEARCH_DRILL_LIMIT : SEARCH_GROUPED_LIMIT,
    offset,
    perTopic: drillId ? undefined : 1,
    includeWorks: !drillId,
  };
}

function useSearchModalData(query: string, projectId: string, archivedOnly: boolean, drillTopic: SearchDrillTopic | null) {
  const [archivedTopics, setArchivedTopics] = useState<Topic[]>([]);
  const [result, setResult] = useState<SearchResult>(EMPTY_RESULT);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);
  const [retryTick, setRetryTick] = useState(0);
  const [selectedIdx, setSelectedIdx] = useState(0);
  const reqIdRef = useRef(0);
  const lastScopeRef = useRef("");
  const drillId = drillTopic?.id ?? "";
  const trimmed = query.trim();
  const scopeKey = buildSearchScopeKey(trimmed, projectId, archivedOnly, drillId);

  useEffect(() => {
    const reqId = ++reqIdRef.current;
    lastScopeRef.current = scopeKey;
    setResult(EMPTY_RESULT);
    setArchivedTopics([]);
    setError(null);
    setLoadMoreError(null);
    setLoadingMore(false);
    setSelectedIdx(0);
    if (!trimmed) {
      if (!archivedOnly || drillId) { setLoading(false); return; }
      setLoading(true);
      void api.listTopics({ archived: "only" })
        .then((list) => { if (reqId === reqIdRef.current) setArchivedTopics(projectId ? list.filter((t) => t.projects.some((p) => p.id === projectId)) : list); })
        .catch((err: unknown) => { if (reqId === reqIdRef.current) setError(err instanceof Error ? err.message : String(err)); })
        .finally(() => { if (reqId === reqIdRef.current) setLoading(false); });
      return;
    }
    setLoading(true);
    const timer = window.setTimeout(() => {
      void api.search(buildSearchRequestParams(trimmed, projectId, archivedOnly, drillId, 0))
        .then((res) => { if (reqId === reqIdRef.current) { setResult(res); setSelectedIdx(0); } })
        .catch((err: unknown) => { if (reqId === reqIdRef.current) { setResult(EMPTY_RESULT); setError(err instanceof Error ? err.message : String(err)); } })
        .finally(() => { if (reqId === reqIdRef.current) setLoading(false); });
    }, drillId ? 0 : 140);
    return () => window.clearTimeout(timer);
  }, [trimmed, projectId, archivedOnly, drillId, scopeKey, retryTick]);

  const loadMore = useCallback(() => {
    if (!trimmed || loading || loadingMore || !result.hasMoreMessages) return;
    const reqId = reqIdRef.current;
    setLoadingMore(true);
    setLoadMoreError(null);
    void api.search(buildSearchRequestParams(trimmed, projectId, archivedOnly, drillId, result.messages.length))
      .then((res) => {
        if (reqId !== reqIdRef.current) return;
        setResult((prev) => ({ ...prev, messages: mergePaginatedMessages(prev.messages, res.messages), hasMoreMessages: Boolean(res.hasMoreMessages) }));
      })
      .catch((err: unknown) => { if (reqId === reqIdRef.current) setLoadMoreError(err instanceof Error ? err.message : String(err)); })
      .finally(() => { if (reqId === reqIdRef.current) setLoadingMore(false); });
  }, [trimmed, loading, loadingMore, result.hasMoreMessages, result.messages.length, drillId, projectId, archivedOnly]);

  const scopeMatches = lastScopeRef.current === scopeKey;
  return {
    archivedTopics: scopeMatches ? archivedTopics : [],
    result: scopeMatches ? result : EMPTY_RESULT,
    loading,
    loadingMore,
    error,
    loadMoreError,
    selectedIdx,
    setSelectedIdx,
    loadMore,
    retry: useCallback(() => setRetryTick((v) => v + 1), []),
  };
}

function SearchFilterBar(p: { projects: Project[]; projectId: string; archivedOnly: boolean; onSetProjectId: React.Dispatch<React.SetStateAction<string>>; onSetArchivedOnly: React.Dispatch<React.SetStateAction<boolean>> }) {
  const { L } = useI18n();
  return (
    <div className="search-filter-bar no-scrollbar">
      <button type="button" className={`search-chip is-scope${!p.archivedOnly ? " is-active" : ""}`} onClick={() => p.onSetArchivedOnly(false)}>{L("全部", "All")}</button>
      <button type="button" className={`search-chip is-scope${p.archivedOnly ? " is-active" : ""}`} onClick={() => p.onSetArchivedOnly((v) => !v)}>
        <Archive size={11.5} />
        <span>{L("已归档", "Archived")}</span>
      </button>
      {p.projects.length > 1 && (
        <>
          <span className="search-chip-sep" aria-hidden="true" />
          <button type="button" className={`search-chip${p.projectId === "" ? " is-active" : ""}`} onClick={() => p.onSetProjectId("")}>{L("全部项目", "All Projects")}</button>
          {p.projects.map((proj) => (
            <button key={proj.id} type="button" className={`search-chip${p.projectId === proj.id ? " is-active" : ""}`} onClick={() => p.onSetProjectId((prev) => (prev === proj.id ? "" : proj.id))}>{proj.name}</button>
          ))}
        </>
      )}
    </div>
  );
}

function SearchTopicGroup(p: { topics: TopicSearchHit[]; trimmed: string; archivedOnly: boolean; selectedIdx: number; onHover: (idx: number) => void; onSelect: (topicId: string) => void }) {
  const { L, resolvedLocale } = useI18n();
  return (
    <div className="search-group">
      <div className="search-group-label">
        <span>{!p.trimmed && p.archivedOnly ? L("已归档话题", "Archived Topics") : L("话题", "Topics")}</span>
        <span className="search-group-count">{p.topics.length}</span>
      </div>
      {p.topics.map((t, idx) => {
        const proj = t.projects && t.projects.length > 1 ? L("跨仓", "Multi-repo") : t.projects?.[0]?.name ?? "";
        const st = STATUS_META[t.status] ?? STATUS_META.idle;
        return (
          <div key={t.topicId} data-search-idx={idx} className={`search-row${p.selectedIdx === idx ? " is-selected" : ""}`} onMouseEnter={() => p.onHover(idx)}>
            <div className="search-row-top">
              <button type="button" className="search-row-head" onClick={() => p.onSelect(t.topicId)}>
                <span className="search-row-icon" title={t.archived ? L("已归档", "Archived") : st.label} aria-hidden="true">
                  {t.archived ? (
                    <Archive size={13} />
                  ) : t.status === "working" ? (
                    <WorkingIndicator size={12} />
                  ) : t.status === "needs_reply" || t.status === "error" ? (
                    <span className="dot" style={{ background: st.color }} />
                  ) : (
                    <Hash size={13} />
                  )}
                </span>
                <span className="search-row-title">{highlightText(getTopicDisplayTitle(t.title, L), p.trimmed)}</span>
                {t.archived && !p.archivedOnly && <span className="search-row-archived">{L("已归档", "Archived")}</span>}
                {proj && <span className="search-row-meta is-hide-narrow">{proj}</span>}
              </button>
              <div className="search-row-right">
                <span className="search-row-time">{formatShortTime(t.updatedAt, resolvedLocale)}</span>
              </div>
            </div>
            {t.matchedOldTitle && (
              <button type="button" className="search-row-sub" onClick={() => p.onSelect(t.topicId)}>
                <span className="search-old-label">{L("曾用名：", "Formerly: ")}</span>
                {highlightText(t.matchedOldTitle, p.trimmed)}
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}

function SearchMessageGroup(p: {
  messages: MessageSearchHit[];
  baseIdx: number;
  trimmed: string;
  archivedOnly: boolean;
  inDrill: boolean;
  selectedIdx: number;
  agentMap: Map<string, Agent>;
  onHover: (idx: number) => void;
  onSelect: (topicId: string, messageId: string, seq: number) => void;
  onDrill: (topic: SearchDrillTopic) => void;
}) {
  const { L, resolvedLocale } = useI18n();
  return (
    <div className="search-group">
      <div className="search-group-label">
        <span>{L("消息", "Messages")}</span>
        <span className="search-group-count">{p.messages.length}</span>
      </div>
      {p.messages.map((m, idx) => {
        const flatIdx = p.baseIdx + idx;
        const sender = m.senderType === "user" ? dispatchByline(m)?.original ?? L("你", "You")
          : m.senderType === "event" ? L(`事件 · ${m.senderName || "外部"}`, `Event · ${m.senderName || "External"}`)
          : m.senderType === "schedule" ? L(`定时 · ${m.senderName || "任务"}`, `Schedule · ${m.senderName || "Job"}`)
          : m.agentId ? p.agentMap.get(m.agentId)?.displayName ?? m.senderName ?? m.agentId : m.senderName || L("系统", "System");
        const hits = m.topicHitCount ?? 0;
        return (
          <div key={m.messageId} data-search-idx={flatIdx} className={`search-row${p.selectedIdx === flatIdx ? " is-selected" : ""}`} onMouseEnter={() => p.onHover(flatIdx)}>
            <div className="search-row-top">
              <button type="button" className="search-row-head" onClick={() => p.onSelect(m.topicId, m.messageId, m.seq)}>
                <span className="search-row-icon" aria-hidden="true"><MessageSquare size={12.5} /></span>
                <span className="search-row-title">{m.topicTitle}</span>
                {m.archived && !p.archivedOnly && <span className="search-row-archived">{L("已归档", "Archived")}</span>}
                {m.channel === "dm" && <span className="search-row-archived">{L("私聊", "DM")}</span>}
                <span className="search-row-meta is-hide-narrow">{sender}</span>
              </button>
              <div className="search-row-right">
                {!p.inDrill && hits > 1 && (
                  <button
                    type="button"
                    className="search-hit-chip"
                    aria-label={L(`查看「${m.topicTitle}」全部 ${hits} 条命中`, `View all ${hits} hits in ${m.topicTitle}`)}
                    onClick={() => p.onDrill({ id: m.topicId, title: m.topicTitle, hitCount: hits, hitCountQuery: p.trimmed })}
                  >
                    <span>{L(`${hits} 条`, `${hits} hits`)}</span>
                    <ChevronRight size={11} aria-hidden="true" />
                  </button>
                )}
                <span className="search-row-time">{formatShortTime(m.createdAt, resolvedLocale)}</span>
              </div>
            </div>
            <button type="button" className="search-row-snippet" onClick={() => p.onSelect(m.topicId, m.messageId, m.seq)}>
              {highlightText(m.snippet, p.trimmed)}
            </button>
          </div>
        );
      })}
    </div>
  );
}

function SearchWorkGroup(p: { works: WorkSearchHit[]; baseIdx: number; trimmed: string; archivedOnly: boolean; selectedIdx: number; onHover: (idx: number) => void; onSelect: (workId: string, version: number) => void }) {
  const { L, resolvedLocale } = useI18n();
  return (
    <div className="search-group">
      <div className="search-group-label">
        <span>{L("作品", "Works")}</span>
        <span className="search-group-count">{p.works.length}</span>
      </div>
      {p.works.map((w, idx) => {
        const flatIdx = p.baseIdx + idx;
        const meta = [w.topicTitle, w.projectName].filter(Boolean).join(" · ");
        return (
          <div key={w.workId} data-search-idx={flatIdx} className={`search-row${p.selectedIdx === flatIdx ? " is-selected" : ""}`} onMouseEnter={() => p.onHover(flatIdx)}>
            <div className="search-row-top">
              <button type="button" className="search-row-head" onClick={() => p.onSelect(w.workId, w.version)}>
                <span className="search-row-icon" aria-hidden="true"><FileText size={13} /></span>
                <span className="search-row-title">{highlightText(w.title || w.slug, p.trimmed)}</span>
                <span className="search-work-ver">v{w.version}</span>
                {w.archived && !p.archivedOnly && <span className="search-row-archived">{L("已归档", "Archived")}</span>}
              </button>
              <div className="search-row-right">
                <span className="search-row-time">{formatShortTime(w.updatedAt, resolvedLocale)}</span>
              </div>
            </div>
            {meta && <button type="button" className="search-row-sub" onClick={() => p.onSelect(w.workId, w.version)}>{highlightText(meta, p.trimmed)}</button>}
          </div>
        );
      })}
    </div>
  );
}

function SearchStateBox(p: {
  trimmed: string;
  projectId: string;
  archivedOnly: boolean;
  inDrill: boolean;
  loading: boolean;
  error: string | null;
  hasItems: boolean;
  onRetry: () => void;
  onClearProject: () => void;
  onIncludeActive: () => void;
  onReset: () => void;
  onBackDrill: () => void;
}) {
  const { L } = useI18n();
  if (p.error && !p.hasItems) {
    return (
      <div className="search-empty is-error" role="alert">
        <div>{L(`搜索失败：${p.error}`, `Search failed: ${p.error}`)}</div>
        <button type="button" className="search-action-btn is-danger" onClick={p.onRetry}><RotateCcw size={13} /><span>{L("重试", "Retry")}</span></button>
      </div>
    );
  }
  if (!p.trimmed && !p.archivedOnly && !p.inDrill) {
    return <div className="search-empty">{L("输入关键词实时检索全部话题、消息与作品（含已归档），或点击上方「已归档」浏览历史", "Type to search topics, messages, and works (including archived), or click Archived above")}</div>;
  }
  if (p.hasItems) return null;
  if (p.loading) return <div className="search-empty">{!p.trimmed && p.archivedOnly ? L("加载已归档话题…", "Loading archived topics…") : L("搜索中…", "Searching…")}</div>;
  if (!p.trimmed && p.archivedOnly) return <div className="search-empty">{L("暂无已归档的话题", "No archived topics")}</div>;
  return (
    <div className="search-empty">
      <div>{p.inDrill ? L(`当前话题下没有找到与「${p.trimmed}」相关的消息`, `No messages matching "${p.trimmed}" in this topic`) : p.archivedOnly ? L(`没有找到与「${p.trimmed}」相关的已归档结果`, `No archived results matching "${p.trimmed}"`) : L(`没有找到与「${p.trimmed}」相关的话题、消息或作品`, `No topics, messages, or works matching "${p.trimmed}"`)}</div>
      {(p.inDrill || p.projectId || p.archivedOnly) && (
        <div className="search-state-actions">
          {p.inDrill && <button type="button" className="search-action-btn" onClick={p.onBackDrill}><ArrowLeft size={13} /><span>{L("返回全部结果", "Back to all results")}</span></button>}
          {!p.inDrill && p.projectId && <button type="button" className="search-action-btn" onClick={p.onClearProject}>{L("搜索全部项目", "Search all projects")}</button>}
          {!p.inDrill && p.archivedOnly && <button type="button" className="search-action-btn" onClick={p.onIncludeActive}>{L("包含未归档", "Include active")}</button>}
          {!p.inDrill && p.projectId && p.archivedOnly && <button type="button" className="search-action-btn" onClick={p.onReset}>{L("清除筛选", "Clear filters")}</button>}
        </div>
      )}
    </div>
  );
}

function useSearchKeyboard(
  items: FlatSearchItem[],
  selectedIdx: number,
  setSelectedIdx: React.Dispatch<React.SetStateAction<number>>,
  inDrill: boolean,
  onBackDrill: () => void,
  onOpen: (item: FlatSearchItem) => void,
  onClose: () => void,
  resultsRef: React.RefObject<HTMLDivElement | null>,
) {
  const navRef = useRef(false);
  useEffect(() => {
    if (!navRef.current) return;
    navRef.current = false;
    const container = resultsRef.current;
    const row = container?.querySelector<HTMLElement>(`[data-search-idx="${selectedIdx}"]`);
    row?.scrollIntoView({ block: "nearest" });
    if (container && document.activeElement && container.contains(document.activeElement)) {
      row?.querySelector<HTMLButtonElement>(".search-row-head")?.focus({ preventScroll: true });
    }
  }, [selectedIdx, resultsRef]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const targetIsInteractive = e.target instanceof Element && Boolean(e.target.closest("button, a, [role='button']"));
      const action = resolveSearchKeyAction({ key: e.key, composing: isImeComposing(e), hasItems: items.length > 0, inDrillMode: inDrill, targetIsInteractive });
      if (action === "ignore") return;
      e.preventDefault();
      if (action === "drill_back") onBackDrill();
      else if (action === "close") onClose();
      else if (action === "next") { navRef.current = true; setSelectedIdx((prev) => (prev + 1) % items.length); }
      else if (action === "prev") { navRef.current = true; setSelectedIdx((prev) => (prev - 1 + items.length) % items.length); }
      else if (action === "open" && items[selectedIdx]) onOpen(items[selectedIdx]);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [items, selectedIdx, setSelectedIdx, inDrill, onBackDrill, onOpen, onClose]);
}

export function SearchModal({ initialQuery = "", projects, agents, onJump, onOpenWork, onClose }: SearchModalProps) {
  const { L } = useI18n();
  const [query, setQuery] = useState(initialQuery);
  const [projectId, setProjectId] = useState("");
  const [archivedOnly, setArchivedOnly] = useState(false);
  const [drillTopic, setDrillTopic] = useState<SearchDrillTopic | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const resultsRef = useRef<HTMLDivElement>(null);
  const data = useSearchModalData(query, projectId, archivedOnly, drillTopic);
  const agentMap = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);
  const clearDrill = useCallback(() => setDrillTopic(null), []);
  const updateQuery = useCallback((next: string) => {
    setQuery(next);
    if (!next.trim()) setDrillTopic(null);
  }, []);

  useEffect(() => { inputRef.current?.focus(); inputRef.current?.select(); }, []);

  const { displayTopics, messages, works, items } = useMemo(
    () => buildSearchDisplayItems(query, archivedOnly, data.archivedTopics, data.result, Boolean(drillTopic)),
    [query, archivedOnly, data.archivedTopics, data.result, drillTopic],
  );
  const openItem = useCallback((item: FlatSearchItem) => {
    if (item.kind === "topic") onJump(item.hit.topicId);
    else if (item.kind === "message") onJump(item.hit.topicId, item.hit.messageId, item.hit.seq);
    else onOpenWork?.(item.hit.workId, item.hit.version);
    onClose();
  }, [onJump, onOpenWork, onClose]);

  useSearchKeyboard(items, data.selectedIdx, data.setSelectedIdx, Boolean(drillTopic), clearDrill, openItem, onClose, resultsRef);
  const trimmed = query.trim();

  return (
    <div className="modal-backdrop search-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="search-modal" role="dialog" aria-modal="true" aria-label={L("全局搜索猫咖话题、消息与作品", "Search Clowder topics, messages, and works")}>
        <div className="search-input-row">
          <Search size={15} className="search-input-icon" />
          <input ref={inputRef} value={query} onChange={(e) => updateQuery(e.target.value)} placeholder={L("搜索猫咖话题、消息与作品…", "Search topics, messages, and works…")} aria-label={L("全局搜索关键词", "Global search query")} />
          {query && (
            <button type="button" className="search-clear-btn" title={L("清空", "Clear")} aria-label={L("清空搜索词", "Clear search query")} onClick={() => { updateQuery(""); inputRef.current?.focus(); }}>
              <X size={13} />
            </button>
          )}
          <kbd className="search-esc">Esc</kbd>
        </div>
        {drillTopic ? (
          <div className="search-drill-bar">
            <button type="button" className="search-drill-back" onClick={clearDrill}><ArrowLeft size={13} aria-hidden="true" /><span>{L("返回全部", "Back")}</span></button>
            <span className="search-drill-title">{drillTopic.title}</span>
            <span className="search-drill-count">{formatDrillCountLabel(drillTopic, trimmed, messages.length, Boolean(data.result.hasMoreMessages))}</span>
          </div>
        ) : (
          <SearchFilterBar projects={projects} projectId={projectId} archivedOnly={archivedOnly} onSetProjectId={setProjectId} onSetArchivedOnly={setArchivedOnly} />
        )}
        <div
          className="search-results"
          ref={resultsRef}
          onFocus={(e) => {
            const raw = e.target.closest<HTMLElement>("[data-search-idx]")?.dataset.searchIdx;
            if (raw === undefined) return;
            const idx = Number.parseInt(raw, 10);
            if (!Number.isNaN(idx) && idx >= 0 && idx < items.length) data.setSelectedIdx(idx);
          }}
        >
          <SearchStateBox trimmed={trimmed} projectId={projectId} archivedOnly={archivedOnly} inDrill={Boolean(drillTopic)} loading={data.loading} error={data.error} hasItems={items.length > 0} onRetry={data.retry} onClearProject={() => setProjectId("")} onIncludeActive={() => setArchivedOnly(false)} onReset={() => { setProjectId(""); setArchivedOnly(false); }} onBackDrill={clearDrill} />
          {displayTopics.length > 0 && <SearchTopicGroup topics={displayTopics} trimmed={trimmed} archivedOnly={archivedOnly} selectedIdx={data.selectedIdx} onHover={data.setSelectedIdx} onSelect={(id) => { onJump(id); onClose(); }} />}
          {messages.length > 0 && <SearchMessageGroup messages={messages} baseIdx={displayTopics.length} trimmed={trimmed} archivedOnly={archivedOnly} inDrill={Boolean(drillTopic)} selectedIdx={data.selectedIdx} agentMap={agentMap} onHover={data.setSelectedIdx} onSelect={(tid, mid, seq) => { onJump(tid, mid, seq); onClose(); }} onDrill={setDrillTopic} />}
          {works.length > 0 && <SearchWorkGroup works={works} baseIdx={displayTopics.length + messages.length} trimmed={trimmed} archivedOnly={archivedOnly} selectedIdx={data.selectedIdx} onHover={data.setSelectedIdx} onSelect={(wid, ver) => { onOpenWork?.(wid, ver); onClose(); }} />}
          {data.result.hasMoreMessages && trimmed && !data.loadMoreError && (
            <div className="search-load-more-wrap">
              <button type="button" className="search-action-btn" disabled={data.loadingMore} onClick={data.loadMore}>{data.loadingMore ? L("加载中…", "Loading…") : L("加载更多命中", "Load more hits")}</button>
            </div>
          )}
          {data.loadMoreError && (
            <div className="search-load-more-wrap">
              <button type="button" className="search-action-btn is-danger" disabled={data.loadingMore} onClick={data.loadMore}>
                <RotateCcw size={13} />
                <span>{data.loadingMore ? L("加载中…", "Loading…") : L("加载更多失败，重试", "Retry load more")}</span>
              </button>
            </div>
          )}
        </div>
        <div className="search-footer">
          <span>{L("↑↓ 选择", "↑↓ Navigate")}</span>
          <span>{L("Enter 打开", "Enter Open")}</span>
          <span>{drillTopic ? L("Esc 返回", "Esc Back") : L("Esc 关闭", "Esc Close")}</span>
        </div>
      </div>
    </div>
  );
}
