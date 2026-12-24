import { Check, X } from "lucide-react";
import { useState } from "react";
import {
  api,
  groupCatToAgent,
  type Agent,
  type CatGroupSnapshot,
  type CatGroupView,
  type FriendView,
} from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { AVATAR_SIZE, AgentAvatar } from "../../ui/AgentAvatar";
import { HumanAvatar } from "../../ui/HumanAvatar";
import "./GroupInspectorPanel.css";

interface GroupCreateModalProps {
  mode: "create" | "invite";
  group?: CatGroupView | null;
  friends: FriendView[];
  agents: Agent[];
  onClose: () => void;
  onCreated?: (group: CatGroupView) => void;
  onInvited?: (snap: CatGroupSnapshot) => void;
}

function GroupFriendPickList({
  mode,
  candidates,
  pickedFriends,
  onToggle,
}: {
  mode: "create" | "invite";
  candidates: FriendView[];
  pickedFriends: Record<string, boolean>;
  onToggle: (deviceId: string) => void;
}) {
  const { L } = useI18n();
  if (candidates.length === 0) {
    return (
      <div className="grp-modal-empty">
        {mode === "invite"
          ? L("所有猫咖好友都已在本群中", "All friends are already in this group")
          : L("暂无猫咖好友，可先建群后在「好友」页添加好友再拉入", "No friends yet — you can still create the group first")}
      </div>
    );
  }
  return (
    <>
      {candidates.map((f) => {
        const picked = Boolean(pickedFriends[f.deviceId]);
        return (
          <button
            key={f.deviceId}
            type="button"
            className={`grp-modal-row${picked ? " is-picked" : ""}`}
            onClick={() => onToggle(f.deviceId)}
          >
            <HumanAvatar
              name={f.name}
              avatar={f.avatar}
              seed={f.deviceId || f.name}
              size={24}
              badge={<span className={`grp-h-dot${f.status !== "offline" ? " is-online" : ""}`} />}
            />
            <span className="grp-modal-row-meta">
              <span className="grp-modal-row-name">{f.name}</span>
              <span className="grp-modal-row-sub">
                {f.status === "offline"
                  ? L("离线（上线自动入群）", "Offline (auto-joins online)")
                  : L("在线", "Online")}
              </span>
            </span>
            <span className="grp-cat-stack">
              {(f.cats ?? []).slice(0, 3).map((c) => (
                <span key={c.id || c.name}>
                  <AgentAvatar agent={groupCatToAgent(c)} size={AVATAR_SIZE.compact} />
                </span>
              ))}
            </span>
            {picked && <Check size={14} strokeWidth={2.2} className="grp-check-ico" />}
          </button>
        );
      })}
    </>
  );
}

export function GroupCreateModal({
  mode,
  group,
  friends,
  agents,
  onClose,
  onCreated,
  onInvited,
}: GroupCreateModalProps) {
  const { L } = useI18n();
  const [name, setName] = useState("");
  const [pickedFriends, setPickedFriends] = useState<Record<string, boolean>>({});
  const availableAgents = agents.filter((a) => a.available);
  const [pickedCats, setPickedCats] = useState<Record<string, boolean>>(() => {
    const def = availableAgents[0];
    return def ? { [def.id]: true } : {};
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const existingMemberIds = new Set((group?.members ?? []).map((m) => m.deviceId));
  const candidates =
    mode === "invite" ? friends.filter((f) => !existingMemberIds.has(f.deviceId)) : friends;
  const selectedFriendIds = Object.keys(pickedFriends).filter((k) => pickedFriends[k]);
  const selectedCatIds = Object.keys(pickedCats).filter((k) => pickedCats[k]);

  const handleSubmit = async () => {
    setBusy(true);
    setError("");
    try {
      if (mode === "create") {
        const created = await api.createGroup({
          name: name.trim() || L("猫猫临时群", "Cat Group"),
          myCatIds: selectedCatIds,
          friendDeviceIds: selectedFriendIds,
        });
        onCreated?.(created);
        onClose();
      } else if (group && selectedFriendIds.length > 0) {
        onInvited?.(await api.inviteGroupMembers(group.id, selectedFriendIds));
        onClose();
      } else {
        onClose();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : L("操作失败", "Action failed"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="grp-modal-scrim"
      role="dialog"
      aria-modal="true"
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
    >
      <div className="grp-modal-card">
        <div className="grp-modal-head">
          <h3 className="grp-modal-title">
            {mode === "create"
              ? L("拉一个猫猫群", "Start a Cat Group")
              : L(`拉好友进「${group?.name ?? ""}」`, `Invite to "${group?.name ?? ""}"`)}
          </h3>
          <button type="button" className="icon-btn" onClick={onClose} disabled={busy} aria-label={L("关闭", "Close")}>
            <X size={15} />
          </button>
        </div>

        <p className="grp-modal-desc">
          {mode === "create"
            ? L("无群主平等临时群，端到端加密存入中心群服（仅存对话）；全员退群自动解散。", "Ownerless E2EE group storing only pure dialogue. Auto-dissolves when empty.")
            : L("所有群成员平等拉人，对方离线也可拉入，上线后自动同步入群。", "Any member can invite friends equally; offline friends auto-join when online.")}
        </p>

        {mode === "create" && (
          <div className="field">
            <input
              type="text"
              placeholder={L("群名称（例如：中继与插件联调小群）", "Group name")}
              value={name}
              maxLength={48}
              autoFocus
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !busy) void handleSubmit();
              }}
            />
          </div>
        )}

        {mode === "create" && availableAgents.length > 0 && (
          <div className="grp-modal-sec">
            <div className="grp-modal-sec-label">{L("我带进群的猫", "My cats in this group")}</div>
            <div className="grp-cat-chips">
              {availableAgents.map((ag) => {
                const on = Boolean(pickedCats[ag.id]);
                return (
                  <button
                    key={ag.id}
                    type="button"
                    className={`grp-cat-chip${on ? " is-selected" : " is-dim"}`}
                    onClick={() => setPickedCats((prev) => ({ ...prev, [ag.id]: !prev[ag.id] }))}
                  >
                    <AgentAvatar agent={ag} size={AVATAR_SIZE.compact} />
                    <span>{ag.displayName || ag.name}</span>
                    {on && <Check size={12} strokeWidth={2.2} />}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        <div className="grp-modal-sec">
          <div className="grp-modal-sec-label">
            {mode === "create"
              ? L("邀请猫咖好友（可先建群再拉）", "Invite friends (optional)")
              : L("选择要邀请的好友", "Select friends to invite")}
          </div>
          <div className="grp-modal-list">
            <GroupFriendPickList
              mode={mode}
              candidates={candidates}
              pickedFriends={pickedFriends}
              onToggle={(id) => setPickedFriends((prev) => ({ ...prev, [id]: !prev[id] }))}
            />
          </div>
        </div>

        {error && <div className="grp-modal-err">{error}</div>}

        <div className="grp-modal-foot">
          <button type="button" className="btn ghost" onClick={onClose} disabled={busy}>
            {L("取消", "Cancel")}
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={busy || (mode === "invite" && selectedFriendIds.length === 0)}
            onClick={() => void handleSubmit()}
          >
            {busy ? L("处理中…", "Working…") : mode === "create" ? L("创建猫猫群", "Create Group") : L("邀请入群", "Invite")}
          </button>
        </div>
      </div>
    </div>
  );
}
