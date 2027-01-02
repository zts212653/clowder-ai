import { ArrowDown } from "lucide-react";
import { Fragment, Suspense, lazy, useCallback, useMemo, type MouseEvent as ReactMouseEvent, type ReactNode, type RefObject } from "react";
import {
  isAgentReady,
  type ActiveAgentState,
  type Agent,
  type Approval,
  type CatGroupMember,
  type CatGroupView,
  type FriendView,
  type Message,
  type Topic,
  type Work,
} from "../../lib/api";
import {
  isHumanDirectAlreadyResent,
  resolveHumanDirectOutboundInfo,
} from "../../lib/friendDm";
import type { TimelineWindowRange } from "../../lib/historyWindow";
import { openContextMenuFromEvent } from "../../lib/contextMenu";
import { useI18n } from "../../lib/i18n";
import { buildMessageContextMenuItems } from "../../lib/messageContextMenu";
import { writeTextToClipboard } from "../../lib/messageCopy";
import { isFirstUnreadView, type ReplyFoldMode } from "../../lib/messageFold";
import { resolveQuoteJumpTargetId } from "../../lib/messageQuote";
import { isOptimisticMessageId } from "../../lib/optimisticMessages";
import {
  formatSelectionQuote,
  resolveChatMessageSenderLabel,
  type QuoteSource,
} from "../../lib/selectionQuote";
import { readCleanSelectionText } from "../../lib/selectionText";
import { toast } from "../../lib/toast";
import { getStyleCopy, useUIStyle, useUserProfile } from "../../lib/uiStyle";
import { SelectionQuotePopover } from "../../ui/SelectionQuotePopover";
import {
  TimelineMessageRow,
  type TimelineItem,
} from "../ChatTimelineRow";
import {
  ChatTimelineProvider,
  type AgentRuntimeMeta,
  type TimelineActionsInput,
  type TimelineEnv,
} from "../ChatTimelineContext";
import type { CompanionOrganizeView } from "./CompanionOrganizeRow";

const CompanionOrganizeRow = lazy(() =>
  import("./CompanionOrganizeRow").then((m) => ({ default: m.CompanionOrganizeRow })),
);
const TimelineDmGroupRow = lazy(() =>
  import("../ChatTimelineDmGroup").then((m) => ({ default: m.TimelineDmGroupRow })),
);
const ProfileApprovalGroup = lazy(() =>
  import("../InlineApprovalCard").then((m) => ({ default: m.ProfileApprovalGroup })),
);
import { placeOrganizeRuns } from "../../lib/companionOrganize";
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
  messagesLoadError?: boolean;
  onRetryLoadMessages?: () => void;
  agents: Agent[];
  mentionAgents?: Agent[];
  agentMap: Map<string, Agent>;
  agentRuntimeMetaById: Map<string, AgentRuntimeMeta>;
  activeAgentStates?: Record<string, ActiveAgentState>;
  works: readonly Work[];
  worksById: Map<string, Work>;
  messageById: Map<string, Message>;
  approvalsById?: Map<string, Approval>;
  spawnedByMessage: Map<string, Topic[]>;
  isFriendTopic: boolean;
  groupMembers?: readonly CatGroupMember[];
  activeGroup?: CatGroupView | null;
  myDeviceId?: string;
  friendsById?: ReadonlyMap<string, FriendView>;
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
  disableTurnHotkeys?: boolean;
  timelineActions: TimelineActionsInput;
  /** Organize records to interleave; only the companion chat has them. */
  companionOrganize?: CompanionOrganizeView | null;
}

function TimelineEmptyState({
  agents,
  isFriendTopic,
}: {
  agents: Agent[];
  isFriendTopic: boolean;
}) {
  const { uiStyle } = useUIStyle();
  const { resolvedLocale, L } = useI18n();
  const styleCopy = getStyleCopy(uiStyle, resolvedLocale);

  if (isFriendTopic) {
    return (
      <div className="empty-state">
        <h2>{L("好友对话", "Friend chat")}</h2>
        <p>
          {L(
            "直接发消息给好友本人（双方猫都不会被唤醒）；需要猫帮忙时，输入 ",
            "Send messages directly to your friend without waking cats; type ",
          )}
          <code>@</code>
          {L(
            " 或点顶栏猫头像点名唤醒，你的猫回复后对面好友也能看到。",
            " or click a cat avatar in the topbar to wake a specific cat.",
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
    </div>
  );
}

function VisibleTimelineEntries({ viewProps }: { viewProps: ChatTimelineViewProps }) {
  const { visibleItems, approvalsById, timelineActions, visibleRange } = viewProps;
  const rounds = useMemo(() => profileRounds(visibleItems, id => approvalsById?.get(id)), [visibleItems, approvalsById]);
  const entries = visibleItems.map((item, index) => {
    const key = item.kind === "dm_group" ? item.id : item.message.id;
    const rows = rounds.get(key);
    if (rows && timelineActions.onResolveApproval) return rows.length ? (
      <Suspense key={key} fallback={null}>
        <ProfileApprovalGroup rows={rows} agents={viewProps.agentMap}
          highlighted={viewProps.highlightedMsgId} onResolve={timelineActions.onResolveApproval} />
      </Suspense>
    ) : null;
    return <TimelineItemEntry key={key} item={item} absIdx={visibleRange.startIndex + index} viewProps={viewProps} />;
  });
  const { companionOrganize } = viewProps;
  return companionOrganize && viewProps.messagesLoaded ? (
    <EntriesWithOrganizeRuns entries={entries} organize={companionOrganize} viewProps={viewProps} />
  ) : (
    entries
  );
}

function EntriesWithOrganizeRuns({ entries, organize, viewProps }: {
  entries: readonly ReactNode[];
  organize: CompanionOrganizeView;
  viewProps: ChatTimelineViewProps;
}) {
  const { timelineItems, visibleItems, visibleRange } = viewProps;
  const { runs, ...rowProps } = organize;
  const hasOlder = Boolean(viewProps.hasMoreOnServer);
  const slots = useMemo(() => placeOrganizeRuns(timelineItems, runs, hasOlder), [timelineItems, runs, hasOlder]);
  const rowAfter = (absIdx: number) => {
    const batch = slots.get(absIdx);
    const live = organize.live && absIdx === timelineItems.length - 1;
    return batch || live ? (
      <Suspense fallback={null}>
        <CompanionOrganizeRow {...rowProps} runs={batch ?? []} live={live} />
      </Suspense>
    ) : null;
  };
  return (
    <>
      {visibleRange.startIndex === 0 && rowAfter(-1)}
      {visibleItems.map((item, index) => (
        <Fragment key={item.kind === "dm_group" ? item.id : item.message.id}>
          {entries[index]}
          {rowAfter(visibleRange.startIndex + index)}
        </Fragment>
      ))}
    </>
  );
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
      <Suspense fallback={null}>
        <TimelineDmGroupRow
          groupId={item.id}
          messages={item.messages}
          highlightedDmId={highlightedDmId}
        />
      </Suspense>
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
  const quoteTargetId = m.quote
    ? resolveQuoteJumpTargetId(m.quote, viewProps.messageById, viewProps.orderedMessages)
    : null;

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
      quoteTargetId={quoteTargetId}
    />
  );
}

const CHAT_QUOTE_CHROME_SELECTOR =
  ".msg-footer, .msg-user-ear, .msg-peer-ear, .msg-agent-head, .msg-reply-ref, .msg-quote-ref, .msg-spawned-links, .timeline-history-gate, .empty-state, .md-code-head, .msg-user-note, .dm-fold-summary";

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

function useChatTimelineEnv(viewProps: ChatTimelineViewProps): TimelineEnv {
  const canQuoteMessage = Boolean(viewProps.timelineActions.onQuoteMessage);
  const canMentionGroupMember = Boolean(viewProps.timelineActions.onMentionGroupMember);
  const canResolveApproval = Boolean(viewProps.timelineActions.onResolveApproval);
  const canRequestLogin = Boolean(viewProps.timelineActions.onRequestHarnessLogin);
  const canSpawnFromMessage = Boolean(viewProps.timelineActions.onSpawnFromMessage);
  const canSelectTopic = Boolean(viewProps.timelineActions.onSelectTopic);
  const canBringBackToChat = Boolean(viewProps.timelineActions.onBringBackToChat);
  const canTightenFriendPolicy = Boolean(viewProps.timelineActions.onTightenFriendPolicy);
  const canTightenGroupWakePolicy = Boolean(viewProps.timelineActions.onTightenGroupWakePolicy);
  const canOpenGroupSafetySettings = Boolean(viewProps.timelineActions.onOpenGroupSafetySettings);

  return useMemo<TimelineEnv>(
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
      myDeviceId: viewProps.myDeviceId,
      friendsById: viewProps.friendsById,
      canQuoteMessage,
      canMentionGroupMember,
      canResolveApproval,
      canRequestLogin,
      canSpawnFromMessage,
      canSelectTopic,
      canBringBackToChat,
      canTightenFriendPolicy,
      canTightenGroupWakePolicy,
      canOpenGroupSafetySettings,
    }),
    [
      viewProps.topic.id, viewProps.topic.externalKey, viewProps.replyFoldMode,
      viewProps.agents, viewProps.mentionAgents, viewProps.agentMap,
      viewProps.works, viewProps.worksById, viewProps.groupMembers, viewProps.activeGroup,
      viewProps.myDeviceId,
      viewProps.friendsById,
      canQuoteMessage, canMentionGroupMember,
      canResolveApproval, canRequestLogin, canSpawnFromMessage, canSelectTopic, canBringBackToChat,
      canTightenFriendPolicy, canTightenGroupWakePolicy, canOpenGroupSafetySettings,
    ],
  );
}

function useChatTimelineContextMenu(params: {
  viewProps: ChatTimelineViewProps;
  isPeerRoom: boolean;
  selfName: string;
  onQuoteSelection?: (quoteBlock: string) => void;
  resolveChatQuoteSource: (range: Range) => QuoteSource | null;
}) {
  const { L, resolvedLocale } = useI18n();
  const { viewProps, isPeerRoom, selfName, onQuoteSelection, resolveChatQuoteSource } = params;

  return useCallback(
    (e: ReactMouseEvent<HTMLDivElement>) => {
      if (e.defaultPrevented) return;
      const targetEl = e.target instanceof Element ? e.target : null;
      if (!targetEl) return;
      // Let editable controls inside interactive cards (e.g. approval reason inputs) use the global edit menu.
      if (targetEl.closest("input, textarea")) {
        return;
      }
      const msgHost =
        targetEl.closest<HTMLElement>("[id^='msg-']") ??
        targetEl.closest<HTMLElement>("[data-scroll-anchor]");
      if (!msgHost) return;
      const msgId = msgHost.id.startsWith("msg-")
        ? msgHost.id.slice(4)
        : msgHost.dataset.scrollAnchor;
      if (!msgId) return;
      const message = viewProps.messageById.get(msgId);
      if (!message) return;

      let selectedText = "";
      let selectionQuoteBlock = "";
      let selectionSpansMultipleMessages = false;
      const sel = window.getSelection();
      if (sel && !sel.isCollapsed && sel.rangeCount > 0) {
        const range = sel.getRangeAt(0);
        const container = e.currentTarget;
        if (container.contains(range.startContainer) && container.contains(range.endContainer)) {
          const rawSel = readCleanSelectionText(sel);
          if (rawSel.trim()) {
            selectedText = rawSel;
            const insideSameMessage =
              msgHost.contains(range.startContainer) && msgHost.contains(range.endContainer);
            selectionSpansMultipleMessages = !insideSameMessage;
            const quoteSource = insideSameMessage
              ? (resolveChatQuoteSource(range) ?? {
                  kind: "message" as const,
                  topicId: viewProps.topic.id,
                  messageId: message.id,
                  senderLabel: resolveChatMessageSenderLabel(message, viewProps.agentMap, selfName),
                  seq: message.seq,
                })
              : ({ kind: "plain" } as const);
            selectionQuoteBlock = formatSelectionQuote(rawSel, quoteSource);
          }
        }
      }

      const acts = viewProps.timelineActions;
      const items = buildMessageContextMenuItems({
        message,
        topicExternalKey: viewProps.topic.externalKey,
        locale: resolvedLocale,
        agentMap: viewProps.agentMap,
        mentionAgents: viewProps.mentionAgents ?? viewProps.agents,
        groupMembers: viewProps.groupMembers,
        activeGroup: viewProps.activeGroup,
        myDeviceId: viewProps.myDeviceId,
        isOptimistic: isOptimisticMessageId(message.id),
        selectedText,
        actions: {
          onCopySelectedText: (text) => {
            void writeTextToClipboard(text).then((ok) => {
              if (ok) toast.success(L("已复制选中文字", "Selection copied"));
              else toast.error(L("复制失败", "Copy failed"));
            });
          },
          onQuoteSelectedText:
            !selectionSpansMultipleMessages && isPeerRoom && acts.onQuoteMessage
              ? (text) => {
                  window.getSelection()?.removeAllRanges();
                  acts.onQuoteMessage?.(message, text);
                }
              : onQuoteSelection && selectionQuoteBlock
                ? () => {
                    window.getSelection()?.removeAllRanges();
                    onQuoteSelection(selectionQuoteBlock);
                  }
                : !selectionSpansMultipleMessages && acts.onQuoteMessage
                  ? (text) => {
                      window.getSelection()?.removeAllRanges();
                      acts.onQuoteMessage?.(message, text);
                    }
                  : undefined,
          onQuoteMessage: acts.onQuoteMessage
            ? (m) => {
                window.getSelection()?.removeAllRanges();
                acts.onQuoteMessage?.(m);
              }
            : undefined,
          onCopyContent: acts.onCopyContent,
          onCopyUserMessage: acts.onCopyUserMessage,
          onReuseUserMessage: acts.onReuseUserMessage,
          onMention: acts.onMentionGroupMember,
          onSpawnFromMessage: acts.onSpawnFromMessage,
        },
      });
      if (items.length === 0) return;
      openContextMenuFromEvent(e, items, {
        ariaLabel: L("消息操作菜单", "Message actions"),
      });
    },
    [
      viewProps.messageById,
      viewProps.topic.id,
      viewProps.topic.externalKey,
      viewProps.agentMap,
      viewProps.mentionAgents,
      viewProps.agents,
      viewProps.groupMembers,
      viewProps.activeGroup,
      viewProps.myDeviceId,
      viewProps.timelineActions,
      resolvedLocale,
      selfName,
      isPeerRoom,
      onQuoteSelection,
      resolveChatQuoteSource,
      L,
    ],
  );
}

export function ChatTimelineView(props: ChatTimelineViewProps) {
  const { L } = useI18n();
  const { userProfile } = useUserProfile();
  const transition = useTopicSwitchTransition({
    topicId: props.topic.id,
    messagesLoaded: props.messagesLoaded,
    loadFailed: Boolean(props.messagesLoadError),
    currentView: props,
  });
  const viewProps = transition.displayView;
  const exitCls = resolveTopicSwitchExitClass(transition.phase, transition.direction);
  const enterCls = resolveTopicSwitchEnterClass(
    transition.phase,
    transition.direction,
    transition.enterSeq,
  );

  const isPeerRoom = Boolean(viewProps.activeGroup || viewProps.isFriendTopic);
  const handleSelectionQuote = useCallback(
    (quoteBlock: string, selectedText: string, source: QuoteSource) => {
      if (isPeerRoom && source.kind === "message" && viewProps.timelineActions.onQuoteMessage) {
        const msg = viewProps.messageById.get(source.messageId);
        if (msg) {
          viewProps.timelineActions.onQuoteMessage(msg, selectedText);
          return;
        }
      }
      props.onQuoteSelection?.(quoteBlock);
    },
    [isPeerRoom, viewProps.messageById, viewProps.timelineActions, props.onQuoteSelection],
  );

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

  const handleTimelineContextMenu = useChatTimelineContextMenu({
    viewProps,
    isPeerRoom,
    selfName: userProfile.name,
    onQuoteSelection: props.onQuoteSelection,
    resolveChatQuoteSource,
  });

  const timelineEnv = useChatTimelineEnv(viewProps);

  const hiddenCount = viewProps.visibleRange.startIndex;
  const hiddenTailCount = viewProps.timelineItems.length - viewProps.visibleRange.endIndex;

  return (
    <div className="timeline-stage">
      <div
        className={`timeline-switch-beam${transition.showBeam ? " is-visible" : ""}`}
        aria-hidden="true"
      />
      <div
        className={`timeline${exitCls ? ` ${exitCls}` : ""}${enterCls ? ` ${enterCls}` : ""}`}
        ref={props.timelineRef}
        onScroll={props.onTimelineScroll}
        onWheel={props.onUserScrollIntent}
        onTouchStart={props.onUserScrollIntent}
        onPointerDown={props.onUserScrollIntent}
        onKeyDown={props.onUserScrollIntent}
        onAnimationEnd={(e) => {
          if (e.target === e.currentTarget) transition.onEnterAnimationEnd();
        }}
      >
        <div
          className="timeline-inner"
          ref={props.timelineInnerRef}
          onContextMenu={handleTimelineContextMenu}
        >
          {!props.messagesLoaded && (props.messagesLoadError || transition.showRetry) && (
            <div className="empty-state" role={props.messagesLoadError ? "alert" : "status"}>
              <h2>{props.messagesLoadError ? L("消息加载失败", "Failed to load messages") : L("消息加载较慢", "Messages are slow to load")}</h2>
              <p>{props.messagesLoadError
                ? L("未能获取该会话的消息记录，请重试。", "Could not fetch messages for this conversation. Please retry.")
                : L("可以继续等待，或重试加载消息。", "You can keep waiting or retry.")}</p>
              {props.onRetryLoadMessages && (
                <button type="button" className="btn subtle" onClick={() => {
                  transition.restartWait();
                  props.onRetryLoadMessages?.();
                }}>
                  {L("重试", "Retry")}
                </button>
              )}
            </div>
          )}

          {viewProps.messagesLoaded && viewProps.messagesCount === 0 && (
            <TimelineEmptyState
              agents={viewProps.agents}
              isFriendTopic={viewProps.isFriendTopic}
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
                    ? L(`还有 ${hiddenCount} 条更早记录`, `${hiddenCount} earlier messages`)
                    : L("加载更早记录", "Load earlier messages")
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
              label={L(`还有 ${hiddenTailCount} 条更新记录`, `${hiddenTailCount} newer messages`)}
            />
          )}
        </div>
      </div>

      {props.onQuoteSelection && (
        <SelectionQuotePopover
          containerRef={props.timelineInnerRef}
          resolveSource={resolveChatQuoteSource}
          onQuote={handleSelectionQuote}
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
        disableHotkeys={props.disableTurnHotkeys}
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
