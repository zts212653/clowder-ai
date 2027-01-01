import { useAppearanceFeature } from "../../lib/appearance";
import {
  ChevronDown,
  LocateFixed,
  Monitor,
  PanelRight,
  Pin,
  Search,
} from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  isAgentReady,
  type Agent,
  type CatGroupView,
  type CompanionSnapshot,
  type DetectedHarness,
  type FriendView,
  type Project,
  type ProjectWorktrees,
  type Topic,
  type TopicRelation,
} from "../../lib/api";
import { buildCompanionTopbarTooltip } from "../../lib/companionDisplay";
import { formatFindShortcutLabel } from "../../lib/findShortcut";
import { useI18n } from "../../lib/i18n";
import { isImeComposing } from "../../lib/ime";
import { relayClient } from "../../lib/relayClient";
import { getTopicDisplayTitle } from "../../lib/topicTitle";
import { AVATAR_SIZE, AgentAvatar } from "../../ui/AgentAvatar";
import { LeadRoster, type RsiBoardShortcut } from "../../ui/LeadRoster";
import { TopicLineagePopover } from "../../ui/TopicLineagePopover";
import { WorkingIndicator } from "../../ui/WorkingIndicator";
import { WorktreePopover, type BrowsingWorktree, type RemoveWorktrees, type SyncWorktrees } from "../../ui/WorktreePopover";
import { ChatTopbarRepoMenu, FriendThreadBreadcrumb } from "./ChatTopbarRepoMenu";
import { GroupTopbarLeft, GroupTopbarRight } from "./ChatTopbarGroupHeader";
import { TopbarAttentionTag } from "./TopbarAttentionTag";

export interface ChatGroupContext {
  group: CatGroupView;
  myDeviceId: string;
  friends?: readonly FriendView[];
  showRailToggle?: boolean;
  onToggleRail?: () => void;
  privateThreadOpen?: boolean;
  privateThreadCount?: number;
  privateThreadWorking?: boolean;
  onTogglePrivateThread?: () => void;
  onOpenInvite: () => void;
  onOpenSafetySettings?: () => void;
  onTightenWakePolicy?: (groupId: string) => Promise<void>;
}

export interface ChatTopbarTopicActions {
  onOpenFilesPanel: (openAttachPicker?: boolean) => void;
  onAttachRefProject: (projectId: string) => Promise<void>;
  onAttachRefPath: (dirPath: string) => Promise<void>;
  onRemoveProject: (projectId: string) => Promise<void>;
  onDeleteProject?: (project: Project) => Promise<void>;
  onSetPrimaryProject: (projectId: string) => Promise<void>;
  onRenameTopic: (title: string) => void;
  onLocateTopic?: () => void;
  onTogglePin?: () => Promise<void>;
  onSetLeadAgent: (agentId: string) => Promise<void>;
  onToggleEndless?: (enabled: boolean) => Promise<void>;
  onSaveEndlessGoal?: (goal: string) => Promise<void>;
  rsiBoard?: RsiBoardShortcut | null;
}

interface ChatTopbarProps extends ChatTopbarTopicActions {
  topic: Topic;
  projects: Project[];
  agents: Agent[];
  harnesses: DetectedHarness[];
  workingAgents: Agent[];
  endlessRetrying: boolean;
  isCompanionTopic: boolean;
  companionSnapshot: CompanionSnapshot | null;
  companionMainAgent: Agent | null;
  onSwitchCompanionMainCat?: (agentId: string) => Promise<void>;
  onOpenMemberSettings?: (tab?: "members" | "cli") => void;
  sceneOpen: boolean;
  chatRightInset: number;
  openWorkbenchTabCount: number;
  onToggleScene: () => void;
  finderOpen?: boolean;
  onToggleFinder?: () => void;
  onDismissStatus: () => Promise<void>;
  attentionCount?: number;
  onJumpAttention?: () => void;
  topicRelations: TopicRelation[];
  parentRelation: TopicRelation | null;
  onSpawnSubtopic?: (opts?: { parentTopic?: Topic; title?: string; sourceMessageId?: string }) => Promise<void>;
  onDetachTopic?: () => Promise<void>;
  onSelectTopic?: (topicId: string) => void;
  worktreeRepos: ProjectWorktrees[];
  onSyncWorktrees?: SyncWorktrees;
  onBrowseWorktree: (wt: BrowsingWorktree) => void;
  onQuoteFile: (refText: string) => void;
  onRemoveWorktrees: RemoveWorktrees;
  onJumpStreaming?: () => void;
  friends?: readonly FriendView[] | null;
  openingFriendDeviceId?: string | null;
  onOpenFriendChat?: (deviceId: string, sourceTopicId?: string) => void | Promise<unknown>;
  groupCtx?: ChatGroupContext | null;
  onMentionGroupCat?: (mentionText: string) => void;
}

type LocalizeFn = (zh: string, en: string) => string;

function ChatPinButton({
  pinned,
  onTogglePin,
  L,
}: {
  pinned: boolean;
  onTogglePin: () => Promise<void>;
  L: LocalizeFn;
}) {
  const [busy, setBusy] = useState(false);

  return (
    <button
      type="button"
      className={`icon-btn chat-pin-btn${pinned ? " is-pinned" : ""}`}
      title={pinned ? L("取消置顶此话题", "Unpin topic") : L("置顶此话题", "Pin topic")}
      aria-label={pinned ? L("取消置顶此话题", "Unpin topic") : L("置顶此话题", "Pin topic")}
      aria-pressed={pinned}
      disabled={busy}
      onClick={async () => {
        if (busy) return;
        setBusy(true);
        try {
          await onTogglePin();
        } finally {
          setBusy(false);
        }
      }}
    >
      <Pin size={13.5} strokeWidth={1.8} fill={pinned ? "currentColor" : "none"} />
    </button>
  );
}

function CompanionTopbarLeft({
  topicId,
  companionMainAgent,
  companionSnapshot,
  agents,
  onSwitchCompanionMainCat,
  onOpenMemberSettings,
  isEn,
  L,
}: {
  topicId: string;
  companionMainAgent: Agent | null;
  companionSnapshot: CompanionSnapshot | null;
  agents: Agent[];
  onSwitchCompanionMainCat?: (agentId: string) => Promise<void>;
  onOpenMemberSettings?: (tab?: "members" | "cli") => void;
  isEn: boolean;
  L: LocalizeFn;
}) {
  const [mainCatPopOpen, setMainCatPopOpen] = useState(false);
  const mainCatPopRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setMainCatPopOpen(false);
  }, [topicId, companionMainAgent?.id]);

  useEffect(() => {
    if (!mainCatPopOpen) return;
    const onDown = (e: MouseEvent) => {
      if (mainCatPopRef.current && !mainCatPopRef.current.contains(e.target as Node)) {
        setMainCatPopOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMainCatPopOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [mainCatPopOpen]);

  return (
    <div className="comp-topbar-left">
      {companionMainAgent ? (
        <div className="comp-maincat-anchor" ref={mainCatPopRef}>
          <button
            type="button"
            className={`comp-maincat-btn${mainCatPopOpen ? " is-open" : ""}`}
            title={
              mainCatPopOpen
                ? undefined
                : buildCompanionTopbarTooltip(companionMainAgent.displayName, isEn)
            }
            aria-label={L(
              `伙伴 · ${companionMainAgent.displayName}，点击切换常驻主猫`,
              `Companion · ${companionMainAgent.displayName}, click to switch Main Cat`,
            )}
            aria-haspopup="menu"
            aria-expanded={mainCatPopOpen}
            onClick={() => setMainCatPopOpen((v) => !v)}
          >
            <AgentAvatar agent={companionMainAgent} size={AVATAR_SIZE.control} />
            <span className="comp-topbar-title">{L("伙伴", "Companion")}</span>
            <span className="comp-topbar-sep" aria-hidden="true">
              ·
            </span>
            <span className="comp-topbar-catname">{companionMainAgent.displayName}</span>
            <ChevronDown className="comp-topbar-chev" size={12} strokeWidth={2} />
          </button>
          {mainCatPopOpen && onSwitchCompanionMainCat && (
            <div
              className="comp-maincat-pop"
              role="menu"
              aria-label={L("选择常驻主猫", "Choose Main Cat")}
            >
              <div className="comp-maincat-pop-title">{L("选择常驻主猫", "Choose Main Cat")}</div>
              {agents.map((ag) => {
                const active = ag.id === companionMainAgent.id;
                return (
                  <button
                    key={ag.id}
                    type="button"
                    className={`comp-maincat-pop-row${active ? " is-active" : ""}`}
                    onClick={() => {
                      setMainCatPopOpen(false);
                      if (!active) void onSwitchCompanionMainCat(ag.id);
                    }}
                  >
                    <AgentAvatar agent={ag} size={AVATAR_SIZE.control} />
                    <span className="comp-maincat-pop-name">{ag.displayName}</span>
                    <span className="comp-maincat-pop-role">
                      {active
                        ? L("当前主猫", "Active")
                        : !isAgentReady(ag)
                          ? L("未就绪", "Not ready")
                          : ag.adapter}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      ) : (
        <>
          <span className="comp-topbar-title">{L("伙伴", "Companion")}</span>
          {onOpenMemberSettings && (
            <button
              type="button"
              className="comp-maincat-setup-btn"
              title={L("前往成员设置配置主猫", "Open member settings to configure a Main Cat")}
              onClick={() => onOpenMemberSettings("members")}
            >
              {L("去配置主猫", "Set up Main Cat")}
            </button>
          )}
        </>
      )}
      <span className="comp-topbar-status">
        {!companionMainAgent ? (
          <>
            <span className="comp-topbar-dot is-muted" aria-hidden="true" />
            <span>{L("尚未配置成员", "No members yet")}</span>
          </>
        ) : !isAgentReady(companionMainAgent) ? (
          <>
            <span className="comp-topbar-dot is-warn" aria-hidden="true" />
            <span>{L("主猫未就绪 · 自动整理已暂停", "Not ready · auto-organize paused")}</span>
          </>
        ) : companionSnapshot?.organizing ? (
          <>
            <WorkingIndicator size={11} />
            <span>{L("正在整理…", "Organizing…")}</span>
          </>
        ) : (
          <>
            <span className="comp-topbar-dot" aria-hidden="true" />
            <span>
              {companionSnapshot?.config.lastOrganizedAt
                ? L("已整理", "Organized")
                : L("自动整理已开启", "Auto-organize on")}
            </span>
          </>
        )}
      </span>
    </div>
  );
}

function NormalTopbarCrumb({
  topic,
  projects,
  friends,
  openingFriendDeviceId,
  onOpenFriendChat,
  parentRelation,
  topicRelations,
  onOpenFilesPanel,
  onAttachRefProject,
  onAttachRefPath,
  onRemoveProject,
  onDeleteProject,
  onSetPrimaryProject,
  onRenameTopic,
  onLocateTopic,
  onSelectTopic,
  onSpawnSubtopic,
  onDetachTopic,
  L,
}: {
  topic: Topic;
  projects: Project[];
  friends?: readonly FriendView[] | null;
  openingFriendDeviceId?: string | null;
  onOpenFriendChat?: (deviceId: string, sourceTopicId?: string) => void | Promise<unknown>;
  parentRelation: TopicRelation | null;
  topicRelations: TopicRelation[];
  onOpenFilesPanel: (openAttachPicker?: boolean) => void;
  onAttachRefProject: (projectId: string) => Promise<void>;
  onAttachRefPath: (dirPath: string) => Promise<void>;
  onRemoveProject: (projectId: string) => Promise<void>;
  onDeleteProject?: (project: Project) => Promise<void>;
  onSetPrimaryProject: (projectId: string) => Promise<void>;
  onRenameTopic: (title: string) => void;
  onLocateTopic?: () => void;
  onSelectTopic?: (topicId: string) => void;
  onSpawnSubtopic?: (opts?: { parentTopic?: Topic; title?: string; sourceMessageId?: string }) => Promise<void>;
  onDetachTopic?: () => Promise<void>;
  L: LocalizeFn;
}) {
  const [titleDraft, setTitleDraft] = useState(topic.title);
  const [editingTitle, setEditingTitle] = useState(false);
  const titleInputRef = useRef<HTMLInputElement>(null);
  const initializedTopicIdRef = useRef(topic.id);

  useEffect(() => {
    if (initializedTopicIdRef.current !== topic.id) {
      initializedTopicIdRef.current = topic.id;
      setEditingTitle(false);
      setTitleDraft(topic.title);
      return;
    }
    if (!editingTitle) {
      setTitleDraft(topic.title);
    }
  }, [topic.id, topic.title, editingTitle]);

  useEffect(() => {
    if (editingTitle) {
      titleInputRef.current?.focus();
      titleInputRef.current?.select();
    }
  }, [editingTitle]);

  const commitTitle = () => {
    const trimmed = titleDraft.trim();
    if (trimmed && trimmed !== topic.title) {
      onRenameTopic(trimmed);
    } else {
      setTitleDraft(topic.title);
    }
    setEditingTitle(false);
  };

  return (
    <div className="crumb-wrap">
      <ChatTopbarRepoMenu
        topic={topic}
        projects={projects}
        onOpenFilesPanel={onOpenFilesPanel}
        onAttachRefProject={onAttachRefProject}
        onAttachRefPath={onAttachRefPath}
        onRemoveProject={onRemoveProject}
        onDeleteProject={onDeleteProject}
        onSetPrimaryProject={onSetPrimaryProject}
      />

      <span className="crumb-sep" aria-hidden="true">
        /
      </span>

      <FriendThreadBreadcrumb
        topic={topic}
        friends={friends}
        openingFriendDeviceId={openingFriendDeviceId}
        onOpenFriendChat={onOpenFriendChat}
      />

      {parentRelation && onSelectTopic && (() => {
        const parentTitle = getTopicDisplayTitle(parentRelation.topic.title, L);
        return (
          <>
            <button
              type="button"
              className="crumb-parent-btn"
              title={L(
                `回到上级话题「${parentTitle}」`,
                `Back to parent topic "${parentTitle}"`,
              )}
              onClick={() => onSelectTopic(parentRelation.topic.id)}
            >
              {parentTitle}
            </button>
            <span className="crumb-sep" aria-hidden="true">
              /
            </span>
          </>
        );
      })()}

      {editingTitle ? (
        <input
          ref={titleInputRef}
          className="title-input is-editing"
          value={titleDraft}
          aria-label={L("话题标题", "Topic title")}
          onChange={(e) => setTitleDraft(e.target.value)}
          onBlur={commitTitle}
          onKeyDown={(e) => {
            if (isImeComposing(e)) return;
            if (e.key === "Enter") {
              e.preventDefault();
              commitTitle();
            } else if (e.key === "Escape") {
              e.preventDefault();
              setTitleDraft(topic.title);
              setEditingTitle(false);
            }
          }}
        />
      ) : (
        <button
          type="button"
          className="title-btn"
          title={L("重命名话题", "Rename topic")}
          onClick={() => {
            setTitleDraft(topic.title);
            setEditingTitle(true);
          }}
        >
          {getTopicDisplayTitle(topic.title, L)}
        </button>
      )}

      {!editingTitle && onLocateTopic && (
        <button
          type="button"
          className="icon-btn chat-locate-btn"
          title={L("在侧栏定位当前话题", "Reveal current topic in sidebar")}
          aria-label={L("在侧栏定位当前话题", "Reveal current topic in sidebar")}
          onMouseDown={(event) => event.preventDefault()}
          onClick={onLocateTopic}
        >
          <LocateFixed size={15} strokeWidth={1.75} aria-hidden="true" />
        </button>
      )}

      {!editingTitle && onSelectTopic && (
        <TopicLineagePopover
          topic={topic}
          relations={topicRelations}
          onSelectTopic={onSelectTopic}
          onSpawnSubtopic={onSpawnSubtopic}
          onDetachTopic={onDetachTopic}
        />
      )}
    </div>
  );
}

function NormalTopbarRight({
  topic, agents, harnesses, workingAgents, endlessRetrying, rsiBoard, sceneOpen,
  openWorkbenchTabCount, onToggleScene, finderOpen = false, onToggleFinder, onTogglePin,
  onSetLeadAgent, onToggleEndless, onSaveEndlessGoal, onDismissStatus, attentionCount = 0,
  onJumpAttention, onSelectTopic, worktreeRepos, onSyncWorktrees,
  onBrowseWorktree, onQuoteFile, onRemoveWorktrees, onJumpStreaming, L,
}: Pick<
  ChatTopbarProps,
  | "topic" | "agents" | "harnesses" | "workingAgents" | "endlessRetrying" | "rsiBoard"
  | "sceneOpen" | "openWorkbenchTabCount" | "onToggleScene" | "finderOpen" | "onToggleFinder"
  | "onTogglePin" | "onSetLeadAgent" | "onToggleEndless" | "onSaveEndlessGoal"
  | "onDismissStatus" | "attentionCount" | "onJumpAttention" | "onSelectTopic"
  | "worktreeRepos" | "onSyncWorktrees" | "onBrowseWorktree"
  | "onQuoteFile" | "onRemoveWorktrees" | "onJumpStreaming"
> & { L: LocalizeFn }) {
  const showWorkbenchLabel = useAppearanceFeature("workbenchLabel");
  const wbToggleLabel =
    openWorkbenchTabCount > 0
      ? L(
          `展开工作台（${openWorkbenchTabCount} 个已打开标签）`,
          `Open workbench (${openWorkbenchTabCount} open tabs)`,
        )
      : L("展开右侧工作台", "Open right workbench");

  return (
    <>
      <LeadRoster
        topicId={topic.id}
        agents={agents}
        harnesses={harnesses}
        agentEfforts={topic.agentEfforts}
        leadAgentId={topic.leadAgentId}
        endlessMode={Boolean(topic.endlessMode)}
        endlessRounds={topic.endlessRounds ?? 0}
        endlessRetrying={endlessRetrying}
        endlessGoal={topic.endlessGoal ?? ""}
        endlessGoalSource={topic.endlessGoalSource ?? ""}
        rsiBoard={rsiBoard}
        placement="topbar"
        onSelect={onSetLeadAgent}
        onToggleEndless={onToggleEndless}
        onSaveEndlessGoal={onSaveEndlessGoal}
      />
      <TopbarAttentionTag
        topic={topic}
        attentionCount={attentionCount}
        onJumpAttention={onJumpAttention}
        onDismissStatus={onDismissStatus}
        L={L}
      />
      {onTogglePin && !topic.archived && (
        <ChatPinButton pinned={Boolean(topic.pinned)} onTogglePin={onTogglePin} L={L} />
      )}
      {onToggleFinder && <FinderToggleButton open={finderOpen} onToggle={onToggleFinder} L={L} />}
      <WorktreePopover
        key={`${topic.id}\0${topic.projects.map((p) => p.path).join("\0")}`}
        topic={topic}
        agents={agents}
        workingAgents={workingAgents}
        isRouting={topic.status === "working" && workingAgents.length === 0}
        repos={worktreeRepos}
        onSyncWorktrees={onSyncWorktrees}
        onSelectTopic={(tid) => onSelectTopic?.(tid)}
        onBrowseWorktree={onBrowseWorktree}
        onQuotePath={onQuoteFile}
        onRemoveWorktrees={onRemoveWorktrees}
        onJumpStreaming={onJumpStreaming}
      />
      {!sceneOpen && (
        <button
          type="button"
          className={`icon-btn${openWorkbenchTabCount > 0 ? " has-wb-badge" : ""}${showWorkbenchLabel ? "" : " scene-toggle"}`}
          title={wbToggleLabel}
          aria-label={wbToggleLabel}
          onClick={onToggleScene}
        >
          <PanelRight size={15} strokeWidth={1.7} />
          {showWorkbenchLabel && (
            <span aria-hidden="true" className="theme-workbench-name">{L("工作台", "Workbench")}</span>
          )}
          {openWorkbenchTabCount > 0 && (
            <span className="chat-wb-toggle-count">{openWorkbenchTabCount}</span>
          )}
        </button>
      )}
    </>
  );
}

function FinderToggleButton({ open, onToggle, L }: { open: boolean; onToggle: () => void; L: LocalizeFn }) {
  const shortcut = formatFindShortcutLabel();
  return (
    <button type="button" className={`icon-btn${open ? " is-active" : ""}`} title={L(`查找本话题消息（${shortcut}）`, `Find messages in topic (${shortcut})`)} aria-label={L("查找本话题消息", "Find messages in topic")} aria-pressed={open} onClick={onToggle}>
      <Search size={14} strokeWidth={1.8} />
    </button>
  );
}

function RemoteHostCrumb() {
  const { L } = useI18n();
  const snap = useSyncExternalStore(
    (cb) => relayClient.subscribe(cb),
    () => relayClient.getSnapshot(),
  );
  if (snap.relayShell || !snap.activeHostId) return null;
  const host = snap.hosts.find((h) => h.deviceId === snap.activeHostId);
  const name = host?.deviceName || snap.activeHostId;
  return (
    <button
      type="button"
      className="crumb-remote-host"
      title={L(`正在操控远端设备 ${name} · 点击返回本机`, `Viewing remote host ${name} · Click to return to this computer`)}
      onClick={() => relayClient.setActiveHost("")}
    >
      <Monitor size={11.5} strokeWidth={1.9} aria-hidden="true" />
      <span>{name}</span>
    </button>
  );
}

export function ChatTopbar({
  topic,
  projects,
  agents,
  harnesses,
  workingAgents,
  endlessRetrying,
  isCompanionTopic,
  companionSnapshot,
  companionMainAgent,
  onSwitchCompanionMainCat,
  onOpenMemberSettings,
  sceneOpen,
  chatRightInset,
  openWorkbenchTabCount,
  onToggleScene,
  finderOpen = false,
  onToggleFinder,
  onOpenFilesPanel,
  onAttachRefProject,
  onAttachRefPath,
  onRemoveProject,
  onDeleteProject,
  onSetPrimaryProject,
  onRenameTopic,
  onLocateTopic,
  onTogglePin,
  onSetLeadAgent,
  onToggleEndless,
  onSaveEndlessGoal,
  rsiBoard,
  onDismissStatus,
  attentionCount,
  onJumpAttention,
  topicRelations,
  parentRelation,
  onSpawnSubtopic,
  onDetachTopic,
  onSelectTopic,
  worktreeRepos,
  onSyncWorktrees,
  onBrowseWorktree,
  onQuoteFile,
  onRemoveWorktrees,
  onJumpStreaming,
  friends,
  openingFriendDeviceId,
  onOpenFriendChat,
  groupCtx,
  onMentionGroupCat,
}: ChatTopbarProps) {
  const { isEn, L } = useI18n();
  const companionToggleLabel = sceneOpen
    ? L("收起右侧记忆与挂念", "Hide memory & follow-ups")
    : L("展开右侧记忆与挂念", "Show memory & follow-ups");

  return (
    <header
      className={`chat-topbar${!sceneOpen ? " is-scene-closed" : ""}`}
      style={chatRightInset > 0 ? { paddingRight: `${16 + chatRightInset}px` } : undefined}
    >
      <div className="chat-topbar-left">
        <RemoteHostCrumb />
        {isCompanionTopic ? (
          <CompanionTopbarLeft
            topicId={topic.id}
            companionMainAgent={companionMainAgent}
            companionSnapshot={companionSnapshot}
            agents={agents}
            onSwitchCompanionMainCat={onSwitchCompanionMainCat}
            onOpenMemberSettings={onOpenMemberSettings}
            isEn={isEn}
            L={L}
          />
        ) : groupCtx ? (
          <GroupTopbarLeft
            group={groupCtx.group}
            myDeviceId={groupCtx.myDeviceId}
            friends={groupCtx.friends}
            pinned={Boolean(topic.pinned)}
            showRailToggle={groupCtx.showRailToggle}
            onToggleRail={groupCtx.onToggleRail}
            onRenameGroup={onRenameTopic}
            onTogglePin={onTogglePin}
            onOpenInspector={onToggleScene}
          />
        ) : (
          <NormalTopbarCrumb
            topic={topic}
            projects={projects}
            friends={friends}
            openingFriendDeviceId={openingFriendDeviceId}
            onOpenFriendChat={onOpenFriendChat}
            parentRelation={parentRelation}
            topicRelations={topicRelations}
            onOpenFilesPanel={onOpenFilesPanel}
            onAttachRefProject={onAttachRefProject}
            onAttachRefPath={onAttachRefPath}
            onRemoveProject={onRemoveProject}
            onDeleteProject={onDeleteProject}
            onSetPrimaryProject={onSetPrimaryProject}
            onRenameTopic={onRenameTopic}
            onLocateTopic={onLocateTopic}
            onSelectTopic={onSelectTopic}
            onSpawnSubtopic={onSpawnSubtopic}
            onDetachTopic={onDetachTopic}
            L={L}
          />
        )}
      </div>

      <div className="chat-topbar-right">
        {isCompanionTopic ? (
          <>
            {onToggleFinder && <FinderToggleButton open={finderOpen} onToggle={onToggleFinder} L={L} />}
            <button
              type="button"
              className={`icon-btn scene-toggle${sceneOpen ? " is-active" : ""}`}
              title={companionToggleLabel}
              aria-label={companionToggleLabel}
              onClick={onToggleScene}
            >
              <PanelRight size={15} strokeWidth={1.7} />
            </button>
          </>
        ) : groupCtx ? (
          <>
            <TopbarAttentionTag
              topic={topic}
              attentionCount={attentionCount}
              onJumpAttention={onJumpAttention}
              onDismissStatus={onDismissStatus}
              L={L}
            />
            {onToggleFinder && <FinderToggleButton open={finderOpen} onToggle={onToggleFinder} L={L} />}
            <GroupTopbarRight
              group={groupCtx.group}
              myDeviceId={groupCtx.myDeviceId}
              sceneOpen={sceneOpen}
              privateThreadOpen={groupCtx.privateThreadOpen}
              privateThreadCount={groupCtx.privateThreadCount}
              privateThreadWorking={groupCtx.privateThreadWorking}
              onTogglePrivateThread={groupCtx.onTogglePrivateThread}
              onMentionCat={(text) => onMentionGroupCat?.(text)}
              onOpenInvite={groupCtx.onOpenInvite}
              onOpenSafetySettings={groupCtx.onOpenSafetySettings}
              onToggleScene={onToggleScene}
            />
          </>
        ) : (
          <NormalTopbarRight
            topic={topic}
            agents={agents}
            harnesses={harnesses}
            workingAgents={workingAgents}
            endlessRetrying={endlessRetrying}
            rsiBoard={rsiBoard}
            sceneOpen={sceneOpen}
            openWorkbenchTabCount={openWorkbenchTabCount}
            onToggleScene={onToggleScene}
            finderOpen={finderOpen}
            onToggleFinder={onToggleFinder}
            onTogglePin={onTogglePin}
            onSetLeadAgent={onSetLeadAgent}
            onToggleEndless={onToggleEndless}
            onSaveEndlessGoal={onSaveEndlessGoal}
            onDismissStatus={onDismissStatus}
            attentionCount={attentionCount}
            onJumpAttention={onJumpAttention}
            onSelectTopic={onSelectTopic}
            worktreeRepos={worktreeRepos}
            onSyncWorktrees={onSyncWorktrees}
            onBrowseWorktree={onBrowseWorktree}
            onQuoteFile={onQuoteFile}
            onRemoveWorktrees={onRemoveWorktrees}
            onJumpStreaming={onJumpStreaming}
            L={L}
          />
        )}
      </div>
    </header>
  );
}
