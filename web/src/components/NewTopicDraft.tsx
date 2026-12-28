import { ChevronDown, ChevronRight, Folder, MessageSquare, Upload, X } from "lucide-react";
import { lazy, Suspense, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { shouldShowDraftCollabGuide } from "../lib/agentTemplates";
import {
  isAgentReady,
  type Agent,
  type CompanionDraftGreeting,
  type DeliveryMode,
  type DetectedHarness,
  type Project,
  type Topic,
  type Work,
} from "../lib/api";
import { msUntilGreetingExpiry, resolveActiveDraftGreeting } from "../lib/companionGreeting";
import { subscribeDesktopFilesDropped, supportsDesktopFileDrop } from "../lib/desktopBridge";
import { uploadRemoteDroppedItems } from "../lib/composerDrag";
import { relayClient } from "../lib/relayClient";
import { newTopicDraftKey, useTopicDraft, type TopicDraft } from "../lib/draftStore";
import { useI18n } from "../lib/i18n";
import {
  resolveEffectiveNewTopicProjectId,
  resolveInitialNewTopicLeadAgentId,
  resolveInitialNewTopicProjectId,
  resolveRecentProjectIds,
  writeLastNewTopicLeadAgentId,
  writeLastNewTopicProjectId,
} from "../lib/newTopicPrefs";
import { getStyleCopy, useUIStyle } from "../lib/uiStyle";
import { formatRelativeWorkTime } from "../lib/workFormat";
import { pickRecentWorks } from "../lib/works";
import { Composer, extractDroppedFiles, type ComposerHandle } from "./Composer";
import { DraftNoAgentsBanner } from "./DraftNoAgentsBanner";
import { AgentAvatar, AVATAR_SIZE } from "../ui/AgentAvatar";
import { FolderPickerPopover, shortenHomePath } from "../ui/FolderPickerPopover";
import type { HarnessLoginRequest } from "../ui/HarnessLoginModal";
import { LeadRoster } from "../ui/LeadRoster";
const LegacyMigration = lazy(() =>
  import("../ui/LegacyMigration").then((m) => ({ default: m.LegacyMigration })),
);
import { WorkCard } from "./WorkCard";
import "./NewTopicDraft.css";

interface NewTopicDraftProps {
  onMigrationStarted: (topic: Topic) => void;
  projects: Project[];
  agents: Agent[];
  harnesses?: DetectedHarness[];
  harnessesError?: string;
  onRefreshHarnesses?: (force?: boolean) => Promise<DetectedHarness[] | null>;
  topics?: Topic[];
  topicTitles?: ReadonlyMap<string, string>;
  onEnsureTopicTitles?: (topicIds: readonly string[]) => void;
  works: Work[];
  companionGreeting?: CompanionDraftGreeting | null;
  onClearGreeting?: () => Promise<void> | void;
  focusTick?: number;
  presetProject?: { projectId: string | null; tick: number } | null;
  onRegisterProjectPath: (dirPath: string) => Promise<Project>;
  onDeleteProject?: (project: Project) => Promise<void>;
  onAgentsChanged?: () => Promise<void>;
  onOpenMemberSettings?: () => void;
  onOpenMemberTemplates?: (memberId?: string) => void;
  onOpenSettingsTab?: (tab: "cli" | "accounts" | "members", focusAdapter?: string) => void;
  onRequestHarnessLogin?: (req: HarnessLoginRequest) => void;
  onOpenWork: (workId: string, version?: number | null) => void;
  onOpenWorks?: () => void;
  onCreateAndSend: (opts: {
    title: string;
    projectId: string | null;
    leadAgentId: string;
    endlessMode?: boolean;
    agentEfforts?: Record<string, string>;
    firstMessage: string;
    attachmentIds: string[];
    snapshot: TopicDraft;
  }) => Promise<void>;
}

function DraftRecentWorksSection({
  works,
  recentWorks,
  agentMap,
  onOpenWork,
  onOpenWorks,
}: {
  works: Work[];
  recentWorks: Work[];
  agentMap: Map<string, Agent>;
  onOpenWork: (workId: string, version?: number | null) => void;
  onOpenWorks?: () => void;
}) {
  const { L } = useI18n();
  if (recentWorks.length === 0) return null;
  return (
    <section className="draft-recent-works" aria-label={L("最近作品", "Recent Works")}>
      <div className="draft-recent-works-head">
        <span className="draft-recent-works-title">{L("最近作品", "Recent Works")}</span>
        {works.length > recentWorks.length && onOpenWorks && (
          <button type="button" className="draft-recent-works-more" onClick={onOpenWorks}>
            <span>{L(`全部 ${works.length} 件`, `All ${works.length}`)}</span>
            <ChevronRight size={12} />
          </button>
        )}
      </div>
      <div className="draft-recent-works-grid">
        {recentWorks.map((w) => (
          <WorkCard
            key={w.id}
            work={w}
            agent={w.agentId ? agentMap.get(w.agentId) : undefined}
            onClick={() => onOpenWork(w.id, w.latestVersion)}
          />
        ))}
      </div>
    </section>
  );
}

function DraftDirectoryPicker({
  projects,
  selectedProject,
  recentProjectIds,
  onSelectProject,
  onSelectPath,
  onSelectNone,
  onDeleteProject,
}: {
  projects: Project[];
  selectedProject: Project | null;
  recentProjectIds: string[];
  onSelectProject: (p: Project) => void;
  onSelectPath: (dirPath: string) => Promise<void>;
  onSelectNone: () => void;
  onDeleteProject?: (p: Project) => Promise<void>;
}) {
  const { L } = useI18n();
  const [pickerOpen, setPickerOpen] = useState(false);

  return (
    <div className="draft-dir-anchor">
      <button
        type="button"
        className={`draft-dir-trigger${pickerOpen ? " is-open" : ""}${selectedProject ? "" : " is-none"}`}
        aria-expanded={pickerOpen}
        aria-haspopup="menu"
        title={
          selectedProject
            ? L(`主工作目录：${selectedProject.path}`, `Primary folder: ${selectedProject.path}`)
            : L("纯对话（不关联本地目录）", "Chat only (no local folder)")
        }
        onClick={() => setPickerOpen((v) => !v)}
      >
        {selectedProject ? (
          <Folder size={13.5} className="draft-dir-ico is-accent" />
        ) : (
          <MessageSquare size={13.5} className="draft-dir-ico" />
        )}
        <span className="draft-dir-text">
          <span className="draft-dir-prefix">
            {selectedProject ? L("工作目录", "Folder") : L("模式", "Mode")}
          </span>
          <span className="draft-dir-name">
            {selectedProject ? selectedProject.name : L("纯对话（不关联目录）", "Chat only (no folder)")}
          </span>
          {selectedProject && (
            <span className="draft-dir-path">{shortenHomePath(selectedProject.path)}</span>
          )}
        </span>
        <ChevronDown size={13} className="draft-dir-chev" />
      </button>

      {pickerOpen && (
        <FolderPickerPopover
          projects={projects}
          selectedPaths={selectedProject ? [selectedProject.path] : []}
          recentProjectIds={recentProjectIds}
          allowNone
          alignUp
          onSelectProject={onSelectProject}
          onSelectPath={onSelectPath}
          onSelectNone={onSelectNone}
          onDeleteProject={onDeleteProject}
          onClose={() => setPickerOpen(false)}
        />
      )}
    </div>
  );
}

function useDraftFileDrop(composerRef: RefObject<ComposerHandle | null>) {
  const { L } = useI18n();
  const [dragActive, setDragActive] = useState(false);
  const [dropNotice, setDropNotice] = useState("");
  const dragDepthRef = useRef(0);

  useEffect(() => {
    if (!supportsDesktopFileDrop()) return;
    return subscribeDesktopFilesDropped((ev) => {
      if (ev.target && ev.target !== "draft") return;
      if (ev.items.length === 0) return;
      dragDepthRef.current = 0;
      setDragActive(false);
      setDropNotice("");
      if (relayClient.isRemoteMode()) {
        uploadRemoteDroppedItems(ev.items, composerRef.current, setDropNotice, L);
        return;
      }
      composerRef.current?.insertLocalPaths(ev.items);
      window.requestAnimationFrame(() => composerRef.current?.focus());
    });
  }, [composerRef, L]);

  const hasFiles = (e: React.DragEvent) => Array.from(e.dataTransfer.types).includes("Files");

  const dragHandlers = {
    onDragEnter: (e: React.DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepthRef.current += 1;
      setDragActive(true);
    },
    onDragOver: (e: React.DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
    },
    onDragLeave: (e: React.DragEvent) => {
      if (!hasFiles(e)) return;
      dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
      if (dragDepthRef.current === 0) setDragActive(false);
    },
    onDrop: (e: React.DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepthRef.current = 0;
      setDragActive(false);
      if (supportsDesktopFileDrop()) return;
      const { files, skippedDirs } = extractDroppedFiles(e.dataTransfer);
      if (skippedDirs > 0) {
        setDropNotice(
          L(
            "浏览器无法读取拖入的文件夹路径，请复制文件夹后粘贴，或使用桌面端直接拖入",
            "Browsers cannot read dropped folder paths. Copy and paste the folder, or drag it in the desktop app.",
          ),
        );
      }
      if (files.length > 0) composerRef.current?.addFiles(files);
    },
  };

  return { dragActive, dropNotice, setDropNotice, dragHandlers };
}

interface DraftBottomDockProps {
  composerRef: RefObject<ComposerHandle | null>;
  projects: Project[];
  selectedProject: Project | null;
  selectedProjectId: string | null;
  recentProjectIds: string[];
  agents: Agent[];
  harnesses: DetectedHarness[];
  works: Work[];
  topicTitles?: ReadonlyMap<string, string>;
  onEnsureTopicTitles?: (topicIds: readonly string[]) => void;
  leadAgentId: string;
  endlessMode: boolean;
  agentEfforts: Record<string, string>;
  dropNotice: string;
  onClearDropNotice: () => void;
  onPickProject: (p: Project) => void;
  onRegisterPath: (dirPath: string) => Promise<void>;
  onPickNone: () => void;
  onDeleteProject?: (p: Project) => Promise<void>;
  leadHint?: string;
  onSelectLead: (nextId: string) => void;
  onToggleEndless: (enabled: boolean) => void;
  onChangeEfforts: (next: Record<string, string>) => void;
  onSend: (content: string, attachmentIds: string[], _delivery: DeliveryMode, snapshot: TopicDraft) => Promise<void>;
}

function DraftBottomDock(d: DraftBottomDockProps) {
  return (
    <div className="draft-dock">
      <div className="draft-dock-inner">
        <div className="draft-context-row">
          <DraftDirectoryPicker
            projects={d.projects}
            selectedProject={d.selectedProject}
            recentProjectIds={d.recentProjectIds}
            onSelectProject={d.onPickProject}
            onSelectPath={d.onRegisterPath}
            onSelectNone={d.onPickNone}
            onDeleteProject={
              d.onDeleteProject
                ? async (p) => {
                    await d.onDeleteProject!(p);
                    if (d.selectedProjectId === p.id) d.onPickNone();
                  }
                : undefined
            }
          />
          {d.leadHint && <span className="draft-no-agents-sub">{d.leadHint}</span>}
          <LeadRoster
            agents={d.agents}
            harnesses={d.harnesses}
            agentEfforts={d.agentEfforts}
            leadAgentId={d.leadAgentId}
            endlessMode={d.endlessMode}
            placement="hero"
            popUp
            onSelect={d.onSelectLead}
            onToggleEndless={d.onToggleEndless}
          />
        </div>

        <Composer
          ref={d.composerRef}
          variant="draft"
          draftKey={newTopicDraftKey(relayClient.getActiveHostId())}
          autoFocus
          leadAgentId={d.leadAgentId}
          agents={d.agents}
          works={d.works}
          topicTitles={d.topicTitles}
          onEnsureTopicTitles={d.onEnsureTopicTitles}
          harnesses={d.harnesses}
          agentEfforts={d.agentEfforts}
          onChangeAgentEfforts={d.onChangeEfforts}
          notice={d.dropNotice}
          onClearNotice={d.onClearDropNotice}
          onSend={d.onSend}
        />
      </div>
    </div>
  );
}

function useNewTopicDraftSelection({
  projects,
  agents,
  topics,
  presetProject,
  onRegisterProjectPath,
}: Pick<NewTopicDraftProps, "projects" | "agents" | "presetProject" | "onRegisterProjectPath"> & {
  topics: Topic[];
}) {
  const userPickedProjectRef = useRef(Boolean(presetProject && presetProject.tick > 0));
  const userPickedLeadRef = useRef(false);
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(() =>
    presetProject && presetProject.tick > 0
      ? presetProject.projectId
      : resolveInitialNewTopicProjectId({ projects, topics }),
  );
  const [leadAgentId, setLeadAgentId] = useState(() =>
    resolveInitialNewTopicLeadAgentId({ agents, topics }),
  );
  const [endlessMode, setEndlessMode] = useState(false);
  const [agentEfforts, setAgentEfforts] = useState<Record<string, string>>({});

  useEffect(() => {
    if (!presetProject || presetProject.tick <= 0) return;
    userPickedProjectRef.current = true;
    setSelectedProjectId(presetProject.projectId);
  }, [presetProject]);
  useEffect(() => {
    if (!userPickedProjectRef.current) {
      setSelectedProjectId(resolveInitialNewTopicProjectId({ projects, topics }));
    }
  }, [projects, topics]);
  useEffect(() => {
    if (!userPickedLeadRef.current) {
      setLeadAgentId(resolveInitialNewTopicLeadAgentId({ agents, topics }));
    }
  }, [agents, topics]);

  const pickProject = (p: Project) => {
    userPickedProjectRef.current = true;
    setSelectedProjectId(p.id);
    writeLastNewTopicProjectId(p.id);
  };
  const registerPath = async (dirPath: string) => {
    userPickedProjectRef.current = true;
    const registered = await onRegisterProjectPath(dirPath);
    setSelectedProjectId(registered.id);
    writeLastNewTopicProjectId(registered.id);
  };
  const pickNone = () => {
    userPickedProjectRef.current = true;
    setSelectedProjectId(null);
    writeLastNewTopicProjectId(null);
  };
  const selectLead = (nextId: string) => {
    userPickedLeadRef.current = true;
    setLeadAgentId(nextId);
    if (!nextId) setEndlessMode(false);
    writeLastNewTopicLeadAgentId(nextId);
  };

  return {
    selectedProjectId,
    leadAgentId,
    endlessMode,
    setEndlessMode,
    agentEfforts,
    setAgentEfforts,
    pickProject,
    registerPath,
    pickNone,
    selectLead,
  };
}

function DraftDropOverlay() {
  const { L } = useI18n();
  return (
    <div className="drop-overlay">
      <div className="drop-overlay-card">
        <Upload size={22} />
        <span>
          {supportsDesktopFileDrop() && !relayClient.isRemoteMode()
            ? L("松手插入文件路径到输入框", "Drop to insert file paths")
            : L("松手添加图片或文件到首条消息", "Drop to attach images or files")}
        </span>
      </div>
    </div>
  );
}

function DraftStarterTemplatesBar({
  onPickRole,
  onArrangeRoles,
  onDismiss,
}: {
  onPickRole?: () => void;
  onArrangeRoles: () => void;
  onDismiss: () => void;
}) {
  const { L } = useI18n();
  return (
    <div className="draft-no-agents-bar" role="status">
      <div className="draft-no-agents-copy">
        <div className="draft-no-agents-title">{L("已经可以聊天了", "Ready to chat")}</div>
        <div className="draft-no-agents-sub">
          {L(
            "可以直接聊天，也可以先商量成员分工。",
            "Start chatting or discuss roles first.",
          )}
        </div>
      </div>
      <div className="draft-no-agents-actions">
        <button type="button" className="btn primary" onClick={onArrangeRoles}>
          {L("帮我安排分工", "Suggest roles")}
        </button>
        {onPickRole && (
          <button type="button" className="btn" onClick={onPickRole}>
            {L("单成员选角色参考", "Browse roles for one member")}
          </button>
        )}
        <button
          type="button"
          className="icon-btn"
          aria-label={L("关闭提示", "Dismiss")}
          onClick={onDismiss}
        >
          <X size={14} />
        </button>
      </div>
    </div>
  );
}

function DraftGreetingHeader({
  defaultHeading,
  greeting,
  agentMap,
  onClearGreeting,
}: {
  defaultHeading: string;
  greeting?: CompanionDraftGreeting | null;
  agentMap: Map<string, Agent>;
  onClearGreeting?: () => Promise<void> | void;
}) {
  const { L, resolvedLocale } = useI18n();
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [clearing, setClearing] = useState(false);

  const activeGreeting = useMemo(
    () => resolveActiveDraftGreeting(greeting, nowMs),
    [greeting, nowMs],
  );
  const displayHeading = activeGreeting ? activeGreeting.text.trim() : defaultHeading;

  const prevHeadingRef = useRef<string | null>(null);
  const [animateTick, setAnimateTick] = useState(0);
  useEffect(() => {
    if (prevHeadingRef.current !== null && prevHeadingRef.current !== displayHeading) {
      setAnimateTick((t) => t + 1);
    }
    prevHeadingRef.current = displayHeading;
  }, [displayHeading]);

  useEffect(() => {
    if (!activeGreeting) return;
    const expiryMs = msUntilGreetingExpiry(activeGreeting, nowMs);
    const refreshRelMs = 60_000;
    const delay = expiryMs !== null ? Math.min(expiryMs + 50, refreshRelMs) : refreshRelMs;
    const timer = window.setTimeout(() => setNowMs(Date.now()), Math.max(250, delay));
    return () => window.clearTimeout(timer);
  }, [activeGreeting, nowMs]);

  const authorAgent = activeGreeting?.agentId ? agentMap.get(activeGreeting.agentId) : undefined;
  const authorName =
    authorAgent?.displayName ||
    authorAgent?.name ||
    activeGreeting?.agentName?.trim() ||
    activeGreeting?.agentId?.trim() ||
    "";
  const relTime = activeGreeting?.updatedAt
    ? formatRelativeWorkTime(activeGreeting.updatedAt, resolvedLocale)
    : "";
  const absTime = useMemo(() => {
    if (!activeGreeting?.updatedAt) return "";
    const d = new Date(activeGreeting.updatedAt);
    return Number.isNaN(d.getTime()) ? "" : d.toLocaleString();
  }, [activeGreeting?.updatedAt]);

  const handleClear = async () => {
    if (!onClearGreeting || clearing) return;
    setClearing(true);
    try {
      await onClearGreeting();
    } catch {
      // Keep current greeting visible if the reset call fails.
    } finally {
      setClearing(false);
    }
  };

  return (
    <div className="draft-greeting-block">
      <h1
        key={animateTick > 0 ? `g-${animateTick}` : "g-init"}
        className={`draft-heading${animateTick > 0 ? " is-refreshing" : ""}`}
      >
        {displayHeading}
      </h1>
      {activeGreeting && (
        <div className="draft-greeting-byline">
          <span className="draft-greeting-byline-main">
            {authorAgent && <AgentAvatar agent={authorAgent} size={AVATAR_SIZE.inline} />}
            {authorName && <span>{authorName}</span>}
            {authorName && relTime && (
              <span className="draft-greeting-sep" aria-hidden="true">
                ·
              </span>
            )}
            {relTime && <span title={absTime || undefined}>{relTime}</span>}
          </span>
          {onClearGreeting && (
            <button
              type="button"
              className="draft-greeting-reset"
              onClick={() => {
                void handleClear();
              }}
              disabled={clearing}
              title={L("恢复默认问候语", "Reset to default greeting")}
            >
              <X size={11} />
              <span>{L("恢复默认", "Reset")}</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function DraftStageContent({
  heading,
  companionGreeting,
  onClearGreeting,
  agents,
  harnesses,
  harnessesError,
  onRefreshHarnesses,
  readyAgentsCount,
  showStarterTemplates,
  works,
  recentWorks,
  agentMap,
  onMigrationStarted,
  onOpenMemberSettings,
  onOpenMemberTemplates,
  onArrangeRoles,
  onDismissStarterTemplates,
  onOpenSettingsTab,
  onRequestHarnessLogin,
  onAgentsChanged,
  onOpenWork,
  onOpenWorks,
}: {
  heading: string;
  companionGreeting?: CompanionDraftGreeting | null;
  onClearGreeting?: () => Promise<void> | void;
  agents: Agent[];
  harnesses: DetectedHarness[];
  harnessesError?: string;
  onRefreshHarnesses?: (force?: boolean) => Promise<DetectedHarness[] | null>;
  readyAgentsCount: number;
  showStarterTemplates: boolean;
  works: Work[];
  recentWorks: Work[];
  agentMap: Map<string, Agent>;
  onMigrationStarted: (topic: Topic) => void;
  onOpenMemberSettings?: () => void;
  onOpenMemberTemplates?: () => void;
  onArrangeRoles: () => void;
  onDismissStarterTemplates: () => void;
  onOpenSettingsTab?: (tab: "cli" | "accounts" | "members", focusAdapter?: string) => void;
  onRequestHarnessLogin?: (req: HarnessLoginRequest) => void;
  onAgentsChanged?: () => Promise<void>;
  onOpenWork: (workId: string, version?: number | null) => void;
  onOpenWorks?: () => void;
}) {
  return (
    <div className="draft-stage">
      <div className="draft-stage-inner">
        <DraftGreetingHeader
          defaultHeading={heading}
          greeting={companionGreeting}
          agentMap={agentMap}
          onClearGreeting={onClearGreeting}
        />
        <Suspense fallback={null}>
          <LegacyMigration
            variant="banner"
            agents={agents}
            hideWhenNoReadyAgents
            onStarted={onMigrationStarted}
            onConfigure={onOpenMemberSettings}
          />
        </Suspense>
        {readyAgentsCount === 0 && (
          <DraftNoAgentsBanner
            agents={agents}
            harnesses={harnesses}
            harnessesError={harnessesError}
            onRefreshHarnesses={onRefreshHarnesses}
            onAgentsChanged={onAgentsChanged}
            onOpenMemberSettings={onOpenMemberSettings}
            onOpenSettingsTab={onOpenSettingsTab}
            onRequestHarnessLogin={onRequestHarnessLogin}
          />
        )}
        {readyAgentsCount > 0 && showStarterTemplates && (
          <DraftStarterTemplatesBar
            onPickRole={onOpenMemberTemplates ?? onOpenMemberSettings}
            onArrangeRoles={onArrangeRoles}
            onDismiss={onDismissStarterTemplates}
          />
        )}
        <DraftRecentWorksSection
          works={works}
          recentWorks={recentWorks}
          agentMap={agentMap}
          onOpenWork={onOpenWork}
          onOpenWorks={onOpenWorks}
        />
      </div>
    </div>
  );
}

/**
 * Paper-first new-topic draft canvas (bottom-anchored dock matching ChatPane):
 * - Upper stage shows the greeting, optional CLI onboarding bar, and recent published works
 * - Bottom dock keeps directory context, coordinator roster, and Composer aligned at the bottom
 *   so clicking "+ 新话题" at bottom-left moves naturally right without vertical travel or jump on send.
 */
export function NewTopicDraft(props: NewTopicDraftProps) {
  const {
    projects, agents, harnesses = [], topics = [], works, focusTick = 0,
    presetProject = null, onRegisterProjectPath, onCreateAndSend,
  } = props;
  const { uiStyle } = useUIStyle();
  const { L, resolvedLocale } = useI18n();
  const styleCopy = getStyleCopy(uiStyle, resolvedLocale);
  const composerRef = useRef<ComposerHandle>(null);
  const sel = useNewTopicDraftSelection({
    projects, agents, topics, presetProject, onRegisterProjectPath,
  });
  const drop = useDraftFileDrop(composerRef);

  useEffect(() => {
    if (focusTick > 0) composerRef.current?.focus();
  }, [focusTick]);

  const selectedProject = useMemo(
    () => projects.find((p) => p.id === sel.selectedProjectId) ?? null,
    [projects, sel.selectedProjectId],
  );
  const effectiveProjectId = resolveEffectiveNewTopicProjectId(sel.selectedProjectId, projects);
  const recentProjectIds = useMemo(() => resolveRecentProjectIds(projects, topics, 3), [projects, topics]);
  const readyAgents = useMemo(() => agents.filter((a) => isAgentReady(a)), [agents]);
  const agentMap = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);
  const recentWorks = useMemo(() => pickRecentWorks(works, 3), [works]);
  const [leadExplicitlyCleared, setLeadExplicitlyCleared] = useState(false);
  const [draft] = useTopicDraft(newTopicDraftKey(relayClient.getActiveHostId()));
  const hasDraft = draft.text.trim().length > 0 || draft.attachments.length > 0;
  const [starterDismissed, setStarterDismissed] = useState(false);
  const showStarterTemplates = !starterDismissed && !hasDraft && shouldShowDraftCollabGuide(agents);
  const arrangeRoles = () => composerRef.current?.replaceText(L(
    "帮我看看现有成员，建议一套日常协作的分工与交接方式（不新建成员、也不改动指令集）。先给我看方案，等我确认后再只写入空白且未锁定的成员画像，写完逐个核对并告诉我哪些已更新、跳过或失败。",
    "Look at my existing members and suggest a practical role and handoff setup for everyday collaboration (don't create new members or change instruction sets). Show me the plan first; after I confirm, only fill blank, unlocked member profiles, then verify each one and let me know what was updated, skipped, or failed.",
  ));

  const handleSend = async (content: string, attachmentIds: string[], _delivery: DeliveryMode, snapshot: TopicDraft) => {
    writeLastNewTopicProjectId(effectiveProjectId);
    writeLastNewTopicLeadAgentId(sel.leadAgentId);
    await onCreateAndSend({
      title: "", projectId: effectiveProjectId, leadAgentId: sel.leadAgentId,
      endlessMode: Boolean(sel.leadAgentId && sel.endlessMode),
      agentEfforts: sel.agentEfforts, firstMessage: content, attachmentIds, snapshot,
    });
    sel.setEndlessMode(false);
    sel.setAgentEfforts({});
  };

  return (
    <section className="chat-col" data-file-drop-target="draft" {...drop.dragHandlers}>
      <DraftStageContent
        heading={styleCopy.draftHeading}
        companionGreeting={props.companionGreeting}
        onClearGreeting={props.onClearGreeting}
        agents={agents}
        harnesses={harnesses}
        harnessesError={props.harnessesError}
        onRefreshHarnesses={props.onRefreshHarnesses}
        readyAgentsCount={readyAgents.length}
        showStarterTemplates={showStarterTemplates}
        works={works}
        recentWorks={recentWorks}
        agentMap={agentMap}
        onMigrationStarted={props.onMigrationStarted}
        onOpenMemberSettings={props.onOpenMemberSettings}
        onOpenMemberTemplates={() => {
          if (props.onOpenMemberTemplates) {
            props.onOpenMemberTemplates(readyAgents[0]?.id);
          } else {
            props.onOpenMemberSettings?.();
          }
        }}
        onArrangeRoles={arrangeRoles}
        onDismissStarterTemplates={() => setStarterDismissed(true)}
        onOpenSettingsTab={props.onOpenSettingsTab}
        onRequestHarnessLogin={props.onRequestHarnessLogin}
        onAgentsChanged={props.onAgentsChanged}
        onOpenWork={props.onOpenWork}
        onOpenWorks={props.onOpenWorks}
      />
      <DraftBottomDock
        composerRef={composerRef}
        projects={projects}
        selectedProject={selectedProject}
        selectedProjectId={effectiveProjectId}
        recentProjectIds={recentProjectIds}
        agents={agents}
        harnesses={harnesses}
        works={works}
        topicTitles={props.topicTitles}
        onEnsureTopicTitles={props.onEnsureTopicTitles}
        leadAgentId={sel.leadAgentId}
        endlessMode={sel.endlessMode}
        agentEfforts={sel.agentEfforts}
        dropNotice={drop.dropNotice}
        onClearDropNotice={() => drop.setDropNotice("")}
        onPickProject={sel.pickProject}
        onRegisterPath={sel.registerPath}
        onPickNone={sel.pickNone}
        onDeleteProject={props.onDeleteProject}
        leadHint={readyAgents.length >= 2 && !sel.leadAgentId && !leadExplicitlyCleared
          ? L("点头像选统筹，复杂任务由它安排分工和复核", "Pick a lead to delegate & review complex tasks")
          : undefined}
        onSelectLead={(id) => {
          setLeadExplicitlyCleared(!id);
          sel.selectLead(id);
        }}
        onToggleEndless={sel.setEndlessMode}
        onChangeEfforts={sel.setAgentEfforts}
        onSend={handleSend}
      />
      {drop.dragActive && <DraftDropOverlay />}
    </section>
  );
}
