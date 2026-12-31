import { useHarmonyDismiss } from "../../lib/harmonyBridge";
import {
  ArrowDown,
  Lock,
  Plus,
  QrCode,
  RefreshCw,
} from "lucide-react";
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type React from "react";
import type {
  ActiveAgentState,
  Agent,
  Approval,
  ApprovalResolveDecision,
  Attachment,
  CatGroupMember,
  DeliveryMode,
  DetectedHarness,
  Message,
  MessageQuote,
  Topic,
  TopicQueueSnapshot,
  Work,
} from "../../lib/api";
import { setTopicDraftQuote } from "../../lib/draftStore";
import { useI18n } from "../../lib/i18n";
import { ProfileApprovalGroup } from "../InlineApprovalCard";
import { profileRounds } from "../../lib/approvalCard";
import type { TimelineItem } from "../../lib/messagePresentation";
import { buildQuoteFromMessage } from "../../lib/messageQuote";
import { annotateMobileTimelineItems } from "../../lib/mobileTimeline";
import { useUserProfile } from "../../lib/uiStyle";
import type { RelayHostState } from "../../lib/relayClient";
import type { LightboxOpenRequest } from "../../lib/topicImages";
import { MobileComposer } from "./MobileComposer";
import {
  MobileDmGroupRow,
  MobileMessageItem,
  type AgentRuntimeBadgeMeta,
} from "./MobileMessageItem";
import { useMobileSwipeTimePeek } from "./MobileMessagePopover";

export interface MobileTimelineViewProps {
  activeHost: RelayHostState | undefined;
  activeTopic: Topic | undefined;
  agents: Agent[];
  mentionAgents?: Agent[];
  composerAgents?: Agent[];
  isCatGroup?: boolean;
  groupMembers?: readonly CatGroupMember[];
  myDeviceId?: string;
  groupWakePolicy?: string;
  groupIsDirect?: boolean;
  onTightenGroupPolicy?: () => Promise<void>;
  harnesses: DetectedHarness[];
  agentById: Map<string, Agent>;
  worksById: Map<string, Work>;
  agentRuntimeMetaById: Map<string, AgentRuntimeBadgeMeta>;
  activeAgentStates: Record<string, ActiveAgentState>;
  topicApprovals: Record<string, Approval>;
  timelineItems: TimelineItem[];
  hasLoadedContent: boolean;
  hostConnecting: boolean;
  hostConfirmedOffline: boolean;
  hostLoadError: string;
  messagesLoading: boolean;
  hasMoreMessages: boolean;
  loadingOlder: boolean;
  showJumpToBottom: boolean;
  hasUnreadBelow: boolean;
  composerFocused: boolean;
  effectiveActiveAgents: string[];
  recentResponderId: string;
  isWorking: boolean;
  topicQueue: TopicQueueSnapshot | null;
  externalFillRequest: { id: number; text: string; files?: File[] } | null;
  timelineRef: React.RefObject<HTMLElement | null>;
  timelineInnerRef: React.RefCallback<HTMLDivElement>;
  topSentinelRef: React.RefObject<HTMLDivElement | null>;
  L: (zh: string, en: string) => string;
  onScroll: () => void;
  onUserScrollIntent?: () => void;
  onJumpToBottom: () => void;
  onLoadOlder: () => void;
  onOpenDevices: () => void;
  onOpenNewTopic: () => void;
  onRetryConnection: () => void;
  onSelectTopic: (tid: string) => void;
  onResolveApproval: (
    approvalId: string,
    body: { decision: ApprovalResolveDecision; option?: string; reason?: string },
  ) => Promise<void>;
  onOpenFile: (rawRef: string) => void;
  onFillComposer: (text: string) => void;
  onOpenLightbox: (req: LightboxOpenRequest) => void;
  onJumpToMessage?: (targetId: string) => void;
  onToast: (msg: string) => void;
  onChangeAgentEfforts: (next: Record<string, string>) => Promise<void>;
  onQueueChange: (q: TopicQueueSnapshot | null) => void;
  onSend: (
    content: string,
    attachmentIds: string[],
    delivery?: DeliveryMode,
    quote?: MessageQuote,
    attachments?: Attachment[],
  ) => Promise<{ queued: boolean }>;
  onCancel: (keepQueue?: boolean, agentId?: string) => Promise<void>;
  onComposerFocusChange: (focused: boolean) => void;
}

interface MobileTimelineEmptyStateProps {
  activeHost: RelayHostState | undefined;
  activeTopic: Topic | undefined;
  hasLoadedContent: boolean;
  hostConnecting: boolean;
  hostConfirmedOffline: boolean;
  hostLoadError: string;
  messagesLoading: boolean;
  timelineCount: number;
  L: (zh: string, en: string) => string;
  onOpenDevices: () => void;
  onRetryConnection: () => void;
  onOpenNewTopic: () => void;
}

function MobileTimelineEmptyState({
  activeHost,
  activeTopic,
  hasLoadedContent,
  hostConnecting,
  hostConfirmedOffline,
  hostLoadError,
  messagesLoading,
  timelineCount,
  L,
  onOpenDevices,
  onRetryConnection,
  onOpenNewTopic,
}: MobileTimelineEmptyStateProps) {
  if (!activeHost) {
    return (
      <div className="m-empty-center">
        <div className="m-empty-ico"><QrCode size={24} /></div>
        <h2>{L("连接你的电脑猫咖", "Connect to your desktop Clowder")}</h2>
        <p>
          {L(
            "所有通信经由端到端加密隧道直达本机，中继服务器仅盲转密文。",
            "All traffic flows through an end-to-end encrypted tunnel directly to your computer; the relay server only forwards ciphertext.",
          )}
        </p>
        <button type="button" className="btn primary" onClick={onOpenDevices}>
          <QrCode size={14} />
          <span>{L("扫码配对电脑", "Scan QR to pair")}</span>
        </button>
      </div>
    );
  }
  if (!hasLoadedContent && hostConnecting) {
    return (
      <div className="m-empty-center">
        <div className="m-empty-ico"><Lock size={22} /></div>
        <h2>{L(`正在连接 ${activeHost.deviceName}…`, `Connecting to ${activeHost.deviceName}…`)}</h2>
        <p>{L("端到端加密通道握手中，请稍候。", "Completing end-to-end encrypted handshake…")}</p>
      </div>
    );
  }
  if (!hasLoadedContent && (hostConfirmedOffline || hostLoadError)) {
    return (
      <div className="m-empty-center">
        <div className="m-empty-ico"><Lock size={22} /></div>
        <h2>
          {hostConfirmedOffline
            ? L(`${activeHost.deviceName} 当前离线`, `${activeHost.deviceName} is offline`)
            : L("连接暂时中断", "Connection interrupted")}
        </h2>
        <p>
          {hostLoadError ||
            L(
              "确认目标电脑上的猫咖正在运行且已开启远程互联。",
              "Make sure Clowder is running on your computer with remote access enabled.",
            )}
        </p>
        <div className="m-empty-btns">
          <button type="button" className="btn subtle" onClick={onRetryConnection}>
            <RefreshCw size={14} />
            <span>{L("重试连接", "Retry")}</span>
          </button>
          <button type="button" className="btn primary" onClick={onOpenDevices}>
            {L("管理设备", "Manage devices")}
          </button>
        </div>
      </div>
    );
  }
  if (messagesLoading && timelineCount === 0) {
    return (
      <div className="m-empty-center">
        <p>{L("正在解密同步话题…", "Decrypting and syncing topic…")}</p>
      </div>
    );
  }
  if (!activeTopic) {
    return (
      <div className="m-empty-center">
        <p>{L("这台电脑还没有话题", "No topics on this computer yet")}</p>
        <button type="button" className="btn primary" onClick={onOpenNewTopic}>
          <Plus size={14} />
          <span>{L("新建话题", "New Topic")}</span>
        </button>
      </div>
    );
  }
  return null;
}

interface MobileTimelineMessagesProps {
  activeTopic: Topic;
  agents: Agent[];
  mentionAgents?: Agent[];
  groupMembers?: readonly CatGroupMember[];
  groupWakePolicy?: string;
  groupIsDirect?: boolean;
  onTightenGroupPolicy?: () => Promise<void>;
  agentById: Map<string, Agent>;
  worksById: Map<string, Work>;
  agentRuntimeMetaById: Map<string, AgentRuntimeBadgeMeta>;
  activeAgentStates: Record<string, ActiveAgentState>;
  topicApprovals: Record<string, Approval>;
  timelineItems: TimelineItem[];
  orderedMessages: readonly Message[];
  activeActionMsgId: string | null;
  hasMoreMessages: boolean;
  loadingOlder: boolean;
  timelineInnerRef: React.RefCallback<HTMLDivElement>;
  topSentinelRef: React.RefObject<HTMLDivElement | null>;
  L: (zh: string, en: string) => string;
  onToggleAction: (msgId: string) => void;
  onCloseAction: () => void;
  onLoadOlder: () => void;
  onSelectTopic: (tid: string) => void;
  onResolveApproval: MobileTimelineViewProps["onResolveApproval"];
  onOpenFile: (rawRef: string) => void;
  onFillComposer: (text: string) => void;
  onQuoteMessage?: (msg: Message) => void;
  onOpenLightbox: (req: LightboxOpenRequest) => void;
  onJumpToMessage?: (targetId: string) => void;
  onToast: (msg: string) => void;
}

function MobileTimelineMessages({
  activeTopic,
  agents,
  mentionAgents,
  groupMembers,
  groupWakePolicy,
  groupIsDirect,
  onTightenGroupPolicy,
  agentById,
  worksById,
  agentRuntimeMetaById,
  activeAgentStates,
  topicApprovals,
  timelineItems,
  orderedMessages,
  activeActionMsgId,
  hasMoreMessages,
  loadingOlder,
  timelineInnerRef,
  topSentinelRef,
  L,
  onToggleAction,
  onCloseAction,
  onLoadOlder,
  onSelectTopic,
  onResolveApproval,
  onOpenFile,
  onFillComposer,
  onQuoteMessage,
  onOpenLightbox,
  onJumpToMessage,
  onToast,
}: MobileTimelineMessagesProps) {
  const { resolvedLocale } = useI18n();
  const rounds = useMemo(() => profileRounds(timelineItems, id => topicApprovals[id]), [timelineItems, topicApprovals]);
  const annotatedItems = useMemo(
    () =>
      annotateMobileTimelineItems(timelineItems, {
        agentMap: agentById,
        topicExternalKey: activeTopic.externalKey,
        groupMembers,
        locale: resolvedLocale,
      }),
    [timelineItems, agentById, activeTopic.externalKey, groupMembers, resolvedLocale],
  );

  return (
    <div className="m-timeline-inner" ref={timelineInnerRef}>
      {hasMoreMessages && (
        <div ref={topSentinelRef} className="m-load-more-wrap">
          <button type="button" className="m-load-more-btn" disabled={loadingOlder} onClick={onLoadOlder}>
            {loadingOlder
              ? L("正在加载更早消息…", "Loading earlier messages…")
              : L("加载更早消息", "Load earlier messages")}
          </button>
        </div>
      )}

      {annotatedItems.length === 0 && (
        <div className="m-empty-topic-hint">
          {L(
            "直接输入需求，或点左下角头像呼叫成员开始对话。",
            "Type a message below, or tap the avatar at bottom-left to call a member.",
          )}
        </div>
      )}

      {annotatedItems.map((entry) => {
        const { item, dividerTime, groupPosition, showSenderHeader, tightFollow } = entry;
        const itemKey = item.kind === "dm_group" ? item.id : item.message.id;
        const rows = rounds.get(itemKey);
        if (rows) return rows.length ? (
          <ProfileApprovalGroup key={itemKey} rows={rows} agents={agentById} onResolve={onResolveApproval} />
        ) : null;
        return (
          <Fragment key={itemKey}>
            {dividerTime && (
              <div className="m-time-divider" role="separator" aria-label={dividerTime}>
                {dividerTime}
              </div>
            )}
            {item.kind === "dm_group" ? (
              <MobileDmGroupRow
                messages={item.messages}
                topicId={activeTopic.id}
                agents={mentionAgents ?? agents}
                agentById={agentById}
                onOpenFile={onOpenFile}
                onOpenLightbox={onOpenLightbox}
                onFillComposer={onFillComposer}
                onSelectTopic={onSelectTopic}
              />
            ) : (
              (() => {
                const msg = item.message;
                const ag = msg.agentId ? agentById.get(msg.agentId) : undefined;
                const isLead = Boolean(
                  msg.agentId && activeTopic.leadAgentId && msg.agentId === activeTopic.leadAgentId,
                );
                return (
                  <MobileMessageItem
                    msg={msg}
                    agent={ag}
                    isLead={isLead}
                    runtimeMeta={msg.agentId ? agentRuntimeMetaById.get(msg.agentId) : undefined}
                    agentRuntimeState={msg.agentId ? activeAgentStates[msg.agentId] : undefined}
                    topicId={activeTopic.id}
                    topicExternalKey={activeTopic.externalKey}
                    groupMembers={groupMembers}
                    groupWakePolicy={groupWakePolicy}
                    groupIsDirect={groupIsDirect}
                    onTightenGroupPolicy={onTightenGroupPolicy}
                    groupPosition={groupPosition}
                    showSenderHeader={showSenderHeader}
                    tightFollow={tightFollow}
                    isActionOpen={activeActionMsgId === msg.id}
                    onToggleAction={onToggleAction}
                    onCloseAction={onCloseAction}
                    agents={agents}
                    mentionAgents={mentionAgents}
                    orderedMessages={orderedMessages}
                    agentById={agentById}
                    worksById={worksById}
                    approval={msg.approvalId ? topicApprovals[msg.approvalId] : undefined}
                    onResolveApproval={onResolveApproval}
                    onOpenFile={onOpenFile}
                    onFillComposer={onFillComposer}
                    onQuoteMessage={onQuoteMessage}
                    onOpenLightbox={onOpenLightbox}
                    onJumpToMessage={onJumpToMessage}
                    onToast={onToast}
                  />
                );
              })()
            )}
          </Fragment>
        );
      })}
    </div>
  );
}

type MobileTimelineFooterProps = Pick<
  MobileTimelineViewProps,
  | "activeHost"
  | "activeTopic"
  | "agents"
  | "composerAgents"
  | "isCatGroup"
  | "groupIsDirect"
  | "groupMembers"
  | "harnesses"
  | "effectiveActiveAgents"
  | "recentResponderId"
  | "isWorking"
  | "topicQueue"
  | "externalFillRequest"
  | "onChangeAgentEfforts"
  | "onQueueChange"
  | "onSend"
  | "onCancel"
  | "onComposerFocusChange"
  | "onToast"
  | "onOpenLightbox"
> & { jumpBottomSlot?: React.ReactNode };

function MobileTimelineFooter(props: MobileTimelineFooterProps) {
  const { activeHost, activeTopic } = props;
  if (!activeHost?.online || !activeTopic) return null;
  return (
    <footer className="m-bottom">
      <MobileComposer
        connectionReady={activeHost.statusKnown && activeHost.sessionReady}
        jumpBottomSlot={props.jumpBottomSlot}
        draftKey={`mobile:${activeHost.deviceId}:${activeTopic.id}`}
        topicId={activeTopic.id}
        leadAgentId={activeTopic.leadAgentId}
        fallbackAgentId={props.recentResponderId}
        agents={props.composerAgents ?? props.agents}
        isCatGroup={props.isCatGroup}
        isDirectFriendChat={props.groupIsDirect}
        groupMembers={props.groupMembers}
        harnesses={props.harnesses}
        agentEfforts={activeTopic.agentEfforts ?? {}}
        onChangeAgentEfforts={props.onChangeAgentEfforts}
        activeAgents={props.effectiveActiveAgents}
        isWorking={props.isWorking}
        endlessMode={Boolean(activeTopic.endlessMode)}
        queue={props.topicQueue}
        onQueueChange={props.onQueueChange}
        onSend={props.onSend}
        onCancel={props.onCancel}
        onFocusChange={props.onComposerFocusChange}
        onToast={props.onToast}
        onOpenLightbox={props.onOpenLightbox}
        externalFillRequest={props.externalFillRequest}
      />
    </footer>
  );
}

function MobileJumpToBottomButton({
  hasUnreadBelow,
  L,
  onClick,
}: {
  hasUnreadBelow: boolean;
  L: (zh: string, en: string) => string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className={`m-jump-bottom${hasUnreadBelow ? " has-new" : ""}`}
      onPointerDown={(event) => event.preventDefault()}
      onMouseDown={(event) => event.preventDefault()}
      onClick={onClick}
      aria-label={
        hasUnreadBelow
          ? L("有新消息，点击回到底部", "New messages — jump to bottom")
          : L("回到底部", "Jump to bottom")
      }
    >
      {hasUnreadBelow && <span className="m-jump-dot" />}
      <ArrowDown size={14} />
      {hasUnreadBelow && <span className="m-jump-label">{L("新消息", "New")}</span>}
    </button>
  );
}

export function MobileTimelineView(props: MobileTimelineViewProps) {
  const { resolvedLocale } = useI18n();
  const { userProfile } = useUserProfile();
  const stageRef = useRef<HTMLDivElement | null>(null);
  const [activeActionMsgId, setActiveActionMsgId] = useState<string | null>(null);
  const closeAction = useCallback(() => setActiveActionMsgId(null), []);
  useHarmonyDismiss(Boolean(activeActionMsgId), closeAction);
  const toggleAction = useCallback(
    (msgId: string) => setActiveActionMsgId((prev) => (prev === msgId ? null : msgId)),
    [],
  );
  const orderedMessages = useMemo(
    () =>
      props.timelineItems.flatMap((it) =>
        it.kind === "dm_group" ? it.messages : [it.message],
      ),
    [props.timelineItems],
  );
  const draftKey =
    props.activeHost?.deviceId && props.activeTopic?.id
      ? `mobile:${props.activeHost.deviceId}:${props.activeTopic.id}`
      : "";
  const handleQuoteMessage = useCallback(
    (msg: Message) => {
      if (!draftKey || !props.activeTopic) return;
      const quote = buildQuoteFromMessage(msg, {
        agentMap: props.agentById,
        groupMembers: props.groupMembers,
        myDeviceId: props.myDeviceId,
        selfName: userProfile.name,
        topicExternalKey: props.activeTopic.externalKey,
        locale: resolvedLocale,
      });
      setTopicDraftQuote(draftKey, quote);
    },
    [
      draftKey,
      props.activeTopic,
      props.agentById,
      props.groupMembers,
      props.myDeviceId,
      userProfile.name,
      resolvedLocale,
    ],
  );

  useEffect(() => {
    setActiveActionMsgId(null);
  }, [props.activeTopic?.id]);

  useEffect(() => {
    if (!activeActionMsgId) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setActiveActionMsgId(null);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeActionMsgId]);

  useMobileSwipeTimePeek(props.timelineRef, stageRef, closeAction);

  const docked = props.composerFocused && props.activeHost?.online && props.activeTopic;
  const jump = (props.showJumpToBottom || props.hasUnreadBelow) && (
    <MobileJumpToBottomButton
      hasUnreadBelow={props.hasUnreadBelow} L={props.L} onClick={props.onJumpToBottom}
    />
  );
  const showEmpty =
    !props.activeHost ||
    (!props.hasLoadedContent &&
      (props.hostConnecting || props.hostConfirmedOffline || Boolean(props.hostLoadError))) ||
    (props.messagesLoading && props.timelineItems.length === 0) ||
    !props.activeTopic;

  return (
    <>
      <div className="m-timeline-stage" ref={stageRef}>
        <main
          className="m-timeline"
          ref={props.timelineRef}
          onScroll={props.onScroll}
          onWheel={props.onUserScrollIntent}
          onTouchStart={props.onUserScrollIntent}
          onPointerDown={props.onUserScrollIntent}
          onClick={() => {
            if (activeActionMsgId) setActiveActionMsgId(null);
          }}
        >
          {showEmpty ? (
            <MobileTimelineEmptyState
              activeHost={props.activeHost} activeTopic={props.activeTopic}
              hasLoadedContent={props.hasLoadedContent} hostConnecting={props.hostConnecting}
              hostConfirmedOffline={props.hostConfirmedOffline} hostLoadError={props.hostLoadError}
              messagesLoading={props.messagesLoading} timelineCount={props.timelineItems.length}
              L={props.L} onOpenDevices={props.onOpenDevices}
              onRetryConnection={props.onRetryConnection} onOpenNewTopic={props.onOpenNewTopic}
            />
          ) : (
            <MobileTimelineMessages
              activeTopic={props.activeTopic!} agents={props.agents}
              mentionAgents={props.mentionAgents} groupMembers={props.groupMembers}
              groupWakePolicy={props.groupWakePolicy}
              groupIsDirect={props.groupIsDirect}
              onTightenGroupPolicy={props.onTightenGroupPolicy}
              agentById={props.agentById}
              worksById={props.worksById} agentRuntimeMetaById={props.agentRuntimeMetaById}
              activeAgentStates={props.activeAgentStates} topicApprovals={props.topicApprovals}
              timelineItems={props.timelineItems}
              orderedMessages={orderedMessages}
              activeActionMsgId={activeActionMsgId}
              hasMoreMessages={props.hasMoreMessages}
              loadingOlder={props.loadingOlder} timelineInnerRef={props.timelineInnerRef}
              topSentinelRef={props.topSentinelRef} L={props.L}
              onToggleAction={toggleAction} onCloseAction={closeAction}
              onLoadOlder={props.onLoadOlder}
              onSelectTopic={props.onSelectTopic}
              onResolveApproval={props.onResolveApproval}
              onOpenFile={props.onOpenFile}
              onFillComposer={props.onFillComposer}
              onQuoteMessage={draftKey ? handleQuoteMessage : undefined}
              onOpenLightbox={props.onOpenLightbox}
              onJumpToMessage={props.onJumpToMessage}
              onToast={props.onToast}
            />
          )}
        </main>

        {!docked && jump}
      </div>

      <MobileTimelineFooter
        jumpBottomSlot={docked && jump}
        activeHost={props.activeHost} activeTopic={props.activeTopic}
        agents={props.agents} composerAgents={props.composerAgents}
        isCatGroup={props.isCatGroup}
        groupIsDirect={props.groupIsDirect}
        groupMembers={props.groupMembers}
        harnesses={props.harnesses}
        effectiveActiveAgents={props.effectiveActiveAgents}
        recentResponderId={props.recentResponderId} isWorking={props.isWorking}
        topicQueue={props.topicQueue} externalFillRequest={props.externalFillRequest}
        onChangeAgentEfforts={props.onChangeAgentEfforts}
        onQueueChange={props.onQueueChange} onSend={props.onSend} onCancel={props.onCancel}
        onComposerFocusChange={props.onComposerFocusChange} onToast={props.onToast}
        onOpenLightbox={props.onOpenLightbox}
      />
    </>
  );
}
