import { Archive, ArrowUpRight, BellOff, Compass, Folder, Infinity as InfinityIcon, Pin, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, isFriendThreadTopic, isGroupTopic, type Agent, type DetectedHarness, type Project, type Topic, type TopicRelation } from "../../lib/api";
import type { FriendThreadPeer } from "../../lib/friendPrivacy";
import { collectDerivedPrivateTopics } from "../../lib/socialThreadPane";
import { resolveEffectiveNewTopicProjectId } from "../../lib/newTopicPrefs";
import type { RelayHostState } from "../../lib/relayClient";
import { compareTopics, mergeTopicSnapshot, selectionAfterDelete } from "../../lib/topicFilter";
import { AVATAR_SIZE, AgentAvatar, resolveFormattedAgentRuntime } from "../../ui/AgentAvatar";
import { ChatBubbleIcon } from "../../ui/ChatBubbleIcon";
import { HumanAvatar } from "../../ui/HumanAvatar";
import { getTopicDisplayTitle } from "../../lib/topicTitle";
import { computeTopicRelations } from "../../lib/topicTree";
import { topicStatusClass } from "./mobileTypes";
import { MobileBottomSheet } from "./MobileBottomSheet";
import "./MobileTopicSettingsSheet.css";

export function shouldOpenNewTopicPicker(defaultProjectId: string | undefined, projectCount: number): boolean {
  return defaultProjectId === undefined && projectCount > 0;
}

export function useMobileNewTopic({
  activeHost,
  projects,
  L,
  setTopics,
  onOpenPickerSheet,
  onCloseSheet,
  onSelectTopic,
  onMarkTopicCreatedOpen,
  onOpenTopicPath,
  showToast,
}: {
  activeHost: RelayHostState | undefined;
  projects: Project[];
  L: (zh: string, en: string) => string;
  setTopics: React.Dispatch<React.SetStateAction<Topic[]>>;
  onOpenPickerSheet: () => void;
  onCloseSheet: () => void;
  onSelectTopic: (topicId: string) => void;
  onMarkTopicCreatedOpen: (topicId: string) => void;
  onOpenTopicPath: (topicId: string) => void;
  showToast: (msg: string) => void;
}) {
  const [creatingProjectId, setCreatingProjectId] = useState<string | null>(null);
  const creatingRef = useRef(false);
  const activeHostIdRef = useRef(activeHost?.deviceId ?? "");
  activeHostIdRef.current = activeHost?.deviceId ?? "";

  const createTopicInProject = useCallback(
    async (projectId: string) => {
      if (!activeHost || creatingRef.current) return;
      const requestHostId = activeHost.deviceId;
      creatingRef.current = true;
      setCreatingProjectId(projectId);
      try {
        const effectiveProjectId = resolveEffectiveNewTopicProjectId(projectId, projects);
        const created = await api.createTopic({
          projectIds: effectiveProjectId ? [effectiveProjectId] : undefined,
        });
        if (activeHostIdRef.current !== requestHostId) return;
        setTopics((prev) => [created, ...prev].sort(compareTopics));
        onCloseSheet();
        onSelectTopic(created.id);
        onMarkTopicCreatedOpen(created.id);
        onOpenTopicPath(created.id);
        showToast(L("已创建新话题", "Topic created"));
      } catch (e) {
        if (activeHostIdRef.current === requestHostId) {
          showToast(e instanceof Error ? e.message : L("创建话题失败", "Failed to create topic"));
        }
      } finally {
        creatingRef.current = false;
        setCreatingProjectId(null);
      }
    },
    [activeHost, projects, setTopics, onCloseSheet, onSelectTopic, onMarkTopicCreatedOpen, onOpenTopicPath, showToast, L],
  );

  const openNewTopic = useCallback(
    (defaultProjectId?: string) => {
      if (shouldOpenNewTopicPicker(defaultProjectId, projects.length)) {
        onOpenPickerSheet();
        return;
      }
      void createTopicInProject(defaultProjectId ?? "");
    },
    [projects.length, onOpenPickerSheet, createTopicInProject],
  );

  return {
    creatingProjectId,
    creatingTopic: creatingProjectId !== null,
    createTopicInProject,
    openNewTopic,
  };
}

export interface MobileNewTopicSheetProps {
  open: boolean;
  projects: Project[];
  creatingProjectId?: string | null;
  L: (zh: string, en: string) => string;
  onClose: () => void;
  onPickProject: (projectId: string) => void;
}

export function MobileNewTopicSheet({
  open,
  projects,
  creatingProjectId = null,
  L,
  onClose,
  onPickProject,
}: MobileNewTopicSheetProps) {
  const creating = creatingProjectId !== null;
  return (
    <MobileBottomSheet
      open={open}
      onClose={onClose}
      expandable={false}
      ariaLabel={L("选择目录新建话题", "New Topic")}
      header={
        <>
          <h3>{L("选择目录新建话题", "New Topic")}</h3>
          <button type="button" className="icon-btn" onClick={onClose} aria-label={L("关闭", "Close")}>
            <X size={16} />
          </button>
        </>
      }
    >
      <div className="m-bs-group">
        <button
          type="button"
          className="m-bs-row"
          disabled={creating}
          aria-busy={creatingProjectId === "" || undefined}
          onClick={() => onPickProject("")}
        >
          <span className="m-bs-row-ico"><ChatBubbleIcon size={14} strokeWidth={1.9} /></span>
          <span className="m-bs-row-main">
            <span className="m-bs-row-title">{L("纯讨论（不挂目录）", "General (no directory)")}</span>
          </span>
          {creatingProjectId === "" && <span className="m-bs-row-sub">{L("创建中…", "Creating…")}</span>}
        </button>
        {projects.map((p) => (
          <div key={p.id}>
            <div className="m-bs-div" />
            <button
              type="button"
              className="m-bs-row"
              disabled={creating}
              aria-busy={creatingProjectId === p.id || undefined}
              onClick={() => onPickProject(p.id)}
            >
              <span className="m-bs-row-ico"><Folder size={14} /></span>
              <span className="m-bs-row-main">
                <span className="m-bs-row-title">{p.name}</span>
              </span>
              {creatingProjectId === p.id && <span className="m-bs-row-sub">{L("创建中…", "Creating…")}</span>}
            </button>
          </div>
        ))}
      </div>
    </MobileBottomSheet>
  );
}

export interface MobileTopicSettingsSheetProps {
  onSelectTopic: (id: string, role: TopicRelation["role"]) => void;
  open: boolean;
  activeTopic: Topic | undefined;
  topics: Topic[];
  leadAgent: Agent | undefined;
  readyAgents: Agent[];
  harnesses: DetectedHarness[];
  L: (zh: string, en: string) => string;
  onClose: () => void;
  setTopics: React.Dispatch<React.SetStateAction<Topic[]>>;
  onArchivedFallback: (nextTopicId: string) => void;
  showToast: (msg: string) => void;
  friendPeer?: FriendThreadPeer;
  directFriendDeviceId?: string;
  openingFriend?: boolean;
  hostOnline?: boolean;
  onOpenFriendChat?: (deviceId: string, sourceTopicId?: string) => void | Promise<unknown>;
}

function TopicFriendPeerSection({
  topicId,
  friendPeer,
  openingFriend = false,
  hostOnline = true,
  onOpenFriendChat,
  L,
}: {
  topicId: string;
  friendPeer?: FriendThreadPeer;
  openingFriend?: boolean;
  hostOnline?: boolean;
  onOpenFriendChat?: (deviceId: string, sourceTopicId?: string) => void | Promise<unknown>;
  L: (zh: string, en: string) => string;
}) {
  if (!friendPeer || friendPeer.kind === "none" || friendPeer.kind === "loading") return null;
  if (friendPeer.kind === "removed") {
    return (
      <>
        <div className="m-bs-sec"><span>{L("好友来信", "Friend thread")}</span></div>
        <div className="m-bs-group">
          <div className="m-dev-row">
            <HumanAvatar size={28} shape="circle" fallbackInitial="?" />
            <div className="m-bs-row-main">
              <span className="m-bs-row-title">{L("已移除好友", "Removed friend")}</span>
              <span className="m-bs-row-sub">
                {L("该好友已移除，无法打开 1v1 对话", "This friend was removed; 1v1 chat is unavailable")}
              </span>
            </div>
          </div>
        </div>
      </>
    );
  }
  return (
    <>
      <div className="m-bs-sec"><span>{L("好友来信", "Friend thread")}</span></div>
      <div className="m-bs-group">
        <button
          type="button"
          className="m-bs-row"
          disabled={openingFriend || !hostOnline || !onOpenFriendChat}
          aria-busy={openingFriend || undefined}
          onClick={() => void onOpenFriendChat?.(friendPeer.deviceId, topicId)}
        >
          <HumanAvatar
            name={friendPeer.name}
            avatar={friendPeer.friend.avatar}
            size={28}
            shape="circle"
            fallbackInitial="?"
            badge={friendPeer.online ? <span className="m-bs-friend-dot" aria-hidden="true" /> : undefined}
          />
          <span className="m-bs-row-main">
            <span className="m-bs-row-title">
              {L(`打开与 ${friendPeer.name} 的 1v1 对话`, `Open 1v1 chat with ${friendPeer.name}`)}
            </span>
            <span className="m-bs-row-sub">
              {!hostOnline
                ? L("电脑离线，连上后可直达对话", "Computer offline — connect to open chat")
                : friendPeer.online
                  ? L("在线 · 直达人与人私聊", "Online · Jump to direct 1v1 chat")
                  : L("当前离线 · 可查看记录或留言", "Offline · View history or leave a message")}
            </span>
          </span>
          <ArrowUpRight size={15} className="m-bs-row-sub" aria-hidden="true" />
        </button>
      </div>
    </>
  );
}

function TopicLeadSection({
  activeTopic,
  leadAgent,
  readyAgents,
  harnesses,
  busy,
  L,
  onSetLeadAgent,
}: {
  activeTopic: Topic;
  leadAgent: Agent | undefined;
  readyAgents: Agent[];
  harnesses: DetectedHarness[];
  busy: boolean;
  L: (zh: string, en: string) => string;
  onSetLeadAgent: (agentId: string) => void;
}) {
  return (
    <>
      <div className="m-bs-sec">
        <span>{L("本话题统筹（点头像切换或取消）", "Topic Lead (tap avatar to set or clear)")}</span>
        {leadAgent && (
          <span>{L(`当前：${leadAgent.displayName}`, `Current: ${leadAgent.displayName}`)}</span>
        )}
      </div>
      <div className="m-bs-group m-lead-picker-card">
        <div className="m-lead-avatar-grid">
          {readyAgents.map((a) => {
            const isPicked = activeTopic.leadAgentId === a.id;
            const spec = resolveFormattedAgentRuntime(a, harnesses, activeTopic.agentEfforts?.[a.id]);
            return (
              <button
                key={a.id}
                type="button"
                className={`m-lead-avatar-cell${isPicked ? " is-picked" : ""}`}
                disabled={busy}
                onClick={() => onSetLeadAgent(a.id)}
                title={spec.fullText}
              >
                <span className="m-lead-avatar-wrap">
                  <AgentAvatar agent={a} size={AVATAR_SIZE.control} showHarnessCorner />
                  {isPicked && (
                    <span className="m-lead-compass">
                      <Compass size={10} />
                    </span>
                  )}
                </span>
                <span className="m-lead-avatar-name">{a.displayName}</span>
                {spec.effortPart && (
                  <span
                    className="runtime-effort-kbd is-compact"
                    data-effort-tier={spec.effortTier ?? undefined}
                  >
                    {spec.effortPart}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </div>
    </>
  );
}

function TopicEndlessSection({
  activeTopic,
  endlessGoalDraft,
  busy,
  L,
  onChangeGoal,
  onToggleEndless,
  onSaveEndlessGoal,
}: {
  activeTopic: Topic;
  endlessGoalDraft: string;
  busy: boolean;
  L: (zh: string, en: string) => string;
  onChangeGoal: (v: string) => void;
  onToggleEndless: () => void;
  onSaveEndlessGoal: () => void;
}) {
  return (
    <>
      <div className="m-bs-sec">
        <span>{L("RSI 模式", "RSI Mode")}</span>
        {activeTopic.endlessMode && (
          <span>
            {L(
              `已跑 ${activeTopic.endlessRounds ?? 0} 轮`,
              `${activeTopic.endlessRounds ?? 0} ${(activeTopic.endlessRounds ?? 0) === 1 ? "round" : "rounds"}`,
            )}
          </span>
        )}
      </div>
      <div className="m-bs-group">
        <div className="m-dev-row">
          <div className="m-bs-row-main">
            <span className="m-dev-label">{L("持续自主推进", "Autonomous continuation")}</span>
            <span className="m-bs-row-sub">
              {L(
                "成员完成一轮后自动继续，直到达成目标",
                "Members keep iterating automatically until the goal is reached",
              )}
            </span>
          </div>
          <button
            type="button"
            className={`btn btn-sm${activeTopic.endlessMode ? " primary" : " subtle"}`}
            disabled={busy}
            onClick={onToggleEndless}
          >
            <InfinityIcon size={13} />
            <span>{activeTopic.endlessMode ? L("已开启", "On") : L("开启", "Enable")}</span>
          </button>
        </div>
        {activeTopic.endlessMode && (
          <>
            <div className="m-bs-div" />
            <div className="m-goal-box">
              <textarea
                rows={2}
                className="m-goal-input"
                placeholder={L(
                  "写明本话题的终态验收目标…",
                  "Describe the final acceptance goal for this topic…",
                )}
                value={endlessGoalDraft}
                onChange={(e) => onChangeGoal(e.target.value)}
              />
              <button
                type="button"
                className="btn subtle btn-sm"
                disabled={busy}
                onClick={onSaveEndlessGoal}
              >
                {L("保存目标", "Save goal")}
              </button>
            </div>
          </>
        )}
      </div>
    </>
  );
}

function TopicProjectsSection({
  projects,
  L,
}: {
  projects: Topic["projects"];
  L: (zh: string, en: string) => string;
}) {
  if (projects.length === 0) return null;
  return (
    <>
      <div className="m-bs-sec">
        <span>{L("关联工作目录", "Linked directories")}</span>
        <span>{projects.length}</span>
      </div>
      <div className="m-bs-group">
        {projects.map((p, idx) => (
          <div key={p.id}>
            {idx > 0 && <div className="m-bs-div" />}
            <div className="m-dev-row">
              <Folder size={14} className="m-proj-ico" />
              <div className="m-bs-row-main">
                <span className="m-bs-row-title">{p.name}</span>
                <span className="m-bs-row-sub">{p.path}</span>
              </div>
              {idx === 0 && <span className="m-role-pill">{L("主目录", "Primary")}</span>}
            </div>
          </div>
        ))}
      </div>
    </>
  );
}

function TopicManageSection({
  activeTopic,
  titleDraft,
  busy,
  L,
  onChangeTitle,
  onSaveTitle,
  onTogglePin,
  onToggleMute,
  onArchive,
}: {
  activeTopic: Topic;
  titleDraft: string;
  busy: boolean;
  L: (zh: string, en: string) => string;
  onChangeTitle: (v: string) => void;
  onSaveTitle: () => void;
  onTogglePin: () => void;
  onToggleMute: () => void;
  onArchive: () => void;
}) {
  return (
    <>
      <div className="m-bs-sec">
        <span>{L("标题与管理", "Title & Management")}</span>
      </div>
      <div className="m-bs-group">
        <div className="m-rename-row">
          <input
            type="text"
            className="m-form-input"
            value={titleDraft}
            onChange={(e) => onChangeTitle(e.target.value)}
            placeholder={L("输入话题标题…", "Enter topic title…")}
          />
          <button
            type="button"
            className="btn subtle btn-sm"
            disabled={busy || !titleDraft.trim() || titleDraft.trim() === activeTopic.title}
            onClick={onSaveTitle}
          >
            {L("保存", "Save")}
          </button>
        </div>
        <div className="m-bs-div" />
        <button type="button" className="m-bs-row" disabled={busy} onClick={onTogglePin}>
          <Pin size={14} />
          <span className="m-bs-row-main">
            <span className="m-bs-row-title">
              {activeTopic.pinned ? L("取消置顶", "Unpin topic") : L("置顶此话题", "Pin topic")}
            </span>
          </span>
        </button>
        <div className="m-bs-div" />
        <div className="m-dev-row">
          <BellOff size={14} className="muted-ico" aria-hidden="true" />
          <div className="m-bs-row-main">
            <span className="m-bs-row-title">{L("消息免打扰", "Mute notifications")}</span>
            <span className="m-bs-row-sub">
              {L(
                "不弹窗响铃、不计入总红数，待审批与 @ 我仍安静可见",
                "Silence alerts & global badges; approvals and @mentions stay visible",
              )}
            </span>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={Boolean(activeTopic.muted)}
            aria-label={L("消息免打扰", "Mute notifications")}
            className={`toggle-switch${activeTopic.muted ? " is-on" : ""}`}
            disabled={busy}
            onClick={onToggleMute}
          />
        </div>
        <div className="m-bs-div" />
        <button
          type="button"
          className="m-bs-row m-stop-all-row"
          disabled={busy}
          onClick={onArchive}
        >
          <Archive size={14} />
          <span className="m-bs-row-main">
            <span className="m-bs-row-title">{L("归档话题", "Archive topic")}</span>
            <span className="m-bs-row-sub">
              {L(
                "隐藏于默认列表，可随时在电脑端恢复",
                "Hides from the main list; can be restored anytime on desktop",
              )}
            </span>
          </span>
        </button>
      </div>
    </>
  );
}

function useTopicSettingsDrafts(open: boolean, activeTopic: Topic | undefined) {
  const [titleDraft, setTitleDraft] = useState("");
  const [endlessGoalDraft, setEndlessGoalDraft] = useState("");
  const initializedTopicIdRef = useRef("");

  useEffect(() => {
    if (!open) {
      initializedTopicIdRef.current = "";
      return;
    }
    if (activeTopic && initializedTopicIdRef.current !== activeTopic.id) {
      initializedTopicIdRef.current = activeTopic.id;
      setTitleDraft(activeTopic.title);
      setEndlessGoalDraft(activeTopic.endlessGoal ?? "");
    }
  }, [open, activeTopic]);

  return { titleDraft, setTitleDraft, endlessGoalDraft, setEndlessGoalDraft };
}

interface UseTopicSettingsActionsOptions {
  activeTopic: Topic | undefined;
  topics: Topic[];
  titleDraft: string;
  endlessGoalDraft: string;
  L: (zh: string, en: string) => string;
  onClose: () => void;
  setTopics: React.Dispatch<React.SetStateAction<Topic[]>>;
  onArchivedFallback: (nextTopicId: string) => void;
  showToast: (msg: string) => void;
}

function useTopicPatcher(
  activeTopic: Topic | undefined,
  setTopics: React.Dispatch<React.SetStateAction<Topic[]>>,
  showToast: (msg: string) => void,
) {
  const [busy, setBusy] = useState(false);

  const patchTopic = (
    patch: Parameters<typeof api.updateTopic>[1],
    successMsg: (updated: Topic) => string,
    fallbackErr: string,
    afterUpdate?: (updated: Topic) => void,
  ) => {
    if (busy || !activeTopic) return;
    setBusy(true);
    void api
      .updateTopic(activeTopic.id, patch)
      .then((updated) => {
        setTopics((prev) =>
          prev.map((t) => (t.id === updated.id ? mergeTopicSnapshot(t, updated) : t)),
        );
        afterUpdate?.(updated);
        showToast(successMsg(updated));
      })
      .catch((e) => showToast(e instanceof Error ? e.message : fallbackErr))
      .finally(() => setBusy(false));
  };

  return { busy, patchTopic };
}

function useTopicSettingsActions({
  activeTopic,
  topics,
  titleDraft,
  endlessGoalDraft,
  L,
  onClose,
  setTopics,
  onArchivedFallback,
  showToast,
}: UseTopicSettingsActionsOptions) {
  const { busy, patchTopic } = useTopicPatcher(activeTopic, setTopics, showToast);

  return {
    busy,
    onSetLeadAgent: (agentId: string) => {
      if (!activeTopic) return;
      const nextLead = activeTopic.leadAgentId === agentId ? "" : agentId;
      patchTopic(
        { leadAgentId: nextLead },
        () => (nextLead ? L("已更新本话题统筹", "Topic lead updated") : L("已取消本话题统筹", "Topic lead cleared")),
        L("设置失败", "Failed to update"),
      );
    },
    onToggleEndless: () => {
      if (!activeTopic) return;
      const nextEnabled = !activeTopic.endlessMode;
      patchTopic(
        { endlessMode: nextEnabled },
        () => (nextEnabled ? L("已开启 RSI 模式", "RSI mode enabled") : L("已关闭 RSI 模式", "RSI mode disabled")),
        L("切换失败", "Failed to toggle"),
      );
    },
    onSaveEndlessGoal: () =>
      patchTopic(
        { endlessGoal: endlessGoalDraft.trim() },
        () => L("已保存 RSI 目标", "RSI goal saved"),
        L("保存失败", "Failed to save"),
      ),
    onSaveTitle: () => {
      if (!activeTopic) return;
      const clean = titleDraft.trim();
      if (!clean || clean === activeTopic.title) return;
      patchTopic(
        { title: clean },
        () => L("已更新标题", "Title updated"),
        L("更新标题失败", "Failed to update title"),
      );
    },
    onTogglePin: () => {
      if (!activeTopic) return;
      patchTopic(
        { pinned: !activeTopic.pinned },
        (u) => (u.pinned ? L("已置顶话题", "Topic pinned") : L("已取消置顶", "Topic unpinned")),
        L("操作失败", "Action failed"),
      );
    },
    onToggleMute: () => {
      if (!activeTopic) return;
      patchTopic(
        { muted: !activeTopic.muted },
        (u) => (u.muted ? L("已开启消息免打扰", "Notifications muted") : L("已恢复消息提醒", "Notifications unmuted")),
        L("操作失败", "Action failed"),
      );
    },
    onArchive: () => {
      if (!activeTopic) return;
      patchTopic(
        { archived: true },
        () => L("已归档话题", "Topic archived"),
        L("归档失败", "Failed to archive"),
        () => {
          onClose();
          onArchivedFallback(selectionAfterDelete(topics, activeTopic.id) ?? "");
        },
      );
    },
  };
}

export function MobileTopicSettingsSheet({
  onSelectTopic,
  open,
  activeTopic,
  topics,
  leadAgent,
  readyAgents,
  harnesses,
  L,
  onClose,
  setTopics,
  onArchivedFallback,
  showToast,
  friendPeer,
  directFriendDeviceId,
  openingFriend,
  hostOnline,
  onOpenFriendChat,
}: MobileTopicSettingsSheetProps) {
  const [limit, setLimit] = useState(15);
  useEffect(() => setLimit(15), [open, activeTopic?.id]);
  const relations: Array<{ topic: Topic; role: TopicRelation["role"] | "friend_thread" }> = open && activeTopic
    ? computeTopicRelations(activeTopic, topics)
    : [];
  if (open && activeTopic && directFriendDeviceId) {
    const seen = new Set(relations.map((r) => r.topic.id));
    for (const ft of collectDerivedPrivateTopics(topics, activeTopic.id, directFriendDeviceId)) {
      if (isFriendThreadTopic(ft) && !seen.has(ft.id)) {
        seen.add(ft.id);
        relations.push({ topic: ft, role: "friend_thread" });
      }
    }
  }
  const rank = ({ role, topic }: { role: TopicRelation["role"] | "friend_thread"; topic: Topic }) =>
    role === "parent" ? 0 : role === "sibling" ? 3 : topic.status === "working" ? 1 : 2;
  relations.sort((a, b) => rank(a) - rank(b));
  const remaining = relations.length - limit;
  const { titleDraft, setTitleDraft, endlessGoalDraft, setEndlessGoalDraft } =
    useTopicSettingsDrafts(open, activeTopic);
  const actions = useTopicSettingsActions({
    activeTopic, topics, titleDraft, endlessGoalDraft, L, onClose,
    setTopics, onArchivedFallback, showToast,
  });

  return (
    <MobileBottomSheet
      open={open && Boolean(activeTopic)}
      onClose={onClose}
      ariaLabel={L("话题设置", "Topic Settings")}
      header={
        <>
          <h3>{L("话题设置", "Topic Settings")}</h3>
          <button type="button" className="icon-btn" onClick={onClose} aria-label={L("关闭", "Close")}>
            <X size={16} />
          </button>
        </>
      }
    >
      {activeTopic && (
        <>
          <TopicFriendPeerSection
            topicId={activeTopic.id}
            friendPeer={friendPeer}
            openingFriend={openingFriend}
            hostOnline={hostOnline}
            onOpenFriendChat={onOpenFriendChat}
            L={L}
          />
          {relations.length > 0 && <>
            <div className="m-bs-sec"><span>{L("关联话题", "Related topics")}</span><span>{relations.length}</span></div>
            <div className="m-bs-group m-related-topics">
              {relations.slice(0, limit).map(({ topic, role }) => (
                <button key={topic.id} type="button" className="m-bs-row" onClick={() => { onClose(); onSelectTopic(topic.id, role === "friend_thread" ? "child" : role); }}>
                  <span className={`m-dot ${topicStatusClass(topic.status)}`} />
                  <span className="m-bs-row-main"><span className="m-bs-row-title">{getTopicDisplayTitle(topic.title, L)}</span></span>
                  <span className="m-bs-row-sub">
                    {role === "parent"
                      ? L("返回上级", "Back to parent")
                      : role === "friend_thread"
                        ? L("好友来信", "Friend")
                        : role === "child"
                          ? L("子话题", "Subtopic")
                          : L("同级", "Sibling")}
                  </span>
                </button>
              ))}
              {remaining > 0 && (
                <button type="button" className="m-bs-row" onClick={() => setLimit(limit + 30)}>
                  {L(`展开更多（还有 ${remaining} 条）`, `Show more (${remaining} left)`)}
                </button>
              )}
            </div>
          </>}
          {!isGroupTopic(activeTopic) && (
            <>
              <TopicLeadSection
                activeTopic={activeTopic} leadAgent={leadAgent} readyAgents={readyAgents}
                harnesses={harnesses} busy={actions.busy} L={L}
                onSetLeadAgent={actions.onSetLeadAgent}
              />
              <TopicEndlessSection
                activeTopic={activeTopic} endlessGoalDraft={endlessGoalDraft}
                busy={actions.busy} L={L} onChangeGoal={setEndlessGoalDraft}
                onToggleEndless={actions.onToggleEndless}
                onSaveEndlessGoal={actions.onSaveEndlessGoal}
              />
              <TopicProjectsSection projects={activeTopic.projects} L={L} />
            </>
          )}
          <TopicManageSection
            activeTopic={activeTopic} titleDraft={titleDraft}
            busy={actions.busy} L={L} onChangeTitle={setTitleDraft}
            onSaveTitle={actions.onSaveTitle} onTogglePin={actions.onTogglePin}
            onToggleMute={actions.onToggleMute} onArchive={actions.onArchive}
          />
        </>
      )}
    </MobileBottomSheet>
  );
}
