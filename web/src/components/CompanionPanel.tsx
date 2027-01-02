import { Plus, SlidersHorizontal } from "lucide-react";
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type ReactNode,
  type RefObject,
  type SetStateAction,
} from "react";
import {
  api,
  isAgentReady,
  type Agent,
  type CompanionMemory,
  type CompanionOpenLoop,
  type CompanionSnapshot,
} from "../lib/api";
import { formatCompanionOrganizeError } from "../lib/companionDisplay";
import { useI18n } from "../lib/i18n";
import { CompanionLoopsTab } from "./companion/CompanionLoopsTab";
import { CompanionMemoriesList } from "./companion/CompanionMemoriesList";
import { CompanionMemoryEditor } from "./companion/CompanionMemoryEditor";
import {
  CompanionNewMemoryModal,
  CompanionRhythmPopover,
  CompanionVisibilityPopover,
} from "./companion/CompanionPopovers";
import { CompanionReadDetail, CompanionReadsTab, useCompanionReads } from "./companion/CompanionReadsTab";
import { CompanionStatusStrip } from "./companion/CompanionStatusStrip";
import { buildVisibleAgentsPatch } from "../lib/historyConflict";
import { ALL_TOKEN, memoryVisibleTo, resolveVisibleIds } from "./companion/companionUtils";
import { RefreshSpinner } from "../ui/WorkingIndicator";
import "./scene/SceneTabs.css";
import "./CompanionPanel.css";
import "./companion/CompanionStatusStrip.css";
import "./companion/CompanionLoopsTab.css";

interface CompanionPanelProps {
  snapshot: CompanionSnapshot;
  agents: Agent[];
  width?: number;
  resizer?: ReactNode;
  focusMemoryId?: string | null;
  onFocusMemoryHandled?: () => void;
  focusLoopId?: string | null;
  onFocusLoopHandled?: () => void;
  focusRhythm?: boolean;
  onFocusRhythmHandled?: () => void;
  onOpenMemberSettings: () => void;
  onOrganizeNow?: () => Promise<void> | void;
  onSnapshotChange: (next: CompanionSnapshot) => void;
  onQuoteLoop: (loop: CompanionOpenLoop) => void;
  onNewTopicFromLoop: (loop: CompanionOpenLoop) => void;
  onOpenTopic?: (topicId: string) => void;
}

function useCompanionFocusEffects({
  panelRef,
  focusMemoryId,
  onFocusMemoryHandled,
  focusLoopId,
  onFocusLoopHandled,
  focusRhythm,
  onFocusRhythmHandled,
  held,
  rhythmOpen,
  visPopMemId,
  setTab,
  setEditingId,
  setVisPopMemId,
  setRhythmOpen,
  setHighlightedLoopId,
}: {
  panelRef: RefObject<HTMLElement | null>;
  focusMemoryId?: string | null;
  onFocusMemoryHandled?: () => void;
  focusLoopId?: string | null;
  onFocusLoopHandled?: () => void;
  focusRhythm?: boolean;
  onFocusRhythmHandled?: () => void;
  /** An unsaved draft is in the way; the jump waits until the editor lets go of it. */
  held: boolean;
  rhythmOpen: boolean;
  visPopMemId: string | null;
  setTab: Dispatch<SetStateAction<"memories" | "loops" | "reads">>;
  setEditingId: Dispatch<SetStateAction<string | null>>;
  setVisPopMemId: Dispatch<SetStateAction<string | null>>;
  setRhythmOpen: Dispatch<SetStateAction<boolean>>;
  setHighlightedLoopId: Dispatch<SetStateAction<string | null>>;
}) {
  const highlightTimerRef = useRef<number | null>(null);

  useEffect(() => {
    if (!focusMemoryId || held) return;
    setTab("memories");
    setEditingId(focusMemoryId);
    onFocusMemoryHandled?.();
  }, [focusMemoryId, held, onFocusMemoryHandled, setTab, setEditingId]);

  useEffect(() => {
    if (!focusLoopId || held) return;
    setTab("loops");
    setEditingId(null);
    setHighlightedLoopId(focusLoopId);
    if (highlightTimerRef.current !== null) {
      window.clearTimeout(highlightTimerRef.current);
    }
    highlightTimerRef.current = window.setTimeout(() => {
      highlightTimerRef.current = null;
      setHighlightedLoopId(null);
    }, 1800);
    const rafId = window.requestAnimationFrame(() => {
      const target = panelRef.current?.querySelector<HTMLElement>(
        `[data-loop-id="${CSS.escape(focusLoopId)}"]`,
      );
      target?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    });
    onFocusLoopHandled?.();
    return () => {
      window.cancelAnimationFrame(rafId);
    };
  }, [focusLoopId, held, onFocusLoopHandled, panelRef, setTab, setEditingId, setHighlightedLoopId]);

  useEffect(() => {
    if (!focusRhythm || held) return;
    setEditingId(null);
    setVisPopMemId(null);
    setRhythmOpen(true);
    onFocusRhythmHandled?.();
  }, [focusRhythm, held, onFocusRhythmHandled, setEditingId, setVisPopMemId, setRhythmOpen]);

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current !== null) {
        window.clearTimeout(highlightTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!rhythmOpen && !visPopMemId) return;
    const onDown = (e: MouseEvent) => {
      if (panelRef.current && !panelRef.current.contains(e.target as Node)) {
        setRhythmOpen(false);
        setVisPopMemId(null);
      }
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [rhythmOpen, visPopMemId, panelRef, setRhythmOpen, setVisPopMemId]);
}

function useCompanionLoopMutations(
  snapshot: CompanionSnapshot,
  onSnapshotChange: (next: CompanionSnapshot) => void,
) {
  const { L } = useI18n();
  const handleCreateLoop = async (title: string, dueAt: string) => {
    const created = await api.createCompanionLoop({
      title,
      desc: L("手动记下，到点顺嘴提醒并跟进", "Manually noted for a timely follow-up"),
      dueAt,
    });
    onSnapshotChange({ ...snapshot, loops: [created, ...snapshot.loops] });
  };
  const handlePatchLoop = async (
    loop: CompanionOpenLoop,
    patch: Parameters<typeof api.updateCompanionLoop>[1],
  ) => {
    const updated = await api.updateCompanionLoop(loop.id, patch);
    onSnapshotChange({ ...snapshot, loops: snapshot.loops.map((l) => (l.id === loop.id ? updated : l)) });
  };
  const handleDeleteLoop = async (id: string) => {
    await api.deleteCompanionLoop(id);
    onSnapshotChange({ ...snapshot, loops: snapshot.loops.filter((l) => l.id !== id) });
  };
  return { handleCreateLoop, handlePatchLoop, handleDeleteLoop };
}

function useCompanionMutations(args: {
  snapshot: CompanionSnapshot;
  agents: Agent[];
  onOrganizeNow?: () => Promise<void> | void;
  onSnapshotChange: (next: CompanionSnapshot) => void;
  setEditingId: Dispatch<SetStateAction<string | null>>;
  setNewMemOpen: Dispatch<SetStateAction<boolean>>;
  setTab: Dispatch<SetStateAction<"memories" | "loops" | "reads">>;
}) {
  const { snapshot, agents, onOrganizeNow, onSnapshotChange, setEditingId, setNewMemOpen, setTab } = args;
  const { L } = useI18n();
  const loops = useCompanionLoopMutations(snapshot, onSnapshotChange);

  const handleOrganizeNow = async () => {
    if (snapshot.organizing) return;
    if (onOrganizeNow) {
      try {
        await onOrganizeNow();
      } catch {
        // App-level handler refreshes companion state on failure.
      }
      return;
    }
    onSnapshotChange({ ...snapshot, organizing: true });
    try {
      await api.organizeCompanion(true);
    } catch {
      onSnapshotChange(await api.getCompanion());
    }
  };

  const handlePatchConfig = async (patch: Parameters<typeof api.updateCompanionConfig>[0]) => {
    onSnapshotChange(await api.updateCompanionConfig(patch));
  };

  const handlePatchMemory = async (id: string, patch: Parameters<typeof api.updateCompanionMemory>[1]) => {
    try {
      const updated = await api.updateCompanionMemory(id, patch);
      onSnapshotChange({ ...snapshot, memories: snapshot.memories.map((m) => (m.id === id ? updated : m)) });
      return updated;
    } catch (e) {
      api.getCompanion().then(onSnapshotChange).catch(() => {});
      throw e;
    }
  };
  const handleMemoryUpdated = (updated: CompanionMemory) => {
    onSnapshotChange({ ...snapshot, memories: snapshot.memories.map((m) => (m.id === updated.id ? updated : m)) });
  };

  const handleToggleMemoryAgent = async (mem: CompanionMemory, agentId: string) => {
    const current = resolveVisibleIds(mem, agents);
    const nextIds = current.includes(agentId) ? current.filter((id) => id !== agentId) : [...current, agentId];
    const normalized = agents.length > 0 && nextIds.length === agents.length ? [ALL_TOKEN] : nextIds;
    await handlePatchMemory(mem.id, buildVisibleAgentsPatch(normalized, mem.version ?? 0));
  };

  const handleDeleteMemory = async (id: string) => {
    await api.deleteCompanionMemory(id);
    setEditingId(null);
    onSnapshotChange({ ...snapshot, memories: snapshot.memories.filter((m) => m.id !== id) });
  };

  const handleCreateMemory = async (draft: { title: string; prompt: string; maxChars: number; visibleAgentIds: string[] }) => {
    const visibleAgents =
      agents.length > 0 && draft.visibleAgentIds.length === agents.length ? [ALL_TOKEN] : draft.visibleAgentIds;
    const created = await api.createCompanionMemory({
      title: draft.title,
      prompt:
        draft.prompt ||
        L(
          "从平时聊天中自然提炼关键规律，无依据时保持留空。",
          "Distill key patterns naturally from chats; leave blank if there is no evidence.",
        ),
      maxChars: Math.max(60, Math.min(1200, Number(draft.maxChars) || 160)),
      visibleAgents,
      autoUpdate: true,
      syncCli: false,
    });
    setNewMemOpen(false);
    setTab("memories");
    setEditingId(created.id);
    onSnapshotChange({ ...snapshot, memories: [...snapshot.memories, created] });
  };

  return {
    handleOrganizeNow,
    handlePatchConfig,
    handlePatchMemory,
    handleMemoryUpdated,
    handleToggleMemoryAgent,
    handleDeleteMemory,
    handleCreateMemory,
    ...loops,
  };
}

function CompanionPanelHeader({
  tab,
  memoriesCount,
  pendingLoopsCount,
  pendingReadsCount,
  missingMembers,
  mainAgentUnavailable,
  organizing,
  rhythmOpen,
  canAdd,
  onSelectMemories,
  onSelectLoops,
  onSelectReads,
  onOrganizeNow,
  onToggleRhythm,
  onAddClick,
}: {
  tab: "memories" | "loops" | "reads";
  memoriesCount: number;
  pendingLoopsCount: number;
  pendingReadsCount: number;
  missingMembers: boolean;
  mainAgentUnavailable: boolean;
  organizing: boolean;
  rhythmOpen: boolean;
  canAdd: boolean;
  onSelectMemories: () => void;
  onSelectLoops: () => void;
  onSelectReads: () => void;
  onOrganizeNow: () => void;
  onToggleRhythm: () => void;
  onAddClick: () => void;
}) {
  const { L } = useI18n();
  const organizeTitle = mainAgentUnavailable
    ? L("主猫当前未就绪，暂无法整理", "Main Cat isn't ready to organize")
    : organizing
      ? L("正在整理记忆…", "Organizing Living Memory…")
      : L("立刻整理记忆", "Organize now");
  const addTitle =
    tab === "memories"
      ? L("新增记忆", "Add memory")
      : tab === "loops"
        ? L("记一条挂念", "Add follow-up")
        : L("记一条见闻", "Add clip");
  return (
    <div className="comp-head">
      <div className="scene-tabs no-scrollbar" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={tab === "memories"}
          className={`scene-tab${tab === "memories" ? " is-active" : ""}`}
          onClick={onSelectMemories}
        >
          <span>{L("记忆", "Memory")}</span>
          {memoriesCount > 0 && <span className="scene-tab-count">{memoriesCount}</span>}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "loops"}
          className={`scene-tab${tab === "loops" ? " is-active" : ""}`}
          onClick={onSelectLoops}
        >
          <span>{L("挂念", "Follow-ups")}</span>
          {pendingLoopsCount > 0 && <span className="scene-tab-count">{pendingLoopsCount}</span>}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "reads"}
          className={`scene-tab${tab === "reads" ? " is-active" : ""}`}
          onClick={onSelectReads}
        >
          <span>{L("见闻", "Clips")}</span>
          {pendingReadsCount > 0 && (
            <span className="scene-tab-count comp-read-tab-pending">{pendingReadsCount}</span>
          )}
        </button>
      </div>
      <div className="comp-head-actions">
        {!missingMembers && (
          <button
            type="button"
            className="icon-btn"
            title={organizeTitle}
            aria-label={organizeTitle}
            disabled={organizing || mainAgentUnavailable}
            onClick={onOrganizeNow}
          >
            <RefreshSpinner active={organizing} size={14} />
          </button>
        )}
        <button
          type="button"
          className={`icon-btn${rhythmOpen ? " is-active" : ""}`}
          title={L("自动整理与主动节奏", "Auto-organize & proactive rhythm")}
          aria-label={L("自动整理与主动节奏", "Auto-organize & proactive rhythm")}
          onClick={onToggleRhythm}
        >
          <SlidersHorizontal size={14} />
        </button>
        {canAdd && (
          <button
            type="button"
            className="icon-btn"
            title={addTitle}
            aria-label={addTitle}
            onClick={onAddClick}
          >
            <Plus size={15} />
          </button>
        )}
      </div>
    </div>
  );
}

function CompanionPanelOverlays({
  rhythmOpen,
  visPopMem,
  newMemOpen,
  snapshot,
  agents,
  mainAgent,
  mutations,
  onCloseVisPop,
  onCloseNewMem,
}: {
  rhythmOpen: boolean;
  visPopMem: CompanionMemory | null;
  newMemOpen: boolean;
  snapshot: CompanionSnapshot;
  agents: Agent[];
  mainAgent?: Agent;
  mutations: ReturnType<typeof useCompanionMutations>;
  onCloseVisPop: () => void;
  onCloseNewMem: () => void;
}) {
  return (
    <>
      {rhythmOpen && (
        <CompanionRhythmPopover
          config={snapshot.config}
          onPatchConfig={mutations.handlePatchConfig}
        />
      )}
      {visPopMem && (
        <CompanionVisibilityPopover
          memory={visPopMem}
          agents={agents}
          mainAgent={mainAgent}
          onToggleAgent={mutations.handleToggleMemoryAgent}
          onPatchMemory={async (id, patch) => { await mutations.handlePatchMemory(id, patch); }}
          onClose={onCloseVisPop}
        />
      )}
      <CompanionNewMemoryModal
        open={newMemOpen}
        agents={agents}
        mainAgentId={mainAgent?.id}
        onClose={onCloseNewMem}
        onCreate={mutations.handleCreateMemory}
      />
    </>
  );
}

interface CompanionPanelBodyProps {
  tab: "memories" | "loops" | "reads";
  snapshot: CompanionSnapshot;
  agents: Agent[];
  mainAgent?: Agent;
  readyAgents: Agent[];
  agentById: Map<string, Agent>;
  recentSet: Set<string>;
  filteredMemories: CompanionMemory[];
  pendingLoops: CompanionOpenLoop[];
  doneLoops: CompanionOpenLoop[];
  missingMembers: boolean;
  mainAgentUnavailable: boolean;
  organizeError: string;
  organizeErrorDetail: string;
  showReason: boolean;
  catFilter: string;
  rhythmOpen: boolean;
  addingLoop: boolean;
  highlightedLoopId: string | null;
  reads: ReturnType<typeof useCompanionReads>;
  mutations: ReturnType<typeof useCompanionMutations>;
  onTabChange: (next: "memories" | "loops" | "reads") => void;
  onCatFilterChange: (next: string) => void;
  onToggleReason: () => void;
  onToggleRhythm: () => void;
  onOpenNewMem: () => void;
  onSetAddingLoop: Dispatch<SetStateAction<boolean>>;
  onSelectMemory: (id: string) => void;
  onToggleVisPopover: (id: string) => void;
  onOpenMemberSettings: () => void;
  onQuoteLoop: (loop: CompanionOpenLoop) => void;
  onNewTopicFromLoop: (loop: CompanionOpenLoop) => void;
  onOpenTopic?: (topicId: string) => void;
}

function CompanionPanelBody(p: CompanionPanelBodyProps) {
  return (
    <>
      <CompanionPanelHeader
        tab={p.tab}
        memoriesCount={p.snapshot.memories.length}
        pendingLoopsCount={p.pendingLoops.length}
        pendingReadsCount={p.snapshot.pendingCaptures ?? 0}
        missingMembers={p.missingMembers}
        mainAgentUnavailable={p.mainAgentUnavailable}
        organizing={p.snapshot.organizing}
        rhythmOpen={p.rhythmOpen}
        canAdd={p.tab !== "reads" || !p.reads.localOnlyBlocked}
        onSelectMemories={() => p.onTabChange("memories")}
        onSelectLoops={() => p.onTabChange("loops")}
        onSelectReads={() => p.onTabChange("reads")}
        onOrganizeNow={() => void p.mutations.handleOrganizeNow()}
        onToggleRhythm={p.onToggleRhythm}
        onAddClick={() => {
          if (p.tab === "memories") p.onOpenNewMem();
          else if (p.tab === "loops") p.onSetAddingLoop((v) => !v);
          else p.reads.setAddingRead((v) => !v);
        }}
      />
      <CompanionStatusStrip
        missingMembers={p.missingMembers}
        mainAgent={p.mainAgent}
        mainAgentUnavailable={p.mainAgentUnavailable}
        readyAgents={p.readyAgents}
        organizing={p.snapshot.organizing}
        organizeError={p.organizeError}
        organizeErrorDetail={p.organizeErrorDetail}
        showReason={p.showReason}
        onToggleReason={p.onToggleReason}
        onOpenMemberSettings={p.onOpenMemberSettings}
        onSwitchMainAgent={(agentId) => void p.mutations.handlePatchConfig({ mainAgentId: agentId })}
        onRetryOrganize={() => void p.mutations.handleOrganizeNow()}
      />
      {p.tab === "memories" ? (
        <CompanionMemoriesList
          agents={p.agents}
          agentById={p.agentById}
          totalCount={p.snapshot.memories.length}
          memories={p.filteredMemories}
          recentSet={p.recentSet}
          catFilter={p.catFilter}
          onCatFilterChange={p.onCatFilterChange}
          onSelectMemory={p.onSelectMemory}
          onToggleVisPopover={p.onToggleVisPopover}
        />
      ) : p.tab === "loops" ? (
        <CompanionLoopsTab
          snapshot={p.snapshot}
          mainAgent={p.mainAgent}
          missingMembers={p.missingMembers}
          mainAgentUnavailable={p.mainAgentUnavailable}
          organizeError={p.organizeError}
          pendingLoops={p.pendingLoops}
          doneLoops={p.doneLoops}
          addingLoop={p.addingLoop}
          onSetAddingLoop={p.onSetAddingLoop}
          highlightedLoopId={p.highlightedLoopId}
          onCreateLoop={p.mutations.handleCreateLoop}
          onPatchLoop={p.mutations.handlePatchLoop}
          onDeleteLoop={p.mutations.handleDeleteLoop}
          onQuoteLoop={p.onQuoteLoop}
          onNewTopicFromLoop={p.onNewTopicFromLoop}
          onOpenTopic={p.onOpenTopic}
        />
      ) : (
        <CompanionReadsTab
          captures={p.reads.captures}
          loading={p.reads.loading}
          localOnlyBlocked={p.reads.localOnlyBlocked}
          loadError={p.reads.loadError}
          organizing={p.snapshot.organizing}
          canOrganize={!p.missingMembers && !p.mainAgentUnavailable}
          addingRead={p.reads.addingRead}
          onSetAddingRead={p.reads.setAddingRead}
          onSelectRead={p.reads.setSelectedReadId}
          onCreateRead={p.reads.handleCreateRead}
          onDeleteRead={p.reads.handleDeleteRead}
          onOrganizeNow={() => void p.mutations.handleOrganizeNow()}
        />
      )}
    </>
  );
}

function useCompanionDerived(snapshot: CompanionSnapshot, agents: Agent[], catFilter: string, editingId: string | null, visPopMemId: string | null) {
  const mainAgent = useMemo(() => agents.find((a) => a.id === snapshot.config.mainAgentId) ?? agents[0], [agents, snapshot.config.mainAgentId]);
  const readyAgents = useMemo(() => agents.filter((a) => isAgentReady(a)), [agents]);
  const agentById = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);
  const recentSet = useMemo(() => new Set(snapshot.config.recentlyUpdatedIds ?? []), [snapshot.config.recentlyUpdatedIds]);
  const editingMem = useMemo(() => snapshot.memories.find((m) => m.id === editingId) ?? null, [snapshot.memories, editingId]);
  const filteredMemories = useMemo(
    () => (catFilter === "all" ? snapshot.memories : snapshot.memories.filter((m) => memoryVisibleTo(m, catFilter))),
    [snapshot.memories, catFilter],
  );
  const pendingLoops = useMemo(() => snapshot.loops.filter((l) => l.status !== "done"), [snapshot.loops]);
  const doneLoops = useMemo(() => snapshot.loops.filter((l) => l.status === "done"), [snapshot.loops]);
  const visPopMem = visPopMemId ? snapshot.memories.find((m) => m.id === visPopMemId) ?? null : null;
  return { mainAgent, readyAgents, agentById, recentSet, editingMem, filteredMemories, pendingLoops, doneLoops, visPopMem };
}

function useCompanionPanelState(props: CompanionPanelProps) {
  const [tab, setTab] = useState<"memories" | "loops" | "reads">("memories");
  const [showReason, setShowReason] = useState(false);
  const [catFilter, setCatFilter] = useState<string>("all");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftBlocked, setDraftBlocked] = useState(false);
  const [rhythmOpen, setRhythmOpen] = useState(false);
  const [visPopMemId, setVisPopMemId] = useState<string | null>(null);
  const [newMemOpen, setNewMemOpen] = useState(false);
  const [addingLoop, setAddingLoop] = useState(false);
  const [highlightedLoopId, setHighlightedLoopId] = useState<string | null>(null);
  const panelRef = useRef<HTMLElement | null>(null);

  const formattedErr = useMemo(
    () =>
      formatCompanionOrganizeError(
        props.snapshot.config.lastOrganizeError,
        props.snapshot.config.lastOrganizeErrorDetail,
      ),
    [props.snapshot.config.lastOrganizeError, props.snapshot.config.lastOrganizeErrorDetail],
  );
  const organizeError = formattedErr.message;
  const organizeErrorDetail = formattedErr.diagnostic;
  const missingMembers = props.agents.length === 0;
  useEffect(() => setShowReason(false), [props.snapshot.organizing, organizeError]);

  const derived = useCompanionDerived(props.snapshot, props.agents, catFilter, editingId, visPopMemId);
  const mainAgentUnavailable = Boolean(!missingMembers && derived.mainAgent && !isAgentReady(derived.mainAgent));

  const jumpsAway =
    Boolean(props.focusLoopId || props.focusRhythm) ||
    Boolean(props.focusMemoryId && props.focusMemoryId !== editingId);
  const jumpHeld = draftBlocked && jumpsAway;
  const cancelJump = () => {
    props.onFocusMemoryHandled?.();
    props.onFocusLoopHandled?.();
    props.onFocusRhythmHandled?.();
  };

  useCompanionFocusEffects({
    panelRef,
    held: jumpHeld,
    focusMemoryId: props.focusMemoryId,
    onFocusMemoryHandled: props.onFocusMemoryHandled,
    focusLoopId: props.focusLoopId,
    onFocusLoopHandled: props.onFocusLoopHandled,
    focusRhythm: props.focusRhythm,
    onFocusRhythmHandled: props.onFocusRhythmHandled,
    rhythmOpen,
    visPopMemId,
    setTab,
    setEditingId,
    setVisPopMemId,
    setRhythmOpen,
    setHighlightedLoopId,
  });

  const mutations = useCompanionMutations({
    snapshot: props.snapshot,
    agents: props.agents,
    onOrganizeNow: props.onOrganizeNow,
    onSnapshotChange: props.onSnapshotChange,
    setEditingId,
    setNewMemOpen,
    setTab,
  });

  const reads = useCompanionReads({
    active: tab === "reads",
    snapshot: props.snapshot,
    onSnapshotChange: props.onSnapshotChange,
  });

  return {
    tab, setTab, showReason, setShowReason, catFilter, setCatFilter,
    setEditingId, setDraftBlocked, jumpHeld, cancelJump, rhythmOpen, setRhythmOpen, setVisPopMemId,
    newMemOpen, setNewMemOpen, addingLoop, setAddingLoop, highlightedLoopId,
    panelRef, organizeError, organizeErrorDetail, missingMembers, mainAgentUnavailable, derived, mutations, reads,
  };
}

export function CompanionPanel(props: CompanionPanelProps) {
  const { snapshot, agents, width, resizer, onOpenMemberSettings, onQuoteLoop, onNewTopicFromLoop, onOpenTopic } = props;
  const { L } = useI18n();
  const st = useCompanionPanelState(props);
  const d = st.derived;

  return (
    <aside
      ref={st.panelRef}
      className="comp-col"
      style={width ? { width: `${width}px` } : undefined}
      aria-label={L("伙伴记忆、挂念与见闻", "Companion Memory, Follow-ups & Clips")}
    >
      {resizer}
      {d.editingMem ? (
        <CompanionMemoryEditor
          key={d.editingMem.id}
          memory={d.editingMem}
          agents={agents}
          mainAgent={d.mainAgent}
          onBack={() => st.setEditingId(null)}
          onBlockedChange={st.setDraftBlocked}
          jumpHeld={st.jumpHeld}
          onCancelJump={st.cancelJump}
          onMemoryUpdated={st.mutations.handleMemoryUpdated}
          onPatchMemory={st.mutations.handlePatchMemory}
          onDeleteMemory={st.mutations.handleDeleteMemory}
        />
      ) : st.reads.selectedRead ? (
        <CompanionReadDetail
          capture={st.reads.selectedRead}
          onBack={() => st.reads.setSelectedReadId(null)}
          onDelete={st.reads.handleDeleteRead}
        />
      ) : (
        <CompanionPanelBody
          tab={st.tab}
          snapshot={snapshot}
          agents={agents}
          mainAgent={d.mainAgent}
          readyAgents={d.readyAgents}
          agentById={d.agentById}
          recentSet={d.recentSet}
          filteredMemories={d.filteredMemories}
          pendingLoops={d.pendingLoops}
          doneLoops={d.doneLoops}
          missingMembers={st.missingMembers}
          mainAgentUnavailable={st.mainAgentUnavailable}
          organizeError={st.organizeError}
          organizeErrorDetail={st.organizeErrorDetail}
          showReason={st.showReason}
          catFilter={st.catFilter}
          rhythmOpen={st.rhythmOpen}
          addingLoop={st.addingLoop}
          highlightedLoopId={st.highlightedLoopId}
          reads={st.reads}
          mutations={st.mutations}
          onTabChange={(next) => {
            st.setTab(next);
            if (next !== "loops") st.setAddingLoop(false);
            if (next !== "reads") {
              st.reads.setAddingRead(false);
              st.reads.setSelectedReadId(null);
            }
            st.setVisPopMemId(null);
          }}
          onCatFilterChange={st.setCatFilter}
          onToggleReason={() => st.setShowReason((open) => !open)}
          onToggleRhythm={() => {
            st.setVisPopMemId(null);
            st.setRhythmOpen((v) => !v);
          }}
          onOpenNewMem={() => {
            st.setRhythmOpen(false);
            st.setVisPopMemId(null);
            st.setNewMemOpen(true);
          }}
          onSetAddingLoop={st.setAddingLoop}
          onSelectMemory={(id) => {
            st.setVisPopMemId(null);
            st.setRhythmOpen(false);
            st.setEditingId(id);
          }}
          onToggleVisPopover={(id) => {
            st.setRhythmOpen(false);
            st.setVisPopMemId((prev) => (prev === id ? null : id));
          }}
          onOpenMemberSettings={onOpenMemberSettings}
          onQuoteLoop={onQuoteLoop}
          onNewTopicFromLoop={onNewTopicFromLoop}
          onOpenTopic={onOpenTopic}
        />
      )}
      <CompanionPanelOverlays
        rhythmOpen={st.rhythmOpen}
        visPopMem={d.visPopMem}
        newMemOpen={st.newMemOpen}
        snapshot={snapshot}
        agents={agents}
        mainAgent={d.mainAgent}
        mutations={st.mutations}
        onCloseVisPop={() => st.setVisPopMemId(null)}
        onCloseNewMem={() => st.setNewMemOpen(false)}
      />
    </aside>
  );
}
