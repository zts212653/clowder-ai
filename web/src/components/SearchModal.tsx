import { Archive, ArrowLeft, Search, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  api,
  type Agent,
  type MessageSearchHit,
  type Project,
  type SearchResult,
  type Topic,
  type TopicSearchHit,
  type WorkSearchHit,
} from "../lib/api";
import { isImeComposing } from "../lib/ime";
import { useI18n } from "../lib/i18n";
import {
  SearchMessageResultsGroup,
  SearchTopicResultsGroup,
  SearchWorkResultsGroup,
  type DrillTopic,
} from "./SearchModalGroups";
import "./SearchModal.css";

interface SearchModalProps {
  initialQuery?: string;
  projects: Project[];
  agents: Agent[];
  onJump: (topicId: string, messageId?: string) => void;
  onOpenWork?: (workId: string, version?: number) => void;
  onClose: () => void;
}

type FlatItem =
  | { kind: "topic"; key: string; hit: TopicSearchHit }
  | { kind: "message"; key: string; hit: MessageSearchHit }
  | { kind: "work"; key: string; hit: WorkSearchHit };

function useSearchModalResults(
  query: string,
  projectId: string,
  archivedOnly: boolean,
  drillTopicId: string | null,
  retryTick: number,
) {
  const [archivedTopics, setArchivedTopics] = useState<Topic[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<SearchResult>({
    query: "",
    topics: [],
    messages: [],
    works: [],
  });
  const [selectedIdx, setSelectedIdx] = useState(0);

  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed) {
      setResult({ query: "", topics: [], messages: [], works: [] });
      setError(null);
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
          if (!cancelled) {
            setArchivedTopics([]);
            setError("load_failed");
          }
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
    setError(null);
    const timer = window.setTimeout(() => {
      const req = drillTopicId
        ? api.search({ q: trimmed, topicId: drillTopicId, limit: 100 })
        : api.search({
            q: trimmed,
            projectId: projectId || undefined,
            archived: archivedOnly ? "only" : undefined,
            perTopic: 1,
            includeWorks: true,
            limit: 30,
          });
      void req
        .then((res) => {
          if (cancelled) return;
          setResult(res);
          setSelectedIdx(0);
        })
        .catch(() => {
          if (cancelled) return;
          setResult({ query: trimmed, topics: [], messages: [], works: [] });
          setError("search_failed");
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    }, 150);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [query, projectId, archivedOnly, drillTopicId, retryTick]);

  return { archivedTopics, loading, error, result, selectedIdx, setSelectedIdx };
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

function useSearchModalKeyboard(
  items: FlatItem[],
  selectedIdx: number,
  setSelectedIdx: React.Dispatch<React.SetStateAction<number>>,
  drillActive: boolean,
  onExitDrill: () => void,
  onJump: (topicId: string, messageId?: string) => void,
  onOpenWork: ((workId: string, version?: number) => void) | undefined,
  onClose: () => void,
) {
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (isImeComposing(e)) return;
      if (e.key === "Escape") {
        e.preventDefault();
        if (drillActive) onExitDrill();
        else onClose();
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
        else if (picked.kind === "message") onJump(picked.hit.topicId, picked.hit.messageId);
        else onOpenWork?.(picked.hit.workId, picked.hit.version);
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [items, selectedIdx, setSelectedIdx, drillActive, onExitDrill, onJump, onOpenWork, onClose]);
}

function SearchEmptyStates({
  trimmed,
  projectId,
  archivedOnly,
  loading,
  error,
  hasItems,
  onClearProject,
  onShowAll,
  onRetry,
}: {
  trimmed: string;
  projectId: string;
  archivedOnly: boolean;
  loading: boolean;
  error: string | null;
  hasItems: boolean;
  onClearProject: () => void;
  onShowAll: () => void;
  onRetry: () => void;
}) {
  const { L } = useI18n();
  if (!trimmed && !archivedOnly) {
    return (
      <div className="search-empty">
        {L(
          "输入关键词实时检索全部话题、消息与作品（含已归档），或点击上方「已归档」浏览历史",
          "Type to search all topics, messages, and works (including archived), or click Archived above",
        )}
      </div>
    );
  }
  if (error) {
    return (
      <div className="search-empty is-error">
        <div>{L("搜索请求失败，请检查本机服务后重试", "Search failed. Please try again.")}</div>
        <div className="search-empty-actions">
          <button type="button" className="search-action-btn" onClick={onRetry}>
            {L("重试搜索", "Retry search")}
          </button>
        </div>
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
      <div>
        {archivedOnly
          ? L(`没有找到与「${trimmed}」相关的已归档结果`, `No archived results matching "${trimmed}"`)
          : L(`没有找到与「${trimmed}」相关的话题、消息或作品`, `No topics, messages, or works matching "${trimmed}"`)}
      </div>
      {(projectId || archivedOnly) && (
        <div className="search-empty-actions">
          {projectId && (
            <button type="button" className="search-action-btn" onClick={onClearProject}>
              {L("在全部项目中搜索", "Search all projects")}
            </button>
          )}
          {archivedOnly && (
            <button type="button" className="search-action-btn" onClick={onShowAll}>
              {L("查看全部", "Show all")}
            </button>
          )}
        </div>
      )}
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
  drillMode: boolean,
  archivedTopics: Topic[],
  result: SearchResult,
) {
  const displayTopics: TopicSearchHit[] = drillMode
    ? []
    : query.trim()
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
  const displayWorks: WorkSearchHit[] = drillMode ? [] : (result.works ?? []);
  const items: FlatItem[] = [
    ...displayTopics.map((hit): FlatItem => ({ kind: "topic", key: `t-${hit.topicId}`, hit })),
    ...result.messages.map((hit): FlatItem => ({ kind: "message", key: `m-${hit.messageId}`, hit })),
    ...displayWorks.map((hit): FlatItem => ({ kind: "work", key: `w-${hit.workId}`, hit })),
  ];
  return { displayTopics, displayWorks, items };
}

function SearchResultsPane({
  trimmed,
  projectId,
  archivedOnly,
  drillMode,
  loading,
  error,
  itemsCount,
  displayTopics,
  messages,
  works,
  selectedIdx,
  agentMap,
  onHoverIdx,
  onSelectTopic,
  onSelectMessage,
  onSelectWork,
  onDrillTopic,
  onClearProject,
  onShowAll,
  onRetry,
}: {
  trimmed: string;
  projectId: string;
  archivedOnly: boolean;
  drillMode: boolean;
  loading: boolean;
  error: string | null;
  itemsCount: number;
  displayTopics: TopicSearchHit[];
  messages: MessageSearchHit[];
  works: WorkSearchHit[];
  selectedIdx: number;
  agentMap: Map<string, Agent>;
  onHoverIdx: (idx: number) => void;
  onSelectTopic: (topicId: string) => void;
  onSelectMessage: (topicId: string, messageId: string) => void;
  onSelectWork: (work: WorkSearchHit) => void;
  onDrillTopic: (topic: DrillTopic) => void;
  onClearProject: () => void;
  onShowAll: () => void;
  onRetry: () => void;
}) {
  return (
    <div className="search-results">
      <SearchEmptyStates
        trimmed={trimmed}
        projectId={projectId}
        archivedOnly={archivedOnly}
        loading={loading}
        error={error}
        hasItems={itemsCount > 0}
        onClearProject={onClearProject}
        onShowAll={onShowAll}
        onRetry={onRetry}
      />
      {!error && displayTopics.length > 0 && (
        <SearchTopicResultsGroup
          displayTopics={displayTopics}
          trimmed={trimmed}
          archivedOnly={archivedOnly}
          selectedIdx={selectedIdx}
          onHoverIdx={onHoverIdx}
          onSelectTopic={onSelectTopic}
        />
      )}
      {!error && messages.length > 0 && (
        <SearchMessageResultsGroup
          messages={messages}
          topicCount={displayTopics.length}
          trimmed={trimmed}
          archivedOnly={archivedOnly}
          drillMode={drillMode}
          selectedIdx={selectedIdx}
          agentMap={agentMap}
          onHoverIdx={onHoverIdx}
          onSelectMessage={onSelectMessage}
          onDrillTopic={onDrillTopic}
        />
      )}
      {!error && works.length > 0 && (
        <SearchWorkResultsGroup
          works={works}
          baseIdx={displayTopics.length + messages.length}
          trimmed={trimmed}
          archivedOnly={archivedOnly}
          selectedIdx={selectedIdx}
          onHoverIdx={onHoverIdx}
          onSelectWork={onSelectWork}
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
  onOpenWork,
  onClose,
}: SearchModalProps) {
  const { L } = useI18n();
  const [query, setQuery] = useState(initialQuery);
  const [projectId, setProjectId] = useState("");
  const [archivedOnly, setArchivedOnly] = useState(false);
  const [drillTopic, setDrillTopic] = useState<DrillTopic | null>(null);
  const [retryTick, setRetryTick] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  const { archivedTopics, loading, error, result, selectedIdx, setSelectedIdx } = useSearchModalResults(
    query,
    projectId,
    archivedOnly,
    drillTopic?.id ?? null,
    retryTick,
  );
  const agentMap = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  const { displayTopics, displayWorks, items } = useMemo(
    () => buildSearchDisplayItems(query, archivedOnly, Boolean(drillTopic), archivedTopics, result),
    [query, archivedOnly, drillTopic, archivedTopics, result],
  );

  useSearchModalKeyboard(
    items,
    selectedIdx,
    setSelectedIdx,
    Boolean(drillTopic),
    () => setDrillTopic(null),
    onJump,
    onOpenWork,
    onClose,
  );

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
        <SearchInputRow
          inputRef={inputRef}
          query={query}
          onQueryChange={(next) => {
            setQuery(next);
            if (!next.trim()) setDrillTopic(null);
          }}
        />
        {drillTopic ? (
          <div className="search-drill-bar">
            <button type="button" className="search-drill-back" onClick={() => setDrillTopic(null)}>
              <ArrowLeft size={13} />
              <span>{L("返回全部结果", "Back to all results")}</span>
            </button>
            <span className="search-drill-title" title={drillTopic.title}>
              {drillTopic.title}
            </span>
          </div>
        ) : (
          <SearchFilterBar
            projects={projects}
            projectId={projectId}
            archivedOnly={archivedOnly}
            onSetProjectId={setProjectId}
            onSetArchivedOnly={setArchivedOnly}
          />
        )}
        <SearchResultsPane
          trimmed={query.trim()}
          projectId={projectId}
          archivedOnly={archivedOnly}
          drillMode={Boolean(drillTopic)}
          loading={loading}
          error={error}
          itemsCount={items.length}
          displayTopics={displayTopics}
          messages={result.messages}
          works={displayWorks}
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
          onSelectWork={(work) => {
            onOpenWork?.(work.workId, work.version);
            onClose();
          }}
          onDrillTopic={(topic) => setDrillTopic(topic)}
          onClearProject={() => setProjectId("")}
          onShowAll={() => setArchivedOnly(false)}
          onRetry={() => setRetryTick((n) => n + 1)}
        />
        <div className="search-footer">
          <span>{L("↑↓ 选择", "↑↓ Navigate")}</span>
          <span>{L("Enter 跳转", "Enter Open")}</span>
          <span>{drillTopic ? L("Esc 返回", "Esc Back") : L("Esc 关闭", "Esc Close")}</span>
        </div>
      </div>
    </div>
  );
}
