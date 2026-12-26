import { Archive, FileText, Hash, MessageSquare } from "lucide-react";
import { Fragment } from "react";
import {
  STATUS_META,
  type Agent,
  type Locale,
  type MessageSearchHit,
  type TopicSearchHit,
  type WorkSearchHit,
} from "../lib/api";
import { formatLocaleTag, useI18n } from "../lib/i18n";
import { getTopicDisplayTitle } from "../lib/topicTitle";
import { WorkingIndicator } from "../ui/WorkingIndicator";

export interface DrillTopic {
  id: string;
  title: string;
}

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

export function SearchTopicResultsGroup({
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
            {t.matchedOldTitle && (
              <div className="search-row-sub">
                {L("曾用名：", "Formerly: ")}
                {highlightText(t.matchedOldTitle, trimmed)}
              </div>
            )}
          </button>
        );
      })}
    </div>
  );
}

export function SearchMessageResultsGroup({
  messages,
  topicCount,
  trimmed,
  archivedOnly,
  drillMode,
  selectedIdx,
  agentMap,
  onHoverIdx,
  onSelectMessage,
  onDrillTopic,
}: {
  messages: MessageSearchHit[];
  topicCount: number;
  trimmed: string;
  archivedOnly: boolean;
  drillMode: boolean;
  selectedIdx: number;
  agentMap: Map<string, Agent>;
  onHoverIdx: (idx: number) => void;
  onSelectMessage: (topicId: string, messageId: string) => void;
  onDrillTopic: (topic: DrillTopic) => void;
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
        const hitCount = m.topicHitCount ?? 0;
        return (
          <div
            key={m.messageId}
            role="button"
            tabIndex={0}
            className={`search-row${selectedIdx === flatIdx ? " is-selected" : ""}`}
            onMouseEnter={() => onHoverIdx(flatIdx)}
            onClick={() => onSelectMessage(m.topicId, m.messageId)}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                onSelectMessage(m.topicId, m.messageId);
              }
            }}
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
              {!drillMode && hitCount > 1 && (
                <button
                  type="button"
                  className="search-hit-chip"
                  title={L(`查看该话题全部 ${hitCount} 条命中`, `View all ${hitCount} hits in this topic`)}
                  onClick={(e) => {
                    e.stopPropagation();
                    onDrillTopic({ id: m.topicId, title: m.topicTitle });
                  }}
                >
                  {L(`${hitCount} 条命中`, `${hitCount} hits`)}
                </button>
              )}
              <span className="search-row-time">{formatShortTime(m.createdAt, resolvedLocale)}</span>
            </div>
            <div className="search-row-snippet">{highlightText(m.snippet, trimmed)}</div>
          </div>
        );
      })}
    </div>
  );
}

export function SearchWorkResultsGroup({
  works,
  baseIdx,
  trimmed,
  archivedOnly,
  selectedIdx,
  onHoverIdx,
  onSelectWork,
}: {
  works: WorkSearchHit[];
  baseIdx: number;
  trimmed: string;
  archivedOnly: boolean;
  selectedIdx: number;
  onHoverIdx: (idx: number) => void;
  onSelectWork: (work: WorkSearchHit) => void;
}) {
  const { L, resolvedLocale } = useI18n();
  return (
    <div className="search-group">
      <div className="search-group-label">{L("作品", "Works")}</div>
      {works.map((w, idx) => {
        const flatIdx = baseIdx + idx;
        const metaParts = [
          w.topicTitle ? L(`来自：${w.topicTitle}`, `From: ${w.topicTitle}`) : "",
          w.projectName || "",
          w.version > 0 ? `v${w.version}` : "",
        ].filter(Boolean);
        return (
          <button
            key={w.workId}
            type="button"
            className={`search-row${selectedIdx === flatIdx ? " is-selected" : ""}`}
            onMouseEnter={() => onHoverIdx(flatIdx)}
            onClick={() => onSelectWork(w)}
          >
            <div className="search-row-top">
              <FileText size={12.5} className="search-row-icon" />
              <span className="search-row-title">{highlightText(w.title, trimmed)}</span>
              {w.archived && !archivedOnly && (
                <span className="search-row-archived">{L("已归档", "Archived")}</span>
              )}
              <span className="search-row-tag">{w.kind.toUpperCase()}</span>
              <span className="search-row-time">{formatShortTime(w.updatedAt, resolvedLocale)}</span>
            </div>
            {metaParts.length > 0 && (
              <div className="search-row-sub">{highlightText(metaParts.join(" · "), trimmed)}</div>
            )}
          </button>
        );
      })}
    </div>
  );
}
