import {
  Archive,
  Bell,
  BellOff,
  Mail,
  MailOpen,
  MessageCircle,
  Pin,
  PinOff,
  Search,
  X,
  Zap,
} from "lucide-react";
import { useCallback, useEffect, useRef, type RefObject, type TouchEvent } from "react";
import {
  type Agent,
  type MessageSearchHit,
  type Project,
  type Topic,
} from "../../lib/api";
import { isAttentionTopic, isHiddenSubtopic } from "../../lib/topicFilter";
import { getTopicDisplayTitle } from "../../lib/topicTitle";
import { AVATAR_SIZE, AgentAvatar } from "../../ui/AgentAvatar";
import { ChatBubbleIcon } from "../../ui/ChatBubbleIcon";
import { MobileBottomSheet } from "./MobileBottomSheet";

export const LIVE_RAIL_ID = "__live__";
export const GENERAL_PROJECT_ID = "__general__";
export const RAIL_WIDTH_PX = 64;
const EDGE_BACK_GUARD_PX = 24;

export function resolveRailSwipeAxis(dx: number, dy: number): "horizontal" | "vertical" | null {
  const adx = Math.abs(dx);
  const ady = Math.abs(dy);
  if (adx < 10 && ady < 10) return null;
  if (adx > ady * 1.15) return "horizontal";
  if (ady > adx * 0.85) return "vertical";
  return null;
}

export function computeRailOpenPx(startCollapsed: boolean, dx: number): number {
  const base = startCollapsed ? 0 : RAIL_WIDTH_PX;
  return Math.max(0, Math.min(RAIL_WIDTH_PX, base + dx));
}

export function resolveRailSwipeRelease(
  startCollapsed: boolean,
  openPx: number,
  velocityX: number,
): boolean {
  if (velocityX <= -0.25) return true;
  if (velocityX >= 0.25) return false;
  return startCollapsed ? openPx < RAIL_WIDTH_PX * 0.4 : openPx < RAIL_WIDTH_PX * 0.6;
}

export function useMobileRailSwipe({
  enabled,
  collapsed,
  railRef,
  onSetCollapsed,
}: {
  enabled: boolean;
  collapsed: boolean;
  railRef: RefObject<HTMLElement | null>;
  onSetCollapsed: (next: boolean) => void;
}) {
  const gestureRef = useRef<{
    id: number;
    startX: number;
    startY: number;
    lastX: number;
    lastTime: number;
    vx: number;
    axis: "horizontal" | "vertical" | null;
    startCollapsed: boolean;
    openPx: number;
  } | null>(null);

  const clearInlineStyle = useCallback(() => {
    const el = railRef.current;
    if (!el) return;
    el.style.transition = "";
    el.style.marginInlineStart = "";
    el.style.opacity = "";
    el.style.pointerEvents = "";
  }, [railRef]);

  useEffect(() => {
    if (!enabled) clearInlineStyle();
  }, [enabled, clearInlineStyle]);

  const onTouchStart = useCallback(
    (e: TouchEvent<HTMLElement>) => {
      if (!enabled || gestureRef.current || e.touches.length !== 1) return;
      const touch = e.touches[0];
      // Leave the far-left edge free for OS back-swipe gestures.
      if (touch.clientX < EDGE_BACK_GUARD_PX) return;
      gestureRef.current = {
        id: touch.identifier,
        startX: touch.clientX,
        startY: touch.clientY,
        lastX: touch.clientX,
        lastTime: e.timeStamp || Date.now(),
        vx: 0,
        axis: null,
        startCollapsed: collapsed,
        openPx: collapsed ? 0 : RAIL_WIDTH_PX,
      };
    },
    [enabled, collapsed],
  );

  const onTouchMove = useCallback(
    (e: TouchEvent<HTMLElement>) => {
      const g = gestureRef.current;
      if (!g) return;
      const touch = Array.from(e.touches).find((t) => t.identifier === g.id);
      if (!touch) return;
      const dx = touch.clientX - g.startX;
      const dy = touch.clientY - g.startY;
      if (!g.axis) {
        const nextAxis = resolveRailSwipeAxis(dx, dy);
        if (!nextAxis) return;
        // Ignore outward drags that cannot move the rail further.
        if (nextAxis === "horizontal" && ((g.startCollapsed && dx < 0) || (!g.startCollapsed && dx > 0))) {
          g.axis = "vertical";
          return;
        }
        g.axis = nextAxis;
      }
      if (g.axis !== "horizontal") return;
      const now = e.timeStamp || Date.now();
      const dt = now - g.lastTime;
      if (dt > 0) g.vx = (touch.clientX - g.lastX) / dt;
      g.lastX = touch.clientX;
      g.lastTime = now;
      g.openPx = computeRailOpenPx(g.startCollapsed, dx);
      const el = railRef.current;
      if (el) {
        el.style.transition = "none";
        el.style.marginInlineStart = `${g.openPx - RAIL_WIDTH_PX}px`;
        el.style.opacity = `${Math.round((g.openPx / RAIL_WIDTH_PX) * 100) / 100}`;
        el.style.pointerEvents = "none";
      }
    },
    [railRef],
  );

  const finishGesture = useCallback(
    (commit: boolean) => {
      const g = gestureRef.current;
      gestureRef.current = null;
      if (!g || g.axis !== "horizontal") return;
      clearInlineStyle();
      if (!commit) return;
      const nextCollapsed = resolveRailSwipeRelease(g.startCollapsed, g.openPx, g.vx);
      if (nextCollapsed !== g.startCollapsed) onSetCollapsed(nextCollapsed);
    },
    [clearInlineStyle, onSetCollapsed],
  );

  return {
    onTouchStart,
    onTouchMove,
    onTouchEnd: () => finishGesture(true),
    onTouchCancel: () => finishGesture(false),
  };
}

export interface ProjectRailMeta {
  abbr: string;
  tone: number;
}

export interface RailBucketStats {
  working: number;
  attention: number;
  unread: number;
}

function hashTone(seed: string): number {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) % 6;
}

function rawProjectAbbr(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return "P";
  const parts = trimmed.split(/[-_\s/]+/).filter(Boolean);
  if (parts.length >= 2) {
    const first = parts[0];
    const last = parts[parts.length - 1];
    if (/^[0-9]+[A-Za-z]$/.test(first)) return first.toUpperCase();
    if (/^[A-Za-z0-9]/.test(first) && /^[A-Za-z0-9]/.test(last)) {
      return (first[0] + last[0]).toUpperCase();
    }
    return [...trimmed.replace(/\s+/g, "")].slice(0, 2).join("");
  }
  const camel = trimmed.match(/[A-Z]/g);
  if (camel && camel.length >= 2) return (camel[0] + camel[1]).toUpperCase();
  const chars = [...trimmed];
  if (chars.length <= 2) return trimmed.toUpperCase();
  if (/^[A-Za-z]/.test(chars[0]) && /^[A-Za-z]/.test(chars[1])) {
    return chars[0].toUpperCase() + chars[1].toLowerCase();
  }
  return chars.slice(0, 2).join("");
}

export function buildProjectRailMeta(projects: Project[]): Map<string, ProjectRailMeta> {
  const map = new Map<string, ProjectRailMeta>();
  const usedAbbr = new Set<string>();
  const usedTones = new Set<number>();
  for (const p of projects) {
    let abbr = rawProjectAbbr(p.name);
    if (usedAbbr.has(abbr.toLowerCase())) {
      const parts = p.name.trim().split(/[-_\s/]+/).filter(Boolean);
      const last = parts[parts.length - 1] ?? p.name.trim();
      const chars = [...last];
      const candidates: string[] = [];
      if (chars.length >= 2) candidates.push(chars[0].toUpperCase() + chars[1].toLowerCase());
      for (let i = 2; i < chars.length; i++) {
        candidates.push(chars[0].toUpperCase() + chars[i].toLowerCase());
      }
      const unique = candidates.find((c) => !usedAbbr.has(c.toLowerCase()));
      if (unique) abbr = unique;
    }
    usedAbbr.add(abbr.toLowerCase());

    let tone = hashTone(p.id || p.name);
    if (usedTones.size < 6 && usedTones.has(tone)) {
      for (let step = 1; step < 6; step++) {
        const next = (tone + step) % 6;
        if (!usedTones.has(next)) {
          tone = next;
          break;
        }
      }
    }
    usedTones.add(tone);
    map.set(p.id, { abbr, tone });
  }
  return map;
}

export function summarizeRailBucket(
  list: Topic[],
  topicPendingCounts: ReadonlyMap<string, number>,
): RailBucketStats {
  let working = 0;
  let attention = 0;
  let unread = 0;
  for (const t of list) {
    if (t.status === "working") working++;
    if (isAttentionTopic(t, topicPendingCounts)) attention++;
    if (!t.muted && t.unreadCount > 0 && !isHiddenSubtopic(t, topicPendingCounts)) {
      unread += t.unreadCount;
    }
  }
  return { working, attention, unread };
}

function RailIndicators({ stats }: { stats: RailBucketStats | undefined }) {
  if (!stats) return null;
  return (
    <>
      {stats.attention > 0 ? (
        <span className="m-rail-count">{stats.attention > 99 ? "99+" : stats.attention}</span>
      ) : stats.unread > 0 ? (
        <span className="m-rail-count is-blue">{stats.unread > 99 ? "99+" : stats.unread}</span>
      ) : null}
      {stats.working > 0 && <span className="m-rail-dot" aria-hidden="true" />}
    </>
  );
}

export function MobileProjectRail({
  railRef,
  collapsed,
  projects,
  projectMeta,
  selectedRail,
  liveStats,
  generalStats,
  projectStats,
  L,
  onSelectRail,
}: {
  railRef?: RefObject<HTMLElement | null>;
  collapsed?: boolean;
  projects: Project[];
  projectMeta: ReadonlyMap<string, ProjectRailMeta>;
  selectedRail: string;
  liveStats: RailBucketStats;
  generalStats: RailBucketStats;
  projectStats: ReadonlyMap<string, RailBucketStats>;
  L: (zh: string, en: string) => string;
  onSelectRail: (railId: string) => void;
}) {
  return (
    <nav
      ref={railRef}
      className={`m-rail-nav${collapsed ? " is-collapsed" : ""}`}
      aria-label={L("项目切换轨", "Project rail")}
      inert={collapsed}
    >
      <button
        type="button"
        className={`m-rail-item${selectedRail === LIVE_RAIL_ID ? " is-active" : ""}`}
        aria-pressed={selectedRail === LIVE_RAIL_ID}
        onClick={() => onSelectRail(LIVE_RAIL_ID)}
      >
        <span className="m-rail-badge is-live">
          <Zap size={16} strokeWidth={2} />
          {liveStats.attention > 0 ? (
            <span className="m-rail-count">{liveStats.attention > 99 ? "99+" : liveStats.attention}</span>
          ) : liveStats.working > 0 ? (
            <span className="m-rail-dot" aria-hidden="true" />
          ) : null}
        </span>
        <span className="m-rail-name">{L("动态", "Live")}</span>
      </button>

      <div className="m-rail-div" />

      <div className="m-rail-projects">
        {projects.map((p) => {
          const meta = projectMeta.get(p.id) ?? { abbr: "P", tone: 0 };
          const isActive = selectedRail === p.id;
          return (
            <button
              key={p.id}
              type="button"
              className={`m-rail-item${isActive ? " is-active" : ""}`}
              aria-pressed={isActive}
              aria-label={p.name}
              title={p.name}
              onClick={() => onSelectRail(p.id)}
            >
              <span className="m-rail-badge" data-tone={meta.tone}>
                {meta.abbr}
                <RailIndicators stats={projectStats.get(p.id)} />
              </span>
              <span className="m-rail-name">{p.name}</span>
            </button>
          );
        })}
      </div>

      <div className="m-rail-div" />

      <button
        type="button"
        className={`m-rail-item${selectedRail === GENERAL_PROJECT_ID ? " is-active" : ""}`}
        aria-pressed={selectedRail === GENERAL_PROJECT_ID}
        onClick={() => onSelectRail(GENERAL_PROJECT_ID)}
      >
        <span className="m-rail-badge">
          <ChatBubbleIcon size={16} strokeWidth={1.9} />
          <RailIndicators stats={generalStats} />
        </span>
        <span className="m-rail-name">{L("伙伴", "General")}</span>
      </button>
    </nav>
  );
}

export function MessageSearchHitsSection({
  hits,
  searching,
  agentById,
  L,
  onSelectHit,
}: {
  hits: MessageSearchHit[];
  searching: boolean;
  agentById: Map<string, Agent>;
  L: (zh: string, en: string) => string;
  onSelectHit: (topicId: string, messageId: string, targetSeq?: number) => void;
}) {
  return (
    <>
      <div className="m-wx-sec-hd">
        <span>{L("匹配聊天内容", "Matching messages")}</span>
        <span>{searching ? L("搜索中…", "Searching…") : hits.length}</span>
      </div>
      {hits.length > 0 ? (
        <div className="m-wx-dir-group">
          {hits.map((hit) => {
            const ag = hit.agentId ? agentById.get(hit.agentId) : undefined;
            return (
              <button
                key={`${hit.topicId}:${hit.messageId}`}
                type="button"
                className="m-wx-dir-row m-search-hit-row"
                onClick={() => onSelectHit(hit.topicId, hit.messageId, hit.seq)}
              >
                {ag ? (
                  <AgentAvatar agent={ag} size={AVATAR_SIZE.list} showHarnessCorner={false} />
                ) : (
                  <span className="m-bs-row-dotwrap"><Search size={14} /></span>
                )}
                <span className="m-wx-dir-body">
                  <span className="m-wx-dir-name">
                    <span>{getTopicDisplayTitle(hit.topicTitle, L)}</span>
                  </span>
                  <span className="m-search-hit-snippet">{hit.snippet}</span>
                </span>
              </button>
            );
          })}
        </div>
      ) : !searching ? (
        <div className="m-bs-empty">{L("没有匹配的聊天记录", "No matching messages")}</div>
      ) : null}
    </>
  );
}

export function MobileTopicActionSheet({
  topic,
  busy,
  friendPeerName,
  openingFriend = false,
  onOpenFriendChat,
  L,
  onClose,
  onTogglePin,
  onToggleRead,
  onToggleMute,
  onArchive,
}: {
  topic: Topic | null;
  busy: boolean;
  friendPeerName?: string;
  openingFriend?: boolean;
  onOpenFriendChat?: () => void;
  L: (zh: string, en: string) => string;
  onClose: () => void;
  onTogglePin: (t: Topic) => void;
  onToggleRead: (t: Topic) => void;
  onToggleMute: (t: Topic) => void;
  onArchive: (t: Topic) => void;
}) {
  return (
    <MobileBottomSheet
      open={Boolean(topic)}
      onClose={onClose}
      expandable={false}
      ariaLabel={L("话题操作", "Topic actions")}
      header={
        <>
          <h3>{topic ? getTopicDisplayTitle(topic.title, L) : ""}</h3>
          <button type="button" className="icon-btn" onClick={onClose} aria-label={L("关闭", "Close")}>
            <X size={16} />
          </button>
        </>
      }
    >
      {topic && (
        <div className="m-bs-group">
          {friendPeerName && onOpenFriendChat && (
            <>
              <button type="button" className="m-bs-row" disabled={busy || openingFriend} aria-busy={openingFriend || undefined} onClick={onOpenFriendChat}>
                <span className="m-bs-row-ico"><MessageCircle size={15} /></span>
                <span className="m-bs-row-main">
                  <span className="m-bs-row-title">{L(`打开与 ${friendPeerName} 的对话`, `Open chat with ${friendPeerName}`)}</span>
                </span>
              </button>
              <div className="m-bs-div" />
            </>
          )}
          <button type="button" className="m-bs-row" disabled={busy} onClick={() => onTogglePin(topic)}>
            <span className="m-bs-row-ico">{topic.pinned ? <PinOff size={15} /> : <Pin size={15} />}</span>
            <span className="m-bs-row-main">
              <span className="m-bs-row-title">{topic.pinned ? L("取消置顶", "Unpin topic") : L("置顶话题", "Pin to top")}</span>
            </span>
          </button>
          <div className="m-bs-div" />
          <button type="button" className="m-bs-row" disabled={busy} onClick={() => onToggleRead(topic)}>
            <span className="m-bs-row-ico">{topic.unreadCount > 0 ? <MailOpen size={15} /> : <Mail size={15} />}</span>
            <span className="m-bs-row-main">
              <span className="m-bs-row-title">{topic.unreadCount > 0 ? L("标为已读", "Mark as read") : L("标为未读", "Mark as unread")}</span>
            </span>
          </button>
          <div className="m-bs-div" />
          <button type="button" className="m-bs-row" disabled={busy} onClick={() => onToggleMute(topic)}>
            <span className="m-bs-row-ico">{topic.muted ? <Bell size={15} /> : <BellOff size={15} />}</span>
            <span className="m-bs-row-main">
              <span className="m-bs-row-title">{topic.muted ? L("取消消息免打扰", "Unmute notifications") : L("消息免打扰", "Mute notifications")}</span>
            </span>
          </button>
          <div className="m-bs-div" />
          <button type="button" className="m-bs-row" disabled={busy} onClick={() => onArchive(topic)}>
            <span className="m-bs-row-ico is-danger"><Archive size={15} /></span>
            <span className="m-bs-row-main">
              <span className="m-bs-row-title">{L("归档话题", "Archive topic")}</span>
            </span>
          </button>
        </div>
      )}
    </MobileBottomSheet>
  );
}
