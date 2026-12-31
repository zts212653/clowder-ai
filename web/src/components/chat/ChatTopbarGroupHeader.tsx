import { AlertTriangle, GitBranch, PanelLeft, PanelRight, Pin, UserPlus, Users } from "lucide-react";
import { ChatBubbleIcon } from "../../ui/ChatBubbleIcon";
import { useEffect, useRef, useState } from "react";
import { groupCatToAgent, type CatGroupView, type FriendView } from "../../lib/api";
import { resolveGroupMemberOwnerTags } from "../../lib/groupMentions";
import { useI18n } from "../../lib/i18n";
import { isImeComposing } from "../../lib/ime";
import {
  isDirectFriendGroup,
  resolveCatGroupDisplayName,
  resolveDirectFriendPeer,
} from "../../lib/sidebarCatGroups";
import { AVATAR_SIZE, AgentAvatar } from "../../ui/AgentAvatar";
import { WorkingIndicator } from "../../ui/WorkingIndicator";
import "../../ui/OutboundSafetyUI.css";
import "./ChatTopbarGroupHeader.css";

interface GroupTopbarLeftProps {
  group: CatGroupView;
  myDeviceId?: string;
  friends?: readonly FriendView[];
  pinned: boolean;
  showRailToggle?: boolean;
  onToggleRail?: () => void;
  onRenameGroup: (name: string) => void;
  onTogglePin?: () => Promise<void>;
  onOpenInspector: () => void;
}

export function GroupTopbarLeft({
  group,
  myDeviceId,
  friends,
  pinned,
  showRailToggle = false,
  onToggleRail,
  onRenameGroup,
  onTogglePin,
  onOpenInspector,
}: GroupTopbarLeftProps) {
  const { L } = useI18n();
  const isDirect = isDirectFriendGroup(group, myDeviceId);
  const directPeer = isDirect ? resolveDirectFriendPeer(group, myDeviceId, friends) : null;
  const displayName = isDirect
    ? (directPeer?.label || resolveCatGroupDisplayName(group, myDeviceId, friends))
    : resolveCatGroupDisplayName(group, myDeviceId, friends);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(displayName);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setDraft(displayName);
    setEditing(false);
  }, [group.id, displayName]);

  useEffect(() => {
    if (editing) {
      inputRef.current?.focus();
      inputRef.current?.select();
    }
  }, [editing]);

  const commit = () => {
    const clean = draft.trim();
    setEditing(false);
    if (!isDirect && clean && clean !== displayName && clean !== group.name) onRenameGroup(clean);
    else setDraft(displayName);
  };

  return (
    <div className="crumb-wrap">
      {showRailToggle && onToggleRail && (
        <button
          type="button"
          className="icon-btn"
          title={L("展开对话列表", "Show conversations")}
          aria-label={L("展开对话列表", "Show conversations")}
          onClick={onToggleRail}
        >
          <PanelLeft size={15} strokeWidth={1.75} />
        </button>
      )}
      <button
        type="button"
        className="crumb-repo-btn"
        onClick={onOpenInspector}
        title={
          isDirect
            ? L("查看对话信息与设置", "Chat info & settings")
            : L("查看群成员与设置", "Group members & settings")
        }
      >
        {isDirect ? <ChatBubbleIcon size={13.5} strokeWidth={1.8} /> : <Users size={13.5} strokeWidth={1.8} />}
        <span className="crumb-repo-name">
          {isDirect ? L("好友对话", "Direct Chat") : L("猫猫群", "Cat Group")}
        </span>
      </button>
      <span className="crumb-sep">/</span>
      {!isDirect && editing ? (
        <input
          ref={inputRef}
          className="title-input is-editing"
          value={draft}
          maxLength={48}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (isImeComposing(e)) return;
            if (e.key === "Enter") {
              e.preventDefault();
              commit();
            } else if (e.key === "Escape") {
              setDraft(displayName);
              setEditing(false);
            }
          }}
        />
      ) : isDirect ? (
        <span className="title-btn is-static" title={L("1 对 1 好友对话", "1-on-1 friend chat")}>
          {displayName}
        </span>
      ) : (
        <button
          type="button"
          className="title-btn"
          title={L("点击修改群名", "Click to rename group")}
          onClick={() => setEditing(true)}
        >
          {displayName}
        </button>
      )}
      {onTogglePin && (
        <button
          type="button"
          className={`icon-btn chat-pin-btn${pinned ? " is-pinned" : ""}`}
          title={
            pinned
              ? L("取消置顶", "Unpin")
              : isDirect
                ? L("置顶此对话", "Pin chat")
                : L("置顶此群", "Pin group")
          }
          onClick={() => void onTogglePin()}
        >
          <Pin size={13.5} strokeWidth={1.8} fill={pinned ? "currentColor" : "none"} />
        </button>
      )}
    </div>
  );
}

interface GroupTopbarRightProps {
  group: CatGroupView;
  myDeviceId: string;
  sceneOpen: boolean;
  privateThreadOpen?: boolean;
  privateThreadCount?: number;
  privateThreadWorking?: boolean;
  onTogglePrivateThread?: () => void;
  onMentionCat: (mentionText: string) => void;
  onOpenInvite: () => void;
  onOpenSafetySettings?: () => void;
  onToggleScene: () => void;
}

export function GroupTopbarRight({
  group,
  myDeviceId,
  sceneOpen,
  privateThreadOpen = false,
  privateThreadCount = 0,
  privateThreadWorking = false,
  onTogglePrivateThread,
  onMentionCat,
  onOpenInvite,
  onOpenSafetySettings,
  onToggleScene,
}: GroupTopbarRightProps) {
  const { L } = useI18n();
  const isDirect = isDirectFriendGroup(group, myDeviceId);
  const working = group.working ?? [];
  const showWakeWarning = group.myCatIds.length > 0 && group.wakePolicy !== "confirm";
  const isWakeAll = !isDirect && group.wakePolicy === "all";
  const ownerTags = resolveGroupMemberOwnerTags(group.members);
  const allCats = group.members.flatMap((m) => {
    const owner = ownerTags.get(m.deviceId.trim()) ?? (m.displayName || m.deviceId.slice(0, 8));
    const online = m.online || m.deviceId === myDeviceId;
    return m.cats.map((c) => ({ cat: c, deviceId: m.deviceId, owner, online }));
  });
  const isCatWorking = (deviceId: string, catId: string, catName: string) =>
    working.some(
      (w) =>
        w.deviceId === deviceId &&
        ((Boolean(catId && w.catId) && w.catId?.toLowerCase() === catId.toLowerCase()) ||
          (Boolean(catName && w.catName) &&
            w.catName.trim().toLowerCase() === catName.trim().toLowerCase())),
    );
  const workingSummary = working
    .slice(0, 2)
    .map((w) => `${w.ownerName} · ${w.catName}`)
    .join(" / ");
  const workingOverflow = working.length > 2 ? ` +${working.length - 2}` : "";
  const workingFullTitle = working.map((w) => `${w.ownerName} · ${w.catName}`).join(" / ");

  return (
    <>
      {working.length > 0 && (
        <span
          className="grp-topbar-working"
          title={L(`${workingFullTitle} 干活中`, `${workingFullTitle} working`)}
        >
          <WorkingIndicator size={11} />
          <span className="grp-topbar-working-text">
            {workingSummary}
            {workingOverflow} {L("干活中", "working")}
          </span>
        </span>
      )}
      {showWakeWarning && (
        <button
          type="button"
          className={`grp-topbar-warn${isWakeAll ? " is-high" : ""}`}
          title={
            isDirect
              ? L(
                  "对方可直接 @ 唤醒你的猫并外发回复 · 点击打开对话设置收紧",
                  "This friend can @-wake your cats without confirmation · click to tighten",
                )
              : isWakeAll
                ? L(
                    "高风险：群内所有人（含非好友）可直接 @ 唤醒你的猫并外发回复 · 点击打开群设置收紧",
                    "High risk: anyone in this group can @-wake your cats without confirmation · click to tighten",
                  )
                : L(
                    "群内好友可直接 @ 唤醒你的猫并外发回复 · 点击打开群设置收紧",
                    "Friends in this group can @-wake your cats without confirmation · click to tighten",
                  )
          }
          onClick={() => (onOpenSafetySettings ? onOpenSafetySettings() : onToggleScene())}
        >
          <AlertTriangle size={12} strokeWidth={2.2} aria-hidden="true" />
          <span>
            {isDirect
              ? L("对方可直唤", "Direct wake on")
              : isWakeAll
                ? L("全员可直唤", "Anyone can wake")
                : L("好友可直唤", "Friends can wake")}
          </span>
        </button>
      )}
      {allCats.length > 0 && (
        <div
          className="grp-topbar-stack"
          title={L("悬停散开 · 点击任意猫头像直接 @", "Hover to expand · click any cat to @mention")}
        >
          {allCats.map(({ cat, deviceId, owner, online }) => {
            const catWorking = isCatWorking(deviceId, cat.id, cat.name);
            const statusText = catWorking
              ? L("干活中", "working")
              : online
                ? L("在线", "online")
                : L("离线", "offline");
            return (
              <button
                key={`${deviceId}-${cat.id || cat.name}`}
                type="button"
                className={`grp-topbar-cat-btn${online ? "" : " is-offline"}${catWorking ? " is-working" : ""}`}
                title={L(
                  `点击 @${owner}/${cat.name}（${statusText}）`,
                  `Click to @${owner}/${cat.name} (${statusText})`,
                )}
                onClick={() => onMentionCat(`@${owner}/${cat.name} `)}
              >
                <AgentAvatar agent={groupCatToAgent(cat)} size={AVATAR_SIZE.control} />
              </button>
            );
          })}
        </div>
      )}
      <span className="topbar-divider" />
      {!isDirect && (
        <button
          type="button"
          className="icon-btn"
          title={L("拉好友进群", "Invite friends")}
          onClick={onOpenInvite}
        >
          <UserPlus size={15} strokeWidth={1.75} />
        </button>
      )}
      {onTogglePrivateThread && (
        <button
          type="button"
          className={`grp-topbar-thread-btn${privateThreadOpen ? " is-active" : ""}`}
          title={
            privateThreadOpen
              ? L("收起本聊私有话题栏（仅自己可见）", "Hide private side topics")
              : L("打开本聊私有话题栏（仅自己可见）", "Open private side topics (visible only to you)")
          }
          aria-pressed={privateThreadOpen}
          onClick={onTogglePrivateThread}
        >
          {privateThreadWorking ? (
            <WorkingIndicator size={11} />
          ) : (
            <GitBranch size={13.5} strokeWidth={1.85} />
          )}
          <span className="grp-topbar-thread-label">{L("私有话题", "Side topics")}</span>
          {privateThreadCount > 0 && (
            <span className="grp-topbar-thread-count">{privateThreadCount}</span>
          )}
        </button>
      )}
      <button
        type="button"
        className={`icon-btn${sceneOpen ? " is-active" : ""}`}
        title={
          isDirect
            ? sceneOpen
              ? L("收起对话信息", "Hide chat info")
              : L("展开对话信息", "Show chat info")
            : sceneOpen
              ? L("收起群成员与设置", "Hide members")
              : L("展开群成员与设置", "Show members")
        }
        onClick={onToggleScene}
      >
        <PanelRight size={15} strokeWidth={1.7} />
      </button>
    </>
  );
}
