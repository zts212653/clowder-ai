import { ArrowLeft, ChevronDown, ChevronUp, FileText, Image as ImageIcon, RotateCw, User, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, type KeyboardEvent as ReactKeyboardEvent } from "react";
import type { Agent, Message, TopicMessageAttachmentSummary, TopicMessageSearchHit } from "../../lib/api";
import { formatLocaleTag, useI18n } from "../../lib/i18n";
import { isImeComposing } from "../../lib/ime";
import {
  buildFinderSenderChips,
  formatFinderClock,
  formatFinderDayGroup,
  isMessageLoadedInTimeline,
  isSameSenderFilter,
  type FinderSenderChip,
} from "../../lib/messageFinder";
import { AVATAR_SIZE, AgentAvatar } from "../../ui/AgentAvatar";
import { SearchField } from "../../ui/SearchField";
import { useFinderQueries } from "./useChatMessageFinder";
import "./ChatMessageFinder.css";

interface ChatMessageFinderProps {
  topicId: string;
  leadAgentId?: string;
  preferredAgentIds?: readonly string[];
  participantAgentIds?: readonly string[];
  agents: readonly Agent[];
  loadedMessages: readonly Message[];
  onJumpLoaded: (messageId: string) => void;
  onClose: () => void;
}

function FinderAvatar({ senderType, agent, name, size }: { senderType: string; agent?: Agent; name?: string; size?: number }) {
  const small = size === AVATAR_SIZE.inline;
  if (senderType === "user") {
    return small ? <User size={12} strokeWidth={2} /> : <span className="cmf-avatar-fb" aria-hidden="true"><User size={12} strokeWidth={2} /></span>;
  }
  if (agent) return small ? <AgentAvatar agent={agent} size={AVATAR_SIZE.inline} /> : <AgentAvatar agent={agent} size={AVATAR_SIZE.control} />;
  return <span className={`cmf-avatar-fb${small ? " is-sm" : ""}`} aria-hidden="true">{(name || "?").trim().slice(0, 1).toUpperCase() || "?"}</span>;
}

function AttRow({ attachments }: { attachments?: TopicMessageAttachmentSummary[] }) {
  if (!attachments?.length) return null;
  return (
    <div className="cmf-att-row">
      {attachments.slice(0, 3).map((att, i) => (
        <span key={att.id || `${att.name}-${i}`} className="cmf-att-badge">
          {att.kind === "image" ? <ImageIcon size={11} /> : <FileText size={11} />}
          <span className="cmf-att-name">{att.name}</span>
        </span>
      ))}
      {attachments.length > 3 && <span className="cmf-att-badge cmf-tabular">+{attachments.length - 3}</span>}
    </div>
  );
}

function ChipTab({ chip, active, onClick, title, leadText }: { chip: FinderSenderChip; active: boolean; onClick: () => void; title?: string; leadText?: string }) {
  return (
    <button type="button" role="tab" aria-selected={active} title={title} className={`cmf-chip${active ? " is-active" : ""}${chip.isRemoved ? " is-removed" : ""}`} onClick={onClick}>
      {chip.filter.kind === "user" && <User size={12} strokeWidth={2} />}
      {chip.filter.kind === "agent" && <FinderAvatar senderType="agent" agent={chip.agent} name={chip.fallbackName || chip.label} size={AVATAR_SIZE.inline} />}
      <span className={chip.filter.kind === "agent" ? "cmf-chip-label" : undefined}>{chip.label}</span>
      {chip.isLead && <span className="cmf-lead-tag">{leadText}</span>}
    </button>
  );
}

export function ChatMessageFinder({
  topicId, leadAgentId, preferredAgentIds, participantAgentIds, agents, loadedMessages, onJumpLoaded, onClose,
}: ChatMessageFinderProps) {
  const { isEn, L } = useI18n();
  const localeTag = formatLocaleTag(isEn ? "en" : "zh-CN");
  const inputRef = useRef<HTMLInputElement>(null);
  const st = useFinderQueries(topicId, L);

  useEffect(() => { inputRef.current?.focus(); }, [topicId]);

  const agentById = useMemo(() => new Map(agents.filter((a) => a.id).map((a) => [a.id, a])), [agents]);
  const chips = useMemo(
    () => buildFinderSenderChips({ leadAgentId, preferredAgentIds, participantAgentIds, agents, speakers: st.speakers, labelAll: L("全部", "All"), labelMe: L("只看我", "Me") }),
    [leadAgentId, preferredAgentIds, participantAgentIds, agents, st.speakers, L],
  );
  const dayLabels = useMemo(() => ({ today: L("今天", "Today"), yesterday: L("昨天", "Yesterday") }), [L]);
  const now = useMemo(() => new Date(), [st.hits.length]);
  const senderLabel = (type: string, aid: string | undefined, raw: string | undefined, live?: Agent) =>
    type === "user" ? raw || L("我", "Me") : live?.displayName || live?.name || raw || aid || L("系统", "System");

  const selectHit = useCallback((hit: TopicMessageSearchHit) => {
    if (isMessageLoadedInTimeline(loadedMessages, hit.messageId)) { onJumpLoaded(hit.messageId); return; }
    void st.openContext(hit);
  }, [loadedMessages, onJumpLoaded, st]);

  const onKeyDown = useCallback((e: ReactKeyboardEvent) => {
    if (isImeComposing(e)) return;
    if (e.key === "Escape") { e.preventDefault(); if (st.contextState) st.backToList(); else onClose(); return; }
    if (st.contextState || !st.hits.length) return;
    if (e.key === "ArrowDown") { e.preventDefault(); st.setSelectedIdx((i) => Math.min(i + 1, st.hits.length - 1)); }
    else if (e.key === "ArrowUp") { e.preventDefault(); st.setSelectedIdx((i) => Math.max(i - 1, 0)); }
    else if (e.key === "Enter" && st.hits[st.selectedIdx]) { e.preventDefault(); selectHit(st.hits[st.selectedIdx]); }
  }, [st, onClose, selectHit]);

  const ctx = st.contextState;
  const isFiltered = st.senderFilter.kind !== "all" || Boolean(st.query.trim());

  return (
    <aside className="cmf-panel" role="region" aria-label={L("本话题查找消息", "Find messages in topic")} onKeyDown={onKeyDown}>
      <div className="cmf-head">
        {ctx ? (
          <>
            <button type="button" className="cmf-back-btn" onClick={st.backToList} aria-label={L("返回筛选结果", "Back to results")}>
              <ArrowLeft size={14} strokeWidth={1.9} /><span>{L("返回筛选结果", "Back to results")}</span>
            </button>
            <span className="cmf-context-meta cmf-tabular">#{ctx.targetSeq}</span>
          </>
        ) : (
          <SearchField
            value={st.query}
            onChange={st.setQuery}
            placeholder={L("关键词选填，可直接按发送者浏览", "Keyword optional — browse by sender")}
            ariaLabel={L("筛选关键词", "Filter keyword")}
            variant="subtle"
            size="sm"
            fullWidth
            clearOnEscape={false}
            inputRef={inputRef}
          />
        )}
        <button type="button" className="cmf-icon-btn" onClick={onClose} title={L("关闭查找（Esc）", "Close finder (Esc)")} aria-label={L("关闭查找", "Close finder")}>
          <X size={15} strokeWidth={1.8} />
        </button>
      </div>

      {!ctx && (
        <div className="cmf-filter-row" role="tablist" aria-label={L("按发送者筛选", "Filter by sender")}>
          <div className="cmf-filter-fixed">
            {chips.slice(0, 2).map((chip) => (
              <ChipTab key={chip.key} chip={chip} active={isSameSenderFilter(st.senderFilter, chip.filter)} onClick={() => st.setSenderFilter(chip.filter)} />
            ))}
          </div>
          {chips.length > 2 && (
            <>
              <span className="cmf-filter-sep" aria-hidden="true" />
              <div className="cmf-filter-scroll">
                {chips.slice(2).map((chip) => (
                  <ChipTab
                    key={chip.key}
                    chip={chip}
                    active={isSameSenderFilter(st.senderFilter, chip.filter)}
                    title={chip.isLead ? L(`${chip.label}（当前统筹）`, `${chip.label} (Lead)`) : chip.isRemoved ? L(`${chip.label}（历史成员）`, `${chip.label} (Removed)`) : chip.label}
                    leadText={L("统筹", "Lead")}
                    onClick={() => st.setSenderFilter(chip.filter)}
                  />
                ))}
              </div>
            </>
          )}
        </div>
      )}

      {ctx ? (
        <div className="cmf-body">
          {ctx.error && (
            <div className="cmf-error-bar" role="alert">
              <span>{ctx.error}</span>
              <button type="button" className="cmf-inline-btn" onClick={() => { const h = st.hits.find((x) => x.messageId === ctx.targetMessageId); if (h) void st.openContext(h); }}>
                <RotateCw size={12} />{L("重试", "Retry")}
              </button>
            </div>
          )}
          {ctx.loading ? (
            <div className="cmf-empty">{L("正在加载原文上下文…", "Loading context…")}</div>
          ) : (
            <div className="cmf-list">
              {ctx.hasOlder && (
                <button type="button" className="cmf-edge-btn" disabled={Boolean(ctx.edgeBusy)} onClick={() => void st.loadContextEdge("older")}>
                  <ChevronUp size={13} />{ctx.edgeBusy === "older" ? L("加载中…", "Loading…") : L("查看更早消息", "Load earlier messages")}
                </button>
              )}
              {ctx.items.map((item) => {
                const live = item.agentId ? agentById.get(item.agentId) : undefined;
                const name = senderLabel(item.senderType, item.agentId, item.senderName, live);
                const isTarget = item.messageId === ctx.targetMessageId;
                return (
                  <div key={item.messageId} className={`cmf-ctx-item${isTarget ? " is-target" : ""}`}>
                    <div className="cmf-item-meta">
                      <FinderAvatar senderType={item.senderType} agent={live} name={name} />
                      <span className="cmf-sender-name">{name}</span>
                      <span className="cmf-time cmf-tabular">{formatFinderDayGroup(item.createdAt, now, localeTag, dayLabels)} {formatFinderClock(item.createdAt, localeTag)}</span>
                      {isTarget && <span className="cmf-target-pill">{L("命中", "Hit")}</span>}
                    </div>
                    {item.content && <div className="cmf-ctx-content">{item.content}</div>}
                    <AttRow attachments={item.attachments} />
                  </div>
                );
              })}
              {ctx.hasNewer && (
                <button type="button" className="cmf-edge-btn" disabled={Boolean(ctx.edgeBusy)} onClick={() => void st.loadContextEdge("newer")}>
                  <ChevronDown size={13} />{ctx.edgeBusy === "newer" ? L("加载中…", "Loading…") : L("查看更晚消息", "Load newer messages")}
                </button>
              )}
            </div>
          )}
        </div>
      ) : (
        <div className="cmf-body" ref={st.listScrollRef}>
          {st.error && (
            <div className="cmf-error-bar" role="alert">
              <span>{st.error}</span>
              <button type="button" className="cmf-inline-btn" onClick={st.retry}><RotateCw size={12} />{L("重试", "Retry")}</button>
            </div>
          )}
          {st.loading && st.hits.length === 0 ? (
            <div className="cmf-empty">{L("正在查找…", "Searching…")}</div>
          ) : st.hits.length === 0 ? (
            <div className="cmf-empty">
              <span>{isFiltered ? L("当前筛选条件下没有找到消息", "No messages match current filters") : L("本话题暂无历史消息", "No messages in this topic yet")}</span>
              {isFiltered && <button type="button" className="cmf-inline-btn" onClick={st.clearFilters}>{L("清空筛选", "Clear filters")}</button>}
            </div>
          ) : (
            <div className="cmf-list" role="listbox" aria-label={L("查找结果", "Search results")}>
              {st.hits.map((hit, idx) => {
                const day = formatFinderDayGroup(hit.createdAt, now, localeTag, dayLabels);
                const prevDay = idx > 0 ? formatFinderDayGroup(st.hits[idx - 1].createdAt, now, localeTag, dayLabels) : "";
                const live = hit.agentId ? agentById.get(hit.agentId) : undefined;
                const name = senderLabel(hit.senderType, hit.agentId, hit.senderName, live);
                return (
                  <div key={hit.messageId}>
                    {day && day !== prevDay && <div className="cmf-day-label">{day}</div>}
                    <button type="button" role="option" aria-selected={idx === st.selectedIdx} className={`cmf-hit-row${idx === st.selectedIdx ? " is-selected" : ""}`} onMouseEnter={() => st.setSelectedIdx(idx)} onClick={() => selectHit(hit)}>
                      <div className="cmf-item-meta">
                        <FinderAvatar senderType={hit.senderType} agent={live} name={name} />
                        <span className="cmf-sender-name">{name}</span>
                        <span className="cmf-time cmf-tabular">{formatFinderClock(hit.createdAt, localeTag)}</span>
                        {!isMessageLoadedInTimeline(loadedMessages, hit.messageId) && <span className="cmf-deep-tag">{L("上下文", "Context")}</span>}
                      </div>
                      {hit.snippet && <div className="cmf-snippet">{hit.snippet}</div>}
                      <AttRow attachments={hit.attachments} />
                    </button>
                  </div>
                );
              })}
              {st.hasMore && (
                <button type="button" className="cmf-edge-btn" disabled={st.loadingMore} onClick={() => void st.loadMore()}>
                  {st.loadingMore ? L("加载中…", "Loading…") : L("加载更早消息", "Load earlier")}
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </aside>
  );
}
