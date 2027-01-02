import {
  ArrowLeft,
  ArrowUpRight,
  GitBranch,
  Lock,
  Plus,
  Users,
  X,
} from "lucide-react";
import { useCallback, useMemo } from "react";
import {
  STATUS_META,
  api,
  isFriendThreadTopic,
  isSocialChatTopic,
  type Agent,
  type Approval,
  type DetectedHarness,
  type Message,
  type Project,
  type Topic,
  type Work,
} from "../../lib/api";
import { insertDraftInlineTokens } from "../../lib/draftStore";
import { useI18n } from "../../lib/i18n";
import { DEFAULT_REPLY_FOLD_MODE, type ReplyFoldMode } from "../../lib/messageFold";
import { formatWeChatTime } from "../../lib/mobileFriends";
import {
  SOCIAL_THREAD_WIDTH_SPEC,
  formatSourceMessageSnippet,
  type SocialThreadViewMode,
} from "../../lib/socialThreadPane";
import { getTopicActivityTimestamp } from "../../lib/topicFilter";
import { getTopicDisplayTitle } from "../../lib/topicTitle";
import { useUserProfile } from "../../lib/uiStyle";
import type { PreviewTab } from "../../lib/workbenchTabs";
import { useQuickTopicStream } from "../../hooks/useQuickTopicStream";
import { AVATAR_SIZE, AgentAvatar } from "../../ui/AgentAvatar";
import { FileActionProvider } from "../../ui/FileContextMenu";
import type { HarnessLoginRequest } from "../../ui/HarnessLoginModal";
import type { OpenWork } from "../../ui/MessageWorkCard";
import { PaneResizer } from "../../ui/PaneResizer";
import { SaveWorkProvider } from "../../ui/SaveWork";
import { TopicLinkProvider, useTopicLinkContext } from "../../ui/TopicLinkContext";
import { WorkingIndicator } from "../../ui/WorkingIndicator";
import { ChatPane } from "../chat/ChatPane";
import type { ApprovalResolver } from "../ChatTimelineContext";
import { OpenVisualContext } from "../markdown/openVisualContext";
import "./SocialThreadPane.css";

const NOOP = () => {};
const NOOP_ASYNC = async () => {};

export interface SocialThreadPaneProps {
  socialTopic: Topic;
  socialChatTitle: string;
  socialMessages: readonly Message[];
  viewMode: SocialThreadViewMode;
  derivedTopics: readonly Topic[];
  activeThreadTopic: Topic | null;
  allTopics: Topic[];
  hostOS?: string;
  windowFocused: boolean;
  manuallyUnreadTopicId?: string | null;
  width: number;
  maxWidth: number;
  overlay?: boolean;
  spawning: boolean;
  focusComposerTick: number;
  agents: Agent[];
  harnesses: DetectedHarness[];
  works: Work[];
  approvalsById: Map<string, Approval>;
  replyFoldMode?: ReplyFoldMode;
  onShowList: () => void;
  onSelectThreadTopic: (topicId: string) => void;
  onCreateThread: () => void;
  onOpenInWorkspace: (topicId: string) => void;
  onClose: () => void;
  onJumpToSocialMessage: (messageId: string) => void;
  onBringBackToChat: (msg: Message, topicTitle: string) => void;
  onFocusThreadComposer: () => void;
  onMarkReadIfVisible: (topicId: string, upToSeq?: number) => Promise<boolean> | boolean | void;
  onTopicUpdated: (updated: Topic) => void;
  onTopicDeleted: (topicId: string) => void;
  onResolveApproval: ApprovalResolver;
  onOpenWorkLibrary: (workId?: string | null, version?: number | null) => void;
  onOpenFileInWorkspace: (topicId: string, fileRef: string, projects: Project[]) => void;
  onRevealFileInWorkspace: (topicId: string, absPath: string) => void;
  onOpenVisualInWorkspace: (topicId: string, tab: Extract<PreviewTab, { kind: "visual" }>) => void;
  onOpenWorkInWorkspace: (topicId: string, ...args: Parameters<OpenWork>) => void;
  onRequestHarnessLogin?: (req: HarnessLoginRequest) => void;
  onResizeWidth: (width: number, commit: boolean) => void;
  onResetWidth: () => void;
}

function resolveThreadAgent(topic: Topic, agentMap: Map<string, Agent>, agents: Agent[]): Agent | null {
  const candidateIds = [
    ...(topic.activeAgentIds ?? []),
    ...(topic.participantAgentIds ?? []),
    topic.leadAgentId ?? "",
    ...(topic.preferredAgentIds ?? []),
  ];
  for (const id of candidateIds) {
    const clean = id.trim();
    if (!clean) continue;
    const found = agentMap.get(clean);
    if (found) return found;
  }
  return agents[0] ?? null;
}

function SocialThreadAnchorBar({
  topic,
  socialTopicId,
  socialMessagesById,
  onJumpToSocialMessage,
}: {
  topic: Topic;
  socialTopicId: string;
  socialMessagesById: ReadonlyMap<string, Message>;
  onJumpToSocialMessage: (messageId: string) => void;
}) {
  const { L } = useI18n();
  if (!topic.sourceMessageId || (topic.sourceTopicId ?? "").trim() !== socialTopicId) {
    return null;
  }
  const sourceMsg = socialMessagesById.get(topic.sourceMessageId);
  const sourceSnippet = formatSourceMessageSnippet(sourceMsg, 44);
  const sourceSender = sourceMsg?.senderName?.trim() || "";

  return (
    <button
      type="button"
      className="social-thread-anchor"
      title={L("点击定位到左侧来源消息", "Jump to source message in chat")}
      onClick={() => onJumpToSocialMessage(topic.sourceMessageId!)}
    >
      <GitBranch size={12} strokeWidth={1.9} />
      <span className="social-thread-anchor-text">
        {sourceSnippet
          ? sourceSender
            ? L(`源自 ${sourceSender}：${sourceSnippet}`, `From ${sourceSender}: ${sourceSnippet}`)
            : L(`源自：${sourceSnippet}`, `From: ${sourceSnippet}`)
          : L("源自左侧对话中的一条消息", "Spawned from a message in this chat")}
      </span>
      <span className="social-thread-anchor-jump">{L("定位", "Locate")}</span>
    </button>
  );
}

function SocialThreadListView({
  socialChatTitle,
  derivedTopics,
  socialMessagesById,
  agentMap,
  agents,
  spawning,
  onSelectThreadTopic,
  onOpenInWorkspace,
  onCreateThread,
}: {
  socialChatTitle: string;
  derivedTopics: readonly Topic[];
  socialMessagesById: ReadonlyMap<string, Message>;
  agentMap: Map<string, Agent>;
  agents: Agent[];
  spawning: boolean;
  onSelectThreadTopic: (topicId: string) => void;
  onOpenInWorkspace: (topicId: string) => void;
  onCreateThread: () => void;
}) {
  const { L, resolvedLocale } = useI18n();
  return (
    <div className="social-thread-list-wrap">
      {derivedTopics.length === 0 ? (
        <div className="social-thread-empty">
          <span className="social-thread-empty-ico" aria-hidden="true">
            <GitBranch size={18} strokeWidth={1.8} />
          </span>
          <h4 className="social-thread-empty-title">
            {L(`「${socialChatTitle}」还没有私有话题`, `No private topics for "${socialChatTitle}" yet`)}
          </h4>
          <p className="social-thread-empty-desc">
            {L(
              "悬停左侧任意消息点分叉图标，或直接点下方新建一个仅本机自己可见的工作话题；猫干完可一键带回左侧草稿。",
              "Hover any message on the left to branch a private side topic, or create one below. Only visible on your machine.",
            )}
          </p>
        </div>
      ) : (
        <div className="social-thread-list thin-scroll">
          {derivedTopics.map((tp) => {
            const ag = resolveThreadAgent(tp, agentMap, agents);
            const meta = STATUS_META[tp.status] ?? STATUS_META.idle;
            const timeText = formatWeChatTime(getTopicActivityTimestamp(tp), resolvedLocale);
            const srcMsg = tp.sourceMessageId ? socialMessagesById.get(tp.sourceMessageId) : undefined;
            const srcSnippet = formatSourceMessageSnippet(srcMsg, 36);
            const isFriendThread = isFriendThreadTopic(tp);
            const titleText = getTopicDisplayTitle(tp.title, L);
            const note = tp.needsReplyNote || tp.statusNote || (srcSnippet ? `↳ ${srcSnippet}` : "");
            return (
              <div key={tp.id} className="social-thread-card-wrap">
                <button
                  type="button"
                  className="social-thread-card"
                  onClick={() => onSelectThreadTopic(tp.id)}
                >
                  <div className="social-thread-card-top">
                    {ag && <AgentAvatar agent={ag} size={AVATAR_SIZE.compact} showHarnessCorner={false} />}
                    <span className="social-thread-card-title">{titleText}</span>
                    {isFriendThread && (
                      <span className="social-thread-origin-tag">{L("好友来信", "Friend")}</span>
                    )}
                    {tp.status === "working" ? (
                      <WorkingIndicator size={11} />
                    ) : (
                      <span className="dot" style={{ background: meta.color }} />
                    )}
                    {timeText && <span className="social-thread-card-time">{timeText}</span>}
                  </div>
                  {note && (
                    <div className="social-thread-card-sub">
                      <span className="social-thread-card-note">{note}</span>
                    </div>
                  )}
                </button>
                <button
                  type="button"
                  className="icon-btn social-thread-card-open"
                  title={L(`在工作区全屏展开「${titleText}」`, `Open "${titleText}" in Workspace`)}
                  aria-label={L(`在工作区全屏展开「${titleText}」`, `Open "${titleText}" in Workspace`)}
                  onClick={() => onOpenInWorkspace(tp.id)}
                >
                  <ArrowUpRight size={13.5} strokeWidth={1.85} />
                </button>
              </div>
            );
          })}
        </div>
      )}
      <div className="social-thread-list-foot">
        <button
          type="button"
          className="social-thread-new-btn"
          disabled={spawning}
          onClick={onCreateThread}
        >
          <Plus size={14} strokeWidth={2} />
          <span>
            {spawning
              ? L("正在新建…", "Creating…")
              : L(`为「${socialChatTitle}」新建私有话题`, `New private topic for "${socialChatTitle}"`)}
          </span>
        </button>
      </div>
    </div>
  );
}

function SocialThreadDetailView(props: {
  topic: Topic;
  socialTopicId: string;
  socialMessagesById: ReadonlyMap<string, Message>;
  allTopics: Topic[];
  hostOS?: string;
  windowFocused: boolean;
  manuallyUnreadTopicId?: string | null;
  agents: Agent[];
  harnesses: DetectedHarness[];
  works: Work[];
  approvalsById: Map<string, Approval>;
  replyFoldMode: ReplyFoldMode;
  focusComposerTick: number;
  onJumpToSocialMessage: (messageId: string) => void;
  onBringBackToChat: (msg: Message, topicTitle: string) => void;
  onFocusThreadComposer: () => void;
  onMarkReadIfVisible: (topicId: string, upToSeq?: number) => Promise<boolean> | boolean | void;
  onTopicUpdated: (updated: Topic) => void;
  onTopicDeleted: (topicId: string) => void;
  onResolveApproval: ApprovalResolver;
  onOpenWorkLibrary: (workId?: string | null, version?: number | null) => void;
  onOpenFileInWorkspace: (topicId: string, fileRef: string, projects: Project[]) => void;
  onRevealFileInWorkspace: (topicId: string, absPath: string) => void;
  onOpenVisualInWorkspace: (topicId: string, tab: Extract<PreviewTab, { kind: "visual" }>) => void;
  onOpenWorkInWorkspace: (topicId: string, ...args: Parameters<OpenWork>) => void;
  onSelectThreadTopic: (topicId: string) => void;
  onOpenInWorkspace: (topicId: string) => void;
  onRequestHarnessLogin?: (req: HarnessLoginRequest) => void;
}) {
  const {
    topic, socialTopicId, socialMessagesById, allTopics, hostOS, windowFocused, manuallyUnreadTopicId,
    agents, harnesses, works, approvalsById, replyFoldMode, focusComposerTick,
    onJumpToSocialMessage, onBringBackToChat, onFocusThreadComposer, onMarkReadIfVisible,
    onTopicUpdated, onTopicDeleted, onResolveApproval, onOpenWorkLibrary,
    onOpenFileInWorkspace, onRevealFileInWorkspace, onOpenVisualInWorkspace, onOpenWorkInWorkspace,
    onSelectThreadTopic, onOpenInWorkspace, onRequestHarnessLogin,
  } = props;
  const { L } = useI18n();
  const { userProfile } = useUserProfile();
  const outerTopicLinks = useTopicLinkContext();

  const stream = useQuickTopicStream({
    topic,
    topics: allTopics,
    windowFocused,
    manuallyUnreadTopicId,
    senderName: userProfile.name,
    markReadIfVisible: onMarkReadIfVisible,
    onTopicUpdated,
    onTopicDeleted,
  });

  const mergedApprovalsById = useMemo(() => {
    if (stream.approvals.length === 0) return approvalsById;
    const map = new Map(approvalsById);
    for (const a of stream.approvals) map.set(a.id, a);
    return map;
  }, [approvalsById, stream.approvals]);

  const displayTitle = getTopicDisplayTitle(topic.title, L);
  const handleBringBack = useCallback(
    (msg: Message) => onBringBackToChat(msg, displayTitle),
    [onBringBackToChat, displayTitle],
  );
  const handleQuoteFile = useCallback(
    (refText: string) => {
      const handledLive = insertDraftInlineTokens(topic.id, [refText]);
      if (!handledLive) onFocusThreadComposer();
    },
    [topic.id, onFocusThreadComposer],
  );
  const handleOpenFileTab = useCallback(
    (fileRef: string) => onOpenFileInWorkspace(topic.id, fileRef, topic.projects),
    [onOpenFileInWorkspace, topic.id, topic.projects],
  );
  const handleRevealInFileTree = useCallback(
    (absPath: string) => onRevealFileInWorkspace(topic.id, absPath),
    [onRevealFileInWorkspace, topic.id],
  );
  const handleOpenVisualTab = useCallback(
    (tab: Extract<PreviewTab, { kind: "visual" }>) => onOpenVisualInWorkspace(topic.id, tab),
    [onOpenVisualInWorkspace, topic.id],
  );
  const handleOpenWork = useCallback<OpenWork>(
    (workId, version, ref, approvalId) => onOpenWorkInWorkspace(topic.id, workId, version, ref, approvalId),
    [onOpenWorkInWorkspace, topic.id],
  );

  const nestedTopicLinkValue = useMemo(
    () => ({
      ...outerTopicLinks,
      onSelectTopic: (targetId: string) => {
        if (targetId && targetId !== socialTopicId) onSelectThreadTopic(targetId);
      },
    }),
    [outerTopicLinks, socialTopicId, onSelectThreadTopic],
  );

  return (
    <SaveWorkProvider topicId={topic.id} open={onOpenWorkLibrary}>
      <FileActionProvider
        topicId={topic.id}
        projects={topic.projects}
        hostOS={hostOS}
        onOpenFileTab={handleOpenFileTab}
        onQuoteFile={handleQuoteFile}
        onRevealInFileTree={handleRevealInFileTree}
      >
        <OpenVisualContext.Provider value={handleOpenVisualTab}>
          <TopicLinkProvider value={nestedTopicLinkValue}>
            <div className="social-thread-detail">
              <ChatPane
                hideTopbar
                topSlot={
                  <SocialThreadAnchorBar
                    topic={topic}
                    socialTopicId={socialTopicId}
                    socialMessagesById={socialMessagesById}
                    onJumpToSocialMessage={onJumpToSocialMessage}
                  />
                }
                replyFoldMode={replyFoldMode}
                focusComposerTick={focusComposerTick}
                topic={topic}
                projects={topic.projects}
                messages={stream.messages}
                messagesLoaded={stream.messagesLoaded}
                messagesLoadError={stream.messagesLoadError}
                onRetryLoadMessages={stream.retryLoadMessages}
                messagesAuthoritative={stream.messagesAuthoritative}
                messagesSyncEpoch={stream.messagesSyncEpoch}
                hasMoreMessages={stream.hasMoreMessages}
                loadingOlderMessages={stream.loadingOlderMessages}
                onLoadOlderMessages={stream.loadOlderMessages}
                agents={agents}
                harnesses={harnesses}
                activeAgents={stream.activeAgents}
                activeAgentStates={stream.activeAgentStates}
                queue={stream.queue}
                onQueueChange={stream.setQueue}
                sceneOpen={false}
                onOpenFileTab={handleOpenFileTab}
                onToggleScene={NOOP}
                onSetAgentEfforts={async (agentEfforts) => {
                  onTopicUpdated(await api.updateTopic(topic.id, { agentEfforts }));
                }}
                onSend={stream.sendMessage}
                approvalsById={mergedApprovalsById}
                onResolveApproval={onResolveApproval}
                onCancel={stream.cancelTopic}
                onDismissStatus={NOOP_ASYNC}
                onSearchHit={NOOP}
                onSelectTopic={(targetId) => {
                  if (targetId !== socialTopicId) onOpenInWorkspace(targetId);
                }}
                onBringBackToChat={handleBringBack}
                works={works}
                onOpenWork={handleOpenWork}
                onRequestHarnessLogin={onRequestHarnessLogin}
              />
            </div>
          </TopicLinkProvider>
        </OpenVisualContext.Provider>
      </FileActionProvider>
    </SaveWorkProvider>
  );
}

export function SocialThreadPane(props: SocialThreadPaneProps) {
  const {
    socialTopic, socialChatTitle, socialMessages, viewMode, derivedTopics, activeThreadTopic,
    allTopics, hostOS, windowFocused, manuallyUnreadTopicId, width, maxWidth, overlay = false, spawning,
    focusComposerTick, agents, harnesses, works, approvalsById,
    replyFoldMode = DEFAULT_REPLY_FOLD_MODE, onShowList, onSelectThreadTopic, onCreateThread,
    onOpenInWorkspace, onClose, onJumpToSocialMessage, onBringBackToChat, onFocusThreadComposer,
    onMarkReadIfVisible, onTopicUpdated, onTopicDeleted, onResolveApproval, onOpenWorkLibrary,
    onOpenFileInWorkspace, onRevealFileInWorkspace, onOpenVisualInWorkspace, onOpenWorkInWorkspace,
    onRequestHarnessLogin, onResizeWidth, onResetWidth,
  } = props;
  const { L } = useI18n();

  const agentMap = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);
  const socialMessagesById = useMemo(
    () => new Map(socialMessages.map((m) => [m.id, m])),
    [socialMessages],
  );
  const showingDetail =
    viewMode === "detail" && activeThreadTopic !== null && !isSocialChatTopic(activeThreadTopic);

  return (
    <aside
      className="social-thread-pane"
      data-overlay={overlay ? "true" : undefined}
      style={overlay ? undefined : { width }}
      aria-label={L("本聊私有工作话题", "Private side topics")}
    >
      {!overlay && (
        <PaneResizer
          side="right"
          variant="edge"
          width={width}
          defaultWidth={SOCIAL_THREAD_WIDTH_SPEC.defaultWidth}
          minWidth={SOCIAL_THREAD_WIDTH_SPEC.minWidth}
          maxWidth={maxWidth}
          label={L("调整右侧私有话题栏宽度", "Resize private side topic panel")}
          onChange={(next) => onResizeWidth(next, false)}
          onCommit={(finalWidth) => onResizeWidth(finalWidth, true)}
          onReset={onResetWidth}
        />
      )}
      <header className="social-thread-head">
          <div className="social-thread-head-left">
            {showingDetail && activeThreadTopic ? (
              <>
                <button
                  type="button"
                  className="social-thread-back-btn"
                  title={L("返回本聊私有话题列表", "Back to private topics for this chat")}
                  onClick={onShowList}
                >
                  <ArrowLeft size={14} strokeWidth={1.9} />
                  <span>
                    {derivedTopics.length > 0
                      ? L(`本聊 (${derivedTopics.length})`, `Chat (${derivedTopics.length})`)
                      : L("列表", "List")}
                  </span>
                </button>
                <span
                  className="social-thread-title"
                  title={getTopicDisplayTitle(activeThreadTopic.title, L)}
                >
                  {getTopicDisplayTitle(activeThreadTopic.title, L)}
                </span>
              </>
            ) : (
              <span className="social-thread-title">
                {L(`本聊私有话题 (${derivedTopics.length})`, `Private topics (${derivedTopics.length})`)}
              </span>
            )}
            {showingDetail && activeThreadTopic && isFriendThreadTopic(activeThreadTopic) ? (
              <span
                className="social-thread-private-badge"
                title={L(
                  "好友猫跨机来信话题；本机讨论不自动发给对方，外发遵循好友回复策略",
                  "Cat-to-cat friend thread; local discussion stays private and outbound replies follow your friend policy",
                )}
              >
                <Users size={11} strokeWidth={2} />
                <span className="social-thread-private-label">{L("好友来信", "Friend thread")}</span>
              </span>
            ) : (!showingDetail && derivedTopics.some(isFriendThreadTopic)) ? null : (
              <span
                className="social-thread-private-badge"
                title={L("纯本机私有话题，不会发送给好友或群聊", "Local private topic — never shared with friends or group")}
              >
                <Lock size={11} strokeWidth={2} />
                <span className="social-thread-private-label">{L("仅自己可见", "Private")}</span>
              </span>
            )}
          </div>
          <div className="social-thread-head-actions">
            {showingDetail && activeThreadTopic && (
              <button
                type="button"
                className="icon-btn"
                title={L(
                  `在工作区全屏展开「${getTopicDisplayTitle(activeThreadTopic.title, L)}」`,
                  `Open "${getTopicDisplayTitle(activeThreadTopic.title, L)}" in Workspace`,
                )}
                aria-label={L("在工作区全屏展开", "Open in Workspace")}
                onClick={() => onOpenInWorkspace(activeThreadTopic.id)}
              >
                <ArrowUpRight size={14.5} strokeWidth={1.85} />
              </button>
            )}
            <button
              type="button"
              className="icon-btn"
              title={L("收起右侧私有话题栏", "Close private topic panel")}
              aria-label={L("收起右侧私有话题栏", "Close private topic panel")}
              onClick={onClose}
            >
              <X size={14.5} strokeWidth={1.85} />
            </button>
          </div>
        </header>

        {showingDetail && activeThreadTopic ? (
          <SocialThreadDetailView
            topic={activeThreadTopic}
            socialTopicId={socialTopic.id}
            socialMessagesById={socialMessagesById}
            allTopics={allTopics}
            hostOS={hostOS}
            windowFocused={windowFocused}
            manuallyUnreadTopicId={manuallyUnreadTopicId}
            agents={agents}
            harnesses={harnesses}
            works={works}
            approvalsById={approvalsById}
            replyFoldMode={replyFoldMode}
            focusComposerTick={focusComposerTick}
            onJumpToSocialMessage={onJumpToSocialMessage}
            onBringBackToChat={onBringBackToChat}
            onFocusThreadComposer={onFocusThreadComposer}
            onMarkReadIfVisible={onMarkReadIfVisible}
            onTopicUpdated={onTopicUpdated}
            onTopicDeleted={onTopicDeleted}
            onResolveApproval={onResolveApproval}
            onOpenWorkLibrary={onOpenWorkLibrary}
            onOpenFileInWorkspace={onOpenFileInWorkspace}
            onRevealFileInWorkspace={onRevealFileInWorkspace}
            onOpenVisualInWorkspace={onOpenVisualInWorkspace}
            onOpenWorkInWorkspace={onOpenWorkInWorkspace}
            onSelectThreadTopic={onSelectThreadTopic}
            onOpenInWorkspace={onOpenInWorkspace}
            onRequestHarnessLogin={onRequestHarnessLogin}
          />
        ) : (
          <SocialThreadListView
            socialChatTitle={socialChatTitle}
            derivedTopics={derivedTopics}
            socialMessagesById={socialMessagesById}
            agentMap={agentMap}
            agents={agents}
            spawning={spawning}
            onSelectThreadTopic={onSelectThreadTopic}
            onOpenInWorkspace={onOpenInWorkspace}
            onCreateThread={onCreateThread}
          />
        )}
      </aside>
  );
}
