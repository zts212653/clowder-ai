import { ArrowDown } from "lucide-react";
import { lazy, Suspense, useCallback, useMemo, type RefObject } from "react";
import {
  isAgentReady,
  type ActiveAgentState,
  type Agent,
  type Approval,
  type CatGroupMember,
  type CatGroupView,
  type DetectedHarness,
  type FriendView,
  type Message,
  type Topic,
  type Work,
} from "../../lib/api";
import type { FriendDirectTarget } from "../../lib/friendDirect";
import {
  isHumanDirectAlreadyResent,
  resolveHumanDirectOutboundInfo,
} from "../../lib/friendDm";
import type { TimelineWindowRange } from "../../lib/historyWindow";
import { useI18n } from "../../lib/i18n";
import { isFirstUnreadView, type ReplyFoldMode } from "../../lib/messageFold";
import {
  resolveChatMessageSenderLabel,
  type QuoteSource,
} from "../../lib/selectionQuote";
import { getStyleCopy, useUIStyle, useUserProfile } from "../../lib/uiStyle";
import { SelectionQuotePopover } from "../../ui/SelectionQuotePopover";
import {
  TimelineDmGroupRow,
  TimelineMessageRow,
  type TimelineItem,
} from "../ChatTimelineRow";
const LegacyMigration = lazy(() =>
  import("../../ui/LegacyMigration").then((m) => ({ default: m.LegacyMigration })),
);
import {
  ChatTimelineProvider,
  type AgentRuntimeMeta,
  type TimelineActionsInput,
  type TimelineEnv,
} from "../ChatTimelineContext";
import { ProfileApprovalGroup } from "../InlineApprovalCard";
import { profileRounds } from "../../lib/approvalCard";
import { ChatTurnRail } from "./ChatTurnRail";
import "./ChatTimelineTransition.css";
import {
  resolveTopicSwitchEnterClass,
  resolveTopicSwitchExitClass,
  useTopicSwitchTransition,
} from "./useTopicSwitchTransition";

export type { AgentRuntimeMeta };

interface ChatTimelineViewProps {
  topic: Topic;
  messagesCount: number;
  messagesLoaded: boolean;
  agents: Agent[];
  mentionAgents?: Agent[];
  agentMap: Map<string, Agent>;
  agentRuntimeMetaById: Map<string, AgentRuntimeMeta>;
  harnesses: DetectedHarness[];
  activeAgentStates?: Record<string, ActiveAgentState>;
  works: readonly Work[];
  worksById: Map<string, Work>;
  messageById: Map<string, Message>;
  approvalsById?: Map<string, Approval>;
  spawnedByMessage: Map<string, Topic[]>;
  isCompanionTopic: boolean;
  isFriendTopic: boolean;
  groupMembers?: readonly CatGroupMember[];
  activeGroup?: CatGroupView | null;
  friendsById?: ReadonlyMap<string, FriendView>;
  friendHostCatName?: string;
  friendTargets?: readonly FriendDirectTarget[];
  orderedMessages?: readonly Message[];
  replyFoldMode: ReplyFoldMode;
  searchId: string | null;
  entryReadState: { hadUnread: boolean; lastReadSeq: number };
  timelineItems: TimelineItem[];
  visibleItems: TimelineItem[];
  visibleRange: TimelineWindowRange;
  hasMoreOnServer?: boolean;
  loadingOlderMessages?: boolean;
  highlightedMsgId: string | null;
  copiedMsgId: string | null;
  showJumpToBottom: boolean;
  hasUnreadBelow: boolean;
  timelineRef: RefObject<HTMLDivElement | null>;
  timelineInnerRef: RefObject<HTMLDivElement | null>;
  historyGateRef: RefObject<HTMLDivElement | null>;
  tailGateRef: RefObject<HTMLDivElement | null>;
  onTimelineScroll: () => void;
  onUserScrollIntent: () => void;
  onLoadEarlier: () => void;
  onLoadNewer: () => void;
  onLoadOlderMessages?: () => void;
  onJumpToBottom: () => void;
  onQuoteSelection?: (quoteBlock: string) => void;
  timelineActions: TimelineActionsInput;
  onMigrationStarted?: (topic: Topic) => void;
  onOpenMemberSettings?: (tab?: "members" | "cli") => void;
}

function TimelineEmptyState({
  agents,
  harnesses,
  isCompanionTopic,
  isFriendTopic,
  friendHostCatName,
  friendTargets,
  onMigrationStarted,
  onOpenMemberSettings,
}: {
  agents: Agent[];
  harnesses: DetectedHarness[];
  isCompanionTopic: boolean;
  isFriendTopic: boolean;
  friendHostCatName?: string;
  friendTargets?: readonly FriendDirectTarget[];
  onMigrationStarted?: (topic: Topic) => void;
  onOpenMemberSettings?: (tab?: "members" | "cli") => void;
}) {
  const { uiStyle } = useUIStyle();
  const { resolvedLocale, L } = useI18n();
  const styleCopy = getStyleCopy(uiStyle, resolvedLocale);
  const hasInstalledCLI = harnesses.some((h) => h.installed) || agents.length > 0;

  if (isFriendTopic) {
    const cleanHost = friendHostCatName?.trim();
    const defaultRemote = friendTargets?.[0];
    const remoteToken = defaultRemote ? `@${defaultRemote.handle}` : "";
    return (
      <div className="empty-state">
        <h2>{L("好友独立话题", "Friend conversation")}</h2>
        <p>
          {cleanHost
            ? L(
                `直接说话会由本机接待猫「${cleanHost}」思考并转达；想跳过本机推理直接发给对方猫，点顶栏对方猫头像或输入 `,
                `Messages go to your local host cat "${cleanHost}" to relay; to send directly to your friend's cat without local inference, click their cat in the topbar or type `,
              )
            : L(
                "直接说话会由本机接待猫思考并转达；想跳过本机推理直接发给对方猫，点顶栏对方猫头像或输入 ",
                "Messages go to your local host cat to relay; to send directly to your friend's cat without local inference, click their cat in the topbar or type ",
              )}
          {remoteToken ? <code>{remoteToken}</code> : <code>@</code>}
          {L(
            "（发完自动回到本机对话，直传回信安静落屏不打扰本机猫）。",
            " (returns to your local cat after send; direct replies land quietly with unread highlight).",
          )}
        </p>
      </div>
    );
  }

  return (
    <div className="empty-state">
      <h2>{styleCopy.emptyTopicTitle}</h2>
      <p>
        {L("直接描述需求，或用", "Describe what you need, or use")}{" "}
        {agents
          .filter((a) => isAgentReady(a))
          .slice(0, 3)
          .map((a, idx) => (
            <span key={a.id}>
              {idx > 0 ? " / " : ""}
              <code>@{a.name}</code>
            </span>
          ))}{" "}
        {styleCopy.emptyTopicHintSuffix}
      </p>
      {isCompanionTopic && onMigrationStarted && (
        <Suspense fallback={null}>
          <LegacyMigration
            variant="banner"
            agents={agents}
            configureLabel={hasInstalledCLI ? L("成员设置", "Members") : L("CLI 工具", "CLI Tools")}
            onStarted={onMigrationStarted}
            onConfigure={
              onOpenMemberSettings
                ? () => onOpenMemberSettings(hasInstalledCLI ? "members" : "cli")
                : undefined
            }
          />
        </Suspense>
      )}
    </div>
  );
}

function VisibleTimelineEntries({ viewProps }: { viewProps: ChatTimelineViewProps }) {
  const { visibleItems, approvalsById, timelineActions, visibleRange } = viewProps;
  const rounds = useMemo(() => profileRounds(visibleItems, id => approvalsById?.get(id)), [visibleItems, approvalsById]);
  return visibleItems.map((item, index) => {
    const key = item.kind === "dm_group" ? item.id : item.message.id;
    const rows = rounds.get(key);
    if (rows && timelineActions.onResolveApproval) return rows.length ? (
      <ProfileApprovalGroup key={key} rows={rows} agents={viewProps.agentMap}
        highlighted={viewProps.highlightedMsgId} onResolve={timelineActions.onResolveApproval} />
    ) : null;
    return <TimelineItemEntry key={key} item={item} absIdx={visibleRange.startIndex + index} viewProps={viewProps} />;
  });
}

function TimelineItemEntry({
  item,
  absIdx,
  viewProps,
}: {
  item: TimelineItem;
  absIdx: number;
  viewProps: ChatTimelineViewProps;
}) {
  if (item.kind === "dm_group") {
    const highlightedDmId =
      viewProps.highlightedMsgId && item.messages.some((dm) => dm.id === viewProps.highlightedMsgId)
        ? viewProps.highlightedMsgId
        : null;
    return (
      <TimelineDmGroupRow
        groupId={item.id}
        messages={item.messages}
        highlightedDmId={highlightedDmId}
      />
    );
  }

  const m = item.message;
  const triggerMsg = m.triggerMessageId ? viewProps.messageById.get(m.triggerMessageId) : undefined;
  const prevTimelineItem = absIdx > 0 ? viewProps.timelineItems[absIdx - 1] : undefined;
  const directlyFollowsTrigger = Boolean(
    triggerMsg &&
      prevTimelineItem &&
      prevTimelineItem.kind === "message" &&
      prevTimelineItem.message.id === triggerMsg.id,
  );
  const isLead = Boolean(
    m.agentId && viewProps.topic.leadAgentId && m.agentId === viewProps.topic.leadAgentId,
  );
  const msgApproval = m.approvalId ? viewProps.approvalsById?.get(m.approvalId) : undefined;
  const firstUnreadView = isFirstUnreadView({
    hadUnreadOnEntry: viewProps.entryReadState.hadUnread,
    entryLastReadSeq: viewProps.entryReadState.lastReadSeq,
    messageSeq: m.seq,
    hasInteractiveCard: Boolean(msgApproval || m.approvalId),
  });
  const directInfo = m.senderType === "user" ? resolveHumanDirectOutboundInfo(m) : null;
  const humanDirectAlreadyResent = Boolean(
    directInfo &&
      directInfo.offline &&
      viewProps.orderedMessages &&
      isHumanDirectAlreadyResent(viewProps.orderedMessages, m.id, directInfo),
  );

  return (
    <TimelineMessageRow
      message={m}
      workRefs={item.workRefs}
      runtimeMeta={m.agentId ? viewProps.agentRuntimeMetaById.get(m.agentId) : undefined}
      agentRuntimeState={
        m.status === "streaming" && m.agentId ? viewProps.activeAgentStates?.[m.agentId] : undefined
      }
      triggerMsg={triggerMsg}
      directlyFollowsTrigger={directlyFollowsTrigger}
      isLead={isLead}
      isHighlighted={viewProps.highlightedMsgId === m.id}
      isCopied={viewProps.copiedMsgId === m.id}
      searchHit={viewProps.searchId === m.id || viewProps.highlightedMsgId === m.id}
      firstUnreadView={firstUnreadView}
      approval={msgApproval}
      spawnedTopics={viewProps.spawnedByMessage.get(m.id)}
      humanDirectAlreadyResent={humanDirectAlreadyResent}
    />
  );
}

const CHAT_QUOTE_CHROME_SELECTOR =
  ".msg-footer, .msg-user-ear, .msg-peer-ear, .msg-agent-head, .msg-reply-ref, .msg-spawned-links, .timeline-history-gate, .empty-state, .md-code-head, .msg-user-note, .dm-fold-summary";

function closestAnchorEl(node: Node): HTMLElement | null {
  const el = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
  return el?.closest<HTMLElement>("[data-scroll-anchor]") ?? null;
}

function isInChatQuoteChrome(node: Node): boolean {
  const el = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
  return Boolean(el?.closest(CHAT_QUOTE_CHROME_SELECTOR));
}

function resolveChatQuoteSourceFromRange(
  range: Range,
  topicId: string,
  messageById: ReadonlyMap<string, Message>,
  agentMap: ReadonlyMap<string, Agent>,
  selfName: string,
): QuoteSource | null {
  if (isInChatQuoteChrome(range.startContainer) || isInChatQuoteChrome(range.endContainer)) {
    return null;
  }
  const startAnchor = closestAnchorEl(range.startContainer);
  const endAnchor = closestAnchorEl(range.endContainer);
  if (!startAnchor && !endAnchor) return null;
  const startId = startAnchor?.dataset.scrollAnchor;
  const endId = endAnchor?.dataset.scrollAnchor;
  if (startId && startId === endId) {
    const msg = messageById.get(startId);
    if (msg) {
      return {
        kind: "message",
        topicId,
        messageId: msg.id,
        senderLabel: resolveChatMessageSenderLabel(msg, agentMap, selfName),
        seq: msg.seq,
      };
    }
  }
  return { kind: "plain" };
}

function TimelineWindowGate({
  gateRef,
  label,
  disabled,
  onClick,
}: {
  gateRef: RefObject<HTMLDivElement | null>;
  label: string;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <div className="timeline-history-gate" ref={gateRef}>
      <button type="button" className="timeline-history-btn" disabled={disabled} onClick={onClick}>
        {label}
      </button>
    </div>
  );
}

export function ChatTimelineView(props: ChatTimelineViewProps) {
  const { L } = useI18n();
  const { userProfile } = useUserProfile();
  const transition = useTopicSwitchTransition({
    topicId: props.topic.id,
    messagesLoaded: props.messagesLoaded,
    currentView: props,
  });
  const viewProps = transition.displayView;
  const exitCls = resolveTopicSwitchExitClass(transition.phase, transition.direction);
  const enterCls = resolveTopicSwitchEnterClass(
    transition.phase,
    transition.direction,
    transition.enterSeq,
  );

  const canResolveApproval = Boolean(viewProps.timelineActions.onResolveApproval);
  const canRequestLogin = Boolean(viewProps.timelineActions.onRequestHarnessLogin);
  const canSpawnFromMessage = Boolean(viewProps.timelineActions.onSpawnFromMessage);
  const canSelectTopic = Boolean(viewProps.timelineActions.onSelectTopic);
  const canContinueDirect = Boolean(viewProps.timelineActions.onContinueDirect);
  const canRelayViaLocalCat = Boolean(viewProps.timelineActions.onRelayViaLocalCat);
  const canTightenFriendPolicy = Boolean(viewProps.timelineActions.onTightenFriendPolicy);
  const canTightenGroupWakePolicy = Boolean(viewProps.timelineActions.onTightenGroupWakePolicy);
  const canOpenGroupSafetySettings = Boolean(viewProps.timelineActions.onOpenGroupSafetySettings);

  const resolveChatQuoteSource = useCallback(
    (range: Range) =>
      resolveChatQuoteSourceFromRange(
        range,
        viewProps.topic.id,
        viewProps.messageById,
        viewProps.agentMap,
        userProfile.name,
      ),
    [viewProps.topic.id, viewProps.messageById, viewProps.agentMap, userProfile.name],
  );

  const timelineEnv = useMemo<TimelineEnv>(
    () => ({
      topicId: viewProps.topic.id,
      topicExternalKey: viewProps.topic.externalKey,
      replyFoldMode: viewProps.replyFoldMode,
      agents: viewProps.agents,
      mentionAgents: viewProps.mentionAgents ?? viewProps.agents,
      agentMap: viewProps.agentMap,
      works: viewProps.works,
      worksById: viewProps.worksById,
      groupMembers: viewProps.groupMembers,
      activeGroup: viewProps.activeGroup,
      friendsById: viewProps.friendsById,
      friendTargets: viewProps.friendTargets,
      friendHostCatName: viewProps.friendHostCatName,
      canResolveApproval,
      canRequestLogin,
      canSpawnFromMessage,
      canSelectTopic,
      canContinueDirect,
      canRelayViaLocalCat,
      canTightenFriendPolicy,
      canTightenGroupWakePolicy,
      canOpenGroupSafetySettings,
    }),
    [
      viewProps.topic.id, viewProps.topic.externalKey, viewProps.replyFoldMode,
      viewProps.agents, viewProps.mentionAgents, viewProps.agentMap,
      viewProps.works, viewProps.worksById, viewProps.groupMembers, viewProps.activeGroup,
      viewProps.friendsById, viewProps.friendTargets, viewProps.friendHostCatName,
      canResolveApproval, canRequestLogin, canSpawnFromMessage, canSelectTopic,
      canContinueDirect, canRelayViaLocalCat, canTightenFriendPolicy,
      canTightenGroupWakePolicy, canOpenGroupSafetySettings,
    ],
  );

  const hiddenCount = viewProps.visibleRange.startIndex;
  const hiddenTailCount = viewProps.timelineItems.length - viewProps.visibleRange.endIndex;

  return (
    <div className="timeline-stage">
      <div
        className={`timeline-switch-beam${transition.showBeam ? " is-visible" : ""}`}
        aria-hidden="true"
      />
      <div
        className={`timeline${exitCls ? ` ${exitCls}` : ""}`}
        ref={props.timelineRef}
        onScroll={props.onTimelineScroll}
        onWheel={props.onUserScrollIntent}
        onTouchStart={props.onUserScrollIntent}
        onPointerDown={props.onUserScrollIntent}
        onKeyDown={props.onUserScrollIntent}
      >
        <div
          className={`timeline-inner${enterCls ? ` ${enterCls}` : ""}`}
          ref={props.timelineInnerRef}
          onAnimationEnd={(e) => {
            if (e.target === e.currentTarget) transition.onEnterAnimationEnd();
          }}
        >
          {viewProps.messagesLoaded && viewProps.messagesCount === 0 && (
            <TimelineEmptyState
              agents={viewProps.agents}
              harnesses={viewProps.harnesses}
              isCompanionTopic={viewProps.isCompanionTopic}
              isFriendTopic={viewProps.isFriendTopic}
              friendHostCatName={viewProps.friendHostCatName}
              friendTargets={viewProps.friendTargets}
              onMigrationStarted={viewProps.onMigrationStarted}
              onOpenMemberSettings={viewProps.onOpenMemberSettings}
            />
          )}

          {(hiddenCount > 0 || viewProps.hasMoreOnServer) && (
            <TimelineWindowGate
              gateRef={props.historyGateRef}
              disabled={Boolean(viewProps.loadingOlderMessages)}
              onClick={props.onLoadEarlier}
              label={
                viewProps.loadingOlderMessages
                  ? L("正在加载更早记录…", "Loading earlier messages…")
                  : hiddenCount > 0
                    ? L(
                        `还有 ${hiddenCount} 条更早记录 · 点击或向上滚动加载`,
                        `${hiddenCount} earlier messages · click or scroll up to load`,
                      )
                    : L(
                        "加载更早记录 · 点击或向上滚动加载",
                        "Load earlier messages · click or scroll up",
                      )
              }
            />
          )}

          <ChatTimelineProvider actions={props.timelineActions} env={timelineEnv}>
            <VisibleTimelineEntries viewProps={viewProps} />
          </ChatTimelineProvider>

          {hiddenTailCount > 0 && (
            <TimelineWindowGate
              gateRef={props.tailGateRef}
              onClick={props.onLoadNewer}
              label={L(
                `还有 ${hiddenTailCount} 条更新记录 · 点击或向下滚动加载`,
                `${hiddenTailCount} newer messages · click or scroll down to load`,
              )}
            />
          )}
        </div>
      </div>

      {props.onQuoteSelection && (
        <SelectionQuotePopover
          containerRef={props.timelineInnerRef}
          resolveSource={resolveChatQuoteSource}
          onQuote={props.onQuoteSelection}
        />
      )}

      <ChatTurnRail
        topicId={viewProps.topic.id}
        timelineItems={viewProps.timelineItems}
        visibleRange={viewProps.visibleRange}
        agentMap={viewProps.agentMap}
        timelineRef={props.timelineRef}
        timelineInnerRef={props.timelineInnerRef}
        hasMoreOnServer={viewProps.hasMoreOnServer}
        loadingOlderMessages={viewProps.loadingOlderMessages}
        onLoadEarlier={viewProps.onLoadOlderMessages ?? props.onLoadEarlier}
        onJumpToMessage={props.timelineActions.onJumpToMessage}
        onJumpToBottom={props.onJumpToBottom}
      />

      {transition.phase !== "exiting" && (props.showJumpToBottom || props.hasUnreadBelow) && (
        <button
          type="button"
          className={`jump-bottom-btn${props.hasUnreadBelow ? " has-new" : ""}`}
          title={L("回到底部", "Jump to bottom")}
          aria-label={
            props.hasUnreadBelow
              ? L("有新消息，点击回到底部", "New messages — jump to bottom")
              : L("回到底部", "Jump to bottom")
          }
          onClick={props.onJumpToBottom}
        >
          {props.hasUnreadBelow && <span className="jump-bottom-dot" aria-hidden="true" />}
          <ArrowDown size={14} strokeWidth={2} />
          {props.hasUnreadBelow && <span>{L("新消息", "New")}</span>}
        </button>
      )}
    </div>
  );
}
