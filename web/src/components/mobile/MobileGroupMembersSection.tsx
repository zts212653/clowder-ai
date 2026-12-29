import { Check, Crown, UserMinus, UserPlus } from "lucide-react";
import {
  groupCatToAgent,
  type CatGroupMember,
  type CatGroupView,
  type FriendView,
} from "../../lib/api";
import { resolveGroupMemberOwnerTags } from "../../lib/groupMentions";
import { useI18n } from "../../lib/i18n";
import { AVATAR_SIZE, AgentAvatar } from "../../ui/AgentAvatar";
import { HumanAvatar } from "../../ui/HumanAvatar";

export type MobileMemberAction = {
  kind: "kick" | "transfer";
  deviceId: string;
  label: string;
};

function MobileGroupMemberRow({
  member,
  label,
  isMe,
  isMemberOwner,
  isOwner,
  activeAction,
  busy,
  onSelectMemberAction,
  onConfirmMemberAction,
}: {
  member: CatGroupMember;
  label: string;
  isMe: boolean;
  isMemberOwner: boolean;
  isOwner: boolean;
  activeAction: MobileMemberAction | null;
  busy: boolean;
  onSelectMemberAction: (action: MobileMemberAction | null) => void;
  onConfirmMemberAction: () => void;
}) {
  const { L } = useI18n();
  return (
    <div className="m-fr-member-block">
      <div className="m-fr-member-top">
        <HumanAvatar
          name={label}
          avatar={member.avatar}
          size={26}
          badge={<span className={`m-fr-status-dot${member.online || isMe ? " is-online" : ""}`} />}
        />
        <span className="m-bs-row-title m-fr-member-name">
          {label}
          {isMe ? L("（我）", " (You)") : ""}
        </span>
        {isMemberOwner && (
          <span className="m-fr-owner-tag">{L("群主", "Owner")}</span>
        )}
        <span className="m-bs-row-sub">
          {member.online || isMe ? L("在线", "Online") : L("离线", "Offline")}
        </span>
        {isOwner && !isMe && (
          <div className="m-fr-member-acts">
            <button
              type="button"
              className="m-fr-member-act-btn"
              disabled={busy}
              aria-label={L(`将群主转让给 ${label}`, `Transfer ownership to ${label}`)}
              onClick={() =>
                onSelectMemberAction({ kind: "transfer", deviceId: member.deviceId, label })
              }
            >
              <Crown size={14} />
            </button>
            <button
              type="button"
              className="m-fr-member-act-btn is-danger"
              disabled={busy}
              aria-label={L(`将 ${label} 移出群聊`, `Remove ${label}`)}
              onClick={() =>
                onSelectMemberAction({ kind: "kick", deviceId: member.deviceId, label })
              }
            >
              <UserMinus size={14} />
            </button>
          </div>
        )}
      </div>
      <div className="m-fr-chip-wrap">
        {member.cats.length > 0 ? (
          member.cats.map((c) => (
            <span key={`${member.deviceId}-${c.id || c.name}`} className="m-fr-cat-chip">
              <AgentAvatar agent={groupCatToAgent(c)} size={AVATAR_SIZE.compact} />
              <span>{c.name}</span>
            </span>
          ))
        ) : (
          <span className="m-bs-row-sub">{L("未带猫", "No cats")}</span>
        )}
      </div>
      {activeAction && (
        <div className="m-fr-member-confirm">
          <span className="m-bs-row-sub">
            {activeAction.kind === "kick"
              ? L(`确认将「${activeAction.label}」移出群聊？`, `Remove "${activeAction.label}" from group?`)
              : L(`确认将群主转让给「${activeAction.label}」？`, `Transfer ownership to "${activeAction.label}"?`)}
          </span>
          <div className="m-fr-leave-acts">
            <button
              type="button"
              className="btn ghost btn-sm"
              disabled={busy}
              onClick={() => onSelectMemberAction(null)}
            >
              {L("取消", "Cancel")}
            </button>
            <button
              type="button"
              className={`btn btn-sm ${activeAction.kind === "kick" ? "danger" : "primary"}`}
              disabled={busy}
              onClick={onConfirmMemberAction}
            >
              {activeAction.kind === "kick"
                ? busy
                  ? L("移出中…", "Removing…")
                  : L("确认移出", "Remove")
                : busy
                  ? L("转让中…", "Transferring…")
                  : L("确认转让", "Transfer")}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

export function GroupMembersDrawerSection({
  group,
  myDeviceId,
  isDirect,
  isOwner,
  invitableFriends,
  inviteOpen,
  pickedInvite,
  pendingMemberAction,
  busy,
  onToggleInviteOpen,
  onTogglePickFriend,
  onInviteSubmit,
  onSelectMemberAction,
  onConfirmMemberAction,
}: {
  group: CatGroupView;
  myDeviceId: string;
  isDirect: boolean;
  isOwner: boolean;
  invitableFriends: FriendView[];
  inviteOpen: boolean;
  pickedInvite: Record<string, boolean>;
  pendingMemberAction: MobileMemberAction | null;
  busy: boolean;
  onToggleInviteOpen: () => void;
  onTogglePickFriend: (deviceId: string) => void;
  onInviteSubmit: () => void;
  onSelectMemberAction: (action: MobileMemberAction | null) => void;
  onConfirmMemberAction: () => void;
}) {
  const { L } = useI18n();
  const ownerTags = resolveGroupMemberOwnerTags(group.members);
  const ownerId = !isDirect ? (group.ownerDeviceId?.trim() ?? "") : "";
  const pickedCount = Object.values(pickedInvite).filter(Boolean).length;
  return (
    <>
      <div className="m-bs-sec">
        <span>
          {isDirect
            ? L("对话双方与猫", "Participants & Cats")
            : L(`群成员与猫 · ${group.members.length}`, `Members & Cats · ${group.members.length}`)}
        </span>
        {!isDirect && invitableFriends.length > 0 && (
          <button type="button" className="m-fr-link-btn" onClick={onToggleInviteOpen}>
            {inviteOpen ? L("收起", "Hide") : L("+ 拉好友", "+ Invite")}
          </button>
        )}
      </div>

      {!isDirect && inviteOpen && invitableFriends.length > 0 && (
        <div className="m-bs-group">
          {invitableFriends.map((f, idx) => {
            const picked = Boolean(pickedInvite[f.deviceId]);
            return (
              <div key={f.deviceId}>
                {idx > 0 && <div className="m-bs-div" />}
                <button
                  type="button"
                  className={`m-bs-row${picked ? " is-selected" : ""}`}
                  onClick={() => onTogglePickFriend(f.deviceId)}
                >
                  <HumanAvatar name={f.name} avatar={f.avatar} size={28} />
                  <span className="m-bs-row-main">
                    <span className="m-bs-row-title">{f.name}</span>
                    <span className="m-bs-row-sub">
                      {f.status === "offline"
                        ? L("离线（上线自动入群）", "Offline (auto-joins online)")
                        : L("在线", "Online")}
                    </span>
                  </span>
                  {picked && <Check size={15} className="m-check-ico" />}
                </button>
              </div>
            );
          })}
          <div className="m-fr-sheet-sec">
            <button
              type="button"
              className="btn primary m-fr-sheet-cta"
              disabled={busy || pickedCount === 0}
              onClick={onInviteSubmit}
            >
              <UserPlus size={14} />
              <span>{L(`邀请所选 (${pickedCount})`, `Invite (${pickedCount})`)}</span>
            </button>
          </div>
        </div>
      )}

      <div className="m-bs-group">
        {group.members.map((m, idx) => {
          const isMe = m.deviceId === myDeviceId;
          const isMemberOwner = Boolean(ownerId && m.deviceId === ownerId);
          const label = ownerTags.get(m.deviceId.trim()) ?? (m.displayName || m.deviceId.slice(0, 8));
          const activeAction =
            pendingMemberAction && pendingMemberAction.deviceId === m.deviceId
              ? pendingMemberAction
              : null;
          return (
            <div key={m.deviceId}>
              {idx > 0 && <div className="m-bs-div" />}
              <MobileGroupMemberRow
                member={m}
                label={label}
                isMe={isMe}
                isMemberOwner={isMemberOwner}
                isOwner={isOwner}
                activeAction={activeAction}
                busy={busy}
                onSelectMemberAction={onSelectMemberAction}
                onConfirmMemberAction={onConfirmMemberAction}
              />
            </div>
          );
        })}
      </div>
    </>
  );
}
