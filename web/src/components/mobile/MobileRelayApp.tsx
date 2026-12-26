import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, groupIdFromTopic, type Approval, type Topic, type TopicFilePreview } from "../../lib/api";
import { openFriendTopicIfHostActive } from "../../lib/friendPrivacy";
import { buildGroupComposerAgents, buildGroupTimelineMentionAgents } from "../../lib/groupMentions";
import { I18nContext } from "../../lib/i18n";
import { resolveTopicAttentionTargets } from "../../lib/inbox";
import { groupTimelineItems } from "../../lib/messagePresentation";
import { isLocalGroupFile, parseFileRefRange } from "../../lib/mobileSheet";
import { relayClient } from "../../lib/relayClient";
import { resolveAgentRuntimeDisplay } from "../../lib/topicEffort";
import { collectTopicImages, resolveLightboxGallery, type LightboxOpenRequest } from "../../lib/topicImages";
import { UIStyleContext } from "../../lib/uiStyle";
import { toast } from "../../lib/toast";
import { resolveFormattedAgentRuntime } from "../../ui/AgentAvatar";
import { GlobalToast } from "../../ui/GlobalToast";
import { TopicLinkProvider } from "../../ui/TopicLinkContext";
import type { AgentRuntimeBadgeMeta } from "./MobileMessageItem";
import { EvolutionDetailModal, EvolutionDetailOpenerContext, type EvolutionDetailOpenOptions } from "../EvolutionDetailModal";
import { ImageLightbox } from "../markdown/FilePreviewModal";
import { MobileDevicesSheet } from "./MobileDevicesSheet";
import { MobileFilePreviewSheet } from "./MobileFilePreviewSheet";
import { MobileHeader } from "./MobileHeader";
import { MobileInboxSheet } from "./MobileInboxSheet";
import { MobileTimelineView } from "./MobileTimelineView";
import { MobileNewTopicSheet, MobileTopicSettingsSheet } from "./MobileTopicSettingsSheet";
import { MobileTopicsSheet } from "./MobileTopicsSheet";
import {
  topicStatusClass,
  type MobileRelayAppProps,
  type MobileSheet,
} from "./mobileTypes";
import { useMobileHostSync } from "./useMobileHostSync";
import { useMobileTimelineScroll } from "./useMobileTimelineScroll";
import { useMobileTopicSession } from "./useMobileTopicSession";
import "./MobileRelayApp.css";

interface FilePreviewState {
  ref: string;
  data: TopicFilePreview | null;
  loading: boolean;
  error: string;
}

const EMPTY_FILE_PREVIEW: FilePreviewState = {
  ref: "",
  data: null,
  loading: false,
  error: "",
};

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

function useMobileFilePreview(
  activeTopicId: string | undefined,
  L: (zh: string, en: string) => string,
  setSheet: (s: MobileSheet) => void,
) {
  const [filePreview, setFilePreview] = useState<FilePreviewState>(EMPTY_FILE_PREVIEW);
  const handleOpenFilePreview = useCallback(
    (rawRef: string) => {
      if (!activeTopicId) return;
      const parsed = parseFileRefRange(rawRef);
      setFilePreview({ ref: rawRef, data: null, loading: true, error: "" });
      setSheet("filePreview");
      void api
        .getTopicFile(activeTopicId, parsed.path, {
          start: parsed.startLine,
          end: parsed.endLine,
        })
        .then((data) => {
          setFilePreview((prev) => ({ ...prev, data, loading: false }));
        })
        .catch((e) => {
          setFilePreview((prev) => ({
            ...prev,
            error: e instanceof Error ? e.message : L("读取文件失败", "Failed to load file"),
            loading: false,
          }));
        });
    },
    [activeTopicId, L, setSheet],
  );
  return { filePreview, handleOpenFilePreview };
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
  L: (zh: string, en: string) => string;
  closeSheet: () => void;
  setSheet: (s: MobileSheet) => void;
  setLightboxImg: (req: LightboxOpenRequest | null) => void;
  handleOpenFilePreview: (ref: string) => void;
  showToast: (msg: string) => void;
  onSelectInboxTopic: (tid: string, hostId?: string, focusMessageId?: string) => void;
  onOpenFriendTopic: (topic: Topic) => void;
  evo: ReturnType<typeof useMobileEvolutionDetail>;
}

function MobileRelayTopicSheets({
  sheet,
  host,
  session,
  leadAgent,
  L,
  closeSheet,
  setSheet,
  showToast,
  onOpenFriendTopic,
}: Pick<
  MobileRelayOverlaysProps,
  "sheet" | "host" | "session" | "leadAgent" | "L" | "closeSheet" | "setSheet" | "showToast" | "onOpenFriendTopic"
>) {
  return (
    <>
      {sheet === "friends" && (
        <Suspense fallback={null}>
          <MobileFriendsSheet key={host.activeHostId} agents={host.agents} onClose={closeSheet}
            onOpenTopic={onOpenFriendTopic} />
        </Suspense>
      )}
      <MobileTopicsSheet
        onOpenFriends={() => setSheet("friends")}
        open={sheet === "topics"} hosts={host.snap.hosts} activeHost={host.activeHost}
        activeTopic={session.activeTopic} topics={host.topics} agentById={host.agentById}
        pendingByHost={host.pendingByHost} L={L} onClose={closeSheet}
        onSelectTopic={(tid) => session.selectTopic(tid)}
        onOpenNewTopic={() => setSheet("newTopic")} onOpenDevices={() => setSheet("devices")}
      />
      <MobileNewTopicSheet
        open={sheet === "newTopic"} activeHost={host.activeHost} activeTopic={session.activeTopic}
        projects={host.projects} L={L} onClose={closeSheet} setTopics={host.setTopics}
        onTopicCreated={(tid) => {
          session.selectTopic(tid);
          session.markTopicCreatedOpen(tid);
        }}
        showToast={showToast}
      />
      <MobileTopicSettingsSheet
        open={sheet === "topicSettings"} activeTopic={session.activeTopic} topics={host.topics}
        leadAgent={leadAgent} readyAgents={host.readyAgents} harnesses={host.harnesses} L={L}
        onClose={closeSheet} setTopics={host.setTopics}
        onArchivedFallback={(nextTopicId) => {
          if (nextTopicId) session.selectTopic(nextTopicId);
          else session.setActiveTopicId("");
        }}
        showToast={showToast}
      />
    </>
  );
}

function MobileRelayOverlays(props: MobileRelayOverlaysProps) {
  const {
    sheet, initialPairError, host, session, leadAgent, filePreview, lightboxImg,
    resolvedLightbox, L, closeSheet, setSheet, setLightboxImg,
    handleOpenFilePreview, showToast, onSelectInboxTopic, onOpenFriendTopic, evo,
  } = props;
  return (
    <>
      <MobileRelayTopicSheets
        sheet={sheet} host={host} session={session} leadAgent={leadAgent}
        L={L} closeSheet={closeSheet} setSheet={setSheet} showToast={showToast}
        onOpenFriendTopic={onOpenFriendTopic}
      />
      <MobileFilePreviewSheet
        open={sheet === "filePreview"} filePreviewRef={filePreview.ref}
        filePreviewData={filePreview.data} filePreviewLoading={filePreview.loading}
        filePreviewError={filePreview.error} L={L} onClose={closeSheet}
        onOpenLightbox={setLightboxImg} showToast={showToast}
      />
      <MobileInboxSheet
        open={sheet === "inbox"} hosts={host.snap.hosts} activeHost={host.activeHost}
        agents={host.agents} pendingByHost={host.pendingByHost}
        handledApprovals={host.handledApprovals} L={L} onClose={closeSheet}
        onSelectTopic={onSelectInboxTopic} setTopicApprovals={session.setTopicApprovals}
        refreshAllHostsInbox={host.refreshAllHostsInbox} showToast={showToast}
        onOpenEvolution={evo.open}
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
            onSelectInboxTopic(tid, evo.target?.hostId, mid);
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

  const [focusReq, setFocusReq] = useState<{ topicId: string; messageId: string; seq: number } | null>(null);
  const focusSeqRef = useRef(0);
  const requestFocusMessage = useCallback((topicId: string, messageId?: string | null) => {
    const trimmed = messageId?.trim();
    if (!topicId || !trimmed) {
      setFocusReq(null);
      return;
    }
    focusSeqRef.current += 1;
    setFocusReq({ topicId, messageId: trimmed, seq: focusSeqRef.current });
  }, []);
  const clearFocusMessage = useCallback((seq?: number) => {
    setFocusReq((curr) => {
      if (!curr) return null;
      if (seq !== undefined && curr.seq !== seq) return curr;
      return null;
    });
  }, []);

  const activeTopicId = session.activeTopic?.id ?? "";
  const scroll = useMobileTimelineScroll({
    activeTopicId,
    messagesTopicId: session.messagesTopicId,
    messages: session.messages,
    hasMoreMessages: session.hasMoreMessages,
    loadingOlder: session.loadingOlder,
    onLoadOlder: session.handleLoadOlderMessages,
    focusMessageId: focusReq && focusReq.topicId === activeTopicId ? focusReq.messageId : null,
    focusMessageSeq: focusReq && focusReq.topicId === activeTopicId ? focusReq.seq : 0,
    onFocusMessageHandled: clearFocusMessage,
  });
  scrollActionsRef.current = {
    capturePrependAnchor: scroll.capturePrependAnchor,
    clearPrependAnchor: scroll.clearPrependAnchor,
    pinToBottomNext: scroll.pinToBottomNext,
    resetScrollForTopic: scroll.resetScrollForTopic,
  };

  return { host, session, scroll, requestFocusMessage };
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
  lightboxImg: LightboxOpenRequest | null,
) {
  const topicImages = useMemo(
    () => collectTopicImages(session.messages, session.activeTopicId || undefined)
      .filter((img) => !isLocalGroupFile(img.src)),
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
  const timelineItems = useMemo(
    () =>
      session.messagesTopicId === session.activeTopic?.id
        ? groupTimelineItems(session.messages, {
            topicExternalKey: session.activeTopic?.externalKey,
          }).items
        : [],
    [session.messages, session.messagesTopicId, session.activeTopic?.id, session.activeTopic?.externalKey],
  );
  const status = deriveMobileShellStatus(host, session, timelineItems.length);
  return { resolvedLightbox, leadAgent, agentRuntimeMetaById, timelineItems, status };
}

function useMobileEvolutionDetail(
  activeHostId: string,
  activeHost: ReturnType<typeof useMobileHostSync>["activeHost"],
  showToast: (msg: string) => void,
  L: (zh: string, en: string) => string,
) {
  const [target, setTarget] = useState<{ approval: Approval; hostId?: string; hostName?: string } | null>(null);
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

export function MobileRelayApp({ initialPairError }: MobileRelayAppProps) {
  const [sheet, setSheet] = useState<MobileSheet>(() =>
    relayClient.getSnapshot().hosts.length === 0 ? "devices" : "none",
  );
  const [composerFocused, setComposerFocused] = useState(false);
  const [externalFillRequest, setExternalFillRequest] = useState<{ id: number; text: string } | null>(
    null,
  );
  const [lightboxImg, setLightboxImg] = useState<LightboxOpenRequest | null>(null);

  const showToast = useCallback((msg: string) => {
    if (msg) toast.info(msg, { durationMs: 2400 });
  }, []);
  const closeSheet = useCallback(() => setSheet("none"), []);

  const { host, session, scroll, requestFocusMessage } = useMobileRelayState(showToast, closeSheet);
  const L = host.i18nCtxValue.L;

  const attentionTargets = useMemo(
    () =>
      resolveTopicAttentionTargets(
        session.activeTopic,
        Object.values(session.topicApprovals),
        session.messages,
      ),
    [session.activeTopic, session.topicApprovals, session.messages],
  );
  const attentionCursorRef = useRef(0);
  useEffect(() => {
    attentionCursorRef.current = 0;
  }, [session.activeTopic?.id, attentionTargets]);
  const handleJumpAttention = useCallback(() => {
    if (!session.activeTopic?.id || attentionTargets.length === 0) return;
    const idx = attentionCursorRef.current % attentionTargets.length;
    attentionCursorRef.current = idx + 1;
    requestFocusMessage(session.activeTopic.id, attentionTargets[idx]);
  }, [session.activeTopic?.id, attentionTargets, requestFocusMessage]);

  const selectMobileTopic = session.selectTopic;
  const setHostTopics = host.setTopics;
  const activeHostId = host.activeHostId;
  const evo = useMobileEvolutionDetail(activeHostId, host.activeHost, showToast, L);
  const handleSelectInboxTopic = useCallback(
    (tid: string, hostId?: string, focusMessageId?: string) => {
      selectMobileTopic(tid, hostId);
      requestFocusMessage(tid, focusMessageId);
    },
    [selectMobileTopic, requestFocusMessage],
  );
  // Capture request host id in this callback closure so late responses after a host switch are dropped.
  const handleOpenFriendTopic = useCallback(
    (topic: Topic) => {
      openFriendTopicIfHostActive({
        requestHostId: activeHostId,
        activeHostId: relayClient.getActiveHostId(),
        topic,
        setTopics: setHostTopics,
        selectTopic: selectMobileTopic,
      });
    },
    [activeHostId, setHostTopics, selectMobileTopic],
  );

  useEffect(() => {
    if (sheet === "inbox") void host.refreshAllHostsInbox();
  }, [sheet, host.refreshAllHostsInbox]);

  const { filePreview, handleOpenFilePreview } = useMobileFilePreview(
    session.activeTopic?.id, L, setSheet,
  );
  const handleFillComposer = useCallback((text: string) => {
    setExternalFillRequest({ id: Date.now(), text });
  }, []);
  const handleRetryConnection = useCallback(() => {
    relayClient.wakeAndVerify();
    void host.loadActiveHostData();
  }, [host.loadActiveHostData]);

  const { resolvedLightbox, leadAgent, agentRuntimeMetaById, timelineItems, status } =
    useMobileRelayDerived(host, session, lightboxImg);
  const activeGroup = useMemo(() => {
    const gid = groupIdFromTopic(session.activeTopic);
    if (!gid) return null;
    return host.groupsSnapshot?.groups.find((g) => g.id === gid) ?? null;
  }, [session.activeTopic, host.groupsSnapshot]);
  const mobileGroupDeviceId = host.groupsSnapshot?.myDeviceId ?? "";
  const mobileTimelineMentionAgents = useMemo(
    () =>
      activeGroup
        ? buildGroupTimelineMentionAgents(activeGroup, mobileGroupDeviceId, host.agents)
        : host.agents,
    [activeGroup, mobileGroupDeviceId, host.agents],
  );
  const mobileComposerAgents = useMemo(
    () =>
      activeGroup
        ? buildGroupComposerAgents(activeGroup, mobileGroupDeviceId, host.agents)
        : host.agents,
    [activeGroup, mobileGroupDeviceId, host.agents],
  );

  const mobileTopicTitles = useMemo(
    () => new Map(host.topics.map((t) => [t.id, t.title])),
    [host.topics],
  );
  const mobileTopicLinkCtxValue = useMemo(
    () => ({
      topicTitles: mobileTopicTitles,
      onSelectTopic: (tid: string, messageId?: string) => {
        if (!host.topics.some((t) => t.id === tid)) {
          void host.loadActiveHostData();
        }
        if (tid !== session.activeTopic?.id) {
          selectMobileTopic(tid);
        }
        if (messageId) {
          requestFocusMessage(tid, messageId);
        }
      },
    }),
    [mobileTopicTitles, host.topics, host.loadActiveHostData, session.activeTopic?.id, selectMobileTopic, requestFocusMessage],
  );

  return (
    <I18nContext.Provider value={host.i18nCtxValue}>
      <UIStyleContext.Provider value={host.styleCtxVal}>
        <TopicLinkProvider value={mobileTopicLinkCtxValue}>
        <EvolutionDetailOpenerContext.Provider value={evo.open}>
        <div className="m-shell" style={host.viewportStyle}>
          <MobileHeader
            activeHost={host.activeHost} activeTopic={session.activeTopic} leadAgent={leadAgent}
            totalPendingCount={host.totalPendingCount} hostLoadError={host.hostLoadError}
            hostConnecting={status.hostConnecting} hostConfirmedOffline={status.hostConfirmedOffline}
            hasLoadedContent={status.hasLoadedContent} statusDismissible={status.statusDismissible}
            headerDotClass={status.headerDotClass} resolvedLocale={host.resolvedLocale} L={L}
            onOpenTopics={() => setSheet("topics")} onOpenInbox={() => setSheet("inbox")}
            onOpenTopicSettings={() => setSheet("topicSettings")} onRetryConnection={handleRetryConnection}
            onDismissStatus={() => void session.handleDismissStatus()}
            onJumpAttention={attentionTargets.length > 0 ? handleJumpAttention : undefined}
          />

          <MobileTimelineView
            activeHost={host.activeHost} activeTopic={session.activeTopic} topics={host.topics}
            agents={host.agents} mentionAgents={mobileTimelineMentionAgents}
            composerAgents={mobileComposerAgents} groupMembers={activeGroup?.members}
            harnesses={host.harnesses} agentById={host.agentById}
            worksById={session.worksById} agentRuntimeMetaById={agentRuntimeMetaById}
            activeAgentStates={session.activeAgentStates} topicApprovals={session.topicApprovals}
            timelineItems={timelineItems} hasLoadedContent={status.hasLoadedContent}
            hostConnecting={status.hostConnecting} hostConfirmedOffline={status.hostConfirmedOffline}
            hostLoadError={host.hostLoadError} messagesLoading={session.messagesLoading}
            hasMoreMessages={session.hasMoreMessages} loadingOlder={session.loadingOlder}
            showJumpToBottom={scroll.showJumpToBottom} hasUnreadBelow={scroll.hasUnreadBelow}
            composerFocused={composerFocused} totalPendingCount={host.totalPendingCount}
            effectiveActiveAgents={session.effectiveActiveAgents} recentResponderId={session.recentResponderId}
            isWorking={status.isWorking} topicQueue={session.topicQueue}
            externalFillRequest={externalFillRequest} timelineRef={scroll.timelineRef}
            timelineInnerRef={scroll.timelineInnerRef} topSentinelRef={scroll.topSentinelRef} L={L}
            onScroll={scroll.handleTimelineScroll}
            onUserScrollIntent={scroll.handleUserScrollIntent}
            onJumpToBottom={() => scroll.jumpToBottom(true)}
            onLoadOlder={() => void session.handleLoadOlderMessages()}
            onOpenDevices={() => setSheet("devices")} onOpenTopics={() => setSheet("topics")}
            onOpenInbox={() => setSheet("inbox")} onOpenNewTopic={() => setSheet("newTopic")}
            onRetryConnection={handleRetryConnection} onSelectTopic={(tid) => {
              if (!host.topics.some((t) => t.id === tid)) {
                void host.loadActiveHostData();
              }
              session.selectTopic(tid);
            }}
            onSelectFriendTopic={handleOpenFriendTopic}
            onResolveApproval={session.handleResolveApproval}
            onOpenFile={handleOpenFilePreview} onFillComposer={handleFillComposer}
            onOpenLightbox={setLightboxImg} onToast={showToast}
            onChangeAgentEfforts={session.handleChangeAgentEfforts} onQueueChange={session.setTopicQueue}
            onSend={session.handleSendMessage} onCancel={session.handleCancelTopic}
            onComposerFocusChange={setComposerFocused}
          />

          <MobileRelayOverlays
            sheet={sheet} initialPairError={initialPairError} host={host} session={session}
            leadAgent={leadAgent} filePreview={filePreview} lightboxImg={lightboxImg}
            resolvedLightbox={resolvedLightbox} L={L} closeSheet={closeSheet}
            setSheet={setSheet} setLightboxImg={setLightboxImg}
            handleOpenFilePreview={handleOpenFilePreview} showToast={showToast}
            onSelectInboxTopic={handleSelectInboxTopic}
            onOpenFriendTopic={handleOpenFriendTopic}
            evo={evo}
          />
        </div>
        </EvolutionDetailOpenerContext.Provider>
        </TopicLinkProvider>
      </UIStyleContext.Provider>
    </I18nContext.Provider>
  );
}

const MobileFriendsSheet = lazy(() => import("./MobileFriendsSheet"));
