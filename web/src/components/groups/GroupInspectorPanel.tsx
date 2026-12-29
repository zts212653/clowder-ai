import { BellOff, Check, Crown, LogOut, Plus, RefreshCw, UserMinus, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  api,
  groupCatToAgent,
  type Agent,
  type CatGroupSnapshot,
  type CatGroupView,
  type CatGroupWakePolicy,
  type FriendView,
} from "../../lib/api";
import {
  formatGroupHumanMentionHandle,
  resolveGroupMemberOwnerTags,
} from "../../lib/groupMentions";
import { useI18n } from "../../lib/i18n";
import {
  isDirectFriendGroup,
  resolveCatGroupDisplayName,
  resolveDirectFriendPeer,
} from "../../lib/sidebarCatGroups";
import { AVATAR_SIZE, AgentAvatar } from "../../ui/AgentAvatar";
import { HumanAvatar } from "../../ui/HumanAvatar";
import { AutoAllowDangerModal } from "../../ui/OutboundSafetyUI";
import { GroupCreateModal } from "./GroupCreateModal";
import "./GroupInspectorPanel.css";

interface GroupInspectorPanelProps {
  group: CatGroupView;
  myDeviceId: string;
  agents: Agent[];
  friends: FriendView[];
  muted?: boolean;
  focusSafetyTick?: number;
  onClose: () => void;
  onToggleMute?: () => Promise<void>;
  onSnapshotChange: (snap: CatGroupSnapshot) => void;
  onGroupUpdated: (group: CatGroupView) => void;
  onMentionCat: (mentionText: string) => void;
  onLeftGroup: (groupId: string) => void;
}

type MemberActionTarget = {
  kind: "kick" | "transfer";
  deviceId: string;
  label: string;
};

function GroupMembersSection({
  group,
  myDeviceId,
  isDirect,
  isOwner,
  busy,
  onOpenInvite,
  onMentionCat,
  onRequestMemberAction,
}: {
  group: CatGroupView;
  myDeviceId: string;
  isDirect: boolean;
  isOwner: boolean;
  busy: boolean;
  onOpenInvite: () => void;
  onMentionCat: (mentionText: string) => void;
  onRequestMemberAction: (target: MemberActionTarget) => void;
}) {
  const { L } = useI18n();
  const ownerTags = resolveGroupMemberOwnerTags(group.members);
  const ownerId = !isDirect ? (group.ownerDeviceId?.trim() ?? "") : "";
  return (
    <div className="grp-scene-sec">
      <div className="grp-scene-sec-head">
        <span>{isDirect ? L("对话双方与猫", "Participants & Cats") : L("成员与带进群的猫", "Members & Cats")}</span>
        {!isDirect && (
          <button type="button" className="grp-link-btn" onClick={onOpenInvite}>
            <Plus size={12.5} strokeWidth={2.1} />
            <span>{L("拉好友", "Invite")}</span>
          </button>
        )}
      </div>
      <div className="grp-member-list">
        {group.members.map((m) => {
          const isMe = m.deviceId === myDeviceId;
          const isMemberOwner = Boolean(ownerId && m.deviceId === ownerId);
          const displayName = m.displayName || m.deviceId.slice(0, 8);
          const ownerTag = ownerTags.get(m.deviceId.trim()) ?? displayName;
          const humanHandle = formatGroupHumanMentionHandle(ownerTag);
          const canMentionHuman = !isDirect && !isMe && Boolean(humanHandle);
          return (
            <div key={m.deviceId} className="grp-member-row">
              <div className="grp-member-top">
                {canMentionHuman ? (
                  <button
                    type="button"
                    className="grp-member-mention-btn"
                    title={L(`点击 @${humanHandle}`, `Click to @${humanHandle}`)}
                    onClick={() => onMentionCat(`@${humanHandle} `)}
                  >
                    <HumanAvatar
                      name={displayName}
                      avatar={m.avatar}
                      size={24}
                      badge={<span className={`grp-h-dot${m.online ? " is-online" : ""}`} />}
                    />
                    <span className="grp-member-name">{ownerTag}</span>
                  </button>
                ) : (
                  <>
                    <HumanAvatar
                      name={displayName}
                      avatar={m.avatar}
                      size={24}
                      badge={<span className={`grp-h-dot${m.online || isMe ? " is-online" : ""}`} />}
                    />
                    <span className="grp-member-name">
                      {ownerTag}
                      {isMe ? L("（我）", " (You)") : ""}
                    </span>
                  </>
                )}
                {isMemberOwner && (
                  <span className="grp-owner-tag">{L("群主", "Owner")}</span>
                )}
                <div className="grp-member-tail">
                  <span className="grp-member-status">
                    {m.online || isMe ? L("在线", "Online") : L("离线", "Offline")}
                  </span>
                  {isOwner && !isMe && (
                    <div className="grp-member-actions">
                      <button
                        type="button"
                        className="grp-member-act-btn"
                        disabled={busy}
                        title={L("转让群主", "Transfer ownership")}
                        aria-label={L(`将群主转让给 ${ownerTag}`, `Transfer ownership to ${ownerTag}`)}
                        onClick={() =>
                          onRequestMemberAction({
                            kind: "transfer",
                            deviceId: m.deviceId,
                            label: ownerTag,
                          })
                        }
                      >
                        <Crown size={13} strokeWidth={1.9} />
                      </button>
                      <button
                        type="button"
                        className="grp-member-act-btn is-danger"
                        disabled={busy}
                        title={L("移出群聊", "Remove member")}
                        aria-label={L(`将 ${ownerTag} 移出群聊`, `Remove ${ownerTag} from group`)}
                        onClick={() =>
                          onRequestMemberAction({
                            kind: "kick",
                            deviceId: m.deviceId,
                            label: ownerTag,
                          })
                        }
                      >
                        <UserMinus size={13} strokeWidth={1.9} />
                      </button>
                    </div>
                  )}
                </div>
              </div>
              <div className="grp-member-cats">
                {m.cats.length > 0 ? (
                  m.cats.map((c) => (
                    <button
                      key={`${m.deviceId}-${c.id || c.name}`}
                      type="button"
                      className="grp-cat-chip is-selected"
                      onClick={() => onMentionCat(`@${ownerTag}/${c.name} `)}
                      title={L(`点击 @${ownerTag}/${c.name}`, `Click to @${ownerTag}/${c.name}`)}
                    >
                      <AgentAvatar agent={groupCatToAgent(c)} size={AVATAR_SIZE.compact} />
                      <span>{c.name}</span>
                    </button>
                  ))
                ) : (
                  <span className="grp-member-nocat">{L("未带猫", "No cats")}</span>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function GroupMemberActionModal({
  target,
  displayName,
  busy,
  error,
  onClose,
  onConfirm,
}: {
  target: MemberActionTarget;
  displayName: string;
  busy: boolean;
  error: string;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const { L } = useI18n();
  const isKick = target.kind === "kick";
  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
    >
      <div className="modal grp-modal-card">
        <h3 className="modal-title">
          {isKick
            ? L(`将「${target.label}」移出「${displayName}」？`, `Remove "${target.label}" from "${displayName}"?`)
            : L(`将群主转让给「${target.label}」？`, `Transfer ownership to "${target.label}"?`)}
        </h3>
        <p className="grp-modal-desc">
          {isKick
            ? L(
                "移出后对方将不再接收新消息和群内 @，并自动释放群消息清理水线；如需重新加入，后续可再次邀请。",
                "They will stop receiving new messages or @-wakes and no longer block message pruning. You can invite them again later.",
              )
            : L(
                `转让后「${target.label}」将成为「${displayName}」的群主并拥有成员管理权限，你将变为普通成员。`,
                `"${target.label}" will become the owner of "${displayName}" with member management permissions, and you will become a regular member.`,
              )}
        </p>
        {error && <p className="grp-modal-err">{error}</p>}
        <div className="grp-modal-foot">
          <button type="button" className="btn ghost" onClick={onClose} disabled={busy}>
            {L("取消", "Cancel")}
          </button>
          <button
            type="button"
            className={`btn primary${isKick ? " grp-danger-solid" : ""}`}
            disabled={busy}
            onClick={onConfirm}
          >
            {busy
              ? isKick
                ? L("移出中…", "Removing…")
                : L("转让中…", "Transferring…")
              : isKick
                ? L("确认移出", "Remove")
                : L("确认转让", "Transfer")}
          </button>
        </div>
      </div>
    </div>
  );
}

function GroupLeaveConfirmModal({
  group,
  displayName,
  isDirect,
  isOwner,
  busy,
  error,
  onClose,
  onConfirm,
}: {
  group: CatGroupView;
  displayName: string;
  isDirect: boolean;
  isOwner: boolean;
  busy: boolean;
  error: string;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const { L } = useI18n();
  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
    >
      <div className="modal grp-modal-card">
        <h3 className="modal-title">
          {isDirect
            ? L(`退出与「${displayName}」的对话？`, `Leave chat with "${displayName}"?`)
            : L(`退出「${displayName}」？`, `Leave "${displayName}"?`)}
        </h3>
        <p className="grp-modal-desc">
          {isDirect
            ? group.members.length <= 1
              ? L(
                  "退出后本机记录将移除，中继上暂存的加密消息与文件也将立即销毁；后续可随时在好友页重新发起对话。",
                  "Local history will be removed and hub messages/files destroyed immediately. You can start a new chat anytime from Friends.",
                )
              : L(
                  "退出后本机不再接收这段对话的新消息；双方都退出后中继上的加密消息与暂存文件将自动销毁。",
                  "You will stop receiving messages in this chat; hub messages and files are destroyed once both sides leave.",
                )
            : group.members.length <= 1
              ? L(
                  "你是最后一位成员，退出后该群及中心服上的加密消息和暂存文件将立即自动解散销毁。",
                  "You are the last member. Leaving permanently dissolves the room and destroys hub messages and files.",
                )
              : isOwner
                ? L(
                    "你是当前群主，退出后群主将自动顺延给最早加入的下一位成员；其余成员可继续聊天，直到全员退群后自动解散。",
                    "You are the current owner. Leaving automatically passes ownership to the earliest remaining member until everyone leaves.",
                  )
                : L(
                    "退出后不再接收新消息，也不再响应群内 @；其余成员可继续聊天，直到全员退群后自动解散。",
                    "You will stop receiving messages or @-wakes; remaining members keep chatting until everyone leaves.",
                  )}
        </p>
        {error && <p className="grp-modal-err">{error}</p>}
        <div className="grp-modal-foot">
          <button type="button" className="btn ghost" onClick={onClose} disabled={busy}>
            {L("留着", "Stay")}
          </button>
          <button type="button" className="btn primary grp-danger-solid" disabled={busy} onClick={onConfirm}>
            {busy
              ? L("退出中…", "Leaving…")
              : isDirect
                ? L("确认退出", "Leave Chat")
                : L("确认退出", "Leave Group")}
          </button>
        </div>
      </div>
    </div>
  );
}

function GroupWakePolicySection({
  wakePolicy,
  isDirect,
  busy,
  safetyFlash,
  safetySecRef,
  onSelect,
}: {
  wakePolicy: CatGroupWakePolicy;
  isDirect: boolean;
  busy: boolean;
  safetyFlash: boolean;
  safetySecRef: React.RefObject<HTMLDivElement | null>;
  onSelect: (val: CatGroupWakePolicy) => void;
}) {
  const { L } = useI18n();
  const options = isDirect
    ? ([
        ["confirm", L("每次先提示再运行", "Ask before running"), ""],
        ["friends", L("允许对方直接唤醒", "Allow direct @-wake"), L("自动唤醒", "Auto")],
      ] as const)
    : ([
        ["confirm", L("每次先提示再运行", "Ask before running"), ""],
        ["friends", L("仅我的猫咖好友", "Only my Cat Friends"), L("自动唤醒", "Auto")],
        ["all", L("群内所有人（含非好友）", "Anyone in group"), L("高风险", "High risk")],
      ] as const);
  return (
    <div ref={safetySecRef} className={`grp-scene-sec${safetyFlash ? " is-safety-flash" : ""}`}>
      <div className="grp-scene-sec-head">
        <span>
          {isDirect
            ? L("对方能否直接 @ 唤醒我的猫", "Can They @-Wake My Cats")
            : L("谁可直接 @ 唤醒我的猫（仅本群独立生效）", "Who Can @-Wake My Cats (This Group Only)")}
        </span>
      </div>
      <div className="grp-radio-list">
        {options.map(([val, label, riskTag]) => (
          <button
            key={val}
            type="button"
            className={`grp-radio-row${wakePolicy === val ? " is-active" : ""}`}
            disabled={busy}
            onClick={() => onSelect(val)}
          >
            <span>{label}</span>
            {riskTag && (
              <span className={`grp-radio-risk${val === "all" ? " is-high" : ""}`}>
                {riskTag}
              </span>
            )}
            {wakePolicy === val && <Check size={13} strokeWidth={2.2} />}
          </button>
        ))}
      </div>
    </div>
  );
}

function GroupMyCatsSection({
  isDirect,
  availableAgents,
  myCatIds,
  busy,
  onToggle,
}: {
  isDirect: boolean;
  availableAgents: Agent[];
  myCatIds: string[];
  busy: boolean;
  onToggle: (agentId: string) => void;
}) {
  const { L } = useI18n();
  return (
    <div className="grp-scene-sec">
      <div className="grp-scene-sec-head">
        <span>{isDirect ? L("本对话中开放的猫", "My Cats in Chat") : L("我带进群的猫", "My Cats in Group")}</span>
      </div>
      <div className="grp-cat-chips">
        {availableAgents.map((ag) => {
          const on = myCatIds.includes(ag.id);
          return (
            <button
              key={ag.id}
              type="button"
              className={`grp-cat-chip${on ? " is-selected" : " is-dim"}`}
              disabled={busy}
              onClick={() => onToggle(ag.id)}
            >
              <AgentAvatar agent={ag} size={AVATAR_SIZE.compact} />
              <span>{ag.displayName || ag.name}</span>
              {on && <Check size={12} strokeWidth={2.2} />}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function GroupMuteSection({ muted, busy, onToggle }: { muted: boolean; busy: boolean; onToggle: () => Promise<void> }) {
  const { L } = useI18n();
  const [toggling, setToggling] = useState(false);
  return (
    <div className="grp-scene-sec">
      <div className="mute-toggle-row">
        <div className="mute-toggle-meta">
          <span className="mute-toggle-title">
            <BellOff size={13} strokeWidth={1.85} className="muted-ico" aria-hidden="true" />
            <span>{L("消息免打扰", "Mute notifications")}</span>
          </span>
          <span className="mute-toggle-desc">{L("不弹窗响铃，不计入全局红数", "Silence alerts & global badges")}</span>
        </div>
        <button
          type="button" role="switch" aria-checked={muted} aria-label={L("消息免打扰", "Mute notifications")}
          className={`toggle-switch${muted ? " is-on" : ""}`} disabled={busy || toggling}
          onClick={() => {
            setToggling(true);
            void onToggle().finally(() => setToggling(false));
          }}
        />
      </div>
    </div>
  );
}

function useGroupInspectorActions({
  group,
  onSnapshotChange,
  onGroupUpdated,
  onLeftGroup,
  L,
}: {
  group: CatGroupView;
  onSnapshotChange: (snap: CatGroupSnapshot) => void;
  onGroupUpdated: (group: CatGroupView) => void;
  onLeftGroup: (groupId: string) => void;
  L: (zh: string, en: string) => string;
}) {
  const [memberAction, setMemberAction] = useState<MemberActionTarget | null>(null);
  const [memberActionErr, setMemberActionErr] = useState("");
  const [leaveErr, setLeaveErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [syncing, setSyncing] = useState(false);

  useEffect(() => {
    setMemberAction(null);
    setMemberActionErr("");
    setLeaveErr("");
  }, [group.id]);

  const toggleMyCat = async (agentId: string) => {
    const next = group.myCatIds.includes(agentId)
      ? group.myCatIds.filter((id) => id !== agentId)
      : [...group.myCatIds, agentId];
    setBusy(true);
    try {
      onGroupUpdated(await api.updateGroup(group.id, { myCatIds: next }));
    } finally {
      setBusy(false);
    }
  };

  const setWakePolicy = async (wakePolicy: CatGroupWakePolicy) => {
    if (wakePolicy === group.wakePolicy) return;
    setBusy(true);
    try {
      onGroupUpdated(await api.updateGroup(group.id, { wakePolicy }));
    } finally {
      setBusy(false);
    }
  };

  const handleSync = async () => {
    setSyncing(true);
    try {
      onSnapshotChange(await api.syncGroups());
    } finally {
      setSyncing(false);
    }
  };

  const handleConfirmMemberAction = async () => {
    if (!memberAction || busy) return;
    setBusy(true);
    setMemberActionErr("");
    try {
      const snap =
        memberAction.kind === "kick"
          ? await api.removeGroupMember(group.id, memberAction.deviceId)
          : await api.transferGroupOwner(group.id, memberAction.deviceId);
      onSnapshotChange(snap);
      setMemberAction(null);
    } catch (err) {
      setMemberActionErr(
        err instanceof Error
          ? err.message
          : memberAction.kind === "kick"
            ? L("移出成员失败", "Failed to remove member")
            : L("转让群主失败", "Failed to transfer ownership"),
      );
    } finally {
      setBusy(false);
    }
  };

  const handleLeave = async (onClosed: () => void) => {
    setBusy(true);
    setLeaveErr("");
    try {
      const res = await api.leaveGroup(group.id);
      onSnapshotChange(res.snapshot);
      onClosed();
      onLeftGroup(group.id);
    } catch (err) {
      setLeaveErr(err instanceof Error ? err.message : L("退群失败，请稍后重试", "Failed to leave group"));
    } finally {
      setBusy(false);
    }
  };

  return {
    busy,
    syncing,
    memberAction,
    memberActionErr,
    leaveErr,
    clearLeaveErr: () => setLeaveErr(""),
    openMemberAction: (target: MemberActionTarget) => {
      setMemberActionErr("");
      setMemberAction(target);
    },
    closeMemberAction: () => {
      setMemberAction(null);
      setMemberActionErr("");
    },
    toggleMyCat,
    setWakePolicy,
    handleSync,
    handleConfirmMemberAction,
    handleLeave,
  };
}

export function GroupInspectorPanel({
  group,
  myDeviceId,
  agents,
  friends,
  muted = false,
  focusSafetyTick,
  onClose,
  onToggleMute,
  onSnapshotChange,
  onGroupUpdated,
  onMentionCat,
  onLeftGroup,
}: GroupInspectorPanelProps) {
  const { L } = useI18n();
  const isDirect = isDirectFriendGroup(group, myDeviceId);
  const isOwner = !isDirect && Boolean(group.ownerDeviceId && group.ownerDeviceId === myDeviceId);
  const directPeer = isDirect ? resolveDirectFriendPeer(group, myDeviceId, friends) : null;
  const displayName = isDirect
    ? (directPeer?.label || resolveCatGroupDisplayName(group, myDeviceId, friends))
    : resolveCatGroupDisplayName(group, myDeviceId, friends);
  const [inviteOpen, setInviteOpen] = useState(false);
  const [leaveConfirmOpen, setLeaveConfirmOpen] = useState(false);
  const [pendingPolicy, setPendingPolicy] = useState<"friends" | "all" | null>(null);
  const [safetyFlash, setSafetyFlash] = useState(false);
  const safetySecRef = useRef<HTMLDivElement>(null);
  const {
    busy,
    syncing,
    memberAction,
    memberActionErr,
    leaveErr,
    clearLeaveErr,
    openMemberAction,
    closeMemberAction,
    toggleMyCat,
    setWakePolicy,
    handleSync,
    handleConfirmMemberAction,
    handleLeave,
  } = useGroupInspectorActions({ group, onSnapshotChange, onGroupUpdated, onLeftGroup, L });

  useEffect(() => {
    if (!focusSafetyTick) return;
    safetySecRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    setSafetyFlash(true);
    const timer = window.setTimeout(() => setSafetyFlash(false), 1400);
    return () => window.clearTimeout(timer);
  }, [focusSafetyTick]);

  const availableAgents = agents.filter((a) => a.available);

  return (
    <>
      <aside className="grp-scene-col">
        <div className="grp-scene-head">
          <span className="grp-scene-title">
            <span>{isDirect ? L("对话信息", "Chat Info") : L("群成员", "Members")}</span>
            {!isDirect && <span className="sb-count">{group.members.length}</span>}
          </span>
          <div className="grp-scene-head-actions">
            <button
              type="button"
              className="icon-btn"
              onClick={() => void handleSync()}
              disabled={syncing}
              title={isDirect ? L("立即同步对话消息", "Sync messages") : L("立即同步群消息", "Sync group messages")}
            >
              <RefreshCw size={14} />
            </button>
            <button type="button" className="icon-btn" onClick={onClose} title={L("收起侧栏", "Close panel")}>
              <X size={15} />
            </button>
          </div>
        </div>

        <div className="grp-scene-body">
          <GroupMembersSection
            group={group}
            myDeviceId={myDeviceId}
            isDirect={isDirect}
            isOwner={isOwner}
            busy={busy}
            onOpenInvite={() => setInviteOpen(true)}
            onMentionCat={onMentionCat}
            onRequestMemberAction={openMemberAction}
          />

          <GroupMyCatsSection
            isDirect={isDirect}
            availableAgents={availableAgents}
            myCatIds={group.myCatIds}
            busy={busy}
            onToggle={(agentId) => void toggleMyCat(agentId)}
          />

          <GroupWakePolicySection
            wakePolicy={group.wakePolicy}
            isDirect={isDirect}
            busy={busy}
            safetyFlash={safetyFlash}
            safetySecRef={safetySecRef}
            onSelect={(val) => {
              if (val === group.wakePolicy) return;
              if (val === "friends" || val === "all") {
                setPendingPolicy(val);
                return;
              }
              void setWakePolicy(val);
            }}
          />

          {onToggleMute && <GroupMuteSection muted={muted} busy={busy} onToggle={onToggleMute} />}

          <div className="grp-scene-sec">
            <p className="grp-foot-note">
              {isDirect
                ? L(
                    "端到端加密 1 对 1 好友对话（仅同步纯对话内容，不上传本机工具过程）；双方都退出后中继密文立即销毁。",
                    "1-on-1 E2EE friend chat storing only pure dialogue on the relay. Destroys automatically once both sides leave.",
                  )
                : L(
                    "端到端加密猫猫群（仅存对话，不上传本机工具过程）；群主可移出或转让管理，全员退群后房间自动解散销毁。",
                    "E2EE cat group storing only pure dialogue on the hub. The owner can manage members; dissolves once everyone leaves.",
                  )}
            </p>
            <button
              type="button"
              className="grp-leave-btn"
              disabled={busy}
              onClick={() => {
                clearLeaveErr();
                setLeaveConfirmOpen(true);
              }}
            >
              <LogOut size={14} strokeWidth={1.85} />
              <span>{isDirect ? L("退出这段对话", "Leave Chat") : L("退出该猫猫群", "Leave Cat Group")}</span>
            </button>
          </div>
        </div>
      </aside>

      {!isDirect && inviteOpen && (
        <GroupCreateModal
          mode="invite"
          group={group}
          friends={friends}
          agents={agents}
          onClose={() => setInviteOpen(false)}
          onInvited={onSnapshotChange}
        />
      )}

      {leaveConfirmOpen && (
        <GroupLeaveConfirmModal
          group={group}
          displayName={displayName}
          isDirect={isDirect}
          isOwner={isOwner}
          busy={busy}
          error={leaveErr}
          onClose={() => {
            clearLeaveErr();
            setLeaveConfirmOpen(false);
          }}
          onConfirm={() => void handleLeave(() => setLeaveConfirmOpen(false))}
        />
      )}

      {!isDirect && memberAction && (
        <GroupMemberActionModal
          target={memberAction}
          displayName={displayName}
          busy={busy}
          error={memberActionErr}
          onClose={closeMemberAction}
          onConfirm={() => void handleConfirmMemberAction()}
        />
      )}

      <AutoAllowDangerModal
        open={pendingPolicy !== null}
        kind={isDirect ? "direct_friends" : pendingPolicy === "all" ? "group_all" : "group_friends"}
        targetName={displayName}
        busy={busy}
        onCancel={() => setPendingPolicy(null)}
        onConfirm={async () => {
          if (!pendingPolicy) return;
          const next = pendingPolicy;
          await setWakePolicy(next);
          setPendingPolicy(null);
        }}
      />
    </>
  );
}
