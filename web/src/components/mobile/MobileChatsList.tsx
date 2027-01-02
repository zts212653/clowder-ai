import {
  BellOff,
  ChevronDown,
  CornerDownRight,
  Infinity as InfinityIcon,
  Pin,
} from "lucide-react";
import { Fragment, useState } from "react";
import {
  isFriendThreadTopic,
  isFriendTopic,
  isSocialChatTopic,
  type Agent,
  type FriendView,
  type Locale,
  type MessageSearchHit,
  type Topic,
} from "../../lib/api";
import { formatWeChatTime } from "../../lib/mobileFriends";
import { stripFriendTitlePrefix } from "../../lib/sidebarCatGroups";
import { getTopicDisplayTitle } from "../../lib/topicTitle";
import {
  buildSidebarTreeRows,
  type HiddenSubtopicIndex,
  type SidebarTreeRow,
} from "../../lib/topicTree";
import { AVATAR_SIZE, AgentAvatar } from "../../ui/AgentAvatar";
import { FriendThreadAvatar } from "../../ui/HumanAvatar";
import { WorkingIndicator } from "../../ui/WorkingIndicator";
import { MessageSearchHitsSection, type ProjectRailMeta } from "./MobileChatsSubViews";
import { useLongPress } from "./MobileWeChatChrome";
import { topicStatusClass, type TopicQuickFilter } from "./mobileTypes";

export interface ChatTree {
  parents: ReadonlyMap<string, string>;
  hidden: HiddenSubtopicIndex;
  defaultCollapsed: boolean;
  expanded: Record<string, boolean>;
  toggle: (id: string) => void;
}

function resolveTopicRowAgents(t: Topic, agentById: Map<string, Agent>): Agent[] {
  const out: Agent[] = [];
  const seen = new Set<string>();
  const ids = [
    ...(t.activeAgentIds ?? []),
    t.leadAgentId,
    ...(t.preferredAgentIds ?? []),
    ...(t.participantAgentIds ?? []),
  ];
  for (const id of ids) {
    if (!id || seen.has(id)) continue;
    const agent = agentById.get(id);
    if (!agent) continue;
    seen.add(id);
    out.push(agent);
    if (out.length >= 2) break;
  }
  return out;
}

function formatTopicSubtitle(
  t: Topic,
  agentById: Map<string, Agent>,
  parentTitle: string | undefined,
  L: (zh: string, en: string) => string,
): { parentPrefix: string; body: string } {
  const parentPrefix = parentTitle ? `↳ ${parentTitle}` : "";
  const preview = (t.lastMessagePreview ?? "").trim();
  const rawSender = (t.lastMessageSender ?? "").trim();
  const senderAgent = rawSender ? agentById.get(rawSender) : undefined;
  const senderLabel = senderAgent ? senderAgent.displayName || senderAgent.name : rawSender;
  const note = (t.needsReplyNote || t.statusNote || "").trim();
  if (t.status === "error" && note) return { parentPrefix, body: note };
  if (preview) {
    const sep = L("：", ": ");
    return { parentPrefix, body: senderLabel ? `${senderLabel}${sep}${preview}` : preview };
  }
  if (note) return { parentPrefix, body: note };
  if (parentPrefix) return { parentPrefix: "", body: parentPrefix };
  return { parentPrefix: "", body: isSocialChatTopic(t) ? L("好友与群聊", "Friends & Groups") : L("暂无消息", "No messages yet") };
}

function RailTopicRow({
  row,
  tree,
  isSelected,
  hideProject,
  projectMeta,
  agentById,
  friendsByDeviceId,
  resolvedLocale,
  L,
  onSelectTopic,
  onOpenActions,
}: {
  row: SidebarTreeRow;
  tree: ChatTree;
  isSelected: boolean;
  hideProject?: boolean;
  projectMeta: ReadonlyMap<string, ProjectRailMeta>;
  agentById: Map<string, Agent>;
  friendsByDeviceId?: ReadonlyMap<string, FriendView>;
  resolvedLocale?: Locale;
  L: (zh: string, en: string) => string;
  onSelectTopic: (tid: string) => void;
  onOpenActions?: (topic: Topic) => void;
}) {
  const { topic: t, visualDepth: depth, descendantCount: count, descendantWorking, descendantWorkingCount, collapsed } = row;
  const lp = useLongPress(onOpenActions);
  const parentTitle = t.isSubtopic && !depth ? tree.parents.get(t.sourceTopicId ?? "") : undefined;
  const label = descendantWorking ? `${descendantWorkingCount}/${count}` : count;
  const isFriendThread = isFriendThreadTopic(t);
  const rowAgents = isFriendThread ? [] : resolveTopicRowAgents(t, agentById);
  const timeLabel = formatWeChatTime(t.lastActivityAt || t.updatedAt, resolvedLocale);
  const { parentPrefix, body } = formatTopicSubtitle(t, agentById, parentTitle, L);
  const workingAgent = t.status === "working" ? (t.activeAgentIds?.[0] ? agentById.get(t.activeAgentIds[0]) : rowAgents[0]) : undefined;
  const workingLabel = workingAgent ? workingAgent.displayName || workingAgent.name : "";
  const unreadHighlight = !t.muted && (t.unreadCount > 0 || t.status === "needs_reply");
  const primaryProject = !hideProject && !parentTitle ? t.projects[0] : undefined;
  const projTone = primaryProject ? projectMeta.get(primaryProject.id)?.tone ?? 0 : 0;

  const handleActivate = () => {
    if (lp.consume()) return;
    onSelectTopic(t.id);
  };

  return (
    <div
      className={`m-rail-row-wrap${isSelected ? " is-selected" : ""}${unreadHighlight ? " is-unread" : ""}`}
      style={depth > 0 ? { paddingInlineStart: depth * 16 } : undefined}
    >
      <button
        type="button"
        className="m-rail-row"
        onClick={handleActivate}
        onContextMenu={(e) => { if (onOpenActions) { e.preventDefault(); onOpenActions(t); } }}
        onTouchStart={() => lp.start(t)}
        onTouchEnd={lp.clear}
        onTouchMove={lp.clear}
        onTouchCancel={lp.clear}
      >
        <span className="m-rail-row-top">
          <span className="m-rail-row-title-wrap">
            {t.status === "working" && !descendantWorking ? (
              <WorkingIndicator size={12} />
            ) : t.status === "needs_reply" || t.status === "error" ? (
              <span className={`m-dot ${topicStatusClass(t.status)}`} />
            ) : t.pinned ? (
              <Pin size={11.5} className="m-wx-pin-ico" />
            ) : null}
            <span className="m-rail-row-title">
              {isFriendTopic(t) ? stripFriendTitlePrefix(getTopicDisplayTitle(t.title, L)) : getTopicDisplayTitle(t.title, L)}
            </span>
            {t.endlessMode && <InfinityIcon size={12.5} className="m-topic-endless-ico" />}
            {t.muted && <BellOff size={11.5} className="muted-ico" aria-label={L("已开启消息免打扰", "Muted")} />}
          </span>
          {timeLabel && <span className="m-wx-time">{timeLabel}</span>}
        </span>

        <span className="m-rail-row-bottom">
          <span className="m-rail-row-sub-wrap">
            {primaryProject && (
              <span className="m-rail-proj-pill" data-tone={projTone}>{primaryProject.name}</span>
            )}
            <span className="m-wx-row-sub">
              {t.status === "error" && <span className="m-wx-sub-tag is-err">{L("[出错]", "[Error]")}</span>}
              {t.status === "needs_reply" && <span className="m-wx-sub-tag is-attn">{L("[等你回复]", "[Reply]")}</span>}
              {t.status === "working" && (
                <span className="m-wx-sub-tag is-work">
                  {workingLabel ? L(`[${workingLabel} 干活中]`, `[${workingLabel} working]`) : L("[干活中]", "[Working]")}
                </span>
              )}
              {t.status === "idle" && descendantWorking && (
                <span className="m-wx-sub-tag is-work">
                  {L(`[${descendantWorkingCount} 个子会话干活中]`, `[${descendantWorkingCount} subtopics working]`)}
                </span>
              )}
              {parentPrefix && `${parentPrefix} · `}
              <span>{body}</span>
            </span>
          </span>

          <span className="m-wx-tail">
            {t.unreadCount > 0 && (
              <span
                className={t.muted ? "muted-unread-dot" : `m-wx-badge${t.status === "error" ? " is-error" : t.status === "needs_reply" ? " is-attention" : ""}`}
                aria-label={t.muted ? L(`${t.unreadCount} 条未读消息（已免打扰）`, `${t.unreadCount} unread (muted)`) : undefined}
              >
                {t.muted ? null : t.unreadCount > 99 ? "99+" : t.unreadCount}
              </span>
            )}
            {isFriendThread ? (
              <FriendThreadAvatar topic={t} friendsByDeviceId={friendsByDeviceId} size={AVATAR_SIZE.compact} className="m-topic-friend" />
            ) : rowAgents.length > 0 ? (
              <span className="m-rail-cats">
                {rowAgents.map((ag) => (
                  <AgentAvatar key={ag.id} agent={ag} size={AVATAR_SIZE.compact} showHarnessCorner={false} />
                ))}
              </span>
            ) : null}
            {count > 0 && <span aria-hidden="true" className="m-wx-chip-space" data-count={label} />}
          </span>
        </span>
      </button>

      {count > 0 && (
        <button
          type="button"
          className={`m-wx-sub-chip${descendantWorking ? " is-working" : ""}`}
          aria-expanded={!collapsed}
          aria-label={collapsed ? L(`展开「${t.title}」的子话题`, `Expand subtopics of ${t.title}`) : L(`收起「${t.title}」的子话题`, `Collapse subtopics of ${t.title}`)}
          onClick={() => tree.toggle(t.id)}
        >
          <span><CornerDownRight size={11} />{label}{!collapsed && <ChevronDown size={11} />}</span>
        </button>
      )}
    </div>
  );
}

export function RailTopicRows(props: {
  topics: Topic[];
  rootPriority?: (topic: Topic) => number;
  tree: ChatTree;
  activeTopicId: string | undefined;
  hideProject?: boolean;
  projectMeta: ReadonlyMap<string, ProjectRailMeta>;
  agentById: Map<string, Agent>;
  friendsByDeviceId?: ReadonlyMap<string, FriendView>;
  resolvedLocale?: Locale;
  L: (zh: string, en: string) => string;
  onSelectTopic: (tid: string) => void;
  onOpenActions?: (topic: Topic) => void;
}) {
  const [limits, setLimits] = useState<Record<string, number>>({});
  const { L } = props;
  const tree = {
    ...props.tree,
    toggle: (id: string) => {
      if (limits[id]) setLimits({ ...limits, [id]: 15 });
      props.tree.toggle(id);
    },
  };
  const { units } = buildSidebarTreeRows(props.topics, tree.defaultCollapsed ? {} : tree.expanded, props.activeTopicId, {
    flatRoots: true,
    rootPriority: props.rootPriority,
    hiddenSubtopics: tree.hidden,
    defaultCollapsedHidden: tree.defaultCollapsed,
    expandedHiddenParentIds: tree.expanded,
    prioritizeActiveChildren: true,
  });
  return units.map(({ key, rows }) => {
    const id = rows[0].topic.id;
    const limit = limits[id] ?? 15;
    const remaining = rows.length - 1 - limit;
    return (
      <Fragment key={key}>
        {rows.slice(0, limit + 1).map((row) => (
          <RailTopicRow
            key={row.key}
            row={row}
            tree={tree}
            isSelected={row.topic.id === props.activeTopicId}
            hideProject={props.hideProject}
            projectMeta={props.projectMeta}
            agentById={props.agentById}
            friendsByDeviceId={props.friendsByDeviceId}
            resolvedLocale={props.resolvedLocale}
            L={L}
            onSelectTopic={props.onSelectTopic}
            onOpenActions={props.onOpenActions}
          />
        ))}
        {rows.length > 16 && (
          <div className="m-rail-more-row">
            {remaining > 0 && (
              <button type="button" onClick={() => setLimits({ ...limits, [id]: limit + 30 })}>
                {L(`展开更多（还有 ${remaining} 条）`, `Show more (${remaining} left)`)}
              </button>
            )}
            <button type="button" onClick={() => tree.toggle(id)}>{L("收起", "Collapse")}</button>
          </div>
        )}
      </Fragment>
    );
  });
}

export function MobileChatsSearchPane({
  quickFilter,
  trimmedQuery,
  filteredTopics,
  visibleRoots,
  tree,
  projectMeta,
  msgHits,
  searching,
  activeTopicId,
  agentById,
  friendsByDeviceId,
  resolvedLocale,
  L,
  onSelectQuick,
  onSelectTopic,
  onOpenActions,
}: {
  quickFilter: TopicQuickFilter;
  trimmedQuery: string;
  filteredTopics: Topic[];
  visibleRoots: Topic[];
  tree: ChatTree;
  projectMeta: ReadonlyMap<string, ProjectRailMeta>;
  msgHits: MessageSearchHit[];
  searching: boolean;
  activeTopicId: string | undefined;
  agentById: Map<string, Agent>;
  friendsByDeviceId?: ReadonlyMap<string, FriendView>;
  resolvedLocale?: Locale;
  L: (zh: string, en: string) => string;
  onSelectQuick: (next: TopicQuickFilter) => void;
  onSelectTopic: (tid: string, mid?: string, seq?: number) => void;
  onOpenActions?: (t: Topic) => void;
}) {
  const quickChips: [TopicQuickFilter, string][] = [
    ["active", L("干活中", "Working")],
    ["needs_reply", L("待处理", "Attention")],
    ["unread", L("未读", "Unread")],
    ["pinned", L("置顶", "Pinned")],
    ["subtopics", L("子话题", "Subtopics")],
  ];
  return (
    <div className="m-rail-stream">
      <div className="m-wx-search-quick">
        <div className="m-wx-search-quick-hd">{L("按状态快速筛选", "Quick status filters")}</div>
        <div className="m-wx-search-quick-grid">
          {quickChips.map(([id, label]) => (
            <button
              key={id}
              type="button"
              className={`m-wx-quick-chip${quickFilter === id ? " is-active" : ""}`}
              onClick={() => onSelectQuick(quickFilter === id ? "all" : id)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>
      {(trimmedQuery || quickFilter !== "all") && (
        <>
          {filteredTopics.length > 0 ? (
            <>
              <div className="m-wx-sec-hd">
                <span>{L("匹配话题", "Matching topics")}</span>
                <span>{filteredTopics.length}</span>
              </div>
              <RailTopicRows
                topics={visibleRoots}
                tree={tree}
                activeTopicId={activeTopicId}
                projectMeta={projectMeta}
                agentById={agentById}
                friendsByDeviceId={friendsByDeviceId}
                resolvedLocale={resolvedLocale}
                L={L}
                onSelectTopic={(tid) => onSelectTopic(tid)}
                onOpenActions={onOpenActions}
              />
            </>
          ) : (
            <div className="m-bs-empty">{L("当前筛选下暂无话题", "No topics match this filter")}</div>
          )}
          {trimmedQuery && (
            <MessageSearchHitsSection
              hits={msgHits}
              searching={searching}
              agentById={agentById}
              L={L}
              onSelectHit={(tid, mid, seq) => onSelectTopic(tid, mid, seq)}
            />
          )}
        </>
      )}
    </div>
  );
}
