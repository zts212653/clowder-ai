import { dispatchByline } from "../../lib/messagePresentation";
import { RotateCw, User, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, type KeyboardEvent as ReactKeyboardEvent } from "react";
import type { Agent, MessageSearchHit } from "../../lib/api";
import { getFindFocusAnchor, isBlockedByHigherOverlay } from "../../lib/findShortcut";
import { formatLocaleTag, useI18n } from "../../lib/i18n";
import { isImeComposing } from "../../lib/ime";
import {
  buildFinderSenderChips, formatFinderClock, formatFinderDayGroup,
  isSameSenderFilter, shouldHandleFinderNavKey, type FinderSenderChip,
} from "../../lib/messageFinder";
import { AVATAR_SIZE, AgentAvatar } from "../../ui/AgentAvatar";
import { SearchField } from "../../ui/SearchField";
import { useFinderQueries } from "./useChatMessageFinder";
import "./ChatMessageFinder.css";

interface ChatMessageFinderProps {
  topicId: string;
  leadAgentId?: string;
  agents: readonly Agent[];
  focusTick?: number;
  onJump: (messageId: string, seq: number) => void;
  onClose: () => void;
}

function FinderAvatar({ senderType, agent, name, size }: { senderType: string; agent?: Agent; name?: string; size?: number }) {
  const small = size === AVATAR_SIZE.inline;
  if (senderType === "user") return small ? <User size={12} strokeWidth={2} /> : <span className="cmf-avatar-fb" aria-hidden="true"><User size={12} strokeWidth={2} /></span>;
  if (agent) return small ? <AgentAvatar agent={agent} size={AVATAR_SIZE.inline} /> : <AgentAvatar agent={agent} size={AVATAR_SIZE.control} />;
  return <span className={`cmf-avatar-fb${small ? " is-sm" : ""}`} aria-hidden="true">{(name || "?").trim().slice(0, 1).toUpperCase() || "?"}</span>;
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

export function ChatMessageFinder({ topicId, leadAgentId, agents, focusTick = 0, onJump, onClose }: ChatMessageFinderProps) {
  const { isEn, L } = useI18n();
  const localeTag = formatLocaleTag(isEn ? "en" : "zh-CN");
  const panelRef = useRef<HTMLElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const st = useFinderQueries(topicId, L);

  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.focus();
    if (focusTick > 0) el.select();
  }, [focusTick]);

  useEffect(() => {
    const onEsc = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.key !== "Escape" || isImeComposing(e)) return;
      if (isBlockedByHigherOverlay(panelRef.current)) return;
      const anchor = getFindFocusAnchor();
      if (document.querySelector(".vf-bar") && anchor?.closest(".center-viewer, .work-detail, .scene-col")) {
        return;
      }
      e.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", onEsc);
    return () => window.removeEventListener("keydown", onEsc);
  }, [onClose]);

  useEffect(() => {
    optionRefs.current[st.selectedIdx]?.scrollIntoView?.({ block: "nearest" });
  }, [st.selectedIdx]);

  const agentById = useMemo(() => new Map(agents.filter((a) => a.id).map((a) => [a.id, a])), [agents]);
  const chips = useMemo(
    () => buildFinderSenderChips({ leadAgentId, agents, speakers: st.speakers, labelAll: L("全部", "All"), labelMe: L("只看我", "Me") }),
    [leadAgentId, agents, st.speakers, L],
  );
  const dayLabels = useMemo(() => ({ today: L("今天", "Today"), yesterday: L("昨天", "Yesterday") }), [L]);
  const now = useMemo(() => new Date(), [st.hits.length]);
  const senderLabel = (type: string, aid: string | undefined, raw: string | undefined, live?: Agent) =>
    type === "user" ? raw || L("我", "Me") : live?.displayName || live?.name || raw || aid || L("系统", "System");

  const selectHit = useCallback((hit: MessageSearchHit) => {
    onJump(hit.messageId, hit.seq);
    onClose();
  }, [onJump, onClose]);

  const onKeyDown = useCallback((e: ReactKeyboardEvent) => {
    if (isImeComposing(e) || !st.hits.length) return;
    const el = e.target as HTMLElement | null;
    if (!el || !shouldHandleFinderNavKey(e.key, el.tagName, el.getAttribute("role"))) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const isOption = el.getAttribute("role") === "option";
      const idx = isOption ? optionRefs.current.indexOf(el as HTMLButtonElement) : -1;
      const base = idx >= 0 ? idx : st.selectedIdx;
      const next = Math.max(0, Math.min(base + (e.key === "ArrowDown" ? 1 : -1), st.hits.length - 1));
      st.setSelectedIdx(next);
      if (isOption) optionRefs.current[next]?.focus();
    } else if (e.key === "Enter" && st.hits[st.selectedIdx]) {
      e.preventDefault();
      selectHit(st.hits[st.selectedIdx]);
    }
  }, [st, selectHit]);

  const isFiltered = st.senderFilter.kind !== "all" || Boolean(st.query.trim());

  return (
    <aside ref={panelRef} className="cmf-panel" role="region" aria-label={L("本话题查找消息", "Find messages in topic")} onKeyDown={onKeyDown}>
      <div className="cmf-head">
        <SearchField value={st.query} onChange={st.setQuery} placeholder={L("关键词选填，可直接按发送者浏览", "Keyword optional — browse by sender")} ariaLabel={L("筛选关键词", "Filter keyword")} variant="subtle" size="sm" fullWidth clearOnEscape={false} inputRef={inputRef} />
        <button type="button" className="cmf-icon-btn" onClick={onClose} title={L("关闭查找（Esc）", "Close finder (Esc)")} aria-label={L("关闭查找", "Close finder")}><X size={15} strokeWidth={1.8} /></button>
      </div>

        <div className="cmf-filter-row" role="tablist" aria-label={L("按发送者筛选", "Filter by sender")}>
          <div className="cmf-filter-fixed">{chips.slice(0, 2).map((c) => <ChipTab key={c.key} chip={c} active={isSameSenderFilter(st.senderFilter, c.filter)} onClick={() => st.setSenderFilter(c.filter)} />)}</div>
          {chips.length > 2 && (<><span className="cmf-filter-sep" aria-hidden="true" /><div className="cmf-filter-scroll">{chips.slice(2).map((c) => <ChipTab key={c.key} chip={c} active={isSameSenderFilter(st.senderFilter, c.filter)} title={c.isLead ? L(`${c.label}（当前统筹）`, `${c.label} (Lead)`) : c.isRemoved ? L(`${c.label}（历史成员）`, `${c.label} (Removed)`) : c.label} leadText={L("统筹", "Lead")} onClick={() => st.setSenderFilter(c.filter)} />)}</div></>)}
        </div>
        <div className="cmf-body">
          {st.error && <div className="cmf-error-bar" role="alert"><span>{st.error}</span><button type="button" className="cmf-inline-btn" onClick={st.retry}><RotateCw size={12} />{L("重试", "Retry")}</button></div>}
          {st.error ? null : st.loading ? <div className="cmf-empty">{L("正在查找…", "Searching…")}</div> : !st.hits.length ? (
            <div className="cmf-empty">
              <span>{isFiltered ? L("当前筛选条件下没有找到消息", "No messages match current filters") : L("本话题暂无历史消息", "No messages in this topic yet")}</span>
              {isFiltered && <button type="button" className="cmf-inline-btn" onClick={st.clearFilters}>{L("清空筛选", "Clear filters")}</button>}
            </div>
          ) : (
            <div className="cmf-list" role="listbox" aria-label={L("查找结果", "Search results")}>
              {st.hits.map((hit, idx) => {
                const day = formatFinderDayGroup(hit.createdAt, now, localeTag, dayLabels);
                const prevDay = idx > 0 ? formatFinderDayGroup(st.hits[idx - 1].createdAt, now, localeTag, dayLabels) : "";
                const dispatch = dispatchByline(hit);
                const live = hit.agentId && hit.agentId !== "system:agent-spawn" ? agentById.get(hit.agentId) : undefined;
                const name = dispatch?.original ?? senderLabel(hit.senderType, hit.agentId, hit.senderName, live);
                return (
                  <div key={hit.messageId}>
                    {day && day !== prevDay && <div className="cmf-day-label">{day}</div>}
                    <button ref={(el) => { optionRefs.current[idx] = el; }} type="button" role="option" aria-selected={idx === st.selectedIdx} className={`cmf-hit-row${idx === st.selectedIdx ? " is-selected" : ""}`} onMouseEnter={() => { if (document.activeElement === inputRef.current) st.setSelectedIdx(idx); }} onFocus={() => st.setSelectedIdx(idx)} onClick={() => selectHit(hit)}>
                      <div className="cmf-item-meta">
                        <FinderAvatar senderType={dispatch ? "agent" : hit.senderType} agent={live} name={dispatch ? "?" : name} />
                        <span className="cmf-sender-name">{name}</span>
                        <span className="cmf-time cmf-tabular">{formatFinderClock(hit.createdAt, localeTag)}</span>
                      </div>
                      {hit.snippet && <div className="cmf-snippet">{hit.snippet}</div>}
                    </button>
                  </div>
                );
              })}
              {st.loadMoreError && <div className="cmf-error-bar" role="alert"><span>{st.loadMoreError}</span><button type="button" className="cmf-inline-btn" onClick={() => void st.loadMore()}><RotateCw size={12} />{L("重试", "Retry")}</button></div>}
              {st.hasMore && <button type="button" className="cmf-edge-btn" disabled={st.loadingMore} onClick={() => void st.loadMore()}>{st.loadingMore ? L("加载中…", "Loading…") : L("加载更早消息", "Load earlier")}</button>}
            </div>
          )}
        </div>
    </aside>
  );
}
