import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, type Agent, type FriendCard, type FriendsSnapshot, type FriendView } from "../lib/api";
import { useI18n } from "../lib/i18n";
import { toast } from "../lib/toast";
import { AddFriendModal } from "./friends/AddFriendModal";
import { FriendCardModal } from "./friends/FriendCardModal";
import { FriendDetailPane } from "./friends/FriendDetailPane";
import { FriendsListPane } from "./friends/FriendsListPane";
import { ME_SELECTION } from "./friends/friendsUtils";
import { MyProfilePane } from "./friends/MyProfilePane";
import "./FriendsView.css";

interface FriendsViewProps {
  remoteMode?: boolean;
  agents: Agent[];
  snapshot: FriendsSnapshot | null;
  onSnapshotChange: (next: FriendsSnapshot) => void;
  onOpenFriendTopic: (deviceId: string) => void | Promise<void>;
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

  useEffect(() => { void refresh(); }, [refresh]);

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
    loading, probingId, openingTopicId, busyRequestId, ...cardAndCopy,
    refresh, saveProfile, handleAcceptRequest, handleRejectRequest, handleCancelRequest, handleProbe, handleOpenTopic,
  };
}

export function FriendsView({ remoteMode = false, agents, snapshot, onSnapshotChange, onOpenFriendTopic }: FriendsViewProps) {
  const [selectedId, setSelectedId] = useState<string>(ME_SELECTION);
  const [addModalOpen, setAddModalOpen] = useState(false);
  const [returnFriendId, setReturnFriendId] = useState<string | null>(null);
  const [highlightExposedCats, setHighlightExposedCats] = useState(false);

  const flashNotice = useCallback((text: string, isError = false) => {
    if (isError) toast.error(text);
    else toast.success(text);
  }, []);
  useEffect(() => {
    if (!highlightExposedCats) return;
    const timer = window.setTimeout(() => setHighlightExposedCats(false), 3200);
    return () => window.clearTimeout(timer);
  }, [highlightExposedCats]);

  const actions = useFriendsActions({
    snapshot,
    onSnapshotChange,
    onOpenFriendTopic,
    onSelectFriend: setSelectedId,
    flashNotice,
  });

  useEffect(() => {
    if (!snapshot) return;
    if (selectedId !== ME_SELECTION && !snapshot.friends.some((f) => f.deviceId === selectedId)) {
      setSelectedId(snapshot.friends[0]?.deviceId ?? ME_SELECTION);
    }
  }, [snapshot, selectedId]);

  const selectedFriend: FriendView | null = useMemo(
    () => (!snapshot || selectedId === ME_SELECTION ? null : snapshot.friends.find((f) => f.deviceId === selectedId) ?? null),
    [snapshot, selectedId],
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
    const matched = agents.filter((a) => ids.has(a.id));
    return matched.length > 0 ? matched : [];
  }, [agents, snapshot]);
  const defaultLocalAgent = useMemo(() => {
    const defId = snapshot?.profile.defaultCatId;
    return agents.find((a) => a.id === defId) ?? localExposedAgents[0] ?? agents[0] ?? null;
  }, [agents, localExposedAgents, snapshot]);

  const handleGoToMyProfile = useCallback((friendId: string) => {
    setReturnFriendId(friendId);
    setHighlightExposedCats(true);
    setSelectedId(ME_SELECTION);
  }, []);

  const handleReturnToFriend = useCallback(() => {
    const target = returnFriendId;
    setReturnFriendId(null);
    setHighlightExposedCats(false);
    if (target) {
      setSelectedId(target);
      void actions.refresh();
    }
  }, [returnFriendId, actions]);

  return (
    <div className="friends-view">
      <FriendsListPane
        mobile={remoteMode}
        snapshot={snapshot}
        loading={actions.loading}
        selectedId={selectedId}
        localExposedAgents={localExposedAgents}
        onlineFriendsCount={onlineFriendsCount}
        loadingCard={actions.loadingCard}
        busyRequestId={actions.busyRequestId}
        onSelect={(id) => {
          setSelectedId(id);
          if (id !== ME_SELECTION) {
            setHighlightExposedCats(false);
          }
        }}
        onOpenCard={() => void actions.handleOpenCard()}
        onOpenAdd={() => setAddModalOpen(true)}
        onAcceptRequest={(id) => void actions.handleAcceptRequest(id)}
        onRejectRequest={(id) => void actions.handleRejectRequest(id)}
        onCancelRequest={(id) => void actions.handleCancelRequest(id)}
      />
      <section className="friends-detail-pane">
        <div className="friends-detail-inner">
          {selectedId === ME_SELECTION || !selectedFriend ? (
            <MyProfilePane
              agents={agents}
              snapshot={snapshot}
              remoteMode={remoteMode}
              localExposedAgents={localExposedAgents}
              defaultLocalAgent={defaultLocalAgent}
              loadingCard={actions.loadingCard}
              highlightExposedCats={highlightExposedCats}
              returnFriendName={returnFriend?.name ?? null}
              onReturnToFriend={returnFriend ? handleReturnToFriend : undefined}
              onOpenCard={() => void actions.handleOpenCard()}
              onCopyText={(text, ok) => void actions.handleCopyText(text, ok)}
              onRefresh={() => void actions.refresh()}
              onSaveProfile={actions.saveProfile}
              onFlashNotice={flashNotice}
            />
          ) : (
            <FriendDetailPane
              friend={selectedFriend}
              agents={agents}
              globalExposedCatIds={snapshot?.profile.exposedCatIds ?? []}
              remoteMode={remoteMode}
              fallbackRelayUrl={snapshot?.relayUrl}
              publicRelayDisabled={Boolean(snapshot?.publicRelayDisabled)}
              probing={actions.probingId === selectedFriend.deviceId}
              openingTopic={actions.openingTopicId === selectedFriend.deviceId}
              onProbe={(id) => void actions.handleProbe(id)}
              onOpenTopic={(id) => void actions.handleOpenTopic(id)}
              onGoToMyProfile={handleGoToMyProfile}
              onCopyText={(text, ok) => void actions.handleCopyText(text, ok)}
              onSnapshotChange={onSnapshotChange}
              onAfterRemove={(next) => { onSnapshotChange(next); setSelectedId(next.friends[0]?.deviceId ?? ME_SELECTION); }}
              onFlashNotice={flashNotice}
            />
          )}
        </div>
      </section>
      {actions.cardModal && (
        <FriendCardModal
          card={actions.cardModal}
          onCopyText={(text, ok) => void actions.handleCopyText(text, ok)}
          onClose={() => actions.setCardModal(null)}
        />
      )}
      {addModalOpen && (
        <AddFriendModal
          publicRelayDisabled={Boolean(snapshot?.publicRelayDisabled)}
          onClose={() => setAddModalOpen(false)}
          onCompleted={(deviceId, next) => {
            onSnapshotChange(next);
            if (deviceId) setSelectedId(deviceId);
            setAddModalOpen(false);
          }}
          onFlashNotice={flashNotice}
        />
      )}
    </div>
  );
}
