import { Upload } from "lucide-react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type RefObject,
} from "react";
import {
  isAgentReady,
  isCompanionDailyTopic,
  isFriendTopic,
  type ActiveAgentState,
  type Agent,
  type Approval,
  type CompanionSnapshot,
  type DeliveryMode,
  type DetectedHarness,
  type FriendsSnapshot,
  type Message,
  type Project,
  type ProjectWorktrees,
  type Topic,
  type TopicQueueSnapshot,
  type Work,
} from "../../lib/api";
import { supportsDesktopFileDrop } from "../../lib/desktopBridge";
import type { FriendDirectTarget } from "../../lib/friendDirect";
import {
  buildGroupComposerAgents,
  buildGroupTimelineMentionAgents,
} from "../../lib/groupMentions";
import { isDirectFriendGroup } from "../../lib/sidebarCatGroups";
import { useI18n } from "../../lib/i18n";
import type { ApprovalResolver } from "../ChatTimelineContext";
import { resolveTopicAttentionTargets } from "../../lib/inbox";
import {
  DEFAULT_REPLY_FOLD_MODE,
  type ReplyFoldMode,
} from "../../lib/messageFold";
import {
  collectTopicImages,
  resolveLightboxGallery,
  type LightboxOpenRequest,
} from "../../lib/topicImages";
import { computeTopicRelations } from "../../lib/topicTree";
import { ChatArchivedBanner } from "./ChatArchivedBanner";
import { useChatFriendDirect } from "./useChatFriendDirect";
import { useChatSendCallbacks, useSceneOverlayInset } from "./useChatPaneHelpers";
import type { TimelineActionsInput } from "../ChatTimelineContext";
import {
  buildAgentRuntimeMetaMap,
  buildRoutingRefreshKey,
  collectWorkingAgents,
} from "./chatDerived";
import { ChatTimelineView } from "./ChatTimelineView";
import { ChatMessageFinder } from "./ChatMessageFinder";
import { ChatTopbar, type ChatGroupContext } from "./ChatTopbar";
import type { RsiBoardShortcut } from "../../ui/LeadRoster";
import { useChatDragAndCopy } from "./useChatDragAndCopy";
import { useChatTimelineScroll, type SeqLoader } from "./useChatTimelineScroll";
import { Composer, type ComposerHandle } from "../Composer";
import type { HarnessLoginRequest } from "../../ui/HarnessLoginModal";
import { ImageLightbox } from "../markdown/FilePreviewModal";
import type { OpenWork } from "../../ui/MessageWorkCard";
import { ReadingHandles } from "../ReadingHandles";
import type { BrowsingWorktree, RemoveWorktrees } from "../../ui/WorktreePopover";
import "./ChatPane.css";
import "../CompanionPanel.css";

interface ChatPaneProps {
  readingWidth: number;
  onReadingWidth: (width: number) => void;
  replyFoldMode?: ReplyFoldMode;
  topic: Topic;
  projects: Project[];
  messages: Message[];
  messagesLoaded: boolean;
  messagesAuthoritative?: boolean;
  messagesSyncEpoch?: number;
  hasMoreMessages?: boolean;
  loadingOlderMessages?: boolean;
  onLoadOlderMessages?: () => void;
  onBackfillToAnchor?: (anchorId: string) => Promise<"found" | "exhausted" | "stale">;
  agents: Agent[];
  harnesses?: DetectedHarness[];
  activeAgents: string[];
  activeAgentStates?: Record<string, ActiveAgentState>;
  queue?: TopicQueueSnapshot | null;
  onQueueChange?: (next: TopicQueueSnapshot) => void;
  sceneOpen: boolean;
  openWorkbenchTabCount?: number;
  onOpenFileTab: (fileRef: string) => void;
  onToggleScene: () => void;
  onOpenFilesPanel: (openAttachPicker?: boolean) => void;
  onAttachRefProject: (projectId: string) => Promise<void>;
  onAttachRefPath: (dirPath: string) => Promise<void>;
  onRemoveProject: (projectId: string) => Promise<void>;
  onDeleteProject?: (project: Project) => Promise<void>;
  onSetPrimaryProject: (projectId: string) => Promise<void>;
  onRenameTopic: (title: string) => void;
  onTogglePin?: () => Promise<void>;
  onSetLeadAgent: (agentId: string) => Promise<void>;
  onToggleEndless?: (enabled: boolean) => Promise<void>;
  onSaveEndlessGoal?: (goal: string) => Promise<void>;
  rsiBoard?: RsiBoardShortcut | null;
  onSetAgentEfforts?: (agentEfforts: Record<string, string>) => Promise<void>;
  onSend: (content: string, attachmentIds: string[], delivery?: DeliveryMode) => Promise<void>;
  approvalsById?: Map<string, Approval>;
  pendingApprovals?: readonly Approval[];
  onResolveApproval?: ApprovalResolver;
  onCancel: (keepQueue?: boolean, agentId?: string) => Promise<void>;
  onDismissStatus: () => Promise<void>;
  onUnarchiveTopic?: () => Promise<void>;
  onDeleteTopicPermanently?: () => Promise<void>;
  searchTarget?: string | null;
  focusMessageId?: string | null;
  focusTargetSeq?: number;
  onLoadMessagesToSeq?: SeqLoader;
  onSearchHit: (id: string, seq: number) => void;
  focusMessageSeq?: number;
  onFocusMessageHandled?: (seq?: number) => void;
  onSelectTopic?: (topicId: string) => void;
  works?: Work[];
  onOpenWork: OpenWork;
  focusComposerTick?: number;
  worktreeRepos: ProjectWorktrees[];
  worktreesLoading: boolean;
  onRefreshWorktrees: () => void | Promise<void>;
  onBrowseWorktree: (wt: BrowsingWorktree) => void;
  onRemoveWorktrees: RemoveWorktrees;
  onRequestHarnessLogin?: (req: HarnessLoginRequest) => void;
  allTopics?: Topic[];
  onSpawnSubtopic?: (opts?: { parentTopic?: Topic; title?: string; sourceMessageId?: string }) => Promise<void>;
  onDetachTopic?: () => Promise<void>;
  companionSnapshot?: CompanionSnapshot | null;
  friendsSnapshot?: FriendsSnapshot | null;
  onTightenFriendPolicy?: (deviceId: string) => Promise<void>;
  groupCtx?: ChatGroupContext | null;
  onSwitchCompanionMainCat?: (agentId: string) => Promise<void>;
  onMigrationStarted?: (topic: Topic) => void;
  onOpenMemberSettings?: (tab?: "members" | "cli") => void;
}

const EMPTY_HARNESSES: DetectedHarness[] = [];
const EMPTY_WORKS: Work[] = [];
const EMPTY_TOPICS: Topic[] = [];

function buildSpawnedByMessageMap(allTopics: Topic[], topicId: string): Map<string, Topic[]> {
  const map = new Map<string, Topic[]>();
  for (const t of allTopics) {
    if (t.archived) continue;
    if (t.sourceTopicId === topicId && t.sourceMessageId) {
      const arr = map.get(t.sourceMessageId);
      if (arr) arr.push(t);
      else map.set(t.sourceMessageId, [t]);
    }
  }
  return map;
}

function findLastStreamingPublicMessage(orderedMessages: Message[]): Message | null {
  for (let i = orderedMessages.length - 1; i >= 0; i -= 1) {
    const m = orderedMessages[i];
    if (m.status === "streaming" && m.channel !== "dm") return m;
  }
  return null;
}

function useChatPaneDerived({
  topic,
  messages,
  orderedMessages,
  agents,
  harnesses,
  activeAgents,
  works,
  allTopics,
  companionSnapshot,
  onSpawnSubtopic,
}: {
  topic: Topic;
  messages: Message[];
  orderedMessages: Message[];
  agents: Agent[];
  harnesses: DetectedHarness[];
  activeAgents: string[];
  works: Work[];
  allTopics: Topic[];
  companionSnapshot: CompanionSnapshot | null;
  onSpawnSubtopic?: (opts?: { parentTopic?: Topic; title?: string; sourceMessageId?: string }) => Promise<void>;
}) {
  const { L } = useI18n();
  const isCompanionTopic = isCompanionDailyTopic(topic, companionSnapshot?.config.topicId);
  const isFriendTopicView = isFriendTopic(topic);
  const friendHostCat = useMemo(() => {
    if (!isFriendTopicView) return null;
    const preferredId = topic.preferredAgentIds?.[0]?.trim();
    if (preferredId) {
      const hit = agents.find((a) => a.id === preferredId);
      if (hit) return hit;
    }
    if (topic.leadAgentId) {
      const hit = agents.find((a) => a.id === topic.leadAgentId);
      if (hit) return hit;
    }
    return agents.find((a) => isAgentReady(a)) ?? agents[0] ?? null;
  }, [isFriendTopicView, topic.preferredAgentIds, topic.leadAgentId, agents]);
  const companionMainAgent = useMemo(
    () =>
      isCompanionTopic
        ? agents.find((a) => a.id === companionSnapshot?.config.mainAgentId) ??
          agents.find((a) => a.id === topic.leadAgentId) ??
          agents[0] ??
          null
        : null,
    [isCompanionTopic, agents, companionSnapshot?.config.mainAgentId, topic.leadAgentId],
  );
  const topicImages = useMemo(() => collectTopicImages(messages, topic.id), [messages, topic.id]);
  const agentMap = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);
  const agentEffortsKey = useMemo(() => {
    const efforts = topic.agentEfforts;
    if (!efforts) return "";
    const entries = Object.entries(efforts).sort(([a], [b]) => a.localeCompare(b));
    return entries.length > 0 ? JSON.stringify(entries) : "";
  }, [topic.agentEfforts]);
  const agentEffortsRef = useRef(topic.agentEfforts);
  agentEffortsRef.current = topic.agentEfforts;
  const agentRuntimeMetaById = useMemo(
    () => buildAgentRuntimeMetaMap(agents, harnesses, agentEffortsKey ? agentEffortsRef.current : undefined),
    [agents, harnesses, agentEffortsKey],
  );
  const worksById = useMemo(() => new Map(works.map((w) => [w.id, w])), [works]);
  const messageById = useMemo(
    () => new Map(orderedMessages.map((m) => [m.id, m])),
    [orderedMessages],
  );
  const workingAgents = useMemo(
    () => collectWorkingAgents(activeAgents, orderedMessages, agentMap),
    [activeAgents, orderedMessages, agentMap],
  );
  const lastStreamingPublicMsg = useMemo(
    () => findLastStreamingPublicMessage(orderedMessages),
    [orderedMessages],
  );
  const endlessRetrying = Boolean(
    topic.endlessMode &&
      lastStreamingPublicMsg?.toolEvents?.some(
        (ev) => ev.type === "tool_use" && ev.status === "pending" && ev.toolName === "自动重试",
      ),
  );
  const topicRelations = useMemo(() => computeTopicRelations(topic, allTopics), [topic, allTopics]);
  const parentRelation = useMemo(
    () => topicRelations.find((r) => r.role === "parent") ?? null,
    [topicRelations],
  );
  const spawnedByMessage = useMemo(
    () => buildSpawnedByMessageMap(allTopics, topic.id),
    [allTopics, topic.id],
  );
  const handleSpawnFromMessage = useCallback(
    (msg: Message) => {
      if (!onSpawnSubtopic || isCompanionTopic) return;
      const snippet = msg.content
        .replace(/```[\s\S]*?```/g, " ")
        .replace(/[#>*`[\]()]/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 16);
      void onSpawnSubtopic({ title: snippet || L("新子话题", "New subtopic"), sourceMessageId: msg.id });
    },
    [onSpawnSubtopic, isCompanionTopic, L],
  );

  return {
    isCompanionTopic, isFriendTopicView, friendHostCat, companionMainAgent, topicImages, agentMap, agentRuntimeMetaById,
    worksById, messageById, workingAgents, lastStreamingPublicMsg, endlessRetrying,
    topicRelations, parentRelation, spawnedByMessage, handleSpawnFromMessage,
  };
}

function ChatComposerAndOverlays({
  props,
  composerRef,
  timelineRef,
  chatRightInset,
  harnesses,
  works,
  friendTargets,
  dragCopy,
  lightboxImg,
  resolvedLightbox,
  onSendWithScroll,
  onDirectSend,
  onOpenFile,
  onCloseLightbox,
}: {
  props: ChatPaneProps;
  composerRef: RefObject<ComposerHandle | null>;
  timelineRef: RefObject<HTMLDivElement | null>;
  chatRightInset: number;
  harnesses: DetectedHarness[];
  works: Work[];
  friendTargets: readonly FriendDirectTarget[];
  dragCopy: ReturnType<typeof useChatDragAndCopy>;
  lightboxImg: LightboxOpenRequest | null;
  resolvedLightbox: ReturnType<typeof resolveLightboxGallery> | null;
  onSendWithScroll: (content: string, attachmentIds: string[], delivery?: DeliveryMode) => Promise<void>;
  onDirectSend: (target: FriendDirectTarget, text: string) => Promise<void>;
  onOpenFile: (ref: string) => void;
  onCloseLightbox: () => void;
}) {
  const { L } = useI18n();
  const { topic, messages, agents, activeAgents } = props;
  const isCatGroup = Boolean(props.groupCtx);
  const isDirectFriendChat = Boolean(
    props.groupCtx && isDirectFriendGroup(props.groupCtx.group, props.groupCtx.myDeviceId),
  );
  const composerAgents = useMemo(
    () =>
      props.groupCtx
        ? buildGroupComposerAgents(props.groupCtx.group, props.groupCtx.myDeviceId, agents)
        : agents,
    [props.groupCtx, agents],
  );
  return (
    <>
      <div className="composer-stage">
        <ReadingHandles
          hidden={chatRightInset > 0}
          timeline={timelineRef}
          preference={props.readingWidth}
          onCommit={props.onReadingWidth}
        />
        <Composer
          ref={composerRef}
          variant="chat"
          draftKey={topic.id}
          topicId={topic.id}
          leadAgentId={topic.leadAgentId}
          preferredAgentIds={topic.preferredAgentIds}
          participantAgentIds={topic.participantAgentIds}
          messages={messages}
          routingRefreshKey={buildRoutingRefreshKey(topic, activeAgents, messages, composerAgents)}
          hasProjects={topic.projects.length > 0}
          agents={composerAgents}
          isCatGroup={isCatGroup}
          isDirectFriendChat={isDirectFriendChat}
          friendTargets={friendTargets}
          works={works}
          harnesses={harnesses}
          agentEfforts={topic.agentEfforts ?? {}}
          onChangeAgentEfforts={props.onSetAgentEfforts}
          activeAgents={activeAgents}
          endlessMode={Boolean(topic.endlessMode && topic.status === "working")}
          queue={props.queue ?? null}
          onQueueChange={props.onQueueChange}
          onSend={onSendWithScroll}
          onDirectSend={friendTargets.length > 0 ? onDirectSend : undefined}
          onCancel={props.onCancel}
          notice={dragCopy.dropNotice}
          onClearNotice={() => dragCopy.setDropNotice("")}
        />
      </div>

      {dragCopy.dragMode !== "none" && (
        <div className="drop-overlay">
          <div className="drop-overlay-card">
            <Upload size={22} />
            <span>
              {dragCopy.dragMode === "ref" || supportsDesktopFileDrop()
                ? L("松手插入引用到输入框", "Drop to insert reference into composer")
                : L("松手添加图片或文件到消息", "Drop to attach images or files")}
            </span>
          </div>
        </div>
      )}

      {lightboxImg && resolvedLightbox && (
        <ImageLightbox
          src={lightboxImg.src}
          alt={lightboxImg.alt}
          fileRef={lightboxImg.fileRef}
          items={resolvedLightbox.items}
          initialIndex={resolvedLightbox.initialIndex}
          onOpenFile={onOpenFile}
          onClose={onCloseLightbox}
        />
      )}
    </>
  );
}

interface ChatPaneSectionProps {
  props: ChatPaneProps;
  derived: ReturnType<typeof useChatPaneDerived>;
  scroll: ReturnType<typeof useChatTimelineScroll>;
  dragCopy: ReturnType<typeof useChatDragAndCopy>;
  cbs: ReturnType<typeof useChatSendCallbacks>;
  harnesses: DetectedHarness[];
  works: Work[];
  chatRightInset: number;
  attentionCount: number;
  onJumpAttention?: () => void;
  entryReadState: { hadUnread: boolean; lastReadSeq: number };
  searchId: string | null;
  onOpenLightbox: (req: LightboxOpenRequest) => void;
}

function ChatPaneTopbarSlot({
  props,
  derived,
  scroll,
  dragCopy,
  harnesses,
  chatRightInset,
  attentionCount,
  onJumpAttention,
  friendTargets,
  activeDirectTarget,
  onToggleFriendTarget,
  finderOpen,
  onToggleFinder,
}: Pick<
  ChatPaneSectionProps,
  "props" | "derived" | "scroll" | "dragCopy" | "harnesses" | "chatRightInset" | "attentionCount" | "onJumpAttention"
> & {
  friendTargets: readonly FriendDirectTarget[];
  activeDirectTarget: FriendDirectTarget | null;
  onToggleFriendTarget: (target: FriendDirectTarget) => void;
  finderOpen: boolean;
  onToggleFinder: () => void;
}) {
  const { topic, projects, agents, sceneOpen } = props;
  return (
    <>
      <ChatTopbar
        topic={topic}
        projects={projects}
        agents={agents}
        harnesses={harnesses}
        workingAgents={derived.workingAgents}
        endlessRetrying={derived.endlessRetrying}
        isCompanionTopic={derived.isCompanionTopic}
        companionSnapshot={props.companionSnapshot ?? null}
        companionMainAgent={derived.companionMainAgent}
        onSwitchCompanionMainCat={props.onSwitchCompanionMainCat}
        onOpenMemberSettings={props.onOpenMemberSettings}
        sceneOpen={sceneOpen}
        chatRightInset={chatRightInset}
        openWorkbenchTabCount={props.openWorkbenchTabCount ?? 0}
        onToggleScene={props.onToggleScene}
        finderOpen={finderOpen}
        onToggleFinder={onToggleFinder}
        onOpenFilesPanel={props.onOpenFilesPanel}
        onAttachRefProject={props.onAttachRefProject}
        onAttachRefPath={props.onAttachRefPath}
        onRemoveProject={props.onRemoveProject}
        onDeleteProject={props.onDeleteProject}
        onSetPrimaryProject={props.onSetPrimaryProject}
        onRenameTopic={props.onRenameTopic}
        onTogglePin={props.onTogglePin}
        onSetLeadAgent={props.onSetLeadAgent}
        onToggleEndless={props.onToggleEndless}
        onSaveEndlessGoal={props.onSaveEndlessGoal}
        rsiBoard={props.rsiBoard}
        onDismissStatus={props.onDismissStatus}
        attentionCount={attentionCount}
        onJumpAttention={onJumpAttention}
        topicRelations={derived.topicRelations}
        parentRelation={derived.parentRelation}
        onSpawnSubtopic={derived.isCompanionTopic ? undefined : props.onSpawnSubtopic}
        onDetachTopic={props.onDetachTopic}
        onSelectTopic={props.onSelectTopic}
        worktreeRepos={props.worktreeRepos}
        worktreesLoading={props.worktreesLoading}
        onRefreshWorktrees={props.onRefreshWorktrees}
        onBrowseWorktree={props.onBrowseWorktree}
        onQuoteFile={dragCopy.handleQuoteFile}
        onRemoveWorktrees={props.onRemoveWorktrees}
        onJumpStreaming={
          derived.lastStreamingPublicMsg
            ? () => scroll.handleJumpToMessage(derived.lastStreamingPublicMsg!.id)
            : undefined
        }
        friendTargets={friendTargets}
        activeDirectTarget={activeDirectTarget}
        onToggleFriendTarget={friendTargets.length > 0 ? onToggleFriendTarget : undefined}
        groupCtx={props.groupCtx}
        onMentionGroupCat={(text) => dragCopy.handleQuoteFile(text)}
      />
      <ChatArchivedBanner
        topicId={topic.id}
        archived={Boolean(topic.archived)}
        onUnarchiveTopic={props.onUnarchiveTopic}
        onDeleteTopicPermanently={props.onDeleteTopicPermanently}
      />
    </>
  );
}

function ChatPaneTimelineSlot({
  props,
  derived,
  scroll,
  dragCopy,
  cbs,
  harnesses,
  works,
  entryReadState,
  searchId,
  onOpenLightbox,
  friendTargets,
  onContinueDirect,
}: Omit<ChatPaneSectionProps, "chatRightInset" | "attentionCount" | "onJumpAttention"> & {
  friendTargets: readonly FriendDirectTarget[];
  onContinueDirect?: (target: FriendDirectTarget) => void;
}) {
  const { topic, messages, messagesLoaded, agents } = props;
  const timelineMentionAgents = useMemo(
    () =>
      props.groupCtx
        ? buildGroupTimelineMentionAgents(props.groupCtx.group, props.groupCtx.myDeviceId, agents)
        : agents,
    [props.groupCtx, agents],
  );
  const friendsById = useMemo(
    () => new Map((props.friendsSnapshot?.friends ?? []).map((f) => [f.deviceId, f])),
    [props.friendsSnapshot?.friends],
  );
  const timelineActions: TimelineActionsInput = {
    onToggleBody: scroll.releaseBottomPin,
    onOpenFile: cbs.handleOpenFile,
    onFillComposer: dragCopy.handleFillComposer,
    onSendFromVisual: cbs.handleSendFromVisual,
    onCopyContent: dragCopy.handleCopyContent,
    onCopyUserMessage: dragCopy.handleCopyUserMessage,
    onReuseUserMessage: dragCopy.handleReuseUserMessage,
    onJumpToMessage: scroll.handleJumpToMessage,
    onResolveApproval: props.onResolveApproval,
    onOpenWork: props.onOpenWork,
    onOpenLightbox,
    onRequestHarnessLogin: props.onRequestHarnessLogin,
    onSpawnFromMessage:
      !derived.isCompanionTopic && props.onSpawnSubtopic
        ? derived.handleSpawnFromMessage
        : undefined,
    onSelectTopic: props.onSelectTopic,
    onContinueDirect,
    onRelayViaLocalCat: derived.isFriendTopicView ? cbs.handleSendFromVisual : undefined,
    onTightenFriendPolicy: props.onTightenFriendPolicy,
    onTightenGroupWakePolicy: props.groupCtx?.onTightenWakePolicy,
    onOpenGroupSafetySettings: props.groupCtx?.onOpenSafetySettings,
  };
  return (
    <ChatTimelineView
      topic={topic}
      messagesCount={messages.length}
      messagesLoaded={messagesLoaded}
      agents={agents}
      mentionAgents={timelineMentionAgents}
      agentMap={derived.agentMap}
      agentRuntimeMetaById={derived.agentRuntimeMetaById}
      harnesses={harnesses}
      activeAgentStates={props.activeAgentStates}
      works={works}
      worksById={derived.worksById}
      messageById={derived.messageById}
      approvalsById={props.approvalsById}
      spawnedByMessage={derived.spawnedByMessage}
      isCompanionTopic={derived.isCompanionTopic}
      isFriendTopic={derived.isFriendTopicView}
      groupMembers={props.groupCtx?.group.members}
      activeGroup={props.groupCtx?.group ?? null}
      friendsById={friendsById}
      friendHostCatName={derived.friendHostCat?.displayName || derived.friendHostCat?.name}
      friendTargets={friendTargets}
      orderedMessages={scroll.orderedMessages}
      replyFoldMode={props.replyFoldMode ?? DEFAULT_REPLY_FOLD_MODE}
      searchId={searchId}
      entryReadState={entryReadState}
      timelineItems={scroll.timelineItems}
      visibleItems={scroll.visibleItems}
      visibleRange={scroll.visibleRange}
      hasMoreOnServer={props.hasMoreMessages}
      loadingOlderMessages={props.loadingOlderMessages}
      highlightedMsgId={scroll.highlightedMsgId}
      copiedMsgId={dragCopy.copiedMsgId}
      showJumpToBottom={scroll.showJumpToBottom}
      hasUnreadBelow={scroll.hasUnreadBelow}
      timelineRef={scroll.timelineRef}
      timelineInnerRef={scroll.timelineInnerRef}
      historyGateRef={scroll.historyGateRef}
      tailGateRef={scroll.tailGateRef}
      onTimelineScroll={scroll.handleTimelineScroll}
      onUserScrollIntent={scroll.handleUserScrollIntent}
      onLoadEarlier={scroll.handleLoadEarlier}
      onLoadNewer={scroll.handleLoadNewer}
      onLoadOlderMessages={props.onLoadOlderMessages}
      onJumpToBottom={scroll.handleJumpToBottom}
      onQuoteSelection={dragCopy.handleQuoteBlock}
      timelineActions={timelineActions}
      onMigrationStarted={props.onMigrationStarted}
      onOpenMemberSettings={props.onOpenMemberSettings}
    />
  );
}

function useTopicEntryReadState(topic: Topic) {
  const entryReadStateRef = useRef<{ topicId: string; hadUnread: boolean; lastReadSeq: number }>({
    topicId: topic.id,
    hadUnread: (topic.unreadCount ?? 0) > 0,
    lastReadSeq: topic.lastReadSeq ?? 0,
  });
  if (entryReadStateRef.current.topicId !== topic.id) {
    entryReadStateRef.current = {
      topicId: topic.id,
      hadUnread: (topic.unreadCount ?? 0) > 0,
      lastReadSeq: topic.lastReadSeq ?? 0,
    };
  }
  return entryReadStateRef.current;
}

export function ChatPane(props: ChatPaneProps) {
  const {
    topic, messages, messagesLoaded, agents, harnesses = EMPTY_HARNESSES, activeAgents,
    sceneOpen, works = EMPTY_WORKS, allTopics = EMPTY_TOPICS, companionSnapshot = null, friendsSnapshot = null,
  } = props;
  const [lightboxImg, setLightboxImg] = useState<LightboxOpenRequest | null>(null);
  const [finderOpen, setFinderOpen] = useState(false);
  const chatColRef = useRef<HTMLElement>(null);
  const composerRef = useRef<ComposerHandle>(null);
  const topicIdRef = useRef(topic.id);
  topicIdRef.current = topic.id;

  useEffect(() => {
    setFinderOpen(false);
  }, [topic.id]);

  useEffect(() => {
    if (props.focusComposerTick) composerRef.current?.focus();
  }, [props.focusComposerTick]);

  const chatRightInset = useSceneOverlayInset(chatColRef, sceneOpen, topic.id);
  const scroll = useChatTimelineScroll({
    topicId: topic.id, topicExternalKey: topic.externalKey, topicIdRef, messages, messagesLoaded,
    messagesAuthoritative: props.messagesAuthoritative,
    messagesSyncEpoch: props.messagesSyncEpoch,
    hasMoreOnServer: props.hasMoreMessages,
    loadingOlderMessages: props.loadingOlderMessages,
    onLoadOlderMessages: props.onLoadOlderMessages,
    onBackfillToAnchor: props.onBackfillToAnchor,
    focusMessageId: props.focusMessageId,
    focusTargetSeq: props.focusTargetSeq,
    onLoadMessagesToSeq: props.onLoadMessagesToSeq,
    onSearchHit: props.onSearchHit,
    focusMessageSeq: props.focusMessageSeq,
    onFocusMessageHandled: props.onFocusMessageHandled,
  });
  const attentionTargets = useMemo(
    () => resolveTopicAttentionTargets(topic, props.pendingApprovals ?? [], scroll.orderedMessages),
    [topic, props.pendingApprovals, scroll.orderedMessages],
  );
  const attentionCursorRef = useRef(0);
  useEffect(() => {
    attentionCursorRef.current = 0;
  }, [topic.id, attentionTargets]);
  const handleJumpAttention = useCallback(() => {
    if (attentionTargets.length === 0) return;
    const idx = attentionCursorRef.current % attentionTargets.length;
    attentionCursorRef.current = idx + 1;
    scroll.handleJumpToMessage(attentionTargets[idx], "smooth", "center");
  }, [attentionTargets, scroll.handleJumpToMessage]);
  const dragCopy = useChatDragAndCopy({ topicId: topic.id, topicIdRef, composerRef });
  const cbs = useChatSendCallbacks(props, scroll.pinBottomForSend);
  const entryReadState = useTopicEntryReadState(topic);
  const derived = useChatPaneDerived({
    topic, messages, orderedMessages: scroll.orderedMessages, agents, harnesses,
    activeAgents, works, allTopics, companionSnapshot, onSpawnSubtopic: props.onSpawnSubtopic,
  });
  const friendDirect = useChatFriendDirect({
    topic,
    isFriendTopicView: derived.isFriendTopicView,
    friendsSnapshot,
    agents,
    composerRef,
    pinBottomForSend: scroll.pinBottomForSend,
  });
  const resolvedLightbox = useMemo(
    () => (lightboxImg ? resolveLightboxGallery(lightboxImg, derived.topicImages) : null),
    [lightboxImg, derived.topicImages],
  );
  const searchId =
    props.searchTarget && props.searchTarget === props.focusMessageId
      ? scroll.redirects.get(props.searchTarget) ?? props.searchTarget
      : null;

  return (
    <section
      ref={chatColRef}
      className="chat-col"
      style={
        chatRightInset > 0
          ? ({ "--scene-overlay-inset": `${chatRightInset}px` } as CSSProperties)
          : undefined
      }
      data-file-drop-target="chat"
      {...dragCopy.dragHandlers}
    >
      <ChatPaneTopbarSlot
        props={props}
        derived={derived}
        scroll={scroll}
        dragCopy={dragCopy}
        harnesses={harnesses}
        chatRightInset={chatRightInset}
        attentionCount={attentionTargets.length}
        onJumpAttention={attentionTargets.length > 0 ? handleJumpAttention : undefined}
        friendTargets={friendDirect.friendTargets}
        activeDirectTarget={friendDirect.activeDirectTarget}
        onToggleFriendTarget={friendDirect.handleToggleFriendTarget}
        finderOpen={finderOpen}
        onToggleFinder={() => setFinderOpen((v) => !v)}
      />
      {finderOpen && (
        <ChatMessageFinder
          key={topic.id}
          topicId={topic.id}
          leadAgentId={topic.leadAgentId}
          agents={agents}
          onJump={props.onSearchHit}
          onClose={() => setFinderOpen(false)}
        />
      )}
      <ChatPaneTimelineSlot
        props={props}
        derived={derived}
        scroll={scroll}
        dragCopy={dragCopy}
        cbs={cbs}
        harnesses={harnesses}
        works={works}
        entryReadState={entryReadState}
        searchId={searchId}
        onOpenLightbox={setLightboxImg}
        friendTargets={friendDirect.friendTargets}
        onContinueDirect={
          friendDirect.friendTargets.length > 0 ? friendDirect.handleContinueDirect : undefined
        }
      />
      <ChatComposerAndOverlays
        props={props}
        composerRef={composerRef}
        timelineRef={scroll.timelineRef}
        chatRightInset={chatRightInset}
        harnesses={harnesses}
        works={works}
        friendTargets={friendDirect.friendTargets}
        dragCopy={dragCopy}
        lightboxImg={lightboxImg}
        resolvedLightbox={resolvedLightbox}
        onSendWithScroll={cbs.handleSendWithScroll}
        onDirectSend={friendDirect.handleDirectSend}
        onOpenFile={cbs.handleOpenFile}
        onCloseLightbox={() => setLightboxImg(null)}
      />
    </section>
  );
}
