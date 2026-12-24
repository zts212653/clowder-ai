import { Check, Plus, QrCode, X } from "lucide-react";
import type { Agent, FriendRequestView, FriendsSnapshot, FriendView } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { useUserProfile } from "../../lib/uiStyle";
import { AVATAR_SIZE, AgentAvatar } from "../../ui/AgentAvatar";
import { HumanAvatar } from "../../ui/HumanAvatar";
import { friendCatToAgent, ME_SELECTION } from "./friendsUtils";

export interface FriendsListPaneProps {
  snapshot: FriendsSnapshot | null;
  loading: boolean;
  selectedId: string;
  localExposedAgents: Agent[];
  onlineFriendsCount: number;
  loadingCard: boolean;
  busyRequestId: string | null;
  onSelect: (id: string) => void;
  mobile?: boolean;
  onOpenCard: () => void;
  onOpenAdd: () => void;
  onAcceptRequest: (deviceId: string) => void;
  onRejectRequest: (deviceId: string) => void;
  onCancelRequest: (deviceId: string) => void;
}

function FriendsMeCard({
  snapshot,
  selected,
  localExposedAgents,
  onSelect,
}: {
  snapshot: FriendsSnapshot | null;
  selected: boolean;
  localExposedAgents: Agent[];
  onSelect: () => void;
}) {
  const { L } = useI18n();
  const { userProfile } = useUserProfile();
  const myName = userProfile.name.trim() || snapshot?.profile.displayName || L("本机名片", "My Card");
  const myAvatar = userProfile.avatar || snapshot?.profile.avatar || "";
  const statusClass = snapshot?.lanListening
    ? "is-lan"
    : snapshot?.relayConnected
      ? "is-relay"
      : "is-offline";
  const isDormant = snapshot?.activated === false;
  const lanPort = snapshot?.profile.lanEnabled && snapshot.effectiveLanPort
    ? snapshot.effectiveLanPort
    : null;

  return (
    <button
      type="button"
      className={`friends-me-card${selected ? " is-selected" : ""}`}
      onClick={onSelect}
    >
      <HumanAvatar
        name={myName}
        avatar={myAvatar}
        size={30}
        badge={<span className={`friends-status-dot ${statusClass}`} />}
      />
      <span className="friends-me-meta">
        <span className="friends-me-name" style={{ display: "block" }}>
          {myName}
        </span>
        <span className="friends-me-sub" style={{ display: "block" }}>
          {isDormant
            ? L(
                `开放 ${localExposedAgents.length} 只猫 · 按需待机`,
                `${localExposedAgents.length} exposed · Standby`,
              )
            : L(
                `开放 ${localExposedAgents.length} 只猫 · 内网 ${lanPort ?? "关"}`,
                `${localExposedAgents.length} exposed · LAN ${lanPort ?? "off"}`,
              )}
        </span>
      </span>
      <span className="friends-cat-stack">
        {localExposedAgents.slice(0, 3).map((a) => (
          <span key={a.id}>
            <AgentAvatar agent={a} size={AVATAR_SIZE.compact} />
          </span>
        ))}
      </span>
    </button>
  );
}

function IncomingRequestRow({
  req,
  busy,
  onAccept,
  onReject,
}: {
  req: FriendRequestView;
  busy: boolean;
  onAccept: () => void;
  onReject: () => void;
}) {
  const { L } = useI18n();
  return (
    <div className="friends-req-row">
      <div className="friends-req-top">
        <HumanAvatar name={req.name} avatar={req.avatar} size={30} fallbackInitial="?" />
        <div className="friends-row-meta">
          <div className="friends-row-name">{req.name}</div>
          <div className="friends-row-sub">
            {req.note ? req.note : req.friendId || req.fingerprint}
          </div>
        </div>
      </div>
      <div className="friends-req-actions">
        <button
          type="button"
          className="btn ghost btn-xs"
          disabled={busy}
          onClick={onReject}
          title={L("拒绝申请", "Decline")}
        >
          <X size={12} strokeWidth={2} />
          <span>{L("拒绝", "Decline")}</span>
        </button>
        <button
          type="button"
          className="btn primary btn-xs"
          disabled={busy}
          onClick={onAccept}
          title={L("同意加为好友", "Accept")}
        >
          <Check size={12} strokeWidth={2.2} />
          <span>{L("同意", "Accept")}</span>
        </button>
      </div>
    </div>
  );
}

function OutgoingRequestRow({
  req,
  busy,
  onCancel,
}: {
  req: FriendRequestView;
  busy: boolean;
  onCancel: () => void;
}) {
  const { L } = useI18n();
  const statusText =
    req.delivery === "mailbox"
      ? L("对方离线 · 上线后自动推送", "Offline · queued for delivery")
      : req.delivery === "local"
        ? L("等待对方上线后自动发送", "Queued locally · sends when online")
        : L("等待对方同意", "Waiting for approval");
  return (
    <div className="friends-req-row is-outgoing">
      <div className="friends-req-top">
        <HumanAvatar name={req.alias || req.name} avatar={req.avatar} size={30} fallbackInitial="?" />
        <div className="friends-row-meta">
          <div className="friends-row-name">{req.alias || req.name}</div>
          <div className="friends-row-sub">{statusText}</div>
        </div>
        <button
          type="button"
          className="btn ghost btn-xs"
          disabled={busy}
          onClick={onCancel}
          title={L("撤回申请", "Cancel request")}
        >
          {L("撤回", "Cancel")}
        </button>
      </div>
    </div>
  );
}

function FriendsContactRow({
  friend: f,
  selected,
  onSelect,
}: {
  friend: FriendView;
  selected: boolean;
  onSelect: () => void;
}) {
  const { L } = useI18n();
  const statusSub =
    f.status === "lan"
      ? `${L("内网直连", "LAN")}${f.latencyMs ? ` · ${f.latencyMs}ms` : ""}`
      : f.status === "relay"
        ? `${L("中继在线", "Relay")}${f.latencyMs ? ` · ${f.latencyMs}ms` : ""}`
        : L("离线", "Offline");

  return (
    <button
      type="button"
      className={`friends-row${selected ? " is-selected" : ""}`}
      onClick={onSelect}
    >
      <HumanAvatar
        name={f.name}
        avatar={f.avatar}
        size={34}
        fallbackInitial="?"
        badge={<span className={`friends-status-dot is-${f.status}`} />}
      />
      <span className="friends-row-meta">
        <span className="friends-row-name" style={{ display: "block" }}>
          {f.name}
        </span>
        <span className="friends-row-sub" style={{ display: "block" }}>
          {statusSub}
          {f.deviceName ? ` · ${f.deviceName}` : ""}
        </span>
      </span>
      <span className="friends-cat-stack">
        {(f.cats || []).slice(0, 3).map((c) => (
          <span key={c.id || c.name} title={`${f.name} · ${c.name}`}>
            <AgentAvatar agent={friendCatToAgent(c)} size={AVATAR_SIZE.compact} />
          </span>
        ))}
      </span>
    </button>
  );
}

export function FriendsListPane({
  snapshot,
  loading,
  selectedId,
  localExposedAgents,
  onlineFriendsCount,
  loadingCard,
  busyRequestId,
  onSelect,
  mobile = false,
  onOpenCard,
  onOpenAdd,
  onAcceptRequest,
  onRejectRequest,
  onCancelRequest,
}: FriendsListPaneProps) {
  const { L } = useI18n();
  const incoming = snapshot?.incomingRequests ?? [];
  const outgoing = snapshot?.outgoingRequests ?? [];
  const hasRequests = incoming.length > 0 || outgoing.length > 0;

  return (
    <aside className="friends-list-pane">
      {!mobile && <div className="friends-list-head">
        <h2 className="friends-list-title">{L("猫猫好友", "Cat Friends")}</h2>
        <div className="friends-head-actions">
          <button
            type="button"
            className="btn btn-sm"
            onClick={onOpenCard}
            disabled={loadingCard}
            title={L("查看我的猫咖名片", "Show my Clowder Card")}
          >
            <QrCode size={14} strokeWidth={1.85} />
          </button>
          <button type="button" className="btn primary btn-sm" onClick={onOpenAdd}>
            <Plus size={14} strokeWidth={2} />
            <span>{L("添加", "Add")}</span>
          </button>
        </div>
      </div>}

      <FriendsMeCard
        snapshot={snapshot}
        selected={selectedId === ME_SELECTION}
        localExposedAgents={localExposedAgents}
        onSelect={() => onSelect(ME_SELECTION)}
      />

      {hasRequests && (
        <div className="friends-req-section">
          <div className="friends-list-sec">
            <span>{L("新的朋友", "Friend Requests")}</span>
            {incoming.length > 0 && (
              <span className="friends-req-count">{incoming.length}</span>
            )}
          </div>
          <div className="friends-req-list">
            {incoming.map((req) => (
              <IncomingRequestRow
                key={req.deviceId}
                req={req}
                busy={busyRequestId === req.deviceId}
                onAccept={() => onAcceptRequest(req.deviceId)}
                onReject={() => onRejectRequest(req.deviceId)}
              />
            ))}
            {outgoing.map((req) => (
              <OutgoingRequestRow
                key={req.deviceId}
                req={req}
                busy={busyRequestId === req.deviceId}
                onCancel={() => onCancelRequest(req.deviceId)}
              />
            ))}
          </div>
        </div>
      )}

      <div className="friends-list-sec">
        <span>{L("联系人清单", "Contacts")}</span>
        <span>
          {onlineFriendsCount}/{snapshot?.friends.length ?? 0} {L("在线", "online")}
        </span>
      </div>

      <div className="friends-scroll">
        {loading ? (
          <div className="friends-empty-list">{L("加载中…", "Loading…")}</div>
        ) : (snapshot?.friends.length ?? 0) === 0 ? (
          <div className="friends-empty-list">
            {mobile ? L("还没有好友", "No friends yet") : L(
              "还没有好友。点右上角二维码分享你的永久猫咖号，或点「+ 添加」输入对方的猫咖号。",
              "No friends yet. Share your permanent Friend ID or click Add to send a request.",
            )}
          </div>
        ) : (
          snapshot!.friends.map((f) => (
            <FriendsContactRow
              key={f.deviceId}
              friend={f}
              selected={selectedId === f.deviceId}
              onSelect={() => onSelect(f.deviceId)}
            />
          ))
        )}
      </div>
    </aside>
  );
}
