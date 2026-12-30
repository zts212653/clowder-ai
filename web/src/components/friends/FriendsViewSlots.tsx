import {
  api,
  type Agent,
  type CommunityCircle,
  type FriendCard,
  type FriendsSnapshot,
  type FriendView,
  type SocialReportTargetType,
  type SocialStateView,
} from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import type { SocialSelection } from "../../lib/socialPlaza";
import { AddFriendModal } from "./AddFriendModal";
import { FriendCardModal } from "./FriendCardModal";
import { FriendDetailPane } from "./FriendDetailPane";
import { MyProfilePane } from "./MyProfilePane";
import { SocialKnocksPane } from "./SocialKnocksPane";
import {
  SocialComposeModal,
  SocialMemberKnockModal,
  SocialProfileEditModal,
  SocialReportModal,
} from "./SocialModals";
import { SocialPlazaPane, type MemberPeekTarget } from "./SocialPlazaPane";

export interface FriendsViewModalsProps {
  plazaAvailable: boolean;
  socialState: SocialStateView | null;
  resolvedCircles: CommunityCircle[];
  activeCircleId: string;
  defaultDisplayName: string;
  snapshot: FriendsSnapshot | null;
  cardModal: FriendCard | null;
  addModalOpen: boolean;
  composeOpen: boolean;
  editProfileOpen: boolean;
  peekTarget: MemberPeekTarget | null;
  reportTarget: { targetType: SocialReportTargetType; targetId: string; label: string } | null;
  onCloseCard: () => void;
  onCloseAdd: () => void;
  onCloseCompose: () => void;
  onCloseEditProfile: () => void;
  onClosePeek: () => void;
  onCloseReport: () => void;
  onCopyText: (text: string, okText: string) => void;
  onSnapshotChange: (next: FriendsSnapshot) => void;
  onSelectFriend: (deviceId: string) => void;
  onSocialStateChange: (next: SocialStateView) => void;
  onBumpRefresh: () => void;
  onFlashNotice: (text: string, isError?: boolean) => void;
}

export function FriendsViewModals({
  plazaAvailable,
  socialState,
  resolvedCircles,
  activeCircleId,
  defaultDisplayName,
  snapshot,
  cardModal,
  addModalOpen,
  composeOpen,
  editProfileOpen,
  peekTarget,
  reportTarget,
  onCloseCard,
  onCloseAdd,
  onCloseCompose,
  onCloseEditProfile,
  onClosePeek,
  onCloseReport,
  onCopyText,
  onSnapshotChange,
  onSelectFriend,
  onSocialStateChange,
  onBumpRefresh,
  onFlashNotice,
}: FriendsViewModalsProps) {
  return (
    <>
      {cardModal && (
        <FriendCardModal card={cardModal} onCopyText={onCopyText} onClose={onCloseCard} />
      )}
      {addModalOpen && (
        <AddFriendModal
          publicRelayDisabled={Boolean(snapshot?.publicRelayDisabled && !snapshot?.relayUrl)}
          onClose={onCloseAdd}
          onCompleted={(deviceId, next) => {
            onSnapshotChange(next);
            if (deviceId) onSelectFriend(deviceId);
            onCloseAdd();
          }}
          onFlashNotice={onFlashNotice}
        />
      )}
      {plazaAvailable && composeOpen && (
        <SocialComposeModal
          circles={resolvedCircles}
          initialCircleId={activeCircleId}
          onClose={onCloseCompose}
          onCreated={onBumpRefresh}
          onFlashNotice={onFlashNotice}
        />
      )}
      {plazaAvailable && socialState && editProfileOpen && (
        <SocialProfileEditModal
          socialState={socialState}
          circles={resolvedCircles}
          defaultDisplayName={defaultDisplayName}
          onClose={onCloseEditProfile}
          onPublished={(next) => {
            onSocialStateChange(next);
            onBumpRefresh();
          }}
          onFlashNotice={onFlashNotice}
        />
      )}
      {plazaAvailable && peekTarget && (
        <SocialMemberKnockModal
          target={peekTarget}
          isFriend={Boolean(snapshot?.friends.some((f) => f.deviceId === peekTarget.deviceId))}
          onClose={onClosePeek}
          onOpenFriend={onSelectFriend}
          onCompleted={onSnapshotChange}
          onFlashNotice={onFlashNotice}
        />
      )}
      {plazaAvailable && reportTarget && (
        <SocialReportModal
          targetType={reportTarget.targetType}
          targetId={reportTarget.targetId}
          label={reportTarget.label}
          onClose={onCloseReport}
          onFlashNotice={onFlashNotice}
        />
      )}
    </>
  );
}

export interface FriendsDetailContentProps {
  plazaAvailable: boolean;
  socialState: SocialStateView | null;
  socialSelection: SocialSelection;
  selectedFriend: FriendView | null;
  resolvedCircles: CommunityCircle[];
  activeCircle: CommunityCircle | null;
  myDeviceId: string;
  remoteMode: boolean;
  agents: Agent[];
  snapshot: FriendsSnapshot | null;
  localExposedAgents: Agent[];
  defaultLocalAgent: Agent | null;
  highlightExposedCats: boolean;
  returnFriend: FriendView | null;
  refreshTick: number;
  loadingCard: boolean;
  probingId: string | null;
  openingTopicId: string | null;
  busyRequestId: string | null;
  onOpenCard: () => void;
  onCopyText: (text: string, okText: string) => void;
  onRefreshFriends: () => void;
  onSaveProfile: (patch: Parameters<typeof import("../../lib/api").api.updateFriendsProfile>[0], successText?: string) => Promise<boolean>;
  onAcceptRequest: (deviceId: string) => void;
  onRejectRequest: (deviceId: string) => void;
  onCancelRequest: (deviceId: string) => void;
  onProbe: (deviceId: string) => void;
  onOpenTopic: (deviceId: string) => void;
  onSocialStateChange: (next: SocialStateView) => void;
  onSelectSocial: (next: SocialSelection) => void;
  onSelectFriend: (deviceId: string) => void;
  onGoToMyProfile: (friendId: string) => void;
  onReturnToFriend: () => void;
  onOpenCompose: () => void;
  onOpenEditProfile: () => void;
  onPeekMember: (target: MemberPeekTarget) => void;
  onOpenReport: (targetType: SocialReportTargetType, targetId: string, label: string) => void;
  onSnapshotChange: (next: FriendsSnapshot) => void;
  onScoutInCompanion?: (promptText: string) => void | Promise<void>;
  onFlashNotice: (text: string, isError?: boolean) => void;
}

export function FriendsDetailContent({
  plazaAvailable,
  socialState,
  socialSelection,
  selectedFriend,
  resolvedCircles,
  activeCircle,
  myDeviceId,
  remoteMode,
  agents,
  snapshot,
  localExposedAgents,
  defaultLocalAgent,
  highlightExposedCats,
  returnFriend,
  refreshTick,
  loadingCard,
  probingId,
  openingTopicId,
  busyRequestId,
  onOpenCard,
  onCopyText,
  onRefreshFriends,
  onSaveProfile,
  onAcceptRequest,
  onRejectRequest,
  onCancelRequest,
  onProbe,
  onOpenTopic,
  onSocialStateChange,
  onSelectSocial,
  onSelectFriend,
  onGoToMyProfile,
  onReturnToFriend,
  onOpenCompose,
  onOpenEditProfile,
  onPeekMember,
  onOpenReport,
  onSnapshotChange,
  onScoutInCompanion,
  onFlashNotice,
}: FriendsDetailContentProps) {
  const { L } = useI18n();
  if (plazaAvailable && socialState && (socialSelection.kind === "all" || socialSelection.kind === "circle")) {
    return (
      <SocialPlazaPane
        socialState={socialState}
        circles={resolvedCircles}
        activeCircle={activeCircle}
        myDeviceId={myDeviceId}
        friends={snapshot?.friends ?? []}
        refreshTick={refreshTick}
        onSocialStateChange={onSocialStateChange}
        onOpenCompose={onOpenCompose}
        onPeekMember={onPeekMember}
        onOpenReport={onOpenReport}
        onOpenFriend={onSelectFriend}
        onGoToMe={() => onSelectSocial({ kind: "me" })}
        onScoutInCompanion={onScoutInCompanion}
        onFlashNotice={onFlashNotice}
      />
    );
  }

  if (socialSelection.kind === "knocks") {
    return (
      <SocialKnocksPane
        plazaAvailable={plazaAvailable}
        remoteMode={remoteMode}
        snapshot={snapshot}
        busyRequestId={busyRequestId}
        onAcceptRequest={onAcceptRequest}
        onRejectRequest={onRejectRequest}
        onBlockRequest={
          remoteMode
            ? undefined
            : async (deviceId) => {
                try {
                  const res = await api.blockFriend(deviceId, { report: false });
                  onSnapshotChange(res.snapshot);
                  onFlashNotice(L("已拉黑该设备，后续不再收到对方敲门", "Device blocked; future knocks dropped"));
                } catch (err) {
                  onFlashNotice(err instanceof Error ? err.message : L("拉黑失败", "Block failed"), true);
                }
              }
        }
        onCancelRequest={onCancelRequest}
      />
    );
  }

  if (socialSelection.kind === "me" || !selectedFriend) {
    return (
      <MyProfilePane
        agents={agents}
        snapshot={snapshot}
        remoteMode={remoteMode}
        plazaAvailable={plazaAvailable}
        socialState={socialState}
        circles={resolvedCircles}
        localExposedAgents={localExposedAgents}
        defaultLocalAgent={defaultLocalAgent}
        loadingCard={loadingCard}
        highlightExposedCats={highlightExposedCats}
        returnFriendName={returnFriend?.name ?? null}
        onReturnToFriend={returnFriend ? onReturnToFriend : undefined}
        onOpenCard={onOpenCard}
        onCopyText={onCopyText}
        onRefresh={onRefreshFriends}
        onSaveProfile={onSaveProfile}
        onSocialStateChange={onSocialStateChange}
        onOpenEditProfile={onOpenEditProfile}
        onFlashNotice={onFlashNotice}
      />
    );
  }

  return (
    <FriendDetailPane
      friend={selectedFriend}
      agents={agents}
      globalExposedCatIds={snapshot?.profile.exposedCatIds ?? []}
      remoteMode={remoteMode}
      fallbackRelayUrl={snapshot?.relayUrl}
      publicRelayDisabled={Boolean(snapshot?.publicRelayDisabled)}
      probing={probingId === selectedFriend.deviceId}
      openingTopic={openingTopicId === selectedFriend.deviceId}
      onProbe={onProbe}
      onOpenTopic={onOpenTopic}
      onGoToMyProfile={onGoToMyProfile}
      onCopyText={onCopyText}
      onSnapshotChange={onSnapshotChange}
      onAfterRemove={(next) => {
        onSnapshotChange(next);
        onSelectSocial(
          plazaAvailable
            ? { kind: "all" }
            : next.friends[0]
              ? { kind: "friend", deviceId: next.friends[0].deviceId }
              : { kind: "me" },
        );
      }}
      onFlashNotice={onFlashNotice}
    />
  );
}
