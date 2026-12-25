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
import { FriendsListPane } from "./friends/FriendsListPane";
import { FriendsDetailContent, FriendsViewModals } from "./friends/FriendsViewSlots";
import { ME_SELECTION } from "./friends/friendsUtils";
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
  const [selectedId, setSelectedId] = useState<string>(ME_SELECTION);
  const [socialSelection, setSocialSelection] = useState<SocialSelection>({ kind: "all" });
  const [returnFriendId, setReturnFriendId] = useState<string | null>(null);
  const [highlightExposedCats, setHighlightExposedCats] = useState(false);

  useEffect(() => {
    if (!highlightExposedCats) return;
    const timer = window.setTimeout(() => setHighlightExposedCats(false), 3200);
    return () => window.clearTimeout(timer);
  }, [highlightExposedCats]);

  useEffect(() => {
    if (!snapshot) return;
    if (selectedId !== ME_SELECTION && !snapshot.friends.some((f) => f.deviceId === selectedId)) {
      setSelectedId(snapshot.friends[0]?.deviceId ?? ME_SELECTION);
    }
    if (socialSelection.kind === "friend" && !snapshot.friends.some((f) => f.deviceId === socialSelection.deviceId)) {
      setSocialSelection({ kind: "all" });
    }
  }, [snapshot, selectedId, socialSelection]);

  const selectFriendById = useCallback((deviceId: string) => {
    setSelectedId(deviceId);
    setSocialSelection({ kind: "friend", deviceId });
  }, []);

  const activeFriendId = plazaAvailable
    ? socialSelection.kind === "friend" ? socialSelection.deviceId : null
    : selectedId === ME_SELECTION ? null : selectedId;
  const selectedFriend = useMemo(
    () => (activeFriendId && snapshot ? snapshot.friends.find((f) => f.deviceId === activeFriendId) ?? null : null),
    [snapshot, activeFriendId],
  );
  const returnFriend = useMemo(
    () => (returnFriendId ? snapshot?.friends.find((f) => f.deviceId === returnFriendId) ?? null : null),
    [snapshot, returnFriendId],
  );
  const onlineFriendsCount = useMemo(
    () => (snapshot?.friends ?? []).filter((f) => f.status !== "offline").length,
    [snapshot],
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
    setSelectedId(ME_SELECTION);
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
    selectedId,
    setSelectedId,
    socialSelection,
    setSocialSelection,
    highlightExposedCats,
    setHighlightExposedCats,
    selectFriendById,
    selectedFriend,
    returnFriend,
    onlineFriendsCount,
    localExposedAgents,
    defaultLocalAgent,
    activeCircle,
    handleGoToMyProfile,
    handleReturnToFriend,
  };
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
  const defaultAvatar = userProfile.avatar || snapshot?.profile.avatar || "";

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
      {plazaAvailable && socialState ? (
        <SocialRailPane
          snapshot={snapshot}
          socialState={socialState}
          circles={resolvedCircles}
          selection={sel.socialSelection}
          query={railQuery}
          loadingCard={actions.loadingCard}
          onQueryChange={setRailQuery}
          onSelect={(next) => {
            sel.setSocialSelection(next);
            if (next.kind === "friend") sel.setSelectedId(next.deviceId);
            if (next.kind !== "me") sel.setHighlightExposedCats(false);
          }}
          onOpenCard={() => void actions.handleOpenCard()}
          onOpenAdd={() => modals.setAddModalOpen(true)}
        />
      ) : (
        <FriendsListPane
          mobile={remoteMode}
          snapshot={snapshot}
          loading={actions.loading}
          selectedId={sel.selectedId}
          localExposedAgents={sel.localExposedAgents}
          onlineFriendsCount={sel.onlineFriendsCount}
          loadingCard={actions.loadingCard}
          busyRequestId={actions.busyRequestId}
          onSelect={(id) => {
            if (id === ME_SELECTION) {
              sel.setSelectedId(id);
              sel.setSocialSelection({ kind: "me" });
            } else {
              sel.selectFriendById(id);
              sel.setHighlightExposedCats(false);
            }
          }}
          onOpenCard={() => void actions.handleOpenCard()}
          onOpenAdd={() => modals.setAddModalOpen(true)}
          onAcceptRequest={(id) => void actions.handleAcceptRequest(id)}
          onRejectRequest={(id) => void actions.handleRejectRequest(id)}
          onCancelRequest={(id) => void actions.handleCancelRequest(id)}
        />
      )}

      <section className="friends-detail-pane">
        <div className="friends-detail-inner">
          <FriendsDetailContent
            plazaAvailable={plazaAvailable}
            socialState={socialState}
            socialSelection={sel.socialSelection}
            selectedId={sel.selectedId}
            selectedFriend={sel.selectedFriend}
            resolvedCircles={resolvedCircles}
            activeCircle={sel.activeCircle}
            myDeviceId={myDeviceId}
            defaultDisplayName={defaultDisplayName}
            defaultAvatar={defaultAvatar}
            remoteMode={remoteMode}
            agents={agents}
            snapshot={snapshot}
            localExposedAgents={sel.localExposedAgents}
            defaultLocalAgent={sel.defaultLocalAgent}
            highlightExposedCats={sel.highlightExposedCats}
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
            onSelectId={sel.setSelectedId}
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
