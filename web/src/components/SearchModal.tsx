import { Archive, Hash, MessageSquare, Search, X } from "lucide-react";
import { Fragment, useEffect, useMemo, useRef, useState } from "react";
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
} from "../lib/api";
import { isImeComposing } from "../lib/ime";
import { formatLocaleTag, useI18n } from "../lib/i18n";
import { getTopicDisplayTitle } from "../lib/topicTitle";
import { WorkingIndicator } from "../ui/WorkingIndicator";
import "./SearchModal.css";

interface SearchModalProps {
  initialQuery?: string;
  projects: Project[];
  agents: Agent[];
  onJump: (topicId: string, messageId?: string) => void;
  onClose: () => void;
}

type FlatItem =
  | { kind: "topic"; key: string; hit: TopicSearchHit }
  | { kind: "message"; key: string; hit: MessageSearchHit };

function formatShortTime(iso: string, locale: Locale): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  const tag = formatLocaleTag(locale);
  if (sameDay) {
    return d.toLocaleTimeString(tag, { hour: "2-digit", minute: "2-digit" });
  }
  return d.toLocaleDateString(tag, { month: "numeric", day: "numeric" });
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function highlightText(text: string, query: string) {
  const terms = query
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  if (terms.length === 0) return text;
  const re = new RegExp(`(${terms.map(escapeRegExp).join("|")})`, "gi");
  const parts = text.split(re);
  return parts.map((part, idx) =>
    idx % 2 === 1 ? (
      <mark className="search-mark" key={idx}>
        {part}
      </mark>
    ) : (
      <Fragment key={idx}>{part}</Fragment>
    ),
  );
}

function useSearchModalResults(query: string, projectId: string, archivedOnly: boolean) {
  const [archivedTopics, setArchivedTopics] = useState<Topic[]>([]);
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<SearchResult>({
    query: "",
    topics: [],
    messages: [],
  });
  const [selectedIdx, setSelectedIdx] = useState(0);

  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed) {
      setResult({ query: "", topics: [], messages: [] });
      if (!archivedOnly) {
        setArchivedTopics([]);
        setLoading(false);
        setSelectedIdx(0);
        return;
      }

      let cancelled = false;
      setLoading(true);
      void api
        .listTopics({ archived: "only" })
        .then((list) => {
          if (cancelled) return;
          const filtered = projectId
            ? list.filter((t) => t.projects.some((p) => p.id === projectId))
            : list;
          setArchivedTopics(filtered);
          setSelectedIdx(0);
        })
        .catch(() => {
          if (!cancelled) setArchivedTopics([]);
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
      return () => {
        cancelled = true;
      };
    }

    setArchivedTopics([]);
    let cancelled = false;
    setLoading(true);
    const timer = window.setTimeout(() => {
      void api
        .search({
          q: trimmed,
          projectId: projectId || undefined,
          archived: archivedOnly ? "only" : undefined,
          limit: 30,
        })
        .then((res) => {
          if (cancelled) return;
          setResult(res);
          setSelectedIdx(0);
        })
        .catch(() => {
          if (cancelled) return;
          setResult({ query: trimmed, topics: [], messages: [] });
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    }, 150);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [query, projectId, archivedOnly]);

  return { archivedTopics, loading, result, selectedIdx, setSelectedIdx };
}

function SearchFilterBar({
  projects,
  projectId,
  archivedOnly,
  onSetProjectId,
  onSetArchivedOnly,
}: {
  projects: Project[];
  projectId: string;
  archivedOnly: boolean;
  onSetProjectId: React.Dispatch<React.SetStateAction<string>>;
  onSetArchivedOnly: React.Dispatch<React.SetStateAction<boolean>>;
}) {
  const { L } = useI18n();
  return (
    <div className="search-filter-bar no-scrollbar">
      <button
        type="button"
        className={`search-chip is-scope${!archivedOnly ? " is-active" : ""}`}
        onClick={() => onSetArchivedOnly(false)}
      >
        {L("全部", "All")}
      </button>
      <button
        type="button"
        className={`search-chip is-scope${archivedOnly ? " is-active" : ""}`}
        onClick={() => onSetArchivedOnly((v) => !v)}
      >
        <Archive size={11.5} />
        <span>{L("已归档", "Archived")}</span>
      </button>
      {projects.length > 1 && (
        <>
          <span className="search-chip-sep" aria-hidden="true" />
          <button
            type="button"
            className={`search-chip${projectId === "" ? " is-active" : ""}`}
            onClick={() => onSetProjectId("")}
          >
            {L("全部项目", "All Projects")}
          </button>
          {projects.map((p) => (
            <button
              key={p.id}
              type="button"
              className={`search-chip${projectId === p.id ? " is-active" : ""}`}
              onClick={() => onSetProjectId((prev) => (prev === p.id ? "" : p.id))}
            >
              {p.name}
            </button>
          ))}
        </>
      )}
    </div>
  );
}

function SearchTopicResultsGroup({
  displayTopics,
  trimmed,
  archivedOnly,
  selectedIdx,
  onHoverIdx,
  onSelectTopic,
}: {
  displayTopics: TopicSearchHit[];
  trimmed: string;
  archivedOnly: boolean;
  selectedIdx: number;
  onHoverIdx: (idx: number) => void;
  onSelectTopic: (topicId: string) => void;
}) {
  const { L, resolvedLocale } = useI18n();
  return (
    <div className="search-group">
      <div className="search-group-label">
        {!trimmed && archivedOnly ? L("已归档话题", "Archived Topics") : L("话题", "Topics")}
      </div>
      {displayTopics.map((t, idx) => {
        const st = STATUS_META[t.status] ?? STATUS_META.idle;
        const projLabel =
          t.projects && t.projects.length > 1
            ? L("跨仓", "Multi-repo")
            : t.projects && t.projects.length === 1
              ? t.projects[0].name
              : "";
        return (
          <button
            key={t.topicId}
            type="button"
            className={`search-row${selectedIdx === idx ? " is-selected" : ""}`}
            onMouseEnter={() => onHoverIdx(idx)}
            onClick={() => onSelectTopic(t.topicId)}
          >
            <div className="search-row-top">
              {t.archived ? (
                <Archive size={13} className="search-row-icon" />
              ) : (
                <>
                  <Hash size={13} className="search-row-icon" />
                  {t.status === "working" ? (
                    <WorkingIndicator size={12} />
                  ) : (
                    <span className="dot" style={{ background: st.color }} />
                  )}
                </>
              )}
              <span className="search-row-title">
                {highlightText(getTopicDisplayTitle(t.title, L), trimmed)}
              </span>
              {t.archived && !archivedOnly && (
                <span className="search-row-archived">{L("已归档", "Archived")}</span>
              )}
              {projLabel && <span className="search-row-tag">{projLabel}</span>}
              <span className="search-row-time">{formatShortTime(t.updatedAt, resolvedLocale)}</span>
            </div>
          </button>
        );
      })}
    </div>
  );
}

function SearchMessageResultsGroup({
  messages,
  topicCount,
  trimmed,
  archivedOnly,
  selectedIdx,
  agentMap,
  onHoverIdx,
  onSelectMessage,
}: {
  messages: MessageSearchHit[];
  topicCount: number;
  trimmed: string;
  archivedOnly: boolean;
  selectedIdx: number;
  agentMap: Map<string, Agent>;
  onHoverIdx: (idx: number) => void;
  onSelectMessage: (topicId: string, messageId: string) => void;
}) {
  const { L, resolvedLocale } = useI18n();
  return (
    <div className="search-group">
      <div className="search-group-label">{L("消息", "Messages")}</div>
      {messages.map((m, idx) => {
        const flatIdx = topicCount + idx;
        const sender =
          m.senderType === "user"
            ? L("你", "You")
            : m.senderType === "event"
              ? L(`事件 · ${m.senderName || "外部"}`, `Event · ${m.senderName || "External"}`)
              : m.senderType === "schedule"
                ? L(`定时 · ${m.senderName || "任务"}`, `Schedule · ${m.senderName || "Job"}`)
                : m.agentId
                  ? agentMap.get(m.agentId)?.displayName ?? m.senderName ?? m.agentId
                  : m.senderName || L("系统", "System");
        return (
          <button
            key={m.messageId}
            type="button"
            className={`search-row${selectedIdx === flatIdx ? " is-selected" : ""}`}
            onMouseEnter={() => onHoverIdx(flatIdx)}
            onClick={() => onSelectMessage(m.topicId, m.messageId)}
          >
            <div className="search-row-top">
              <MessageSquare size={12.5} className="search-row-icon" />
              <span className="search-row-title">{m.topicTitle}</span>
              {m.archived && !archivedOnly && (
                <span className="search-row-archived">{L("已归档", "Archived")}</span>
              )}
              <span className="search-row-sender">
                {sender}
                {m.channel === "dm" ? L(" · 私聊", " · DM") : ""}
              </span>
              <span className="search-row-time">{formatShortTime(m.createdAt, resolvedLocale)}</span>
            </div>
            <div className="search-row-snippet">{highlightText(m.snippet, trimmed)}</div>
          </button>
        );
      })}
    </div>
  );
}

function useSearchModalKeyboard(
  items: FlatItem[],
  selectedIdx: number,
  setSelectedIdx: React.Dispatch<React.SetStateAction<number>>,
  onJump: (topicId: string, messageId?: string) => void,
  onClose: () => void,
) {
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (isImeComposing(e)) return;
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
        return;
      }
      if (e.key === "ArrowDown" && items.length > 0) {
        e.preventDefault();
        setSelectedIdx((prev) => (prev + 1) % items.length);
        return;
      }
      if (e.key === "ArrowUp" && items.length > 0) {
        e.preventDefault();
        setSelectedIdx((prev) => (prev - 1 + items.length) % items.length);
        return;
      }
      if (e.key === "Enter" && items[selectedIdx]) {
        e.preventDefault();
        const picked = items[selectedIdx];
        if (picked.kind === "topic") onJump(picked.hit.topicId);
        else onJump(picked.hit.topicId, picked.hit.messageId);
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [items, selectedIdx, setSelectedIdx, onJump, onClose]);
}

function SearchEmptyStates({
  trimmed,
  archivedOnly,
  loading,
  hasItems,
}: {
  trimmed: string;
  archivedOnly: boolean;
  loading: boolean;
  hasItems: boolean;
}) {
  const { L } = useI18n();
  if (!trimmed && !archivedOnly) {
    return (
      <div className="search-empty">
        {L(
          "输入关键词实时检索全部话题与消息（含已归档），或点击上方「已归档」浏览历史",
          "Type to search all topics and messages (including archived), or click Archived above to browse history",
        )}
      </div>
    );
  }
  if (hasItems) return null;
  if (!trimmed && archivedOnly) {
    return (
      <div className="search-empty">
        {loading ? L("加载已归档话题…", "Loading archived topics…") : L("暂无已归档的话题", "No archived topics")}
      </div>
    );
  }
  if (loading) {
    return <div className="search-empty">{L("搜索中…", "Searching…")}</div>;
  }
  return (
    <div className="search-empty">
      {archivedOnly
        ? L(`没有找到与「${trimmed}」相关的已归档话题或消息`, `No archived topics or messages matching "${trimmed}"`)
        : L(`没有找到与「${trimmed}」相关的话题或消息`, `No topics or messages matching "${trimmed}"`)}
    </div>
  );
}

function SearchInputRow({
  inputRef,
  query,
  onQueryChange,
}: {
  inputRef: React.RefObject<HTMLInputElement | null>;
  query: string;
  onQueryChange: (val: string) => void;
}) {
  const { L } = useI18n();
  return (
    <div className="search-input-row">
      <Search size={15} className="search-input-icon" />
      <input
        ref={inputRef}
        value={query}
        onChange={(e) => onQueryChange(e.target.value)}
        placeholder={L("搜索猫咖话题与消息内容…", "Search topics and messages…")}
        aria-label={L("搜索关键词", "Search query")}
      />
      {query && (
        <button
          type="button"
          className="search-clear-btn"
          title={L("清空", "Clear")}
          onClick={() => {
            onQueryChange("");
            inputRef.current?.focus();
          }}
        >
          <X size={13} />
        </button>
      )}
      <kbd className="search-esc">Esc</kbd>
    </div>
  );
}

function buildSearchDisplayItems(
  query: string,
  archivedOnly: boolean,
  archivedTopics: Topic[],
  result: SearchResult,
) {
  const displayTopics: TopicSearchHit[] = query.trim()
    ? result.topics
    : archivedOnly
      ? archivedTopics.map((t) => ({
          topicId: t.id,
          title: t.title,
          status: t.status,
          archived: true,
          projects: t.projects,
          updatedAt: t.archivedAt || t.updatedAt,
        }))
      : [];
  const items: FlatItem[] = [
    ...displayTopics.map((hit): FlatItem => ({ kind: "topic", key: `t-${hit.topicId}`, hit })),
    ...result.messages.map((hit): FlatItem => ({ kind: "message", key: `m-${hit.messageId}`, hit })),
  ];
  return { displayTopics, items };
}

function SearchResultsPane({
  trimmed,
  archivedOnly,
  loading,
  itemsCount,
  displayTopics,
  messages,
  selectedIdx,
  agentMap,
  onHoverIdx,
  onSelectTopic,
  onSelectMessage,
}: {
  trimmed: string;
  archivedOnly: boolean;
  loading: boolean;
  itemsCount: number;
  displayTopics: TopicSearchHit[];
  messages: MessageSearchHit[];
  selectedIdx: number;
  agentMap: Map<string, Agent>;
  onHoverIdx: (idx: number) => void;
  onSelectTopic: (topicId: string) => void;
  onSelectMessage: (topicId: string, messageId: string) => void;
}) {
  return (
    <div className="search-results">
      <SearchEmptyStates
        trimmed={trimmed}
        archivedOnly={archivedOnly}
        loading={loading}
        hasItems={itemsCount > 0}
      />
      {displayTopics.length > 0 && (
        <SearchTopicResultsGroup
          displayTopics={displayTopics}
          trimmed={trimmed}
          archivedOnly={archivedOnly}
          selectedIdx={selectedIdx}
          onHoverIdx={onHoverIdx}
          onSelectTopic={onSelectTopic}
        />
      )}
      {messages.length > 0 && (
        <SearchMessageResultsGroup
          messages={messages}
          topicCount={displayTopics.length}
          trimmed={trimmed}
          archivedOnly={archivedOnly}
          selectedIdx={selectedIdx}
          agentMap={agentMap}
          onHoverIdx={onHoverIdx}
          onSelectMessage={onSelectMessage}
        />
      )}
    </div>
  );
}

export function SearchModal({
  initialQuery = "",
  projects,
  agents,
  onJump,
  onClose,
}: SearchModalProps) {
  const { L } = useI18n();
  const [query, setQuery] = useState(initialQuery);
  const [projectId, setProjectId] = useState("");
  const [archivedOnly, setArchivedOnly] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  const { archivedTopics, loading, result, selectedIdx, setSelectedIdx } = useSearchModalResults(
    query,
    projectId,
    archivedOnly,
  );
  const agentMap = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  const { displayTopics, items } = useMemo(
    () => buildSearchDisplayItems(query, archivedOnly, archivedTopics, result),
    [query, archivedOnly, archivedTopics, result],
  );

  useSearchModalKeyboard(items, selectedIdx, setSelectedIdx, onJump, onClose);

  return (
    <div
      className="modal-backdrop search-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="search-modal"
        role="dialog"
        aria-modal="true"
        aria-label={L("全局搜索猫咖话题与消息", "Search Clowder topics and messages")}
      >
        <SearchInputRow inputRef={inputRef} query={query} onQueryChange={setQuery} />
        <SearchFilterBar
          projects={projects}
          projectId={projectId}
          archivedOnly={archivedOnly}
          onSetProjectId={setProjectId}
          onSetArchivedOnly={setArchivedOnly}
        />
        <SearchResultsPane
          trimmed={query.trim()}
          archivedOnly={archivedOnly}
          loading={loading}
          itemsCount={items.length}
          displayTopics={displayTopics}
          messages={result.messages}
          selectedIdx={selectedIdx}
          agentMap={agentMap}
          onHoverIdx={setSelectedIdx}
          onSelectTopic={(topicId) => {
            onJump(topicId);
            onClose();
          }}
          onSelectMessage={(topicId, messageId) => {
            onJump(topicId, messageId);
            onClose();
          }}
        />
        <div className="search-footer">
          <span>{L("↑↓ 选择", "↑↓ Navigate")}</span>
          <span>{L("Enter 跳转", "Enter Open")}</span>
          <span>{L("Esc 关闭", "Esc Close")}</span>
        </div>
      </div>
    </div>
  );
}
