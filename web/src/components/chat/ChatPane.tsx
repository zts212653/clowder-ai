import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import {
  isSocialChatTopic,
  type ActiveAgentState,
  type Agent,
  type Approval,
  type Attachment,
  type CompanionSnapshot,
  type DeliveryMode,
  type DetectedHarness,
  type FriendsSnapshot,
  type Message,
  type MessageQuote,
  type Project,
  type ProjectWorktrees,
  type Topic,
  type TopicQueueSnapshot,
  type Work,
} from "../../lib/api";
import { setTopicDraftQuote } from "../../lib/draftStore";
import { registerFindTarget } from "../../lib/findShortcut";
import { buildGroupTimelineMentionAgents } from "../../lib/groupMentions";
import { useI18n } from "../../lib/i18n";
import { resolveTopicAttentionTargets } from "../../lib/inbox";
import { DEFAULT_REPLY_FOLD_MODE, type ReplyFoldMode } from "../../lib/messageFold";
import { buildQuoteFromMessage } from "../../lib/messageQuote";
import { resolveLightboxGallery, type LightboxOpenRequest } from "../../lib/topicImages";
import { useUserProfile } from "../../lib/uiStyle";
import type { HarnessLoginRequest } from "../../ui/HarnessLoginModal";
import type { OpenWork } from "../../ui/MessageWorkCard";
import type { BrowsingWorktree, RemoveWorktrees, SyncWorktrees } from "../../ui/WorktreePopover";
import type { ApprovalResolver, TimelineActionsInput } from "../ChatTimelineContext";
import type { ComposerHandle } from "../Composer";
import { ChatArchivedBanner } from "./ChatArchivedBanner";
import { ChatComposerStage } from "./ChatComposerStage";
import { ChatMessageFinder } from "./ChatMessageFinder";
import { ChatTimelineView } from "./ChatTimelineView";
import { ChatTopbar, type ChatGroupContext, type ChatTopbarTopicActions } from "./ChatTopbar";
import { useChatDragAndCopy } from "./useChatDragAndCopy";
import {
  useChatPaneDerived,
  useChatSendCallbacks,
  useSceneOverlayInset,
  useTopicEntryReadState,
} from "./useChatPaneHelpers";
import { useChatTimelineScroll, type SeqLoader } from "./useChatTimelineScroll";
import "./ChatPane.css";
import "../CompanionPanel.css";

interface ChatPaneProps extends Partial<ChatTopbarTopicActions> {
  /** An empty id removes the Lead. */
  onSetLeadAgent?: (agentId: string) => Promise<void>;
  readingWidth?: number;
  onReadingWidth?: (width: number) => void;
  replyFoldMode?: ReplyFoldMode;
  hideTopbar?: boolean;
  topSlot?: ReactNode;
  onBringBackToChat?: (message: Message) => void;
  topic: Topic;
  projects: Project[];
  messages: Message[];
  messagesLoaded: boolean;
  messagesLoadError?: boolean;
  onRetryLoadMessages?: () => void;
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
  onSetAgentEfforts?: (agentEfforts: Record<string, string>) => Promise<void>;
  onSend: (
    content: string,
    attachmentIds: string[],
    delivery?: DeliveryMode,
    quote?: MessageQuote,
    attachments?: Attachment[],
  ) => Promise<void>;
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
  worktreeRepos?: ProjectWorktrees[];
  onSyncWorktrees?: SyncWorktrees;
  onBrowseWorktree?: (wt: BrowsingWorktree) => void;
  onRemoveWorktrees?: RemoveWorktrees;
  onRequestHarnessLogin?: (req: HarnessLoginRequest) => void;
  allTopics?: Topic[];
  onSpawnSubtopic?: (opts?: { parentTopic?: Topic; title?: string; sourceMessageId?: string }) => Promise<void>;
  onDetachTopic?: () => Promise<void>;
  companionSnapshot?: CompanionSnapshot | null;
  friendsSnapshot?: FriendsSnapshot | null;
  openingFriendDeviceId?: string | null;
  onOpenFriendChat?: (deviceId: string, sourceTopicId?: string) => void | Promise<unknown>;
  onTightenFriendPolicy?: (deviceId: string) => Promise<void>;
  groupCtx?: ChatGroupContext | null;
  onSwitchCompanionMainCat?: (agentId: string) => Promise<void>;
  onOpenMemberSettings?: (tab?: "members" | "cli") => void;
}

const EMPTY_HARNESSES: DetectedHarness[] = [];
const EMPTY_WORKS: Work[] = [];
const EMPTY_TOPICS: Topic[] = [];

interface ChatPaneSectionProps {
  props: ChatPaneProps;
  derived: ReturnType<typeof useChatPaneDerived>;
  scroll: ReturnType<typeof useChatTimelineScroll>;
  dragCopy: ReturnType<typeof useChatDragAndCopy>;
  cbs: ReturnType<typeof useChatSendCallbacks>;
  works: Work[];
  chatRightInset: number;
  attentionCount: number;
  onJumpAttention?: () => void;
  entryReadState: { hadUnread: boolean; lastReadSeq: number };
  searchId: string | null;
  onOpenLightbox: (req: LightboxOpenRequest) => void;
}

const NOOP = () => {};
const NOOP_ASYNC = async () => {};
const EMPTY_REMOVE_WORKTREES = async () => ({ removed: [], failed: [], repos: [] });

function ChatPaneTopbarSlot({
  props,
  derived,
  scroll,
  dragCopy,
  chatRightInset,
  attentionCount,
  onJumpAttention,
  finderOpen,
  onToggleFinder,
}: Pick<
  ChatPaneSectionProps,
  "props" | "derived" | "scroll" | "dragCopy" | "chatRightInset" | "attentionCount" | "onJumpAttention"
> & {
  finderOpen: boolean;
  onToggleFinder: () => void;
}) {
  const { topic, projects, agents, sceneOpen } = props;
  if (props.hideTopbar) return null;
  return (
    <>
      <ChatTopbar
        topic={topic}
        projects={projects}
        agents={agents}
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
        onOpenFilesPanel={props.onOpenFilesPanel ?? NOOP}
        onAttachRefProject={props.onAttachRefProject ?? NOOP_ASYNC}
        onAttachRefPath={props.onAttachRefPath ?? NOOP_ASYNC}
        onRemoveProject={props.onRemoveProject ?? NOOP_ASYNC}
        onDeleteProject={props.onDeleteProject}
        onSetPrimaryProject={props.onSetPrimaryProject ?? NOOP_ASYNC}
        onRenameTopic={props.onRenameTopic ?? NOOP}
        onTogglePin={props.onTogglePin}
        onToggleMute={props.onToggleMute}
        hasActiveSchedule={props.hasActiveSchedule}
        onOpenSchedules={props.onOpenSchedules}
        onToggleEndless={props.onToggleEndless}
        onSaveEndlessGoal={props.onSaveEndlessGoal}
        onUpdateFreshLoop={props.onUpdateFreshLoop}
        rsiBoard={props.rsiBoard}
        onDismissStatus={props.onDismissStatus}
        attentionCount={attentionCount}
        onJumpAttention={onJumpAttention}
        topicRelations={derived.topicRelations}
        parentRelation={derived.parentRelation}
        onSpawnSubtopic={derived.isCompanionTopic ? undefined : props.onSpawnSubtopic}
        onDetachTopic={props.onDetachTopic}
        onSelectTopic={props.onSelectTopic}
        worktreeRepos={props.worktreeRepos ?? []}
        onSyncWorktrees={props.onSyncWorktrees}
        onBrowseWorktree={props.onBrowseWorktree ?? NOOP}
        onQuoteFile={dragCopy.handleQuoteFile}
        onRemoveWorktrees={props.onRemoveWorktrees ?? EMPTY_REMOVE_WORKTREES}
        onJumpStreaming={
          derived.lastStreamingPublicMsg
            ? () => scroll.handleJumpToMessage(derived.lastStreamingPublicMsg!.id)
            : undefined
        }
        friends={props.friendsSnapshot ? props.friendsSnapshot.friends : null}
        openingFriendDeviceId={props.openingFriendDeviceId}
        onOpenFriendChat={props.onOpenFriendChat}
        groupCtx={props.groupCtx}
        onMentionGroupCat={dragCopy.handleQuoteFile}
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
  works,
  entryReadState,
  searchId,
  composerRef,
  onOpenLightbox,
}: Omit<ChatPaneSectionProps, "chatRightInset" | "attentionCount" | "onJumpAttention"> & {
  composerRef: React.RefObject<ComposerHandle | null>;
}) {
  const { topic, messages, messagesLoaded, agents } = props;
  const { resolvedLocale } = useI18n();
  const { userProfile } = useUserProfile();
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
  const handleQuoteMessage = useCallback(
    (msg: Message, selectedText?: string) => {
      const quote = buildQuoteFromMessage(msg, {
        agentMap: derived.agentMap,
        groupMembers: props.groupCtx?.group.members,
        myDeviceId: props.groupCtx?.myDeviceId,
        selfName: userProfile.name,
        topicExternalKey: topic.externalKey,
        locale: resolvedLocale,
        selectedText,
      });
      setTopicDraftQuote(topic.id, quote);
      window.requestAnimationFrame(() => composerRef.current?.focus());
    },
    [
      derived.agentMap,
      props.groupCtx?.group.members,
      props.groupCtx?.myDeviceId,
      userProfile.name,
      topic.externalKey,
      topic.id,
      resolvedLocale,
      composerRef,
    ],
  );
  const handleMentionGroupMember = useCallback(
    (handle: string) => {
      const clean = handle.trim().replace(/^@+/, "");
      if (!clean) return;
      dragCopy.handleQuoteFile(`@${clean} `);
    },
    [dragCopy],
  );
  const timelineActions: TimelineActionsInput = {
    onToggleBody: scroll.releaseBottomPin,
    onOpenFile: cbs.handleOpenFile,
    onFillComposer: dragCopy.handleFillComposer,
    onSendFromVisual: cbs.handleSendFromVisual,
    onCopyContent: dragCopy.handleCopyContent,
    onCopyUserMessage: dragCopy.handleCopyUserMessage,
    onReuseUserMessage: dragCopy.handleReuseUserMessage,
    onQuoteMessage: handleQuoteMessage,
    onMentionGroupMember: handleMentionGroupMember,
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
    onBringBackToChat: props.onBringBackToChat,
    onTightenFriendPolicy: props.onTightenFriendPolicy,
    onTightenGroupWakePolicy: props.groupCtx?.onTightenWakePolicy,
    onOpenGroupSafetySettings: props.groupCtx?.onOpenSafetySettings,
  };
  return (
    <ChatTimelineView
      topic={topic}
      messagesCount={messages.length}
      messagesLoaded={messagesLoaded}
      messagesLoadError={props.messagesLoadError}
      onRetryLoadMessages={props.onRetryLoadMessages}
      agents={agents}
      mentionAgents={timelineMentionAgents}
      agentMap={derived.agentMap}
      agentRuntimeMetaById={derived.agentRuntimeMetaById}
      activeAgentStates={props.activeAgentStates}
      works={works}
      worksById={derived.worksById}
      messageById={derived.messageById}
      approvalsById={props.approvalsById}
      spawnedByMessage={derived.spawnedByMessage}
      isFriendTopic={derived.isFriendTopicView}
      groupMembers={props.groupCtx?.group.members}
      activeGroup={props.groupCtx?.group ?? null}
      myDeviceId={props.groupCtx?.myDeviceId}
      friendsById={friendsById}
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
      disableTurnHotkeys={Boolean(props.hideTopbar)}
      timelineActions={timelineActions}
    />
  );
}

export function ChatPane(props: ChatPaneProps) {
  const {
    topic, messages, messagesLoaded, agents, harnesses = EMPTY_HARNESSES, activeAgents,
    sceneOpen, works = EMPTY_WORKS, allTopics = EMPTY_TOPICS, companionSnapshot = null,
    onUpdateFreshLoop,
  } = props;
  const [lightboxImg, setLightboxImg] = useState<LightboxOpenRequest | null>(null);
  const [finderOpen, setFinderOpen] = useState(false);
  const [finderFocusTick, setFinderFocusTick] = useState(0);
  const rawPaneId = useId();
  const dropTargetId = `chat-pane-${rawPaneId.replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const chatColRef = useRef<HTMLElement>(null);
  const composerRef = useRef<ComposerHandle>(null);
  const topicIdRef = useRef(topic.id);
  topicIdRef.current = topic.id;

  useEffect(() => {
    setFinderOpen(false);
  }, [topic.id]);

  useEffect(() => {
    if (props.hideTopbar) return;
    return registerFindTarget({
      id: "chat:topic-finder",
      kind: "chat",
      getContainer: () => chatColRef.current,
      onActivate: () => {
        setFinderOpen(true);
        setFinderFocusTick((t) => t + 1);
      },
    });
  }, [props.hideTopbar]);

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
  const uploadFilesOnly = Boolean(props.groupCtx) || isSocialChatTopic(topic);
  const dragCopy = useChatDragAndCopy({
    topicId: topic.id,
    topicIdRef,
    composerRef,
    uploadFilesOnly,
    dropTargetId,
  });
  const cbs = useChatSendCallbacks(props, scroll.pinBottomForSend);
  const entryReadState = useTopicEntryReadState(topic);
  const derived = useChatPaneDerived({
    topic, messages, orderedMessages: scroll.orderedMessages, agents, harnesses,
    activeAgents, works, allTopics, companionSnapshot, onSpawnSubtopic: props.onSpawnSubtopic,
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
      id={dropTargetId}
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
        chatRightInset={chatRightInset}
        attentionCount={attentionTargets.length}
        onJumpAttention={attentionTargets.length > 0 ? handleJumpAttention : undefined}
        finderOpen={finderOpen}
        onToggleFinder={() => setFinderOpen((v) => !v)}
      />
      {props.topSlot}
      {!props.hideTopbar && finderOpen && (
        <ChatMessageFinder
          key={topic.id}
          topicId={topic.id}
          leadAgentId={topic.leadAgentId}
          agents={agents}
          focusTick={finderFocusTick}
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
        works={works}
        entryReadState={entryReadState}
        searchId={searchId}
        composerRef={composerRef}
        onOpenLightbox={setLightboxImg}
      />
      <ChatComposerStage
        topic={topic}
        messages={messages}
        agents={agents}
        activeAgents={activeAgents}
        harnesses={harnesses}
        works={works}
        groupCtx={props.groupCtx}
        lead={
          props.onSetLeadAgent && props.onToggleEndless && !props.groupCtx && !derived.isCompanionTopic
            ? {
                leadAgent: derived.agentMap.get(topic.leadAgentId) ?? null,
                rsi: Boolean(topic.endlessMode),
                rsiRetrying: derived.endlessRetrying,
                onSetLead: props.onSetLeadAgent,
                onToggleRsi: props.onToggleEndless,
                fresh: onUpdateFreshLoop && {
                  on: Boolean(topic.freshLoopMode),
                  prompt: topic.freshLoopPrompt ?? "",
                  onStart: (freshLoopPrompt, leadAgentId) =>
                    onUpdateFreshLoop({ freshLoopMode: true, freshLoopPrompt, ...(leadAgentId ? { leadAgentId } : {}) }),
                  onStop: () => onUpdateFreshLoop({ freshLoopMode: false }),
                },
              }
            : undefined
        }
        uploadFilesOnly={uploadFilesOnly}
        hideTopbar={props.hideTopbar}
        readingWidth={props.readingWidth}
        onReadingWidth={props.onReadingWidth}
        onSetAgentEfforts={props.onSetAgentEfforts}
        queue={props.queue}
        onQueueChange={props.onQueueChange}
        onCancel={props.onCancel}
        composerRef={composerRef}
        timelineRef={scroll.timelineRef}
        chatRightInset={chatRightInset}
        dragCopy={dragCopy}
        lightboxImg={lightboxImg}
        resolvedLightbox={resolvedLightbox}
        onSendWithScroll={cbs.handleSendWithScroll}
        onOpenFile={cbs.handleOpenFile}
        onCloseLightbox={() => setLightboxImg(null)}
      />
    </section>
  );
}
