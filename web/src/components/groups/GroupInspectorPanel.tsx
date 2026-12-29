import { Check, LogOut, Plus, RefreshCw, X } from "lucide-react";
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
  focusSafetyTick?: number;
  onClose: () => void;
  onSnapshotChange: (snap: CatGroupSnapshot) => void;
  onGroupUpdated: (group: CatGroupView) => void;
  onMentionCat: (mentionText: string) => void;
  onLeftGroup: (groupId: string) => void;
}

function GroupMembersSection({
  group,
  myDeviceId,
  isDirect,
  onOpenInvite,
  onMentionCat,
}: {
  group: CatGroupView;
  myDeviceId: string;
  isDirect: boolean;
  onOpenInvite: () => void;
  onMentionCat: (mentionText: string) => void;
}) {
  const { L } = useI18n();
  const ownerTags = resolveGroupMemberOwnerTags(group.members);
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
                <span className="grp-member-status">
                  {m.online || isMe ? L("在线", "Online") : L("离线", "Offline")}
                </span>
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

function GroupLeaveConfirmModal({
  group,
  displayName,
  isDirect,
  busy,
  onClose,
  onConfirm,
}: {
  group: CatGroupView;
  displayName: string;
  isDirect: boolean;
  busy: boolean;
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
              : L(
                  "退出后不再接收新消息，也不再响应群内 @；其余成员可继续聊天，直到全员退群后自动解散。",
                  "You will stop receiving messages or @-wakes; remaining members keep chatting until everyone leaves.",
                )}
        </p>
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

export function GroupInspectorPanel({
  group,
  myDeviceId,
  agents,
  friends,
  focusSafetyTick,
  onClose,
  onSnapshotChange,
  onGroupUpdated,
  onMentionCat,
  onLeftGroup,
}: GroupInspectorPanelProps) {
  const { L } = useI18n();
  const isDirect = isDirectFriendGroup(group, myDeviceId);
  const directPeer = isDirect ? resolveDirectFriendPeer(group, myDeviceId, friends) : null;
  const displayName = isDirect
    ? (directPeer?.label || resolveCatGroupDisplayName(group, myDeviceId, friends))
    : resolveCatGroupDisplayName(group, myDeviceId, friends);
  const [inviteOpen, setInviteOpen] = useState(false);
  const [leaveConfirmOpen, setLeaveConfirmOpen] = useState(false);
  const [pendingPolicy, setPendingPolicy] = useState<"friends" | "all" | null>(null);
  const [safetyFlash, setSafetyFlash] = useState(false);
  const [busy, setBusy] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const safetySecRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!focusSafetyTick) return;
    safetySecRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    setSafetyFlash(true);
    const timer = window.setTimeout(() => setSafetyFlash(false), 1400);
    return () => window.clearTimeout(timer);
  }, [focusSafetyTick]);

  const availableAgents = agents.filter((a) => a.available);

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

  const handleLeave = async () => {
    setBusy(true);
    try {
      const res = await api.leaveGroup(group.id);
      onSnapshotChange(res.snapshot);
      setLeaveConfirmOpen(false);
      onLeftGroup(group.id);
    } finally {
      setBusy(false);
    }
  };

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
            onOpenInvite={() => setInviteOpen(true)}
            onMentionCat={onMentionCat}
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

          <div className="grp-scene-sec">
            <p className="grp-foot-note">
              {isDirect
                ? L(
                    "端到端加密 1 对 1 好友对话（仅同步纯对话内容，不上传本机工具过程）；双方都退出后中继密文立即销毁。",
                    "1-on-1 E2EE friend chat storing only pure dialogue on the relay. Destroys automatically once both sides leave.",
                  )
                : L(
                    "无群主平等群，端到端加密存入中心群服（仅存对话，不上传本机工具过程）；全员退群后房间自动解散销毁。",
                    "Ownerless E2EE group storing only pure dialogue on the hub. Automatically dissolves once everyone leaves.",
                  )}
            </p>
            <button type="button" className="grp-leave-btn" disabled={busy} onClick={() => setLeaveConfirmOpen(true)}>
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
          busy={busy}
          onClose={() => setLeaveConfirmOpen(false)}
          onConfirm={() => void handleLeave()}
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
