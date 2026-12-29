import {
  ArrowUpRight,
  Check,
  LogOut,
  MessageSquare,
  Plus,
  RefreshCw,
  UserPlus,
  Users,
  X,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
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
import {
  isDirectFriendGroup,
  resolveDirectFriendPeer,
} from "../../lib/sidebarCatGroups";
import { AVATAR_SIZE, AgentAvatar } from "../../ui/AgentAvatar";
import { HumanAvatar } from "../../ui/HumanAvatar";
import { AutoAllowDangerModal } from "../../ui/OutboundSafetyUI";
import "../../ui/OutboundSafetyUI.css";
import { MobileBottomSheet } from "./MobileBottomSheet";

function GroupMembersDrawerSection({
  group,
  myDeviceId,
  isDirect,
  invitableFriends,
  inviteOpen,
  pickedInvite,
  busy,
  onToggleInviteOpen,
  onTogglePickFriend,
  onInviteSubmit,
}: {
  group: CatGroupView;
  myDeviceId: string;
  isDirect: boolean;
  invitableFriends: FriendView[];
  inviteOpen: boolean;
  pickedInvite: Record<string, boolean>;
  busy: boolean;
  onToggleInviteOpen: () => void;
  onTogglePickFriend: (deviceId: string) => void;
  onInviteSubmit: () => void;
}) {
  const { L } = useI18n();
  const ownerTags = resolveGroupMemberOwnerTags(group.members);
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
          const label = ownerTags.get(m.deviceId.trim()) ?? (m.displayName || m.deviceId.slice(0, 8));
          return (
            <div key={m.deviceId}>
              {idx > 0 && <div className="m-bs-div" />}
              <div className="m-fr-member-block">
                <div className="m-fr-member-top">
                  <HumanAvatar
                    name={label}
                    avatar={m.avatar}
                    size={26}
                    badge={<span className={`m-fr-status-dot${m.online || isMe ? " is-online" : ""}`} />}
                  />
                  <span className="m-bs-row-title m-fr-member-name">
                    {label}
                    {isMe ? L("（我）", " (You)") : ""}
                  </span>
                  <span className="m-bs-row-sub">
                    {m.online || isMe ? L("在线", "Online") : L("离线", "Offline")}
                  </span>
                </div>
                <div className="m-fr-chip-wrap">
                  {m.cats.length > 0 ? (
                    m.cats.map((c) => (
                      <span key={`${m.deviceId}-${c.id || c.name}`} className="m-fr-cat-chip">
                        <AgentAvatar agent={groupCatToAgent(c)} size={AVATAR_SIZE.compact} />
                        <span>{c.name}</span>
                      </span>
                    ))
                  ) : (
                    <span className="m-bs-row-sub">{L("未带猫", "No cats")}</span>
                  )}
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </>
  );
}

function GroupConfigAndLeaveSection({
  group,
  isDirect,
  availableAgents,
  busy,
  confirmLeave,
  onToggleMyCat,
  onSelectWakePolicy,
  onSetConfirmLeave,
  onLeave,
}: {
  group: CatGroupView;
  isDirect: boolean;
  availableAgents: Agent[];
  busy: boolean;
  confirmLeave: boolean;
  onToggleMyCat: (agentId: string) => void;
  onSelectWakePolicy: (val: CatGroupWakePolicy) => void;
  onSetConfirmLeave: (v: boolean) => void;
  onLeave: () => void;
}) {
  const { L } = useI18n();
  const wakeOptions = isDirect
    ? ([
        ["confirm", L("每次先提示再运行", "Ask before running"), L("仅本对话生效；对方 @ 你的猫或代发前先弹确认卡", "This chat only; asks before waking or relaying")],
        ["friends", L("允许对方直接唤醒", "Allow direct @-wake"), L("对方 @ 可自动唤醒并直接回复", "They can auto-wake and receive direct replies")],
      ] as const)
    : ([
        ["confirm", L("每次先提示再运行", "Ask before running"), L("仅本群生效；外部 @ 你的猫或代发前先弹确认卡", "This group only; asks before waking or relaying")],
        ["friends", L("仅我的猫咖好友", "Only my Cat Friends"), L("好友 @ 可自动唤醒，非好友 @ 仍弹确认卡", "Friends auto-wake; non-friends still prompt")],
        ["all", L("群内所有人（含非好友）", "Anyone in group"), L("高风险：群内任意成员可直接唤醒", "High risk: anyone in group can wake")],
      ] as const);
  return (
    <>
      <div className="m-bs-group">
        <div className="m-fr-sheet-sec">
          <div className="m-fr-sheet-sec-hd">
            <strong>{isDirect ? L("本对话中开放的猫", "My Cats in Chat") : L("我带进群的猫", "My Cats in Group")}</strong>
          </div>
          <div className="m-fr-chip-wrap">
            {availableAgents.map((ag) => {
              const on = group.myCatIds.includes(ag.id);
              return (
                <button
                  key={ag.id}
                  type="button"
                  aria-pressed={on}
                  disabled={busy}
                  className={`m-fr-cat-chip${on ? "" : " is-dim"}`}
                  onClick={() => onToggleMyCat(ag.id)}
                >
                  <AgentAvatar agent={ag} size={AVATAR_SIZE.control} />
                  <span>{ag.displayName || ag.name}</span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="m-fr-sheet-sec">
          <div className="m-fr-sheet-sec-hd">
            <strong>
              {isDirect
                ? L("对方能否直接 @ 唤醒我的猫", "Can They @-Wake My Cats")
                : L("谁可直接 @ 唤醒我的猫", "Who Can @-Wake My Cats")}
            </strong>
          </div>
          <div className="m-fr-policy-list">
            {wakeOptions.map(([val, title, desc]) => {
              const active = group.wakePolicy === val;
              const isRisk = val !== "confirm";
              return (
                <button
                  key={val}
                  type="button"
                  disabled={busy}
                  className={`m-fr-policy-opt${active ? " is-active" : ""}${active && isRisk ? " is-risk" : ""}`}
                  onClick={() => onSelectWakePolicy(val)}
                >
                  <div className="m-fr-policy-top">
                    <span>{title}</span>
                    <span className="m-fr-radio" aria-hidden="true" />
                  </div>
                  <div className="m-fr-policy-desc">{desc}</div>
                </button>
              );
            })}
          </div>
        </div>
      </div>

      <div className="m-bs-group">
        {confirmLeave ? (
          <div className="m-fr-sheet-sec">
            <span className="m-bs-row-sub">
              {isDirect
                ? group.members.length <= 1
                  ? L("退出后将移除本机记录并销毁中继暂存密文。", "Leaving removes local history and destroys relay messages.")
                  : L("退出后将不再接收这段对话的新消息，确认退出？", "You will stop receiving messages in this chat. Leave?")
                : group.members.length <= 1
                  ? L("你是最后一位成员，退出后该群将自动解散销毁。", "You are the last member; leaving permanently dissolves the group.")
                  : L("退出后将不再接收该群消息，确认退出？", "You will stop receiving messages from this group. Leave?")}
            </span>
            <div className="m-fr-leave-acts">
              <button type="button" className="btn ghost btn-sm" disabled={busy} onClick={() => onSetConfirmLeave(false)}>
                {L("留着", "Stay")}
              </button>
              <button type="button" className="btn danger btn-sm" disabled={busy} onClick={onLeave}>
                <LogOut size={13} />
                <span>
                  {busy
                    ? L("退出中…", "Leaving…")
                    : isDirect
                      ? L("确认退出", "Leave Chat")
                      : L("确认退出", "Leave Group")}
                </span>
              </button>
            </div>
          </div>
        ) : (
          <button
            type="button"
            className="m-bs-row m-fr-danger-row"
            disabled={busy}
            onClick={() => onSetConfirmLeave(true)}
          >
            <LogOut size={15} />
            <span>{isDirect ? L("退出这段对话", "Leave Chat") : L("退出该猫猫群", "Leave Cat Group")}</span>
          </button>
        )}
      </div>
    </>
  );
}

function useMobileGroupDrawerActions({
  group,
  isDirect,
  displayName,
  onClose,
  onGroupsSnapshotChange,
  showToast,
  L,
}: {
  group: CatGroupView | null;
  isDirect: boolean;
  displayName: string;
  onClose: () => void;
  onGroupsSnapshotChange: (snap: CatGroupSnapshot) => void;
  showToast: (msg: string) => void;
  L: (zh: string, en: string) => string;
}) {
  const [busy, setBusy] = useState(false);
  const [syncing, setSyncing] = useState(false);

  const patchGroup = async (body: Parameters<typeof api.updateGroup>[1], okMsg?: string) => {
    if (!group) return;
    setBusy(true);
    try {
      const updated = await api.updateGroup(group.id, body);
      const snap = await api.getGroups();
      onGroupsSnapshotChange({
        ...snap,
        groups: snap.groups.map((g) => (g.id === updated.id ? updated : g)),
      });
      if (okMsg) showToast(okMsg);
    } catch (err) {
      showToast(
        err instanceof Error
          ? err.message
          : isDirect
            ? L("更新对话设置失败", "Failed to update chat settings")
            : L("更新群设置失败", "Failed to update group"),
      );
    } finally {
      setBusy(false);
    }
  };

  const sync = async () => {
    if (syncing) return;
    setSyncing(true);
    try {
      onGroupsSnapshotChange(await api.syncGroups());
      showToast(isDirect ? L("已同步对话消息", "Chat synced") : L("已同步群消息", "Group synced"));
    } catch (err) {
      showToast(err instanceof Error ? err.message : L("同步失败", "Sync failed"));
    } finally {
      setSyncing(false);
    }
  };

  const invite = async (deviceIds: string[], onDone: () => void) => {
    if (!group || busy || deviceIds.length === 0) return;
    setBusy(true);
    try {
      onGroupsSnapshotChange(await api.inviteGroupMembers(group.id, deviceIds));
      onDone();
      showToast(L("已邀请好友入群", "Friends invited"));
    } catch (err) {
      showToast(err instanceof Error ? err.message : L("邀请失败", "Invite failed"));
    } finally {
      setBusy(false);
    }
  };

  const leave = async () => {
    if (!group || busy) return;
    setBusy(true);
    try {
      const res = await api.leaveGroup(group.id);
      onGroupsSnapshotChange(res.snapshot);
      onClose();
      showToast(
        isDirect
          ? L(`已退出与「${displayName}」的对话`, `Left chat with "${displayName}"`)
          : L(`已退出「${displayName}」`, `Left "${displayName}"`),
      );
    } catch (err) {
      showToast(
        err instanceof Error
          ? err.message
          : isDirect
            ? L("退出对话失败", "Failed to leave chat")
            : L("退群失败", "Failed to leave group"),
      );
    } finally {
      setBusy(false);
    }
  };

  return { busy, syncing, patchGroup, sync, invite, leave };
}

export function MobileGroupDetailDrawer({
  group,
  myDeviceId,
  agents,
  friends,
  onClose,
  onOpenGroupChat,
  onGroupsSnapshotChange,
  showToast,
}: {
  group: CatGroupView | null;
  myDeviceId: string;
  agents: Agent[];
  friends: FriendView[];
  onClose: () => void;
  onOpenGroupChat: (topicId: string) => void;
  onGroupsSnapshotChange: (snap: CatGroupSnapshot) => void;
  showToast: (msg: string) => void;
}) {
  const { L } = useI18n();
  const [inviteOpen, setInviteOpen] = useState(false);
  const [pickedInvite, setPickedInvite] = useState<Record<string, boolean>>({});
  const [pendingPolicy, setPendingPolicy] = useState<"friends" | "all" | null>(null);
  const [confirmLeave, setConfirmLeave] = useState(false);
  const isDirect = Boolean(group && isDirectFriendGroup(group, myDeviceId));
  const directPeer = group && isDirect ? resolveDirectFriendPeer(group, myDeviceId, friends) : null;
  const heroName = group ? (isDirect ? (directPeer?.label || group.name) : group.name) : "";
  const { busy, syncing, patchGroup, sync, invite, leave } = useMobileGroupDrawerActions({
    group, isDirect, displayName: heroName, onClose, onGroupsSnapshotChange, showToast, L,
  });

  useEffect(() => {
    setInviteOpen(false);
    setPickedInvite({});
    setPendingPolicy(null);
    setConfirmLeave(false);
  }, [group?.id]);

  if (!group) return null;

  const availableAgents = agents.filter((a) => a.available);
  const existingIds = new Set(group.members.map((m) => m.deviceId));
  const invitableFriends = isDirect ? [] : friends.filter((f) => !existingIds.has(f.deviceId));
  const pickedInviteIds = Object.keys(pickedInvite).filter((k) => pickedInvite[k]);

  return (
    <>
      <MobileBottomSheet
        open
        onClose={onClose}
        ariaLabel={isDirect ? L("对话信息", "Chat Info") : L("猫猫群信息", "Cat Group Info")}
        header={
          <>
            <h3>{isDirect ? L("对话信息", "Chat Info") : L("猫猫群信息", "Cat Group Info")}</h3>
            <div className="m-bs-head-right">
              <button
                type="button"
                className="icon-btn"
                disabled={syncing}
                onClick={() => void sync()}
                aria-label={isDirect ? L("同步对话消息", "Sync chat") : L("同步群消息", "Sync group")}
              >
                <RefreshCw size={15} />
              </button>
              <button type="button" className="icon-btn" onClick={onClose} aria-label={L("关闭", "Close")}>
                <X size={16} />
              </button>
            </div>
          </>
        }
      >
        <div className="m-fr-sheet-hero">
          <div className="m-fr-sheet-person">
            {isDirect ? (
              <HumanAvatar
                name={heroName}
                avatar={directPeer?.friend?.avatar || directPeer?.member?.avatar}
                size={38}
                fallbackInitial="?"
              />
            ) : (
              <span className="m-fr-group-fallback">
                <Users size={19} />
              </span>
            )}
            <div className="m-fr-sheet-person-meta">
              <div className="m-fr-sheet-name">{heroName}</div>
              <div className="m-fr-sheet-sub">
                {isDirect
                  ? L("端到端加密 1 对 1 好友对话", "1-on-1 E2EE friend chat")
                  : L(`E2EE 无群主猫群 · ${group.members.length} 人`, `Ownerless E2EE group · ${group.members.length} members`)}
              </div>
            </div>
          </div>
          {group.topicId && (
            <button
              type="button"
              className="btn primary m-fr-sheet-cta"
              onClick={() => onOpenGroupChat(group.topicId)}
            >
              <MessageSquare size={15} />
              <span>{isDirect ? L("进入对话", "Open Chat") : L("进入群聊", "Open Group Chat")}</span>
              <ArrowUpRight size={14} />
            </button>
          )}
        </div>

        <GroupMembersDrawerSection
          group={group}
          myDeviceId={myDeviceId}
          isDirect={isDirect}
          invitableFriends={invitableFriends}
          inviteOpen={inviteOpen}
          pickedInvite={pickedInvite}
          busy={busy}
          onToggleInviteOpen={() => setInviteOpen((v) => !v)}
          onTogglePickFriend={(id) => setPickedInvite((prev) => ({ ...prev, [id]: !prev[id] }))}
          onInviteSubmit={() =>
            void invite(pickedInviteIds, () => {
              setInviteOpen(false);
              setPickedInvite({});
            })
          }
        />

        <GroupConfigAndLeaveSection
          group={group}
          isDirect={isDirect}
          availableAgents={availableAgents}
          busy={busy}
          confirmLeave={confirmLeave}
          onToggleMyCat={(agentId) => {
            if (busy) return;
            const next = group.myCatIds.includes(agentId)
              ? group.myCatIds.filter((id) => id !== agentId)
              : [...group.myCatIds, agentId];
            void patchGroup({ myCatIds: next });
          }}
          onSelectWakePolicy={(val) => {
            if (val === group.wakePolicy) return;
            if (val === "friends" || val === "all") setPendingPolicy(val);
            else void patchGroup({ wakePolicy: val }, L("已更新唤醒规则", "Wake policy updated"));
          }}
          onSetConfirmLeave={setConfirmLeave}
          onLeave={() => void leave()}
        />
      </MobileBottomSheet>

      <AutoAllowDangerModal
        open={pendingPolicy !== null}
        kind={isDirect ? "direct_friends" : pendingPolicy === "all" ? "group_all" : "group_friends"}
        targetName={heroName}
        busy={busy}
        onCancel={() => setPendingPolicy(null)}
        onConfirm={async () => {
          if (!pendingPolicy) return;
          const next: CatGroupWakePolicy = pendingPolicy;
          await patchGroup({ wakePolicy: next }, L("已更新唤醒规则", "Wake policy updated"));
          setPendingPolicy(null);
        }}
      />
    </>
  );
}

export function MobileCreateGroupDrawer({
  open,
  friends,
  agents,
  onClose,
  onCreated,
  showToast,
}: {
  open: boolean;
  friends: FriendView[];
  agents: Agent[];
  onClose: () => void;
  onCreated: (group: CatGroupView) => void;
  showToast: (msg: string) => void;
}) {
  const { L } = useI18n();
  const availableAgents = useMemo(() => agents.filter((a) => a.available), [agents]);
  const [name, setName] = useState("");
  const [pickedFriends, setPickedFriends] = useState<Record<string, boolean>>({});
  const [pickedCats, setPickedCats] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    setName("");
    setPickedFriends({});
    const def = availableAgents[0];
    setPickedCats(def ? { [def.id]: true } : {});
  }, [open, availableAgents]);

  const handleSubmit = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const created = await api.createGroup({
        name: name.trim() || L("猫猫临时群", "Cat Group"),
        myCatIds: Object.keys(pickedCats).filter((k) => pickedCats[k]),
        friendDeviceIds: Object.keys(pickedFriends).filter((k) => pickedFriends[k]),
      });
      onCreated(created);
      onClose();
      showToast(L(`已创建猫群「${created.name}」`, `Created "${created.name}"`));
    } catch (err) {
      showToast(err instanceof Error ? err.message : L("建群失败", "Failed to create group"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <MobileBottomSheet
      open={open}
      onClose={onClose}
      ariaLabel={L("拉一个猫猫群", "Start a Cat Group")}
      header={
        <>
          <h3>{L("拉一个猫猫群", "Start a Cat Group")}</h3>
          <button type="button" className="icon-btn" onClick={onClose} aria-label={L("关闭", "Close")}>
            <X size={16} />
          </button>
        </>
      }
      footer={
        <button
          type="button"
          className="btn primary m-fr-sheet-cta"
          disabled={busy}
          onClick={() => void handleSubmit()}
        >
          <Plus size={15} />
          <span>{busy ? L("创建中…", "Creating…") : L("创建端到端加密猫群", "Create E2EE Group")}</span>
        </button>
      }
    >
      <div className="m-bs-group">
        <div className="m-fr-sheet-sec">
          <div className="m-fr-sheet-sec-hd">
            <strong>{L("群名称", "Group Name")}</strong>
          </div>
          <input
            type="text"
            className="m-fr-text-input"
            maxLength={48}
            value={name}
            placeholder={L("例如：手机端打磨小群", "e.g. Mobile UI Sprint")}
            onChange={(e) => setName(e.target.value)}
          />
        </div>

        {availableAgents.length > 0 && (
          <div className="m-fr-sheet-sec">
            <div className="m-fr-sheet-sec-hd">
              <strong>{L("我带进群的猫", "My Cats in Group")}</strong>
            </div>
            <div className="m-fr-chip-wrap">
              {availableAgents.map((ag) => {
                const on = Boolean(pickedCats[ag.id]);
                return (
                  <button
                    key={ag.id}
                    type="button"
                    aria-pressed={on}
                    className={`m-fr-cat-chip${on ? "" : " is-dim"}`}
                    onClick={() => setPickedCats((prev) => ({ ...prev, [ag.id]: !prev[ag.id] }))}
                  >
                    <AgentAvatar agent={ag} size={AVATAR_SIZE.control} />
                    <span>{ag.displayName || ag.name}</span>
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </div>

      <div className="m-bs-sec">
        <span>{L("邀请猫咖好友（可选）", "Invite Friends (optional)")}</span>
        <span>{friends.length}</span>
      </div>
      {friends.length === 0 ? (
        <div className="m-bs-group">
          <div className="m-bs-empty">
            {L("暂无好友，可先建群稍后再拉入", "No friends yet — you can invite later")}
          </div>
        </div>
      ) : (
        <div className="m-bs-group">
          {friends.map((f, idx) => {
            const picked = Boolean(pickedFriends[f.deviceId]);
            return (
              <div key={f.deviceId}>
                {idx > 0 && <div className="m-bs-div" />}
                <button
                  type="button"
                  className={`m-bs-row${picked ? " is-selected" : ""}`}
                  onClick={() =>
                    setPickedFriends((prev) => ({ ...prev, [f.deviceId]: !prev[f.deviceId] }))
                  }
                >
                  <HumanAvatar
                    name={f.name}
                    avatar={f.avatar}
                    size={30}
                    badge={<span className={`m-fr-status-dot${f.status !== "offline" ? " is-online" : ""}`} />}
                  />
                  <span className="m-bs-row-main">
                    <span className="m-bs-row-title">{f.name}</span>
                    <span className="m-bs-row-sub">
                      {f.cats.map((c) => c.name).slice(0, 3).join(" · ") ||
                        (f.status === "offline" ? L("离线", "Offline") : L("在线", "Online"))}
                    </span>
                  </span>
                  {picked && <Check size={15} className="m-check-ico" />}
                </button>
              </div>
            );
          })}
        </div>
      )}
    </MobileBottomSheet>
  );
}
