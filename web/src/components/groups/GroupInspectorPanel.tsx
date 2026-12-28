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
import { resolveGroupMemberOwnerTags } from "../../lib/groupMentions";
import { useI18n } from "../../lib/i18n";
import { resolveCatGroupDisplayName } from "../../lib/sidebarCatGroups";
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
  onOpenInvite,
  onMentionCat,
}: {
  group: CatGroupView;
  myDeviceId: string;
  onOpenInvite: () => void;
  onMentionCat: (mentionText: string) => void;
}) {
  const { L } = useI18n();
  const ownerTags = resolveGroupMemberOwnerTags(group.members);
  return (
    <div className="grp-scene-sec">
      <div className="grp-scene-sec-head">
        <span>{L("成员与带进群的猫", "Members & Cats")}</span>
        <button type="button" className="grp-link-btn" onClick={onOpenInvite}>
          <Plus size={12.5} strokeWidth={2.1} />
          <span>{L("拉好友", "Invite")}</span>
        </button>
      </div>
      <div className="grp-member-list">
        {group.members.map((m) => {
          const isMe = m.deviceId === myDeviceId;
          const displayName = m.displayName || m.deviceId.slice(0, 8);
          const ownerTag = ownerTags.get(m.deviceId.trim()) ?? displayName;
          return (
            <div key={m.deviceId} className="grp-member-row">
              <div className="grp-member-top">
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
  busy,
  onClose,
  onConfirm,
}: {
  group: CatGroupView;
  displayName: string;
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
        <h3 className="modal-title">{L(`退出「${displayName}」？`, `Leave "${displayName}"?`)}</h3>
        <p className="grp-modal-desc">
          {group.members.length <= 1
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
            {busy ? L("退出中…", "Leaving…") : L("确认退出", "Leave Group")}
          </button>
        </div>
      </div>
    </div>
  );
}

function GroupWakePolicySection({
  wakePolicy,
  busy,
  safetyFlash,
  safetySecRef,
  onSelect,
}: {
  wakePolicy: CatGroupWakePolicy;
  busy: boolean;
  safetyFlash: boolean;
  safetySecRef: React.RefObject<HTMLDivElement | null>;
  onSelect: (val: CatGroupWakePolicy) => void;
}) {
  const { L } = useI18n();
  return (
    <div ref={safetySecRef} className={`grp-scene-sec${safetyFlash ? " is-safety-flash" : ""}`}>
      <div className="grp-scene-sec-head">
        <span>{L("谁可直接 @ 唤醒我的猫（仅本群独立生效）", "Who Can @-Wake My Cats (This Group Only)")}</span>
      </div>
      <div className="grp-radio-list">
        {(
          [
            ["confirm", L("每次先提示再运行", "Ask before running"), ""],
            ["friends", L("仅我的猫咖好友", "Only my Cat Friends"), L("自动唤醒", "Auto")],
            ["all", L("群内所有人（含非好友）", "Anyone in group"), L("高风险", "High risk")],
          ] as const
        ).map(([val, label, riskTag]) => (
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
  const displayName = resolveCatGroupDisplayName(group, myDeviceId, friends, L("好友 · ", "Friend · "));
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
            <span>{L("群成员", "Members")}</span>
            <span className="sb-count">{group.members.length}</span>
          </span>
          <div className="grp-scene-head-actions">
            <button
              type="button"
              className="icon-btn"
              onClick={() => void handleSync()}
              disabled={syncing}
              title={L("立即同步群消息", "Sync group messages")}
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
            onOpenInvite={() => setInviteOpen(true)}
            onMentionCat={onMentionCat}
          />

          <div className="grp-scene-sec">
            <div className="grp-scene-sec-head">
              <span>{L("我带进群的猫", "My Cats in Group")}</span>
            </div>
            <div className="grp-cat-chips">
              {availableAgents.map((ag) => {
                const on = group.myCatIds.includes(ag.id);
                return (
                  <button
                    key={ag.id}
                    type="button"
                    className={`grp-cat-chip${on ? " is-selected" : " is-dim"}`}
                    disabled={busy}
                    onClick={() => void toggleMyCat(ag.id)}
                  >
                    <AgentAvatar agent={ag} size={AVATAR_SIZE.compact} />
                    <span>{ag.displayName || ag.name}</span>
                    {on && <Check size={12} strokeWidth={2.2} />}
                  </button>
                );
              })}
            </div>
          </div>

          <GroupWakePolicySection
            wakePolicy={group.wakePolicy}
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
              {L(
                "无群主平等群，端到端加密存入中心群服（仅存对话，不上传本机工具过程）；全员退群后房间自动解散销毁。",
                "Ownerless E2EE group storing only pure dialogue on the hub. Automatically dissolves once everyone leaves.",
              )}
            </p>
            <button type="button" className="grp-leave-btn" disabled={busy} onClick={() => setLeaveConfirmOpen(true)}>
              <LogOut size={14} strokeWidth={1.85} />
              <span>{L("退出该猫猫群", "Leave Cat Group")}</span>
            </button>
          </div>
        </div>
      </aside>

      {inviteOpen && (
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
          busy={busy}
          onClose={() => setLeaveConfirmOpen(false)}
          onConfirm={() => void handleLeave()}
        />
      )}

      <AutoAllowDangerModal
        open={pendingPolicy !== null}
        kind={pendingPolicy === "all" ? "group_all" : "group_friends"}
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
