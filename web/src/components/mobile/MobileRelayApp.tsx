import { Inbox, LayoutGrid, MessageSquare, Users } from "lucide-react";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, groupIdFromTopic, type Approval, type Topic } from "../../lib/api";
import { openFriendTopicIfHostActive } from "../../lib/friendPrivacy";
import { buildGroupComposerAgents, buildGroupTimelineMentionAgents } from "../../lib/groupMentions";
import { I18nContext } from "../../lib/i18n";
import { resolveTopicAttentionTargets } from "../../lib/inbox";
import { groupTimelineItems } from "../../lib/messagePresentation";
import { buildMobileSocialConversations, computeMobileFriendsBadge } from "../../lib/mobileFriends";
import { isDirectFriendGroup, resolveDirectFriendPeer } from "../../lib/sidebarCatGroups";
import { relayClient } from "../../lib/relayClient";
import { resolveAgentRuntimeDisplay } from "../../lib/topicEffort";
import { collectTopicImages, resolveLightboxGallery, type LightboxOpenRequest } from "../../lib/topicImages";
import { UIStyleContext } from "../../lib/uiStyle";
import { toast } from "../../lib/toast";
import { resolveFormattedAgentRuntime } from "../../ui/AgentAvatar";
import { GlobalToast } from "../../ui/GlobalToast";
import { TopicLinkProvider } from "../../ui/TopicLinkContext";
import {
  EvolutionDetailModal,
  EvolutionDetailOpenerContext,
  type EvolutionDetailOpenOptions,
} from "../EvolutionDetailModal";
import { ImageLightbox } from "../markdown/FilePreviewModal";
import { MobileChatsTab } from "./MobileChatsTab";
import { MobileDevicesSheet } from "./MobileDevicesSheet";
import { MobileFilePreviewSheet, useMobileFilePreview, type FilePreviewState } from "./MobileFilePreviewSheet";
import { MobileHeader } from "./MobileHeader";
import { MobileInboxTab } from "./MobileInboxSheet";
import type { AgentRuntimeBadgeMeta } from "./MobileMessageItem";
import { MobileTabLoadingFallback } from "./MobileTabChrome";
import { MobileTimelineView } from "./MobileTimelineView";
import { MobileNewTopicSheet, MobileTopicSettingsSheet } from "./MobileTopicSettingsSheet";
import {
  topicStatusClass,
  type MobileRelayAppProps,
  type MobileSheet,
  type MobileTab,
  type MobileWorkbenchSection,
} from "./mobileTypes";
import { useAndroidMobileShell, type PendingAndroidShare } from "./useAndroidMobileShell";
import { useMobileHostSync } from "./useMobileHostSync";
import { useMobileTimelineScroll } from "./useMobileTimelineScroll";
import { useMobileTopicSession } from "./useMobileTopicSession";
import "./MobileRelayApp.css";
import "./MobileShellNav.css";

const MobileFriendsTab = lazy(() => import("./MobileFriendsSheet"));
const MobileWorkbenchView = lazy(() => import("./workbench/MobileWorkbenchView"));

function buildAgentRuntimeMetaMap(
  agents: import("../../lib/api").Agent[],
  harnesses: import("../../lib/api").DetectedHarness[],
  agentEfforts: Record<string, string> | undefined,
): Map<string, AgentRuntimeBadgeMeta> {
  const map = new Map<string, AgentRuntimeBadgeMeta>();
  for (const a of agents) {
    const ov = agentEfforts?.[a.id];
    const display = resolveAgentRuntimeDisplay(a, harnesses, ov);
    const formatted = resolveFormattedAgentRuntime(a, harnesses, ov);
    map.set(a.id, {
      line: formatted.fullText,
      modelBadge: display.modelShortLabel,
      effortBadge: display.effortLabel,
      effortTier: display.effortTier,
      effortOverridden: display.effortSource === "topic",
    });
  }
  return map;
}

function useMobileEvolutionDetail(
  activeHostId: string,
  activeHost: ReturnType<typeof useMobileHostSync>["activeHost"],
  showToast: (msg: string) => void,
  L: (zh: string, en: string) => string,
) {
  const [target, setTarget] = useState<{
    approval: Approval;
    hostId?: string;
    hostName?: string;
  } | null>(null);
  const open = useCallback(
    (approval: Approval, opts?: EvolutionDetailOpenOptions) => {
      setTarget({
        approval,
        hostId: opts?.hostId ?? (activeHost?.deviceId || undefined),
        hostName: opts?.hostName ?? (activeHost?.deviceName || undefined),
      });
    },
    [activeHost?.deviceId, activeHost?.deviceName],
  );
  const prevActiveHostIdRef = useRef(activeHostId);
  useEffect(() => {
    const prev = prevActiveHostIdRef.current;
    prevActiveHostIdRef.current = activeHostId;
    if (prev && activeHostId && prev !== activeHostId && target) {
      setTarget(null);
      const nextName = activeHost?.deviceName || activeHostId;
      showToast(L(`已切换到 ${nextName}，原详情已关闭。`, `Switched to ${nextName}. Closed previous details.`));
    }
  }, [activeHostId, activeHost?.deviceName, target, showToast, L]);
  return { target, setTarget, open };
}

function MobileTabBar({
  activeTab,
  totalPendingCount,
  friendsBadgeCount,
  friendsBadgeAttention,
  L,
  onSelectTab,
}: {
  activeTab: MobileTab;
  totalPendingCount: number;
  friendsBadgeCount: number;
  friendsBadgeAttention: boolean;
  L: (zh: string, en: string) => string;
  onSelectTab: (tab: MobileTab) => void;
}) {
  return (
    <nav className="m-tabbar" aria-label={L("主导航", "Main navigation")}>
      <button
        type="button"
        className={`m-tab-btn${activeTab === "chats" ? " is-active" : ""}`}
        onClick={() => onSelectTab("chats")}
      >
        <MessageSquare size={19} strokeWidth={1.85} />
        <span>{L("对话", "Chats")}</span>
      </button>
      <button
        type="button"
        className={`m-tab-btn${activeTab === "inbox" ? " is-active" : ""}`}
        onClick={() => onSelectTab("inbox")}
      >
        <Inbox size={19} strokeWidth={1.85} />
        <span>{L("待办", "Inbox")}</span>
        {totalPendingCount > 0 && (
          <span className="m-tab-badge">{totalPendingCount > 99 ? "99+" : totalPendingCount}</span>
        )}
      </button>
      <button
        type="button"
        className={`m-tab-btn${activeTab === "friends" ? " is-active" : ""}`}
        onClick={() => onSelectTab("friends")}
      >
        <Users size={19} strokeWidth={1.85} />
        <span>{L("猫友", "Friends")}</span>
        {friendsBadgeCount > 0 && (
          <span className={`m-tab-badge${friendsBadgeAttention ? "" : " is-blue"}`}>
            {friendsBadgeCount > 99 ? "99+" : friendsBadgeCount}
          </span>
        )}
      </button>
      <button
        type="button"
        className={`m-tab-btn${activeTab === "workbench" ? " is-active" : ""}`}
        onClick={() => onSelectTab("workbench")}
      >
        <LayoutGrid size={19} strokeWidth={1.85} />
        <span>{L("工作台", "Workbench")}</span>
      </button>
    </nav>
  );
}

interface MobileRelayOverlaysProps {
  sheet: MobileSheet;
  initialPairError?: string;
  host: ReturnType<typeof useMobileHostSync>;
  session: ReturnType<typeof useMobileTopicSession>;
  leadAgent: import("../../lib/api").Agent | undefined;
  filePreview: FilePreviewState;
  lightboxImg: LightboxOpenRequest | null;
  resolvedLightbox: ReturnType<typeof resolveLightboxGallery> | null;
  evo: ReturnType<typeof useMobileEvolutionDetail>;
  L: (zh: string, en: string) => string;
  closeSheet: () => void;
  setLightboxImg: (req: LightboxOpenRequest | null) => void;
  handleOpenFilePreview: (ref: string) => void;
  showToast: (msg: string) => void;
  onTopicCreated: (tid: string) => void;
  onArchivedFallback: (nextTopicId: string) => void;
  onSelectTopic: (tid: string, hostId?: string, focusMessageId?: string) => void;
}

function MobileRelayOverlays(props: MobileRelayOverlaysProps) {
  const {
    sheet, initialPairError, host, session, leadAgent, filePreview, lightboxImg,
    resolvedLightbox, evo, L, closeSheet, setLightboxImg,
    handleOpenFilePreview, showToast, onTopicCreated, onArchivedFallback, onSelectTopic,
  } = props;
  return (
    <>
      <MobileNewTopicSheet
        open={sheet === "newTopic"} activeHost={host.activeHost} activeTopic={session.activeTopic}
        projects={host.projects} L={L} onClose={closeSheet} setTopics={host.setTopics}
        onTopicCreated={onTopicCreated}
        showToast={showToast}
      />
      <MobileTopicSettingsSheet
        open={sheet === "topicSettings"} activeTopic={session.activeTopic} topics={host.topics}
        leadAgent={leadAgent} readyAgents={host.readyAgents} harnesses={host.harnesses} L={L}
        onClose={closeSheet} setTopics={host.setTopics}
        onArchivedFallback={onArchivedFallback}
        showToast={showToast}
      />
      <MobileFilePreviewSheet
        open={sheet === "filePreview"} filePreviewRef={filePreview.ref}
        filePreviewData={filePreview.data} filePreviewLoading={filePreview.loading}
        filePreviewError={filePreview.error} L={L} onClose={closeSheet}
        onOpenLightbox={setLightboxImg} showToast={showToast}
      />
      {evo.target && (
        <EvolutionDetailModal
          key={`${evo.target.hostId ?? ""}:${evo.target.approval.id}`}
          approval={evo.target.approval}
          agents={evo.target.hostId === host.activeHostId ? host.agents : []}
          hostId={evo.target.hostId}
          hostName={evo.target.hostName}
          onClose={() => evo.setTarget(null)}
          onUpdated={(updated) => {
            if (evo.target?.hostId === host.activeHostId) {
              session.setTopicApprovals((prev) => ({ ...prev, [updated.id]: updated }));
            }
            void host.refreshAllHostsInbox();
          }}
          onJumpToMessage={(tid, mid) => {
            onSelectTopic(tid, evo.target?.hostId, mid);
            evo.setTarget(null);
            closeSheet();
          }}
        />
      )}
      <MobileDevicesSheet
        open={sheet === "devices"} initialPairError={initialPairError} hosts={host.snap.hosts}
        activeHost={host.activeHost} themeChoice={host.themeChoice}
        onChangeTheme={host.setThemeChoice} L={L} onClose={closeSheet} showToast={showToast}
      />
      {lightboxImg && resolvedLightbox && (
        <ImageLightbox
          src={lightboxImg.src} alt={lightboxImg.alt} fileRef={lightboxImg.fileRef}
          items={resolvedLightbox.items} initialIndex={resolvedLightbox.initialIndex}
          onOpenFile={(ref) => {
            setLightboxImg(null);
            handleOpenFilePreview(ref);
          }}
          onClose={() => setLightboxImg(null)}
        />
      )}
      <GlobalToast bridgeExternalLinks={false} />
    </>
  );
}

function useMobileRelayState(showToast: (msg: string) => void, closeSheet: () => void) {
  const ensureDefaultTopicRef = useRef<(topics: import("../../lib/api").Topic[]) => void>(() => {});
  const resetEmptyHostRef = useRef<() => void>(() => {});
  const scrollActionsRef = useRef({
    capturePrependAnchor: () => {},
    clearPrependAnchor: () => {},
    pinToBottomNext: () => {},
    resetScrollForTopic: () => {},
  });

  const host = useMobileHostSync({
    onSelectDefaultTopic: (tpList) => ensureDefaultTopicRef.current(tpList),
    onResetEmptyHost: () => resetEmptyHostRef.current(),
  });
  const session = useMobileTopicSession({
    activeHostId: host.activeHostId,
    activeHostSessionReady: host.activeHostSessionReady,
    topics: host.topics,
    setTopics: host.setTopics,
    refreshAllHostsInbox: host.refreshAllHostsInbox,
    showToast,
    L: host.i18nCtxValue.L,
    onCapturePrependAnchor: () => scrollActionsRef.current.capturePrependAnchor(),
    onClearPrependAnchor: () => scrollActionsRef.current.clearPrependAnchor(),
    onPinToBottomNext: () => scrollActionsRef.current.pinToBottomNext(),
    onResetScrollForTopic: () => scrollActionsRef.current.resetScrollForTopic(),
    onCloseSheet: closeSheet,
  });
  ensureDefaultTopicRef.current = session.ensureDefaultTopic;
  resetEmptyHostRef.current = session.resetForEmptyHost;

  const [focusReq, setFocusReq] = useState<{
    topicId: string;
    messageId: string;
    targetSeq?: number;
    seq: number;
  } | null>(null);
  const focusSeqRef = useRef(0);
  const requestFocusMessage = useCallback(
    (topicId: string, messageId?: string | null, targetSeq?: number) => {
      const trimmed = messageId?.trim();
      if (!topicId || !trimmed) {
        setFocusReq(null);
        return;
      }
      focusSeqRef.current += 1;
      setFocusReq({ topicId, messageId: trimmed, targetSeq, seq: focusSeqRef.current });
    },
    [],
  );
  const clearFocusMessage = useCallback((seq?: number) => {
    setFocusReq((curr) => {
      if (!curr) return null;
      if (seq !== undefined && curr.seq !== seq) return curr;
      return null;
    });
  }, []);

  const activeTopicId = session.activeTopic?.id ?? "";
  const timelinePlan = useMemo(
    () =>
      session.messagesTopicId === session.activeTopic?.id
        ? groupTimelineItems(session.messages, {
            topicExternalKey: session.activeTopic?.externalKey,
          })
        : { items: [], redirects: new Map<string, string>() },
    [session.messages, session.messagesTopicId, session.activeTopic?.id, session.activeTopic?.externalKey],
  );
  const scroll = useMobileTimelineScroll({
    activeTopicId,
    messagesTopicId: session.messagesTopicId,
    initialSyncPending: session.initialSyncPending,
    messages: session.messages,
    hasMoreMessages: session.hasMoreMessages,
    loadingOlder: session.loadingOlder,
    onLoadOlder: session.handleLoadOlderMessages,
    onLoadMessagesToSeq: session.handleLoadMessagesToSeq,
    onSearchHit: (mid, targetSeq) => {
      if (activeTopicId) requestFocusMessage(activeTopicId, mid, targetSeq);
    },
    focusMessageId: focusReq && focusReq.topicId === activeTopicId ? focusReq.messageId : null,
    focusTargetSeq: focusReq && focusReq.topicId === activeTopicId ? focusReq.targetSeq : undefined,
    focusMessageSeq: focusReq && focusReq.topicId === activeTopicId ? focusReq.seq : 0,
    redirects: timelinePlan.redirects,
    onFocusMessageHandled: clearFocusMessage,
  });
  scrollActionsRef.current = {
    capturePrependAnchor: scroll.capturePrependAnchor,
    clearPrependAnchor: scroll.clearPrependAnchor,
    pinToBottomNext: scroll.pinToBottomNext,
    resetScrollForTopic: scroll.resetScrollForTopic,
  };

  return { host, session, scroll, requestFocusMessage, timelineItems: timelinePlan.items };
}

function deriveMobileShellStatus(
  host: ReturnType<typeof useMobileHostSync>,
  session: ReturnType<typeof useMobileTopicSession>,
  timelineCount: number,
) {
  const isWorking =
    session.activeTopic?.status === "working" || session.effectiveActiveAgents.length > 0;
  const statusDismissible =
    session.activeTopic?.status === "needs_reply" || session.activeTopic?.status === "error";
  const hostConnecting = Boolean(host.activeHost && !host.activeHost.statusKnown);
  const hostConfirmedOffline = Boolean(
    host.activeHost && host.activeHost.statusKnown && !host.activeHost.online,
  );
  const hasLoadedContent = timelineCount > 0 || host.topics.length > 0;
  const headerDotClass = hostConnecting
    ? "is-working"
    : !host.activeHost?.online
      ? "is-idle"
      : session.activeTopic && session.activeTopic.status !== "idle"
        ? topicStatusClass(session.activeTopic.status)
        : "is-on";
  return {
    isWorking,
    statusDismissible,
    hostConnecting,
    hostConfirmedOffline,
    hasLoadedContent,
    headerDotClass,
  };
}

function useMobileRelayDerived(
  host: ReturnType<typeof useMobileHostSync>,
  session: ReturnType<typeof useMobileTopicSession>,
  timelineItems: ReturnType<typeof groupTimelineItems>["items"],
  lightboxImg: LightboxOpenRequest | null,
) {
  const topicImages = useMemo(
    () => collectTopicImages(session.messages, session.activeTopicId || undefined),
    [session.messages, session.activeTopicId],
  );
  const resolvedLightbox = useMemo(
    () => (lightboxImg ? resolveLightboxGallery(lightboxImg, topicImages) : null),
    [lightboxImg, topicImages],
  );
  const leadAgent = useMemo(
    () =>
      session.activeTopic?.leadAgentId
        ? host.agents.find((a) => a.id === session.activeTopic?.leadAgentId)
        : undefined,
    [session.activeTopic?.leadAgentId, host.agents],
  );
  const agentRuntimeMetaById = useMemo(
    () => buildAgentRuntimeMetaMap(host.agents, host.harnesses, session.activeTopic?.agentEfforts),
    [host.agents, host.harnesses, session.activeTopic?.agentEfforts],
  );
  const status = deriveMobileShellStatus(host, session, timelineItems.length);
  const topicPendingCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const entry of host.pendingByHost[host.activeHostId] ?? []) {
      if (entry.approval) counts.set(entry.topicId, (counts.get(entry.topicId) ?? 0) + 1);
    }
    return counts;
  }, [host.pendingByHost, host.activeHostId]);
  const friendsBadge = useMemo(() => {
    const convs = buildMobileSocialConversations({
      groups: host.groupsSnapshot?.groups ?? [],
      topics: host.topics,
      friends: host.friendsSnapshot?.friends ?? [],
      myDeviceId: host.groupsSnapshot?.myDeviceId ?? host.friendsSnapshot?.deviceId ?? "",
      topicPendingCounts,
    });
    return computeMobileFriendsBadge(convs, host.friendsSnapshot?.incomingRequests.length ?? 0);
  }, [host.groupsSnapshot, host.topics, host.friendsSnapshot, topicPendingCounts]);
  return {
    resolvedLightbox, leadAgent, agentRuntimeMetaById, timelineItems, status,
    topicPendingCounts, friendsBadge,
  };
}

interface MobileRelayMainBodyProps {
  inTopicView: boolean;
  activeTab: MobileTab;
  workbenchSection: MobileWorkbenchSection;
  host: ReturnType<typeof useMobileHostSync>;
  session: ReturnType<typeof useMobileTopicSession>;
  scroll: ReturnType<typeof useMobileTimelineScroll>;
  derived: ReturnType<typeof useMobileRelayDerived>;
  mobileTimelineMentionAgents: import("../../lib/api").Agent[];
  mobileComposerAgents: import("../../lib/api").Agent[];
  activeGroupMembers?: readonly import("../../lib/api").CatGroupMember[];
  activeGroupWakePolicy?: string;
  activeGroupIsDirect?: boolean;
  activeTopicTitleOverride?: string;
  onTightenGroupPolicy?: () => Promise<void>;
  composerFocused: boolean;
  externalFillRequest: { id: number; text: string; files?: File[] } | null;
  pendingShare: PendingAndroidShare | null;
  onClearPendingShare: () => void;
  hasAttentionTargets: boolean;
  topicPendingCounts: ReadonlyMap<string, number>;
  L: (zh: string, en: string) => string;
  onExitTopic: () => void;
  onOpenTopic: (tid: string, hostId?: string, focusMessageId?: string, focusTargetSeq?: number) => void;
  onOpenFriendTopic: (topic: Topic) => void;
  onOpenEvolution: (apr: Approval, opts?: EvolutionDetailOpenOptions) => void;
  onOpenSheet: (s: MobileSheet) => void;
  onChangeWorkbenchSection: (s: MobileWorkbenchSection) => void;
  onRetryConnection: () => void;
  onJumpAttention: () => void;
  onFocusMessage: (topicId: string, mid: string, targetSeq?: number) => void;
  onOpenFilePreview: (ref: string) => void;
  onFillComposer: (text: string) => void;
  onOpenLightbox: (req: LightboxOpenRequest) => void;
  onComposerFocusChange: (focused: boolean) => void;
  showToast: (msg: string) => void;
}

function MobileRelayMainBody(p: MobileRelayMainBodyProps) {
  const { host, session, scroll, derived, L } = p;
  if (p.inTopicView) {
    return (
      <>
        <MobileHeader
          activeHost={host.activeHost} hostCount={host.snap.hosts.length} activeTopic={session.activeTopic}
          topicTitleOverride={p.activeTopicTitleOverride} leadAgent={derived.leadAgent}
          agentById={host.agentById} hostLoadError={host.hostLoadError}
          hostConnecting={derived.status.hostConnecting} hostConfirmedOffline={derived.status.hostConfirmedOffline}
          hasLoadedContent={derived.status.hasLoadedContent} statusDismissible={derived.status.statusDismissible}
          headerDotClass={derived.status.headerDotClass} resolvedLocale={host.resolvedLocale} L={L}
          onBack={p.onExitTopic} onOpenTopicSettings={() => p.onOpenSheet("topicSettings")}
          onRetryConnection={p.onRetryConnection}
          onDismissStatus={() => void session.handleDismissStatus()}
          onJumpAttention={p.hasAttentionTargets ? p.onJumpAttention : undefined}
          onSelectSearchMessage={(mid, targetSeq) => {
            if (session.activeTopic?.id) p.onFocusMessage(session.activeTopic.id, mid, targetSeq);
          }}
        />
        <MobileTimelineView
          activeHost={host.activeHost} activeTopic={session.activeTopic}
          agents={host.agents} mentionAgents={p.mobileTimelineMentionAgents}
          composerAgents={p.mobileComposerAgents} groupMembers={p.activeGroupMembers}
          groupWakePolicy={p.activeGroupWakePolicy}
          groupIsDirect={p.activeGroupIsDirect}
          onTightenGroupPolicy={p.onTightenGroupPolicy}
          harnesses={host.harnesses} agentById={host.agentById}
          worksById={session.worksById} agentRuntimeMetaById={derived.agentRuntimeMetaById}
          activeAgentStates={session.activeAgentStates} topicApprovals={session.topicApprovals}
          timelineItems={derived.timelineItems} hasLoadedContent={derived.status.hasLoadedContent}
          hostConnecting={derived.status.hostConnecting} hostConfirmedOffline={derived.status.hostConfirmedOffline}
          hostLoadError={host.hostLoadError} messagesLoading={session.messagesLoading}
          hasMoreMessages={session.hasMoreMessages} loadingOlder={session.loadingOlder}
          showJumpToBottom={scroll.showJumpToBottom} hasUnreadBelow={scroll.hasUnreadBelow}
          composerFocused={p.composerFocused}
          effectiveActiveAgents={session.effectiveActiveAgents} recentResponderId={session.recentResponderId}
          isWorking={derived.status.isWorking} topicQueue={session.topicQueue}
          externalFillRequest={p.externalFillRequest} timelineRef={scroll.timelineRef}
          timelineInnerRef={scroll.timelineInnerRef} topSentinelRef={scroll.topSentinelRef} L={L}
          onScroll={scroll.handleTimelineScroll} onUserScrollIntent={scroll.handleUserScrollIntent}
          onJumpToBottom={() => scroll.jumpToBottom(true)}
          onLoadOlder={() => void session.handleLoadOlderMessages()}
          onOpenDevices={() => p.onOpenSheet("devices")} onOpenNewTopic={() => p.onOpenSheet("newTopic")}
          onRetryConnection={p.onRetryConnection}
          onSelectTopic={(tid) => {
            if (!host.topics.some((t) => t.id === tid)) void host.loadActiveHostData();
            p.onOpenTopic(tid);
          }}
          onSelectFriendTopic={p.onOpenFriendTopic} onResolveApproval={session.handleResolveApproval}
          onOpenFile={p.onOpenFilePreview} onFillComposer={p.onFillComposer}
          onOpenLightbox={p.onOpenLightbox}
          onJumpToMessage={
            session.activeTopic?.id
              ? (mid) => p.onFocusMessage(session.activeTopic!.id, mid)
              : undefined
          }
          onToast={p.showToast}
          onChangeAgentEfforts={session.handleChangeAgentEfforts} onQueueChange={session.setTopicQueue}
          onSend={session.handleSendMessage} onCancel={session.handleCancelTopic}
          onComposerFocusChange={p.onComposerFocusChange}
        />
      </>
    );
  }
  if (p.activeTab === "chats") {
    return (
      <MobileChatsTab
        activeHost={host.activeHost} activeTopic={session.activeTopic}
        topics={host.topics} projects={host.projects} agentById={host.agentById}
        hostConnecting={derived.status.hostConnecting} hostDataLoading={host.hostDataLoading}
        hostConfirmedOffline={derived.status.hostConfirmedOffline}
        hostLoadError={host.hostLoadError} L={L}
        onSelectTopic={(tid, mid, targetSeq) => p.onOpenTopic(tid, undefined, mid, targetSeq)}
        onOpenNewTopic={() => p.onOpenSheet("newTopic")}
        onOpenDevices={() => p.onOpenSheet("devices")}
        onRetryConnection={p.onRetryConnection}
        pendingShare={p.pendingShare}
        onClearPendingShare={p.onClearPendingShare}
      />
    );
  }
  if (p.activeTab === "inbox") {
    return (
      <MobileInboxTab
        hosts={host.snap.hosts} activeHost={host.activeHost} agents={host.agents}
        pendingByHost={host.pendingByHost} handledApprovals={host.handledApprovals}
        hostDataLoading={host.hostDataLoading} L={L}
        onSelectTopic={p.onOpenTopic} setTopicApprovals={session.setTopicApprovals}
        refreshAllHostsInbox={host.refreshAllHostsInbox} showToast={p.showToast}
        onOpenEvolution={p.onOpenEvolution}
      />
    );
  }
  if (p.activeTab === "friends") {
    return (
      <Suspense fallback={<MobileTabLoadingFallback title={L("猫友", "Friends")} label={L("加载中…", "Loading…")} />}>
        <MobileFriendsTab
          key={host.activeHostId}
          activeHost={host.activeHost}
          hostConnecting={derived.status.hostConnecting}
          hostDataLoading={host.hostDataLoading}
          hostConfirmedOffline={derived.status.hostConfirmedOffline}
          hostLoadError={host.hostLoadError}
          agents={host.agents}
          topics={host.topics}
          friendsSnapshot={host.friendsSnapshot}
          groupsSnapshot={host.groupsSnapshot}
          topicPendingCounts={p.topicPendingCounts}
          onFriendsSnapshotChange={host.setFriendsSnapshot}
          onGroupsSnapshotChange={host.setGroupsSnapshot}
          onTopicsChange={host.setTopics}
          onOpenTopic={(tid) => {
            if (!host.topics.some((t) => t.id === tid)) void host.loadActiveHostData();
            p.onOpenTopic(tid);
          }}
          onOpenFriendTopic={p.onOpenFriendTopic}
          onOpenDevices={() => p.onOpenSheet("devices")}
          onRetryConnection={p.onRetryConnection}
          showToast={p.showToast}
        />
      </Suspense>
    );
  }
  return (
    <Suspense fallback={<MobileTabLoadingFallback title={L("工作台", "Workbench")} label={L("加载工作台…", "Loading workbench…")} />}>
      <MobileWorkbenchView
        section={p.workbenchSection} activeHost={host.activeHost} agents={host.agents} L={L}
        onChangeSection={p.onChangeWorkbenchSection} onOpenDevices={() => p.onOpenSheet("devices")}
        onSelectTopic={(tid) => p.onOpenTopic(tid)}
        onAgentUpdated={(updated) => {
          host.setAgents((prev) => prev.map((a) => (a.id === updated.id ? updated : a)));
        }}
        showToast={p.showToast}
      />
    </Suspense>
  );
}

export function MobileRelayApp({ initialPairError }: MobileRelayAppProps) {
  const [activeTab, setActiveTab] = useState<MobileTab>("chats");
  const [inTopicView, setInTopicView] = useState(false);
  const [workbenchSection, setWorkbenchSection] = useState<MobileWorkbenchSection>("home");
  const [sheet, setSheet] = useState<MobileSheet>(() =>
    relayClient.getSnapshot().hosts.length === 0 ? "devices" : "none",
  );
  const [composerFocused, setComposerFocused] = useState(false);
  const [externalFillRequest, setExternalFillRequest] = useState<{
    id: number;
    text: string;
    files?: File[];
  } | null>(null);
  const [lightboxImg, setLightboxImg] = useState<LightboxOpenRequest | null>(null);

  const showToast = useCallback((msg: string) => {
    if (msg) toast.info(msg, { durationMs: 2400 });
  }, []);
  const closeSheet = useCallback(() => setSheet("none"), []);

  const { host, session, scroll, requestFocusMessage, timelineItems } = useMobileRelayState(showToast, closeSheet);
  const L = host.i18nCtxValue.L;
  const evo = useMobileEvolutionDetail(host.activeHostId, host.activeHost, showToast, L);

  useEffect(() => {
    setInTopicView(false);
    setWorkbenchSection("home");
  }, [host.activeHostId]);

  useEffect(() => {
    if (activeTab === "inbox" && !inTopicView) void host.refreshAllHostsInbox();
  }, [activeTab, inTopicView, host.refreshAllHostsInbox]);

  const attentionTargets = useMemo(
    () => resolveTopicAttentionTargets(session.activeTopic, Object.values(session.topicApprovals), session.messages),
    [session.activeTopic, session.topicApprovals, session.messages],
  );
  const attentionCursorRef = useRef(0);
  useEffect(() => { attentionCursorRef.current = 0; }, [session.activeTopic?.id, attentionTargets]);
  const handleJumpAttention = useCallback(() => {
    if (!session.activeTopic?.id || attentionTargets.length === 0) return;
    const idx = attentionCursorRef.current % attentionTargets.length;
    attentionCursorRef.current = idx + 1;
    requestFocusMessage(session.activeTopic.id, attentionTargets[idx]);
  }, [session.activeTopic?.id, attentionTargets, requestFocusMessage]);

  const selectMobileTopic = session.selectTopic;
  const setHostTopics = host.setTopics;
  const activeHostId = host.activeHostId;
  const openTopicFullScreen = useCallback(
    (tid: string, hostId?: string, focusMessageId?: string, focusTargetSeq?: number) => {
      selectMobileTopic(tid, hostId);
      setInTopicView(true);
      if (focusMessageId) requestFocusMessage(tid, focusMessageId, focusTargetSeq);
    },
    [selectMobileTopic, requestFocusMessage],
  );
  const handleOpenFriendTopic = useCallback(
    (topic: Topic) => {
      openFriendTopicIfHostActive({
        requestHostId: activeHostId, activeHostId: relayClient.getActiveHostId(),
        topic, setTopics: setHostTopics,
        selectTopic: (tid) => { selectMobileTopic(tid); setInTopicView(true); },
      });
    },
    [activeHostId, setHostTopics, selectMobileTopic],
  );

  const { filePreview, handleOpenFilePreview } = useMobileFilePreview(session.activeTopic?.id, L, setSheet);
  const handleFillComposer = useCallback(
    (text: string, files?: File[]) => setExternalFillRequest({ id: Date.now(), text, files }),
    [],
  );
  const androidShell = useAndroidMobileShell({
    activeHost: host.activeHost, activeHostId: host.activeHostId, activeTopic: session.activeTopic,
    topics: host.topics, pendingByHost: host.pendingByHost, inTopicView, activeTab, workbenchSection,
    sheet, hasLightbox: Boolean(lightboxImg), hasEvoModal: Boolean(evo.target), L,
    closeLightbox: () => setLightboxImg(null), closeEvoModal: () => evo.setTarget(null), closeSheet,
    exitTopic: () => setInTopicView(false), setActiveTab, setWorkbenchSection,
    openTopic: openTopicFullScreen, applyComposerFill: handleFillComposer, showToast,
  });
  const handleRetryConnection = useCallback(() => {
    relayClient.wakeAndVerify();
    void host.loadActiveHostData();
  }, [host.loadActiveHostData]);

  const derived = useMobileRelayDerived(host, session, timelineItems, lightboxImg);
  const activeGroup = useMemo(() => {
    const gid = groupIdFromTopic(session.activeTopic);
    return gid ? (host.groupsSnapshot?.groups.find((g) => g.id === gid) ?? null) : null;
  }, [session.activeTopic, host.groupsSnapshot]);
  const handleTightenGroupPolicy = useMemo(() => {
    if (!activeGroup) return undefined;
    const gid = activeGroup.id;
    return async () => {
      const updated = await api.updateGroup(gid, { wakePolicy: "confirm" });
      host.setGroupsSnapshot((prev) =>
        prev ? { ...prev, groups: prev.groups.map((g) => (g.id === updated.id ? updated : g)) } : prev,
      );
      showToast(L("已切回「每次先提示再运行」", 'Switched to "Ask before running"'));
    };
  }, [activeGroup, host.setGroupsSnapshot, showToast, L]);
  const mobileGroupDeviceId = host.groupsSnapshot?.myDeviceId ?? host.friendsSnapshot?.deviceId ?? "";
  const activeGroupIsDirect = Boolean(activeGroup && isDirectFriendGroup(activeGroup, mobileGroupDeviceId));
  const activeTopicTitleOverride = useMemo(() => {
    if (!activeGroup) return undefined;
    const peer = resolveDirectFriendPeer(activeGroup, mobileGroupDeviceId, host.friendsSnapshot?.friends);
    return peer?.label || undefined;
  }, [activeGroup, mobileGroupDeviceId, host.friendsSnapshot?.friends]);
  const mobileTimelineMentionAgents = useMemo(
    () => activeGroup ? buildGroupTimelineMentionAgents(activeGroup, mobileGroupDeviceId, host.agents) : host.agents,
    [activeGroup, mobileGroupDeviceId, host.agents],
  );
  const mobileComposerAgents = useMemo(
    () => activeGroup ? buildGroupComposerAgents(activeGroup, mobileGroupDeviceId, host.agents) : host.agents,
    [activeGroup, mobileGroupDeviceId, host.agents],
  );
  const mobileTopicTitles = useMemo(() => new Map(host.topics.map((t) => [t.id, t.title])), [host.topics]);
  const mobileTopicLinkCtxValue = useMemo(
    () => ({
      topicTitles: mobileTopicTitles,
      onSelectTopic: (tid: string, messageId?: string) => {
        if (!host.topics.some((t) => t.id === tid)) void host.loadActiveHostData();
        openTopicFullScreen(tid, undefined, messageId);
      },
    }),
    [mobileTopicTitles, host.topics, host.loadActiveHostData, openTopicFullScreen],
  );

  const showTabBar = !inTopicView && !(activeTab === "workbench" && workbenchSection !== "home");

  return (
    <I18nContext.Provider value={host.i18nCtxValue}>
      <UIStyleContext.Provider value={host.styleCtxVal}>
        <TopicLinkProvider value={mobileTopicLinkCtxValue}>
          <EvolutionDetailOpenerContext.Provider value={evo.open}>
            <div className="m-shell" style={host.viewportStyle}>
              <MobileRelayMainBody
                inTopicView={inTopicView} activeTab={activeTab} workbenchSection={workbenchSection}
                host={host} session={session} scroll={scroll} derived={derived}
                mobileTimelineMentionAgents={mobileTimelineMentionAgents}
                mobileComposerAgents={mobileComposerAgents} activeGroupMembers={activeGroup?.members}
                activeGroupWakePolicy={activeGroup?.wakePolicy}
                activeGroupIsDirect={activeGroupIsDirect}
                activeTopicTitleOverride={activeTopicTitleOverride}
                onTightenGroupPolicy={handleTightenGroupPolicy}
                composerFocused={composerFocused} externalFillRequest={externalFillRequest}
                pendingShare={androidShell.pendingShare}
                onClearPendingShare={androidShell.clearPendingShare}
                hasAttentionTargets={attentionTargets.length > 0}
                topicPendingCounts={derived.topicPendingCounts} L={L}
                onExitTopic={() => setInTopicView(false)} onOpenTopic={openTopicFullScreen}
                onOpenFriendTopic={handleOpenFriendTopic} onOpenEvolution={evo.open}
                onOpenSheet={setSheet} onChangeWorkbenchSection={setWorkbenchSection}
                onRetryConnection={handleRetryConnection} onJumpAttention={handleJumpAttention}
                onFocusMessage={requestFocusMessage} onOpenFilePreview={handleOpenFilePreview}
                onFillComposer={handleFillComposer} onOpenLightbox={setLightboxImg}
                onComposerFocusChange={setComposerFocused} showToast={showToast}
              />
              {showTabBar && (
                <MobileTabBar
                  activeTab={activeTab}
                  totalPendingCount={host.totalPendingCount}
                  friendsBadgeCount={derived.friendsBadge.total}
                  friendsBadgeAttention={derived.friendsBadge.hasAttention}
                  L={L}
                  onSelectTab={(tab) => {
                    setActiveTab(tab);
                    if (tab === "workbench") setWorkbenchSection("home");
                  }}
                />
              )}
              <MobileRelayOverlays
                sheet={sheet} initialPairError={initialPairError} host={host} session={session}
                leadAgent={derived.leadAgent} filePreview={filePreview} lightboxImg={lightboxImg}
                resolvedLightbox={derived.resolvedLightbox} evo={evo} L={L} closeSheet={closeSheet}
                setLightboxImg={setLightboxImg} handleOpenFilePreview={handleOpenFilePreview}
                showToast={showToast} onSelectTopic={openTopicFullScreen}
                onTopicCreated={(tid) => {
                  session.selectTopic(tid);
                  session.markTopicCreatedOpen(tid);
                  setInTopicView(true);
                }}
                onArchivedFallback={(nextTopicId) => {
                  if (nextTopicId) session.selectTopic(nextTopicId);
                  else { session.setActiveTopicId(""); setInTopicView(false); }
                }}
              />
            </div>
          </EvolutionDetailOpenerContext.Provider>
        </TopicLinkProvider>
      </UIStyleContext.Provider>
    </I18nContext.Provider>
  );
}
