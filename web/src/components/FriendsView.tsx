import { AlertTriangle, Shield, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  api,
  subscribeGlobalEvents,
  type Agent,
  type CommunityCircle,
  type FriendCard,
  type FriendsSnapshot,
  type FriendView,
  type SocialReportTargetType,
  type SocialStateView,
} from "../lib/api";
import { resolveFriendPrivacyEntryTarget } from "./friends/friendsUtils";
import { useI18n } from "../lib/i18n";
import {
  isSocialPlazaAvailable,
  resolveSeedCircles,
  resolveSocialPlazaMode,
  syncSocialPlazaState,
  type SocialSelection,
} from "../lib/socialPlaza";
import { toast } from "../lib/toast";
import { useUserProfile } from "../lib/uiStyle";
import {
  getCached,
  hasCached,
  setCached,
  subscribeCached,
  VIEW_CACHE_KEYS,
} from "../lib/viewCache";
import { FriendsDetailContent, FriendsViewModals } from "./friends/FriendsViewSlots";
import type { MemberPeekTarget } from "./friends/SocialPlazaPane";
import { SocialRailPane } from "./friends/SocialRailPane";
import "./FriendsView.css";
import "./friends/SocialPlaza.css";

interface FriendsViewProps {
  remoteMode?: boolean;
  agents: Agent[];
  snapshot: FriendsSnapshot | null;
  onSnapshotChange: (next: FriendsSnapshot) => void;
  onOpenFriendTopic: (deviceId: string) => void | Promise<void>;
  onScoutInCompanion?: (promptText: string) => void | Promise<void>;
}

function formatFriendProbeNotice(
  friend: FriendView,
  L: ReturnType<typeof useI18n>["L"],
): { text: string; isError: boolean } {
  if (friend.status === "lan") {
    return {
      text: L(`${friend.name}：内网直连通（${friend.latencyMs ?? 0}ms）`, `${friend.name}: LAN direct (${friend.latencyMs ?? 0}ms)`),
      isError: false,
    };
  }
  if (friend.status === "relay") {
    return {
      text: L(`${friend.name}：中继在线（${friend.latencyMs ?? 0}ms）`, `${friend.name}: Relay online (${friend.latencyMs ?? 0}ms)`),
      isError: false,
    };
  }
  return { text: L(`${friend.name}：当前离线`, `${friend.name}: Offline`), isError: true };
}

function useFriendsCardAndCopy(
  flashNotice: (text: string, isError?: boolean) => void,
  onAfterOpenCard?: () => void,
) {
  const { L } = useI18n();
  const [cardModal, setCardModal] = useState<FriendCard | null>(null);
  const [loadingCard, setLoadingCard] = useState(false);

  const handleOpenCard = useCallback(async () => {
    setLoadingCard(true);
    try {
      setCardModal(await api.getFriendCard());
      onAfterOpenCard?.();
    } catch (err) {
      flashNotice(err instanceof Error ? err.message : L("加载猫咖名片失败", "Failed to load Friend Card"), true);
    } finally {
      setLoadingCard(false);
    }
  }, [flashNotice, onAfterOpenCard, L]);

  const handleCopyText = useCallback(
    async (text: string, okText: string) => {
      try {
        await navigator.clipboard.writeText(text);
        flashNotice(okText);
      } catch {
        flashNotice(L("复制失败，请手动选中复制", "Copy failed — please copy manually"), true);
      }
    },
    [flashNotice, L],
  );

  return { cardModal, setCardModal, loadingCard, handleOpenCard, handleCopyText };
}

function useFriendsActions({
  snapshot,
  onSnapshotChange,
  onOpenFriendTopic,
  onSelectFriend,
  flashNotice,
}: {
  snapshot: FriendsSnapshot | null;
  onSnapshotChange: (next: FriendsSnapshot) => void;
  onOpenFriendTopic: (deviceId: string) => void | Promise<void>;
  onSelectFriend: (deviceId: string) => void;
  flashNotice: (text: string, isError?: boolean) => void;
}) {
  const { L } = useI18n();
  const [loading, setLoading] = useState(!snapshot);
  const [probingId, setProbingId] = useState<string | null>(null);
  const [openingTopicId, setOpeningTopicId] = useState<string | null>(null);
  const [busyRequestId, setBusyRequestId] = useState<string | null>(null);
  const refreshSeqRef = useRef(0);

  const refresh = useCallback(async () => {
    const seq = ++refreshSeqRef.current;
    try {
      const next = await api.getFriends();
      if (seq === refreshSeqRef.current) onSnapshotChange(next);
    } catch (err) {
      if (seq === refreshSeqRef.current) {
        flashNotice(err instanceof Error ? err.message : L("加载好友清单失败", "Failed to load friends"), true);
      }
    } finally {
      if (seq === refreshSeqRef.current) setLoading(false);
    }
  }, [onSnapshotChange, flashNotice, L]);

  const cardAndCopy = useFriendsCardAndCopy(
    flashNotice,
    useCallback(() => {
      if (snapshot && snapshot.activated === false) {
        void refresh();
      }
    }, [snapshot, refresh]),
  );

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const saveProfile = useCallback(
    async (patch: Parameters<typeof api.updateFriendsProfile>[0], successText?: string): Promise<boolean> => {
      try {
        onSnapshotChange(await api.updateFriendsProfile(patch));
        if (successText) flashNotice(successText);
        return true;
      } catch (err) {
        flashNotice(err instanceof Error ? err.message : L("保存失败", "Save failed"), true);
        return false;
      }
    },
    [onSnapshotChange, flashNotice, L],
  );

  const handleAcceptRequest = useCallback(
    async (deviceId: string) => {
      setBusyRequestId(deviceId);
      try {
        const res = await api.acceptFriendRequest(deviceId);
        onSnapshotChange(res.snapshot);
        onSelectFriend(res.friend.deviceId);
        flashNotice(
          res.synced
            ? L(`已同意好友「${res.friend.name}」`, `Accepted ${res.friend.name}`)
            : L(`已同意好友「${res.friend.name}」（对方上线后自动同步）`, `Accepted ${res.friend.name} (will sync when online)`),
        );
      } catch (err) {
        flashNotice(err instanceof Error ? err.message : L("同意申请失败", "Failed to accept request"), true);
      } finally {
        setBusyRequestId(null);
      }
    },
    [onSnapshotChange, onSelectFriend, flashNotice, L],
  );

  const handleRejectRequest = useCallback(
    async (deviceId: string) => {
      setBusyRequestId(deviceId);
      try {
        onSnapshotChange(await api.rejectFriendRequest(deviceId));
        flashNotice(L("已拒绝该好友申请", "Friend request declined"));
      } catch (err) {
        flashNotice(err instanceof Error ? err.message : L("操作失败", "Action failed"), true);
      } finally {
        setBusyRequestId(null);
      }
    },
    [onSnapshotChange, flashNotice, L],
  );

  const handleCancelRequest = useCallback(
    async (deviceId: string) => {
      setBusyRequestId(deviceId);
      try {
        onSnapshotChange(await api.cancelFriendRequest(deviceId));
        flashNotice(L("已撤回好友申请", "Friend request canceled"));
      } catch (err) {
        flashNotice(err instanceof Error ? err.message : L("撤回失败", "Cancel failed"), true);
      } finally {
        setBusyRequestId(null);
      }
    },
    [onSnapshotChange, flashNotice, L],
  );

  const handleProbe = useCallback(
    async (deviceId: string) => {
      setProbingId(deviceId);
      try {
        const res = await api.probeFriend(deviceId);
        onSnapshotChange(res.snapshot);
        const msg = formatFriendProbeNotice(res.friend, L);
        flashNotice(msg.text, msg.isError);
      } catch (err) {
        flashNotice(err instanceof Error ? err.message : L("测通失败", "Probe failed"), true);
      } finally {
        setProbingId(null);
      }
    },
    [onSnapshotChange, flashNotice, L],
  );

  const handleOpenTopic = useCallback(
    async (deviceId: string) => {
      setOpeningTopicId(deviceId);
      try {
        await onOpenFriendTopic(deviceId);
      } catch (err) {
        flashNotice(err instanceof Error ? err.message : L("打开对话失败", "Failed to open chat"), true);
      } finally {
        setOpeningTopicId(null);
      }
    },
    [onOpenFriendTopic, flashNotice, L],
  );

  return {
    loading,
    probingId,
    openingTopicId,
    busyRequestId,
    ...cardAndCopy,
    refresh,
    saveProfile,
    handleAcceptRequest,
    handleRejectRequest,
    handleCancelRequest,
    handleProbe,
    handleOpenTopic,
  };
}

function useSocialPlazaState(remoteMode: boolean) {
  const [socialState, setSocialState] = useState<SocialStateView | null>(() =>
    remoteMode ? null : getCached<SocialStateView>(VIEW_CACHE_KEYS.socialState) ?? null,
  );
  const [circles, setCircles] = useState<CommunityCircle[]>(() =>
    remoteMode ? [] : getCached<CommunityCircle[]>(VIEW_CACHE_KEYS.socialCircles) ?? [],
  );
  const [socialLoadFailed, setSocialLoadFailed] = useState(false);
  const [refreshTick, setRefreshTick] = useState(0);
  const epochRef = useRef(0);

  const applySocialState = useCallback(
    (next: SocialStateView) => {
      epochRef.current += 1;
      if (!remoteMode) setCached(VIEW_CACHE_KEYS.socialState, next);
      setSocialLoadFailed(false);
      setSocialState(next);
    },
    [remoteMode],
  );

  const refreshSocial = useCallback(
    async (forceLocal = hasCached(VIEW_CACHE_KEYS.socialState)) => {
      if (remoteMode) return;
      const epoch = ++epochRef.current;
      const ok = await syncSocialPlazaState({
        forceLocal,
        isStale: () => epochRef.current !== epoch,
      });
      if (!ok && epochRef.current === epoch) setSocialLoadFailed(true);
    },
    [remoteMode],
  );

  useEffect(() => {
    if (remoteMode) {
      epochRef.current += 1;
      setSocialState(null);
      setCircles([]);
      setSocialLoadFailed(false);
      return;
    }
    const unsubState = subscribeCached<SocialStateView>(VIEW_CACHE_KEYS.socialState, (next) => {
      setSocialLoadFailed(false);
      setSocialState(next);
    });
    const unsubCircles = subscribeCached<CommunityCircle[]>(VIEW_CACHE_KEYS.socialCircles, (next) => {
      setCircles(next);
    });
    void refreshSocial();
    return () => {
      epochRef.current += 1;
      unsubState();
      unsubCircles();
    };
  }, [remoteMode, refreshSocial]);

  useEffect(() => {
    if (remoteMode) return;
    return subscribeGlobalEvents({
      onSocialUpdated: () => {
        void refreshSocial(true);
        setRefreshTick((n) => n + 1);
      },
      onRelayStatusUpdated: () => {
        void refreshSocial(true);
      },
    });
  }, [remoteMode, refreshSocial]);

  const bumpRefresh = useCallback(() => {
    setRefreshTick((n) => n + 1);
    void refreshSocial(true);
  }, [refreshSocial]);

  return {
    socialState,
    setSocialState: applySocialState,
    socialLoadFailed,
    circles,
    refreshTick,
    bumpRefresh,
  };
}

function useFriendsViewModalsState() {
  const [addModalOpen, setAddModalOpen] = useState(false);
  const [composeOpen, setComposeOpen] = useState(false);
  const [editProfileOpen, setEditProfileOpen] = useState(false);
  const [peekTarget, setPeekTarget] = useState<MemberPeekTarget | null>(null);
  const [reportTarget, setReportTarget] = useState<{
    targetType: SocialReportTargetType;
    targetId: string;
    label: string;
  } | null>(null);
  return {
    addModalOpen,
    setAddModalOpen,
    composeOpen,
    setComposeOpen,
    editProfileOpen,
    setEditProfileOpen,
    peekTarget,
    setPeekTarget,
    reportTarget,
    setReportTarget,
  };
}

function useFriendsViewSelection({
  agents,
  snapshot,
  plazaAvailable,
  resolvedCircles,
  refreshFriends,
}: {
  agents: Agent[];
  snapshot: FriendsSnapshot | null;
  plazaAvailable: boolean;
  resolvedCircles: CommunityCircle[];
  refreshFriends: () => Promise<void>;
}) {
  const [rawSelection, setSocialSelection] = useState<SocialSelection>({ kind: "all" });
  const [returnFriendId, setReturnFriendId] = useState<string | null>(null);
  const [highlightExposedCats, setHighlightExposedCats] = useState(false);

  const socialSelection: SocialSelection =
    !plazaAvailable && (rawSelection.kind === "all" || rawSelection.kind === "circle")
      ? { kind: "me" }
      : rawSelection;

  useEffect(() => {
    if (!highlightExposedCats) return;
    const timer = window.setTimeout(() => setHighlightExposedCats(false), 3200);
    return () => window.clearTimeout(timer);
  }, [highlightExposedCats]);

  useEffect(() => {
    if (!snapshot) return;
    if (rawSelection.kind === "friend" && !snapshot.friends.some((f) => f.deviceId === rawSelection.deviceId)) {
      setSocialSelection(
        plazaAvailable
          ? { kind: "all" }
          : snapshot.friends[0]
            ? { kind: "friend", deviceId: snapshot.friends[0].deviceId }
            : { kind: "me" },
      );
    }
  }, [snapshot, rawSelection, plazaAvailable]);

  const selectFriendById = useCallback((deviceId: string) => {
    setSocialSelection({ kind: "friend", deviceId });
  }, []);

  const selectedFriend = useMemo(
    () =>
      socialSelection.kind === "friend" && snapshot
        ? snapshot.friends.find((f) => f.deviceId === socialSelection.deviceId) ?? null
        : null,
    [snapshot, socialSelection],
  );
  const returnFriend = useMemo(
    () => (returnFriendId ? snapshot?.friends.find((f) => f.deviceId === returnFriendId) ?? null : null),
    [snapshot, returnFriendId],
  );
  const localExposedAgents = useMemo(() => {
    const ids = new Set(snapshot?.profile.exposedCatIds ?? []);
    return agents.filter((a) => ids.has(a.id));
  }, [agents, snapshot]);
  const defaultLocalAgent = useMemo(
    () => agents.find((a) => a.id === snapshot?.profile.defaultCatId) ?? localExposedAgents[0] ?? agents[0] ?? null,
    [agents, localExposedAgents, snapshot],
  );
  const activeCircle = useMemo(
    () =>
      socialSelection.kind === "circle"
        ? resolvedCircles.find((c) => c.id === socialSelection.circleId) ?? resolvedCircles[0] ?? null
        : null,
    [socialSelection, resolvedCircles],
  );

  const handleGoToMyProfile = useCallback((friendId: string) => {
    setReturnFriendId(friendId);
    setHighlightExposedCats(true);
    setSocialSelection({ kind: "me" });
  }, []);

  const handleReturnToFriend = useCallback(() => {
    const target = returnFriendId;
    setReturnFriendId(null);
    setHighlightExposedCats(false);
    if (target) {
      selectFriendById(target);
      void refreshFriends();
    }
  }, [returnFriendId, selectFriendById, refreshFriends]);

  return {
    socialSelection,
    setSocialSelection,
    highlightExposedCats,
    setHighlightExposedCats,
    selectFriendById,
    selectedFriend,
    returnFriend,
    localExposedAgents,
    defaultLocalAgent,
    activeCircle,
    handleGoToMyProfile,
    handleReturnToFriend,
  };
}

function FriendsEntryNotice({
  exposedAgents,
  autoAllowFriends,
  hasFriends,
  onOpenPrivacy,
  onDismiss,
}: {
  exposedAgents: Agent[];
  autoAllowFriends: Array<{ deviceId: string; name: string }>;
  hasFriends: boolean;
  onOpenPrivacy: () => void;
  onDismiss: () => void;
}) {
  const { L } = useI18n();
  const catNames = exposedAgents.map((a) => a.displayName || a.name);
  const shownCats =
    catNames.length === 0
      ? L("暂未开放接待猫", "None yet")
      : catNames.length <= 3
        ? catNames.join("、")
        : L(`${catNames.slice(0, 3).join("、")} 等 ${catNames.length} 只`, `${catNames.slice(0, 3).join(", ")} +${catNames.length - 3}`);
  const autoNames =
    autoAllowFriends.length <= 2
      ? autoAllowFriends.map((f) => f.name).join("、")
      : L(
          `${autoAllowFriends.slice(0, 2).map((f) => f.name).join("、")} 等 ${autoAllowFriends.length} 位`,
          `${autoAllowFriends.slice(0, 2).map((f) => f.name).join(", ")} +${autoAllowFriends.length - 2}`,
        );

  return (
    <div className="friends-entry-notice" role="region" aria-label={L("好友隐私说明", "Friend privacy notice")}>
      <span className="friends-entry-notice-ico" aria-hidden="true">
        <Shield size={15} strokeWidth={1.9} />
      </span>
      <div className="friends-entry-notice-body">
        <div className="friends-entry-notice-line">
          <strong>{L("对好友开放的猫：", "Cats open to friends: ")}</strong>
          <span>{shownCats}</span>
        </div>
        <div className="friends-entry-notice-sub">
          {L(
            "你本人直接发送的消息无需确认；本机猫向好友代发消息或文件默认「发送前问我」，可按好友单独设置。",
            "Direct messages you send need no confirmation. Messages and files relayed by local cats default to \"Ask before sending\" and can be configured per friend.",
          )}
        </div>
        {autoAllowFriends.length > 0 && (
          <div className="friends-entry-notice-warn">
            <AlertTriangle size={12} strokeWidth={2.15} aria-hidden="true" />
            <span>
              {L(
                `当前有 ${autoAllowFriends.length} 位好友（${autoNames}）为「自动放行」，建议前往「好友隐私」核对。`,
                `${autoAllowFriends.length} friend(s) (${autoNames}) currently use "Automatic" — please review in Friend Privacy.`,
              )}
            </span>
          </div>
        )}
      </div>
      <div className="friends-entry-notice-actions">
        <button type="button" className="btn btn-sm" onClick={onOpenPrivacy}>
          {hasFriends ? L("好友隐私", "Friend Privacy") : L("开放猫设置", "Exposed Cats")}
        </button>
        <button
          type="button"
          className="icon-btn"
          onClick={onDismiss}
          aria-label={L("关闭提示", "Dismiss notice")}
          title={L("关闭提示", "Dismiss notice")}
        >
          <X size={14} strokeWidth={1.9} />
        </button>
      </div>
    </div>
  );
}

export function FriendsView({
  remoteMode = false,
  agents,
  snapshot,
  onSnapshotChange,
  onOpenFriendTopic,
  onScoutInCompanion,
}: FriendsViewProps) {
  const { resolvedLocale } = useI18n();
  const { userProfile } = useUserProfile();
  const [railQuery, setRailQuery] = useState("");
  const [entryNoticeDismissed, setEntryNoticeDismissed] = useState(false);
  const [focusPrivacyTick, setFocusPrivacyTick] = useState(0);
  const modals = useFriendsViewModalsState();

  const flashNotice = useCallback((text: string, isError = false) => {
    if (isError) toast.error(text);
    else toast.success(text);
  }, []);

  const { socialState, setSocialState, socialLoadFailed, circles, refreshTick, bumpRefresh } =
    useSocialPlazaState(remoteMode);
  const plazaMode = resolveSocialPlazaMode(remoteMode, socialState, socialLoadFailed);
  const plazaAvailable = isSocialPlazaAvailable(remoteMode, socialState);
  const resolvedCircles = useMemo(() => resolveSeedCircles(circles, resolvedLocale), [circles, resolvedLocale]);
  const selectFriendRef = useRef<(id: string) => void>(() => {});
  const actions = useFriendsActions({
    snapshot,
    onSnapshotChange,
    onOpenFriendTopic,
    onSelectFriend: (id) => selectFriendRef.current(id),
    flashNotice,
  });

  const sel = useFriendsViewSelection({
    agents,
    snapshot,
    plazaAvailable,
    resolvedCircles,
    refreshFriends: actions.refresh,
  });
  selectFriendRef.current = sel.selectFriendById;

  const myDeviceId = socialState?.deviceId || snapshot?.deviceId || "";
  const defaultDisplayName = userProfile.name.trim() || snapshot?.profile.displayName || "";
  const privacyEntryTarget = useMemo(
    () => resolveFriendPrivacyEntryTarget(snapshot?.friends ?? [], sel.selectedFriend?.deviceId ?? null),
    [snapshot?.friends, sel.selectedFriend?.deviceId],
  );
  const handleOpenFriendPrivacy = useCallback(() => {
    if (privacyEntryTarget.targetFriendId) {
      sel.selectFriendById(privacyEntryTarget.targetFriendId);
      setFocusPrivacyTick((n) => n + 1);
      return;
    }
    sel.setHighlightExposedCats(true);
    sel.setSocialSelection({ kind: "me" });
  }, [privacyEntryTarget.targetFriendId, sel]);

  if (plazaMode === "loading") {
    return (
      <div className="friends-view" aria-busy="true">
        <aside className="social-rail" aria-hidden="true" />
        <section className="friends-detail-pane" aria-hidden="true" />
      </div>
    );
  }

  return (
    <div className="friends-view">
      <SocialRailPane
        snapshot={snapshot}
        socialState={socialState}
        plazaAvailable={plazaAvailable}
        loading={actions.loading}
        mobile={remoteMode}
        circles={resolvedCircles}
        selection={sel.socialSelection}
        query={railQuery}
        loadingCard={actions.loadingCard}
        onQueryChange={setRailQuery}
        onSelect={(next) => {
          sel.setSocialSelection(next);
          if (next.kind !== "me") sel.setHighlightExposedCats(false);
        }}
        onOpenCard={() => void actions.handleOpenCard()}
        onOpenAdd={() => modals.setAddModalOpen(true)}
      />

      <section className="friends-detail-pane">
        <div className="friends-detail-inner">
          {!entryNoticeDismissed && snapshot && (
            <FriendsEntryNotice
              exposedAgents={sel.localExposedAgents}
              autoAllowFriends={privacyEntryTarget.autoAllowFriends}
              hasFriends={snapshot.friends.length > 0}
              onOpenPrivacy={handleOpenFriendPrivacy}
              onDismiss={() => setEntryNoticeDismissed(true)}
            />
          )}
          <FriendsDetailContent
            plazaAvailable={plazaAvailable}
            socialState={socialState}
            socialSelection={sel.socialSelection}
            selectedFriend={sel.selectedFriend}
            resolvedCircles={resolvedCircles}
            activeCircle={sel.activeCircle}
            myDeviceId={myDeviceId}
            remoteMode={remoteMode}
            agents={agents}
            snapshot={snapshot}
            localExposedAgents={sel.localExposedAgents}
            defaultLocalAgent={sel.defaultLocalAgent}
            highlightExposedCats={sel.highlightExposedCats}
            focusPrivacyTick={focusPrivacyTick}
            returnFriend={sel.returnFriend}
            refreshTick={refreshTick}
            loadingCard={actions.loadingCard}
            probingId={actions.probingId}
            openingTopicId={actions.openingTopicId}
            busyRequestId={actions.busyRequestId}
            onOpenCard={() => void actions.handleOpenCard()}
            onCopyText={(text, ok) => void actions.handleCopyText(text, ok)}
            onRefreshFriends={() => void actions.refresh()}
            onSaveProfile={actions.saveProfile}
            onAcceptRequest={(id) => void actions.handleAcceptRequest(id)}
            onRejectRequest={(id) => void actions.handleRejectRequest(id)}
            onCancelRequest={(id) => void actions.handleCancelRequest(id)}
            onProbe={(id) => void actions.handleProbe(id)}
            onOpenTopic={(id) => void actions.handleOpenTopic(id)}
            onSocialStateChange={setSocialState}
            onSelectSocial={sel.setSocialSelection}
            onSelectFriend={sel.selectFriendById}
            onGoToMyProfile={sel.handleGoToMyProfile}
            onReturnToFriend={sel.handleReturnToFriend}
            onOpenCompose={() => modals.setComposeOpen(true)}
            onOpenEditProfile={() => modals.setEditProfileOpen(true)}
            onPeekMember={modals.setPeekTarget}
            onOpenReport={(targetType, targetId, label) => modals.setReportTarget({ targetType, targetId, label })}
            onSnapshotChange={onSnapshotChange}
            onScoutInCompanion={onScoutInCompanion}
            onFlashNotice={flashNotice}
          />
        </div>
      </section>

      <FriendsViewModals
        plazaAvailable={plazaAvailable}
        socialState={socialState}
        resolvedCircles={resolvedCircles}
        activeCircleId={sel.activeCircle?.id || resolvedCircles[0]?.id || "rsi"}
        defaultDisplayName={defaultDisplayName}
        snapshot={snapshot}
        cardModal={actions.cardModal}
        addModalOpen={modals.addModalOpen}
        composeOpen={modals.composeOpen}
        editProfileOpen={modals.editProfileOpen}
        peekTarget={modals.peekTarget}
        reportTarget={modals.reportTarget}
        onCloseCard={() => actions.setCardModal(null)}
        onCloseAdd={() => modals.setAddModalOpen(false)}
        onCloseCompose={() => modals.setComposeOpen(false)}
        onCloseEditProfile={() => modals.setEditProfileOpen(false)}
        onClosePeek={() => modals.setPeekTarget(null)}
        onCloseReport={() => modals.setReportTarget(null)}
        onCopyText={(text, ok) => void actions.handleCopyText(text, ok)}
        onSnapshotChange={onSnapshotChange}
        onSelectFriend={sel.selectFriendById}
        onSocialStateChange={setSocialState}
        onBumpRefresh={bumpRefresh}
        onFlashNotice={flashNotice}
      />
    </div>
  );
}
