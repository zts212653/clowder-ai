import {
  ArrowUpRight,
  Check,
  LogOut,
  Mail,
  MailOpen,
  MessageSquare,
  Pin,
  PinOff,
  Plus,
  RefreshCw,
  SlidersHorizontal,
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
import type { MobileSocialConversationItem } from "../../lib/mobileFriends";
import { AVATAR_SIZE, AgentAvatar } from "../../ui/AgentAvatar";
import { HumanAvatar } from "../../ui/HumanAvatar";
import { AutoAllowDangerModal } from "../../ui/OutboundSafetyUI";
import "../../ui/OutboundSafetyUI.css";
import { MobileBottomSheet } from "./MobileBottomSheet";

export function MobileConversationActionSheet({
  item,
  busy,
  onClose,
  onTogglePin,
  onToggleRead,
  onOpenSettings,
}: {
  item: MobileSocialConversationItem | null;
  busy: boolean;
  onClose: () => void;
  onTogglePin: (item: MobileSocialConversationItem) => void;
  onToggleRead: (item: MobileSocialConversationItem) => void;
  onOpenSettings: (item: MobileSocialConversationItem) => void;
}) {
  const { L } = useI18n();
  const canPinOrRead = Boolean(item?.topicId);
  const hasSettings = Boolean(item?.group || item?.friend);
  return (
    <MobileBottomSheet
      open={Boolean(item)}
      onClose={onClose}
      expandable={false}
      ariaLabel={L("会话操作", "Conversation actions")}
      header={
        <>
          <h3>{item?.displayName ?? ""}</h3>
          <button type="button" className="icon-btn" onClick={onClose} aria-label={L("关闭", "Close")}>
            <X size={16} />
          </button>
        </>
      }
    >
      {item && (
        <div className="m-bs-group">
          {canPinOrRead && (
            <>
              <button type="button" className="m-bs-row" disabled={busy} onClick={() => onTogglePin(item)}>
                <span className="m-bs-row-ico">
                  {item.pinned ? <PinOff size={15} /> : <Pin size={15} />}
                </span>
                <span className="m-bs-row-main">
                  <span className="m-bs-row-title">
                    {item.pinned ? L("取消置顶", "Unpin conversation") : L("置顶对话", "Pin to top")}
                  </span>
                  <span className="m-bs-row-sub">
                    {item.pinned
                      ? L("恢复按最近消息活跃度自动排序", "Return to sorting by recent activity")
                      : L("固定在猫友会话列表最上方", "Keep anchored at the top of Friends chats")}
                  </span>
                </span>
              </button>
              <div className="m-bs-div" />
              <button type="button" className="m-bs-row" disabled={busy} onClick={() => onToggleRead(item)}>
                <span className="m-bs-row-ico">
                  {item.unread > 0 ? <MailOpen size={15} /> : <Mail size={15} />}
                </span>
                <span className="m-bs-row-main">
                  <span className="m-bs-row-title">
                    {item.unread > 0 ? L("标为已读", "Mark as read") : L("标为未读", "Mark as unread")}
                  </span>
                </span>
              </button>
            </>
          )}
          {hasSettings && (
            <>
              {canPinOrRead && <div className="m-bs-div" />}
              <button type="button" className="m-bs-row" disabled={busy} onClick={() => onOpenSettings(item)}>
                <span className="m-bs-row-ico">
                  <SlidersHorizontal size={15} />
                </span>
                <span className="m-bs-row-main">
                  <span className="m-bs-row-title">
                    {item.kind === "group"
                      ? L("猫猫群成员与设置", "Group members & settings")
                      : L("好友权限与开放猫", "Friend permissions & cats")}
                  </span>
                </span>
              </button>
            </>
          )}
        </div>
      )}
    </MobileBottomSheet>
  );
}

function GroupMembersDrawerSection({
  group,
  myDeviceId,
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
        <span>{L(`群成员与猫 · ${group.members.length}`, `Members & Cats · ${group.members.length}`)}</span>
        {invitableFriends.length > 0 && (
          <button type="button" className="m-fr-link-btn" onClick={onToggleInviteOpen}>
            {inviteOpen ? L("收起", "Hide") : L("+ 拉好友", "+ Invite")}
          </button>
        )}
      </div>

      {inviteOpen && invitableFriends.length > 0 && (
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
  availableAgents,
  busy,
  confirmLeave,
  onToggleMyCat,
  onSelectWakePolicy,
  onSetConfirmLeave,
  onLeave,
}: {
  group: CatGroupView;
  availableAgents: Agent[];
  busy: boolean;
  confirmLeave: boolean;
  onToggleMyCat: (agentId: string) => void;
  onSelectWakePolicy: (val: CatGroupWakePolicy) => void;
  onSetConfirmLeave: (v: boolean) => void;
  onLeave: () => void;
}) {
  const { L } = useI18n();
  return (
    <>
      <div className="m-bs-group">
        <div className="m-fr-sheet-sec">
          <div className="m-fr-sheet-sec-hd">
            <strong>{L("我带进群的猫", "My Cats in Group")}</strong>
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
            <strong>{L("谁可直接 @ 唤醒我的猫", "Who Can @-Wake My Cats")}</strong>
          </div>
          <div className="m-fr-policy-list">
            {(
              [
                ["confirm", L("每次先提示再运行", "Ask before running"), L("仅本群生效；外部 @ 你的猫或代发前先弹确认卡", "This group only; asks before waking or relaying")],
                ["friends", L("仅我的猫咖好友", "Only my Cat Friends"), L("好友 @ 可自动唤醒，非好友 @ 仍弹确认卡", "Friends auto-wake; non-friends still prompt")],
                ["all", L("群内所有人（含非好友）", "Anyone in group"), L("高风险：群内任意成员可直接唤醒", "High risk: anyone in group can wake")],
              ] as const
            ).map(([val, title, desc]) => {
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
              {group.members.length <= 1
                ? L("你是最后一位成员，退出后该群将自动解散销毁。", "You are the last member; leaving permanently dissolves the group.")
                : L("退出后将不再接收该群消息，确认退出？", "You will stop receiving messages from this group. Leave?")}
            </span>
            <div className="m-fr-leave-acts">
              <button type="button" className="btn ghost btn-sm" disabled={busy} onClick={() => onSetConfirmLeave(false)}>
                {L("留着", "Stay")}
              </button>
              <button type="button" className="btn danger btn-sm" disabled={busy} onClick={onLeave}>
                <LogOut size={13} />
                <span>{busy ? L("退出中…", "Leaving…") : L("确认退出", "Leave Group")}</span>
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
            <span>{L("退出该猫猫群", "Leave Cat Group")}</span>
          </button>
        )}
      </div>
    </>
  );
}

function useMobileGroupDrawerActions({
  group,
  onClose,
  onGroupsSnapshotChange,
  showToast,
  L,
}: {
  group: CatGroupView | null;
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
      showToast(err instanceof Error ? err.message : L("更新群设置失败", "Failed to update group"));
    } finally {
      setBusy(false);
    }
  };

  const sync = async () => {
    if (syncing) return;
    setSyncing(true);
    try {
      onGroupsSnapshotChange(await api.syncGroups());
      showToast(L("已同步群消息", "Group synced"));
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
      showToast(L(`已退出「${group.name}」`, `Left "${group.name}"`));
    } catch (err) {
      showToast(err instanceof Error ? err.message : L("退群失败", "Failed to leave group"));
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
  const { busy, syncing, patchGroup, sync, invite, leave } = useMobileGroupDrawerActions({
    group, onClose, onGroupsSnapshotChange, showToast, L,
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
  const invitableFriends = friends.filter((f) => !existingIds.has(f.deviceId));
  const pickedInviteIds = Object.keys(pickedInvite).filter((k) => pickedInvite[k]);

  return (
    <>
      <MobileBottomSheet
        open
        onClose={onClose}
        ariaLabel={L("猫猫群信息", "Cat Group Info")}
        header={
          <>
            <h3>{L("猫猫群信息", "Cat Group Info")}</h3>
            <div className="m-bs-head-right">
              <button
                type="button"
                className="icon-btn"
                disabled={syncing}
                onClick={() => void sync()}
                aria-label={L("同步群消息", "Sync group")}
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
            <span className="m-fr-group-fallback">
              <Users size={19} />
            </span>
            <div className="m-fr-sheet-person-meta">
              <div className="m-fr-sheet-name">{group.name}</div>
              <div className="m-fr-sheet-sub">
                {L(`E2EE 无群主猫群 · ${group.members.length} 人`, `Ownerless E2EE group · ${group.members.length} members`)}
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
              <span>{L("进入群聊", "Open Group Chat")}</span>
              <ArrowUpRight size={14} />
            </button>
          )}
        </div>

        <GroupMembersDrawerSection
          group={group}
          myDeviceId={myDeviceId}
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
            else void patchGroup({ wakePolicy: val }, L("已更新群唤醒规则", "Wake policy updated"));
          }}
          onSetConfirmLeave={setConfirmLeave}
          onLeave={() => void leave()}
        />
      </MobileBottomSheet>

      <AutoAllowDangerModal
        open={pendingPolicy !== null}
        kind={pendingPolicy === "all" ? "group_all" : "group_friends"}
        targetName={group.name}
        busy={busy}
        onCancel={() => setPendingPolicy(null)}
        onConfirm={async () => {
          if (!pendingPolicy) return;
          const next: CatGroupWakePolicy = pendingPolicy;
          await patchGroup({ wakePolicy: next }, L("已更新群唤醒规则", "Wake policy updated"));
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
