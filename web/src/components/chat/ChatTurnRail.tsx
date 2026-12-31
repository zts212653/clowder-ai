import { ChevronDown, ChevronUp } from "lucide-react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FocusEvent,
  type MutableRefObject,
  type RefObject,
} from "react";
import type { Agent } from "../../lib/api";
import {
  buildChatTurnAnchors,
  findActiveTurnIndex,
  MIN_TURNS_FOR_JUMP_RAIL,
  RAIL_SCROLLABLE_MARGIN_PX,
  resolveRailGutterMode,
  sliceVisibleRailTicks,
  type ChatTurnAnchor,
  type RailGutterMode,
} from "../../lib/chatTurnIndex";
import type { TimelineWindowRange } from "../../lib/historyWindow";
import { useI18n } from "../../lib/i18n";
import { AVATAR_SIZE, AgentAvatar } from "../../ui/AgentAvatar";
import type { TimelineItem } from "../ChatTimelineRow";
import "./ChatTurnRail.css";

interface ChatTurnRailProps {
  topicId: string;
  timelineItems: readonly TimelineItem[];
  visibleRange: TimelineWindowRange;
  agentMap: Map<string, Agent>;
  timelineRef: RefObject<HTMLDivElement | null>;
  timelineInnerRef: RefObject<HTMLDivElement | null>;
  hasMoreOnServer?: boolean;
  loadingOlderMessages?: boolean;
  disableHotkeys?: boolean;
  onLoadEarlier: () => void;
  onJumpToMessage: (
    targetId: string,
    behavior?: ScrollBehavior,
    block?: ScrollLogicalPosition,
  ) => void;
  onJumpToBottom: () => void;
}

interface RailLayout {
  scrollable: boolean;
  gutterMode: RailGutterMode;
}

const CLOSE_GRACE_MS = 140;

function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

function measureRailLayout(
  timelineEl: HTMLDivElement | null,
  innerEl: HTMLDivElement | null,
): RailLayout {
  if (!timelineEl || !innerEl) {
    return { scrollable: false, gutterMode: "hidden" };
  }
  const scrollable = timelineEl.scrollHeight > timelineEl.clientHeight + RAIL_SCROLLABLE_MARGIN_PX;
  const leftGutter = Math.max(0, Math.floor(innerEl.offsetLeft));
  const gutterMode = resolveRailGutterMode(leftGutter, window.innerWidth);
  return { scrollable, gutterMode };
}

function computeActiveIndexFromDom(
  timelineEl: HTMLDivElement,
  turns: readonly ChatTurnAnchor[],
  visibleStartIndex: number,
  visibleEndIndex: number,
  hasHiddenTail: boolean,
): number {
  const tlRect = timelineEl.getBoundingClientRect();
  const probeTop = tlRect.top + 88;
  const atBottom =
    !hasHiddenTail &&
    timelineEl.scrollTop + timelineEl.clientHeight >= timelineEl.scrollHeight - 28;
  return findActiveTurnIndex(
    turns,
    visibleStartIndex,
    visibleEndIndex,
    (idx) => {
      const el = document.getElementById(`msg-${turns[idx].messageId}`);
      return el ? el.getBoundingClientRect().top : null;
    },
    probeTop,
    atBottom,
  );
}

function useTurnRailTracking(
  topicId: string,
  turnsRef: MutableRefObject<ChatTurnAnchor[]>,
  turnsCount: number,
  visibleStartIndex: number,
  visibleEndIndex: number,
  hasHiddenTail: boolean,
  timelineRef: RefObject<HTMLDivElement | null>,
  timelineInnerRef: RefObject<HTMLDivElement | null>,
) {
  const [activeIdx, setActiveIdx] = useState(-1);
  const [layout, setLayout] = useState<RailLayout>({ scrollable: false, gutterMode: "hidden" });

  useEffect(() => {
    setActiveIdx(turnsRef.current.length - 1);
  }, [topicId, turnsRef]);

  useEffect(() => {
    const timelineEl = timelineRef.current;
    const innerEl = timelineInnerRef.current;
    if (!timelineEl || !innerEl) return;

    let rafId = 0;
    const sync = () => {
      rafId = 0;
      const nextLayout = measureRailLayout(timelineEl, innerEl);
      setLayout((prev) =>
        prev.scrollable === nextLayout.scrollable && prev.gutterMode === nextLayout.gutterMode
          ? prev
          : nextLayout,
      );
      if (turnsRef.current.length >= MIN_TURNS_FOR_JUMP_RAIL && nextLayout.scrollable) {
        const nextIdx = computeActiveIndexFromDom(
          timelineEl,
          turnsRef.current,
          visibleStartIndex,
          visibleEndIndex,
          hasHiddenTail,
        );
        setActiveIdx((prev) => (prev === nextIdx ? prev : nextIdx));
      }
    };

    const scheduleSync = () => {
      if (rafId) return;
      rafId = window.requestAnimationFrame(sync);
    };

    timelineEl.addEventListener("scroll", scheduleSync, { passive: true });
    window.addEventListener("resize", scheduleSync);
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(scheduleSync) : null;
    ro?.observe(timelineEl);
    ro?.observe(innerEl);
    scheduleSync();

    return () => {
      timelineEl.removeEventListener("scroll", scheduleSync);
      window.removeEventListener("resize", scheduleSync);
      ro?.disconnect();
      if (rafId) window.cancelAnimationFrame(rafId);
    };
  }, [
    timelineRef,
    timelineInnerRef,
    turnsRef,
    turnsCount,
    visibleStartIndex,
    visibleEndIndex,
    hasHiddenTail,
    topicId,
  ]);

  return { activeIdx, setActiveIdx, layout };
}

function useAltArrowTurnHotkeys(
  enabled: boolean,
  turnsRef: MutableRefObject<ChatTurnAnchor[]>,
  activeIdxRef: MutableRefObject<number>,
  jumpToTurnIndex: (idx: number) => void,
) {
  useEffect(() => {
    if (!enabled) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (!e.altKey || e.metaKey || e.ctrlKey || e.shiftKey) return;
      if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
      if (isEditableKeyboardTarget(e.target)) return;
      const list = turnsRef.current;
      if (list.length < MIN_TURNS_FOR_JUMP_RAIL) return;
      const cur = activeIdxRef.current >= 0 ? activeIdxRef.current : list.length - 1;
      const next = e.key === "ArrowUp" ? cur - 1 : cur + 1;
      if (next < 0 || next >= list.length) return;
      e.preventDefault();
      jumpToTurnIndex(next);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [enabled, turnsRef, activeIdxRef, jumpToTurnIndex]);
}

function ChatTurnRailPopover({
  turns,
  resolvedActive,
  agentMap,
  listRef,
  hasMoreOnServer,
  loadingOlderMessages,
  onLoadEarlier,
  onSelectTurn,
  onJumpLatest,
}: {
  turns: readonly ChatTurnAnchor[];
  resolvedActive: number;
  agentMap: Map<string, Agent>;
  listRef: RefObject<HTMLDivElement | null>;
  hasMoreOnServer: boolean;
  loadingOlderMessages: boolean;
  onLoadEarlier: () => void;
  onSelectTurn: (idx: number) => void;
  onJumpLatest: () => void;
}) {
  const { L } = useI18n();
  return (
    <div className="chat-turn-rail-pop-wrap">
      <nav className="chat-turn-rail-pop" aria-label={L("对话轮次目录", "Conversation turn index")}>
        <div className="chat-turn-rail-head">
          <span className="chat-turn-rail-title">{L("对话目录", "Turns")}</span>
          <span>{L(`共 ${turns.length} 轮`, `${turns.length} turns`)}</span>
        </div>

        <div className="chat-turn-rail-list" ref={listRef}>
          {hasMoreOnServer && (
            <button
              type="button"
              className="chat-turn-rail-load-more"
              disabled={loadingOlderMessages}
              onClick={onLoadEarlier}
            >
              {loadingOlderMessages
                ? L("正在加载更早记录…", "Loading earlier messages…")
                : L("加载更早记录…", "Load earlier messages…")}
            </button>
          )}
          {turns.map((turn, idx) => (
            <button
              key={turn.messageId}
              type="button"
              className={`chat-turn-rail-row${idx === resolvedActive ? " is-active" : ""}`}
              onClick={() => onSelectTurn(idx)}
            >
              <span className="chat-turn-rail-num">{turn.index}</span>
              <span className="chat-turn-rail-text">{turn.summary}</span>
              {turn.responderAgentIds.length > 0 && (
                <span className="chat-turn-rail-avs" aria-hidden="true">
                  {turn.responderAgentIds.map((agentId) => (
                    <AgentAvatar key={agentId} agent={agentMap.get(agentId)} size={AVATAR_SIZE.inline} />
                  ))}
                </span>
              )}
            </button>
          ))}
        </div>

        <div className="chat-turn-rail-foot">
          <button type="button" className="chat-turn-rail-foot-btn" onClick={() => onSelectTurn(0)}>
            <ChevronUp size={13} strokeWidth={2} />
            <span>{L("顶部", "Top")}</span>
          </button>
          <button type="button" className="chat-turn-rail-foot-btn" onClick={onJumpLatest}>
            <span>{L("最新消息", "Latest")}</span>
            <ChevronDown size={13} strokeWidth={2} />
          </button>
        </div>
      </nav>
    </div>
  );
}

export function ChatTurnRail({
  topicId,
  timelineItems,
  visibleRange,
  agentMap,
  timelineRef,
  timelineInnerRef,
  hasMoreOnServer = false,
  loadingOlderMessages = false,
  disableHotkeys = false,
  onLoadEarlier,
  onJumpToMessage,
  onJumpToBottom,
}: ChatTurnRailProps) {
  const { L } = useI18n();
  const [open, setOpen] = useState(false);
  const railRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const closeTimerRef = useRef<number | null>(null);

  const fallbacks = useMemo(
    () => ({
      image: L("[图片]", "[Image]"),
      file: L("[附件]", "[Attachment]"),
      empty: L("(无正文)", "(No text)"),
    }),
    [L],
  );
  const turns = useMemo(
    () => buildChatTurnAnchors(timelineItems, fallbacks),
    [timelineItems, fallbacks],
  );
  const turnsRef = useRef(turns);
  turnsRef.current = turns;

  const hasHiddenTail = visibleRange.endIndex < timelineItems.length;
  const { activeIdx, setActiveIdx, layout } = useTurnRailTracking(
    topicId,
    turnsRef,
    turns.length,
    visibleRange.startIndex,
    visibleRange.endIndex,
    hasHiddenTail,
    timelineRef,
    timelineInnerRef,
  );
  const activeIdxRef = useRef(activeIdx);
  activeIdxRef.current = activeIdx;

  useEffect(() => {
    setOpen(false);
  }, [topicId]);

  useEffect(() => {
    return () => {
      if (closeTimerRef.current !== null) window.clearTimeout(closeTimerRef.current);
    };
  }, []);

  const isVisible =
    turns.length >= MIN_TURNS_FOR_JUMP_RAIL &&
    layout.scrollable &&
    layout.gutterMode !== "hidden";

  const jumpToTurnIndex = useCallback(
    (idx: number) => {
      const target = turnsRef.current[idx];
      if (!target) return;
      setActiveIdx(idx);
      onJumpToMessage(target.messageId, "smooth", "start");
    },
    [onJumpToMessage, setActiveIdx],
  );

  useAltArrowTurnHotkeys(isVisible && !disableHotkeys, turnsRef, activeIdxRef, jumpToTurnIndex);

  const openPopover = useCallback(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    setOpen((prev) => {
      if (!prev) {
        window.requestAnimationFrame(() => {
          listRef.current
            ?.querySelector<HTMLElement>(".chat-turn-rail-row.is-active")
            ?.scrollIntoView({ block: "nearest" });
        });
      }
      return true;
    });
  }, []);

  const scheduleClose = useCallback(() => {
    if (closeTimerRef.current !== null) window.clearTimeout(closeTimerRef.current);
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      setOpen(false);
    }, CLOSE_GRACE_MS);
  }, []);

  const handleBlur = useCallback(
    (e: FocusEvent<HTMLDivElement>) => {
      if (!railRef.current?.contains(e.relatedTarget as Node | null)) scheduleClose();
    },
    [scheduleClose],
  );

  if (!isVisible) return null;

  const resolvedActive = activeIdx >= 0 && activeIdx < turns.length ? activeIdx : turns.length - 1;
  const tickSlice = sliceVisibleRailTicks(turns.length, resolvedActive);
  const visibleTicks = turns.slice(tickSlice.start, tickSlice.end);

  return (
    <div
      ref={railRef}
      className={`chat-turn-rail${layout.gutterMode === "compact" ? " is-compact" : ""}${open ? " is-open" : ""}`}
      onMouseEnter={openPopover}
      onMouseLeave={scheduleClose}
      onBlur={handleBlur}
      onKeyDown={(e) => {
        if (e.key === "Escape" && open) {
          e.stopPropagation();
          setOpen(false);
        }
      }}
    >
      <button
        type="button"
        className="chat-turn-rail-trigger"
        aria-label={L(
          `展开对话目录（共 ${turns.length} 轮）`,
          `Open conversation index (${turns.length} turns)`,
        )}
        aria-expanded={open}
        onFocus={openPopover}
        onClick={() => (open ? setOpen(false) : openPopover())}
      >
        <div className={`chat-turn-rail-ticks${turns.length > 18 ? " is-dense" : ""}`} aria-hidden="true">
          {visibleTicks.map((turn, offset) => {
            const idx = tickSlice.start + offset;
            return (
              <span
                key={turn.messageId}
                className={`chat-turn-rail-tick${turn.isHeavy ? " is-heavy" : ""}${idx === resolvedActive ? " is-active" : ""}`}
              />
            );
          })}
        </div>
      </button>

      {open && (
        <ChatTurnRailPopover
          turns={turns}
          resolvedActive={resolvedActive}
          agentMap={agentMap}
          listRef={listRef}
          hasMoreOnServer={hasMoreOnServer}
          loadingOlderMessages={loadingOlderMessages}
          onLoadEarlier={onLoadEarlier}
          onSelectTurn={jumpToTurnIndex}
          onJumpLatest={() => {
            setOpen(false);
            onJumpToBottom();
          }}
        />
      )}
    </div>
  );
}
