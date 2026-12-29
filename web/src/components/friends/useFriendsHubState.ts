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
} from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import {
  syncSocialPlazaState,
  type SocialHubTab,
  type SocialSelection,
} from "../../lib/socialPlaza";
import {
  getCached,
  hasCached,
  setCached,
  subscribeCached,
  VIEW_CACHE_KEYS,
} from "../../lib/viewCache";
import type { MemberPeekTarget } from "./SocialPlazaPane";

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

export function useFriendsActions({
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

export function useSocialPlazaState(remoteMode: boolean) {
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

export function useFriendsViewModalsState() {
  const [addModalOpen, setAddModalOpen] = useState(false);
  const [createGroupOpen, setCreateGroupOpen] = useState(false);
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
    createGroupOpen,
    setCreateGroupOpen,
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

export function useFriendsViewSelection({
  agents,
  snapshot,
  plazaAvailable,
  resolvedCircles,
  activeTab,
  onActiveTabChange,
  refreshFriends,
}: {
  agents: Agent[];
  snapshot: FriendsSnapshot | null;
  plazaAvailable: boolean;
  resolvedCircles: CommunityCircle[];
  activeTab: SocialHubTab;
  onActiveTabChange: (tab: SocialHubTab) => void;
  refreshFriends: () => Promise<void>;
}) {
  const [friendSubSel, setFriendSubSel] = useState<
    { kind: "knocks" } | { kind: "friend"; deviceId: string } | null
  >(null);
  const [plazaSubSel, setPlazaSubSel] = useState<{ kind: "all" } | { kind: "circle"; circleId: string }>({
    kind: "all",
  });
  const [returnFriendId, setReturnFriendId] = useState<string | null>(null);
  const [highlightExposedCats, setHighlightExposedCats] = useState(false);

  useEffect(() => {
    if (!highlightExposedCats) return;
    const timer = window.setTimeout(() => setHighlightExposedCats(false), 3200);
    return () => window.clearTimeout(timer);
  }, [highlightExposedCats]);

  const friends = snapshot?.friends ?? [];
  const hasKnocks =
    (snapshot?.incomingRequests.length ?? 0) > 0 || (snapshot?.outgoingRequests.length ?? 0) > 0;

  const resolvedFriendSelection: SocialSelection = useMemo(() => {
    if (friendSubSel?.kind === "knocks") {
      if (hasKnocks) return friendSubSel;
      return friends[0] ? { kind: "friend", deviceId: friends[0].deviceId } : { kind: "me" };
    }
    if (friendSubSel?.kind === "friend") {
      if (friends.some((f) => f.deviceId === friendSubSel.deviceId)) return friendSubSel;
    }
    if ((snapshot?.incomingRequests.length ?? 0) > 0 && friends.length === 0) {
      return { kind: "knocks" };
    }
    return friends[0] ? { kind: "friend", deviceId: friends[0].deviceId } : { kind: "me" };
  }, [friendSubSel, friends, hasKnocks, snapshot?.incomingRequests.length]);

  const socialSelection: SocialSelection = useMemo(() => {
    if (activeTab === "me") return { kind: "me" };
    if (activeTab === "plaza") return plazaAvailable ? plazaSubSel : { kind: "me" };
    return resolvedFriendSelection;
  }, [activeTab, plazaAvailable, plazaSubSel, resolvedFriendSelection]);

  const handleSelectSocial = useCallback(
    (next: SocialSelection) => {
      if (next.kind === "me") {
        onActiveTabChange("me");
        return;
      }
      if (next.kind === "all" || next.kind === "circle") {
        setHighlightExposedCats(false);
        setPlazaSubSel(next);
        onActiveTabChange("plaza");
        return;
      }
      setHighlightExposedCats(false);
      setFriendSubSel(next);
      onActiveTabChange("friends");
    },
    [onActiveTabChange],
  );

  const selectFriendById = useCallback(
    (deviceId: string) => {
      setHighlightExposedCats(false);
      setFriendSubSel({ kind: "friend", deviceId });
      onActiveTabChange("friends");
    },
    [onActiveTabChange],
  );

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

  const handleGoToMyProfile = useCallback(
    (friendId: string) => {
      setReturnFriendId(friendId);
      setHighlightExposedCats(true);
      onActiveTabChange("me");
    },
    [onActiveTabChange],
  );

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
    setSocialSelection: handleSelectSocial,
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
