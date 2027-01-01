import { Inbox, LayoutGrid, Users } from "lucide-react";
import { Suspense, lazy, useCallback, useEffect, useRef, useState } from "react";
import { api, groupIdFromTopic, isGroupTopic, type Agent, type Approval } from "../../lib/api";
import { useFriendChatOpener } from "../../hooks/useFriendChatOpener";
import { openFriendTopicIfHostActive, type FriendThreadPeer } from "../../lib/friendPrivacy";
import { relayClient } from "../../lib/relayClient";
import type { LightboxOpenRequest, resolveLightboxGallery } from "../../lib/topicImages";
import { ChatBubbleIcon } from "../../ui/ChatBubbleIcon";
import { GlobalToast } from "../../ui/GlobalToast";
import type { EvolutionDetailOpenOptions } from "../EvolutionApprovalParts";

const EvolutionDetailModal = lazy(() =>
  import("../EvolutionDetailModal").then((m) => ({ default: m.EvolutionDetailModal })),
);
import { ImageLightbox } from "../markdown/FilePreviewModal";
import { MobileDevicesSheet } from "./MobileDevicesSheet";
import { MobileFilePreviewSheet, type FilePreviewState } from "./MobileFilePreviewSheet";
import { MobileNewTopicSheet, MobileTopicSettingsSheet, type MobileTopicSettingsSheetProps } from "./MobileTopicSettingsSheet";
import type { MobileSheet, MobileTab } from "./mobileTypes";
import type { useMobileHostSync } from "./useMobileHostSync";
import type { useMobileTopicSession } from "./useMobileTopicSession";

export function useMobileEvolutionDetail(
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

export function useMobileFriendChatOpener(opts: {
  host: ReturnType<typeof useMobileHostSync>;
  openTopic: (topicId: string) => void;
  showToast: (msg: string) => void;
  L: (zh: string, en: string) => string;
}) {
  return useFriendChatOpener({
    L: opts.L,
    onError: opts.showToast,
    onOpened: (topic, requestHostId) => {
      const opened = openFriendTopicIfHostActive({
        requestHostId,
        activeHostId: relayClient.getActiveHostId(),
        topic,
        setTopics: opts.host.setTopics,
        selectTopic: opts.openTopic,
      });
      if (opened && isGroupTopic(topic)) {
        const gid = groupIdFromTopic(topic);
        if (gid && !opts.host.groupsSnapshot?.groups.some((g) => g.id === gid)) {
          void api.getGroups().then((snap) => {
            if (relayClient.getActiveHostId() === requestHostId) opts.host.setGroupsSnapshot(snap);
          }).catch(() => {});
        }
      }
    },
  });
}

export function MobileTabBar({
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
        <ChatBubbleIcon size={19} strokeWidth={1.85} />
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

export interface MobileRelayOverlaysProps {
  sheet: MobileSheet;
  initialPairError?: string;
  host: ReturnType<typeof useMobileHostSync>;
  session: ReturnType<typeof useMobileTopicSession>;
  leadAgent: Agent | undefined;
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
  onSelectRelated: MobileTopicSettingsSheetProps["onSelectTopic"];
  onSelectTopic: (tid: string, hostId?: string, focusMessageId?: string) => void;
  friendPeer?: FriendThreadPeer;
  openingFriendDeviceId?: string | null;
  onOpenFriendChat?: (deviceId: string) => Promise<boolean>;
}

export function MobileRelayOverlays(props: MobileRelayOverlaysProps) {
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
        friendPeer={props.friendPeer}
        openingFriend={Boolean(props.friendPeer?.kind === "friend" && props.openingFriendDeviceId === props.friendPeer.deviceId)}
        hostOnline={Boolean(host.activeHost?.online)}
        onOpenFriendChat={props.onOpenFriendChat}
        onClose={closeSheet} setTopics={host.setTopics}
        onSelectTopic={props.onSelectRelated} onArchivedFallback={onArchivedFallback}
        showToast={showToast}
      />
      <MobileFilePreviewSheet
        open={sheet === "filePreview"} filePreviewRef={filePreview.ref}
        filePreviewData={filePreview.data} filePreviewLoading={filePreview.loading}
        filePreviewError={filePreview.error} L={L} onClose={closeSheet}
        onOpenLightbox={setLightboxImg} showToast={showToast}
      />
      {evo.target && (
        <Suspense fallback={null}>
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
        </Suspense>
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
