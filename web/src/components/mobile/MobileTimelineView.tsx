import {
  ArrowDown,
  ChevronDown,
  Inbox,
  List,
  Lock,
  Plus,
  QrCode,
  RefreshCw,
} from "lucide-react";
import type React from "react";
import type {
  ActiveAgentState,
  Agent,
  Approval,
  CatGroupMember,
  DeliveryMode,
  DetectedHarness,
  Topic,
  TopicQueueSnapshot,
  Work,
} from "../../lib/api";
import type { TimelineItem } from "../../lib/messagePresentation";
import type { RelayHostState } from "../../lib/relayClient";
import type { LightboxOpenRequest } from "../../lib/topicImages";
import { MobileComposer } from "./MobileComposer";
import {
  MobileDmGroupRow,
  MobileMessageItem,
  type AgentRuntimeBadgeMeta,
} from "./MobileMessageItem";

export interface MobileTimelineViewProps {
  activeHost: RelayHostState | undefined;
  activeTopic: Topic | undefined;
  topics: Topic[];
  agents: Agent[];
  mentionAgents?: Agent[];
  composerAgents?: Agent[];
  groupMembers?: readonly CatGroupMember[];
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
  totalPendingCount: number;
  effectiveActiveAgents: string[];
  recentResponderId: string;
  isWorking: boolean;
  topicQueue: TopicQueueSnapshot | null;
  externalFillRequest: { id: number; text: string } | null;
  timelineRef: React.RefObject<HTMLElement | null>;
  timelineInnerRef: React.RefCallback<HTMLDivElement>;
  topSentinelRef: React.RefObject<HTMLDivElement | null>;
  L: (zh: string, en: string) => string;
  onScroll: () => void;
  onUserScrollIntent?: () => void;
  onJumpToBottom: () => void;
  onLoadOlder: () => void;
  onOpenDevices: () => void;
  onOpenTopics: () => void;
  onOpenInbox: () => void;
  onOpenNewTopic: () => void;
  onRetryConnection: () => void;
  onSelectTopic: (tid: string) => void;
  onSelectFriendTopic: (topic: Topic) => void;
  onResolveApproval: (
    approvalId: string,
    body: { decision: "approve" | "reject" | "choose"; option?: string; reason?: string; expectedVersion?: number },
  ) => Promise<void>;
  onOpenFile: (rawRef: string) => void;
  onFillComposer: (text: string) => void;
  onOpenLightbox: (req: LightboxOpenRequest) => void;
  onToast: (msg: string) => void;
  onChangeAgentEfforts: (next: Record<string, string>) => Promise<void>;
  onQueueChange: (q: TopicQueueSnapshot | null) => void;
  onSend: (
    content: string,
    attachmentIds: string[],
    delivery?: DeliveryMode,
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
  agentById: Map<string, Agent>;
  worksById: Map<string, Work>;
  agentRuntimeMetaById: Map<string, AgentRuntimeBadgeMeta>;
  activeAgentStates: Record<string, ActiveAgentState>;
  topicApprovals: Record<string, Approval>;
  timelineItems: TimelineItem[];
  hasMoreMessages: boolean;
  loadingOlder: boolean;
  timelineInnerRef: React.RefCallback<HTMLDivElement>;
  topSentinelRef: React.RefObject<HTMLDivElement | null>;
  L: (zh: string, en: string) => string;
  onLoadOlder: () => void;
  onSelectTopic: (tid: string) => void;
  onSelectFriendTopic: (topic: Topic) => void;
  onResolveApproval: MobileTimelineViewProps["onResolveApproval"];
  onOpenFile: (rawRef: string) => void;
  onFillComposer: (text: string) => void;
  onOpenLightbox: (req: LightboxOpenRequest) => void;
  onToast: (msg: string) => void;
}

function MobileTimelineMessages({
  activeTopic,
  agents,
  mentionAgents,
  groupMembers,
  agentById,
  worksById,
  agentRuntimeMetaById,
  activeAgentStates,
  topicApprovals,
  timelineItems,
  hasMoreMessages,
  loadingOlder,
  timelineInnerRef,
  topSentinelRef,
  L,
  onLoadOlder,
  onSelectTopic,
  onSelectFriendTopic,
  onResolveApproval,
  onOpenFile,
  onFillComposer,
  onOpenLightbox,
  onToast,
}: MobileTimelineMessagesProps) {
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

      {timelineItems.length === 0 && (
        <div className="m-empty-topic-hint">
          {L(
            "直接输入需求，或点左下角头像呼叫成员开始对话。",
            "Type a message below, or tap the avatar at bottom-left to call a member.",
          )}
        </div>
      )}

      {timelineItems.map((item) => {
        if (item.kind === "dm_group") {
          return (
            <MobileDmGroupRow
              key={item.id}
              messages={item.messages}
              topicId={activeTopic.id}
              agents={mentionAgents ?? agents}
              agentById={agentById}
              onOpenFile={onOpenFile}
              onOpenLightbox={onOpenLightbox}
              onFillComposer={onFillComposer}
              onSelectTopic={onSelectTopic}
              onSelectFriendTopic={onSelectFriendTopic}
            />
          );
        }
        const msg = item.message;
        const ag = msg.agentId ? agentById.get(msg.agentId) : undefined;
        const isLead = Boolean(
          msg.agentId && activeTopic.leadAgentId && msg.agentId === activeTopic.leadAgentId,
        );
        return (
          <MobileMessageItem
            key={msg.id}
            msg={msg}
            agent={ag}
            isLead={isLead}
            runtimeMeta={msg.agentId ? agentRuntimeMetaById.get(msg.agentId) : undefined}
            agentRuntimeState={msg.agentId ? activeAgentStates[msg.agentId] : undefined}
            topicId={activeTopic.id}
            topicExternalKey={activeTopic.externalKey}
            groupMembers={groupMembers}
            agents={agents}
            mentionAgents={mentionAgents}
            agentById={agentById}
            worksById={worksById}
            approval={msg.approvalId ? topicApprovals[msg.approvalId] : undefined}
            onResolveApproval={onResolveApproval}
            onOpenFile={onOpenFile}
            onFillComposer={onFillComposer}
            onOpenLightbox={onOpenLightbox}
            onToast={onToast}
          />
        );
      })}
    </div>
  );
}

type MobileTimelineFooterProps = Pick<
  MobileTimelineViewProps,
  | "activeHost"
  | "activeTopic"
  | "topics"
  | "agents"
  | "composerAgents"
  | "harnesses"
  | "composerFocused"
  | "totalPendingCount"
  | "effectiveActiveAgents"
  | "recentResponderId"
  | "isWorking"
  | "topicQueue"
  | "externalFillRequest"
  | "L"
  | "onOpenTopics"
  | "onOpenDevices"
  | "onOpenInbox"
  | "onChangeAgentEfforts"
  | "onQueueChange"
  | "onSend"
  | "onCancel"
  | "onComposerFocusChange"
  | "onToast"
  | "onOpenLightbox"
> & { jumpBottomSlot?: React.ReactNode };

function MobileTimelineFooter(props: MobileTimelineFooterProps) {
  const { activeHost, activeTopic, topics, composerFocused, totalPendingCount, L } = props;
  if (!activeHost) return null;
  const activeTopicCount = topics.filter((t) => !t.archived).length;
  return (
    <footer className="m-bottom">
      {!composerFocused && (
        <div className="m-thumb-strip no-scrollbar">
          <button type="button" className="m-chip" onClick={props.onOpenTopics}>
            <List size={13} />
            <span>{L("话题", "Topics")}</span>
            {activeTopicCount > 0 && <span className="m-chip-cnt">{activeTopicCount}</span>}
          </button>
          <button type="button" className="m-chip" onClick={props.onOpenDevices}>
            <span className={`m-dot ${activeHost.online ? "is-on" : "is-idle"}`} />
            <span className="m-chip-label">{activeHost.deviceName}</span>
            <ChevronDown size={12} />
          </button>
          <button type="button" className="m-chip" onClick={props.onOpenInbox}>
            <Inbox size={13} />
            <span>{L("收件箱", "Inbox")}</span>
            {totalPendingCount > 0 && (
              <span className="m-chip-cnt is-warn">{totalPendingCount}</span>
            )}
          </button>
        </div>
      )}

      {activeHost.online && activeTopic && (
        <MobileComposer
          jumpBottomSlot={props.jumpBottomSlot}
          draftKey={`mobile:${activeHost.deviceId}:${activeTopic.id}`}
          topicId={activeTopic.id}
          leadAgentId={activeTopic.leadAgentId}
          fallbackAgentId={props.recentResponderId}
          agents={props.composerAgents ?? props.agents}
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
      )}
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
      <div className="m-timeline-stage">
        <main
          className="m-timeline"
          ref={props.timelineRef}
          onScroll={props.onScroll}
          onWheel={props.onUserScrollIntent}
          onTouchStart={props.onUserScrollIntent}
          onPointerDown={props.onUserScrollIntent}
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
              agentById={props.agentById}
              worksById={props.worksById} agentRuntimeMetaById={props.agentRuntimeMetaById}
              activeAgentStates={props.activeAgentStates} topicApprovals={props.topicApprovals}
              timelineItems={props.timelineItems} hasMoreMessages={props.hasMoreMessages}
              loadingOlder={props.loadingOlder} timelineInnerRef={props.timelineInnerRef}
              topSentinelRef={props.topSentinelRef} L={props.L} onLoadOlder={props.onLoadOlder}
              onSelectTopic={props.onSelectTopic}
              onSelectFriendTopic={props.onSelectFriendTopic}
              onResolveApproval={props.onResolveApproval}
              onOpenFile={props.onOpenFile}
              onFillComposer={props.onFillComposer} onOpenLightbox={props.onOpenLightbox}
              onToast={props.onToast}
            />
          )}
        </main>

        {!docked && jump}
      </div>

      <MobileTimelineFooter
        jumpBottomSlot={docked && jump}
        activeHost={props.activeHost} activeTopic={props.activeTopic} topics={props.topics}
        agents={props.agents} composerAgents={props.composerAgents}
        harnesses={props.harnesses} composerFocused={props.composerFocused}
        totalPendingCount={props.totalPendingCount}
        effectiveActiveAgents={props.effectiveActiveAgents}
        recentResponderId={props.recentResponderId} isWorking={props.isWorking}
        topicQueue={props.topicQueue} externalFillRequest={props.externalFillRequest} L={props.L}
        onOpenTopics={props.onOpenTopics} onOpenDevices={props.onOpenDevices}
        onOpenInbox={props.onOpenInbox} onChangeAgentEfforts={props.onChangeAgentEfforts}
        onQueueChange={props.onQueueChange} onSend={props.onSend} onCancel={props.onCancel}
        onComposerFocusChange={props.onComposerFocusChange} onToast={props.onToast}
        onOpenLightbox={props.onOpenLightbox}
      />
    </>
  );
}
