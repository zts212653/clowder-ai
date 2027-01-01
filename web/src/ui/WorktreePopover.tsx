import { api, ApiError, type PRHint, type RemoveWorktreesResult } from "../lib/api";
import { branchReceipt, WorktreePRHint } from "./WorktreePRHint";
import { confirmedPaths, mergeWorktreeDetail, nextWorktreeRequestSeq, pickCurrentTopicWorktree, selectedRepository, verifiedHeads, worktreeKey } from "../lib/worktree";
import { relayClient } from "../lib/relayClient";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type {
  Agent,
  ProjectWorktrees,
  Topic,
  WorktreeEntry,
} from "../lib/api";
import { shortenHomePath } from "./FolderPickerPopover";
import { useI18n } from "../lib/i18n";
import {
  resolveWorktreeAgent,
  WorktreeFallbackPill,
  WorktreePillTrigger,
  WorktreePopoverFooter,
  WorktreePopoverHeader,
  WorktreeRow,
  type BrowsingWorktree,
  type WorktreeFilter,
} from "./WorktreePopoverViews";
import "./WorktreePopover.css";

export type { BrowsingWorktree };

export type RemoveWorktrees = (projectId: string, paths: string[], verifiedHeads?: Record<string, string>) => Promise<RemoveWorktreesResult>;
export type SyncWorktrees = (topicId: string, projectsKey: string, repos: ProjectWorktrees[], seq?: number) => void;

interface WorktreePopoverProps {
  topic: Topic;
  agents: Agent[];
  workingAgents: Agent[];
  isRouting: boolean;
  repos: ProjectWorktrees[];
  onSyncWorktrees?: SyncWorktrees;
  onSelectTopic: (topicId: string) => void;
  onBrowseWorktree: (wt: BrowsingWorktree) => void;
  onQuotePath: (refText: string) => void;
  onRemoveWorktrees: RemoveWorktrees;
  onJumpStreaming?: () => void;
}

function usePopoverAlignment(open: boolean, popRef: React.RefObject<HTMLDivElement | null>, selected: ProjectWorktrees | null) {
  useLayoutEffect(() => {
    const panel = popRef.current;
    if (!open || !panel) return;
    const align = () => {
      panel.style.right = "";
      const { left, right } = panel.getBoundingClientRect();
      panel.style.right = Math.min(left - 12, Math.max(0, right + 12 - window.innerWidth)) + "px";
    };
    align();
    window.addEventListener("resize", align);
    return () => window.removeEventListener("resize", align);
  }, [open, selected]);
}

function usePopoverDismiss(open: boolean, wrapRef: React.RefObject<HTMLDivElement | null>, onDismiss: () => void) {
  const dismissRef = useRef(onDismiss);
  dismissRef.current = onDismiss;
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) dismissRef.current();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") dismissRef.current();
    };
    document.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open, wrapRef]);
}

/** Full per-worktree git inspection runs only while the popover is open; latest summary list always drives identity/activity. */
export function useWorktreeDetail(
  open: boolean,
  topicId: string,
  projectsKey: string,
  refreshTick: number,
  summaryRepos: ProjectWorktrees[],
  onSyncWorktrees?: SyncWorktrees,
) {
  const [detail, setDetail] = useState<{ topicId: string; projectsKey: string; repos: ProjectWorktrees[] } | null>(null);
  const [loading, setLoading] = useState(false);
  const ref = useRef({ abort: null as AbortController | null, onSyncWorktrees, open, topicId, projectsKey });
  ref.current = { ...ref.current, onSyncWorktrees, open, topicId, projectsKey };

  useEffect(() => {
    const cur = ref.current;
    if (!open || !relayClient.isFullControlMode()) {
      cur.abort?.abort();
      cur.abort = null;
      setDetail(null);
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    const seq = nextWorktreeRequestSeq();
    cur.abort?.abort();
    cur.abort = controller;
    setDetail((prev) => (prev?.topicId === topicId && prev.projectsKey === projectsKey ? prev : null));
    setLoading(true);
    api.getTopicWorktrees(topicId, controller.signal).then((repos) => {
      if (controller.signal.aborted) return;
      setDetail({ topicId, projectsKey, repos });
      ref.current.onSyncWorktrees?.(topicId, projectsKey, repos, seq);
    }).catch(() => {
      // keep summary or last detail snapshot on transient errors / aborts
    }).finally(() => {
      if (ref.current.abort === controller) ref.current.abort = null;
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => {
      controller.abort();
      if (ref.current.abort === controller) ref.current.abort = null;
    };
  }, [open, topicId, projectsKey, refreshTick]);

  const applyDetail = useCallback((targetTopicId: string, targetProjectsKey: string, repos: ProjectWorktrees[]) => {
    const cur = ref.current;
    if (!cur.open || cur.topicId !== targetTopicId || cur.projectsKey !== targetProjectsKey) return;
    cur.abort?.abort();
    cur.abort = null;
    setLoading(false);
    setDetail({ topicId: targetTopicId, projectsKey: targetProjectsKey, repos });
  }, []);

  const matched = open && detail?.topicId === topicId && detail.projectsKey === projectsKey ? detail : null;
  const detailRepos = useMemo(
    () => (matched ? mergeWorktreeDetail(summaryRepos, matched.repos) : null),
    [matched, summaryRepos],
  );
  return { detailRepos, loading, applyDetail };
}

/** Local git cannot see squash merges, so ask GitHub about unmerged branches while the popover is open. */
export function usePRVerification(enabled: boolean, topicId: string, selected: ProjectWorktrees | null, refreshTick: number) {
  const [verified, setVerified] = useState<{ repo: ProjectWorktrees; hint: PRHint }>();
  const [verifying, setVerifying] = useState(false);
  const pending = selected?.github ? selected.worktrees.filter((w) => !w.isMain && w.lifecycle === "unmerged") : [];
  // Only a changed branch or HEAD is worth another request; silent refreshes are frequent.
  const pendingKey = pending.length > 0
    ? JSON.stringify([selected?.mainBranch, ...pending.map(worktreeKey).sort()]) : "";

  useEffect(() => {
    if (!enabled || !selected || !pendingKey) return;
    const controller = new AbortController();
    const { signal } = controller;
    setVerifying(true);
    api.verifyTopicWorktrees(topicId, selected.projectId, selected.repoPath, signal).then((result) => {
      const repo = selectedRepository(result.repos, selected.repoPath);
      if (!signal.aborted && repo?.repoPath === selected.repoPath) {
        setVerified({ repo, hint: { prVerifyHint: result.prVerifyHint, prUnverifiedCount: result.prUnverifiedCount } });
      }
    }).catch((err) => {
      if (signal.aborted || (err instanceof ApiError && err.status === 403)) return;
      setVerified({ repo: selected, hint: { prVerifyHint: "unavailable", prUnverifiedCount: pending.length } });
    }).finally(() => { if (!signal.aborted) setVerifying(false); });
    return () => { controller.abort(); setVerifying(false); };
  }, [enabled, topicId, selected?.projectId, selected?.repoPath, pendingKey, refreshTick]);

  const current = verified && verified.repo.repoPath === selected?.repoPath ? verified : undefined;
  const activeRepo = useMemo(() => {
    if (!current || !selected?.github || selected.mainBranch !== current.repo.mainBranch) return selected;
    const proofs = new Map(current.repo.worktrees.filter(w => w.prNumber).map(w => [w.path, w]));
    return { ...selected, worktrees: selected.worktrees.map(w => {
      const proof = proofs.get(w.path);
      if (!proof || !w.head || w.head !== proof.head || w.branch !== proof.branch ||
          w.lifecycle !== "unmerged" || w.isMain || w.prunable) return w;
      return { ...w, lifecycle: proof.lifecycle, removable: proof.removable, prNumber: proof.prNumber };
    }) };
  }, [current, selected]);

  return { activeRepo, hint: pendingKey ? current?.hint : undefined, verifying };
}

function collectPeerWorkingAgents(worktrees: WorktreeEntry[], currentPath: string | undefined, agents: Agent[]) {
  const peers: { agent: Agent; branch: string }[] = [];
  for (const wt of worktrees) {
    if (wt.path === currentPath) continue;
    for (const wa of wt.agents) {
      if (!wa.working) continue;
      if (peers.some((x) => x.agent.id === wa.agentId && x.branch === wt.branch)) continue;
      peers.push({ agent: resolveWorktreeAgent(agents, wa), branch: wt.branch });
    }
  }
  return peers;
}

interface WorktreePopoverDialogProps {
  popRef: React.RefObject<HTMLDivElement | null>;
  topicId: string;
  agents: Agent[];
  gitRepos: ProjectWorktrees[];
  activeRepo: ProjectWorktrees;
  mainWt: WorktreeEntry | undefined;
  derived: WorktreeEntry[];
  filteredDerived: WorktreeEntry[];
  activeCount: number;
  removableList: WorktreeEntry[];
  filter: WorktreeFilter;
  refreshing: boolean;
  busyPath: string | null;
  confirmKey: string | null;
  cleanAllPaths: string[] | null;
  hint: PRHint | undefined;
  kept: string[];
  removeErr: string | null;
  onFilterChange: (next: WorktreeFilter) => void;
  onSelectRepo: (repoPath: string) => void;
  onRefresh: () => void;
  onClose: () => void;
  onSelectTopic: (topicId: string) => void;
  onBrowseWorktree: (wt: BrowsingWorktree) => void;
  onQuotePath: (refText: string) => void;
  onToggleConfirm: (key: string | null) => void;
  onStartCleanAll: () => void;
  onCancelCleanAll: () => void;
  onRemove: (paths: string[]) => void;
}

function WorktreePopoverDialog({
  popRef, topicId, agents, gitRepos, activeRepo, mainWt, derived, filteredDerived,
  activeCount, removableList, filter, refreshing, busyPath, confirmKey,
  cleanAllPaths, hint, kept, removeErr, onFilterChange, onSelectRepo,
  onRefresh, onClose, onSelectTopic, onBrowseWorktree, onQuotePath, onToggleConfirm,
  onStartCleanAll, onCancelCleanAll, onRemove,
}: WorktreePopoverDialogProps) {
  const { L } = useI18n();
  const renderRow = (wt: WorktreeEntry) => (
    <WorktreeRow
      key={wt.path}
      wt={wt}
      topicId={topicId}
      projectId={activeRepo.projectId}
      agents={agents}
      confirmKey={confirmKey}
      busyPath={busyPath}
      onClose={onClose}
      onSelectTopic={onSelectTopic}
      onBrowseWorktree={onBrowseWorktree}
      onQuotePath={onQuotePath}
      onToggleConfirm={onToggleConfirm}
      onRemove={(p) => onRemove([p])}
    />
  );

  return (
    <div ref={popRef} className="wt-popover" role="dialog" aria-label={L("Worktree 分布", "Worktrees")}>
      <WorktreePopoverHeader
        repoName={activeRepo.repoName}
        derivedCount={derived.length}
        activeCount={activeCount}
        removableCount={removableList.length}
        filter={filter}
        loading={refreshing}
        onFilterChange={onFilterChange}
        onRefresh={onRefresh}
      />

      {gitRepos.length > 1 && (
        <div className="wt-repo-tabs">
          {gitRepos.map((r) => (
            <button
              key={r.repoPath}
              type="button"
              className={`wt-filter-btn${r.repoPath === activeRepo.repoPath ? " is-active" : ""}`}
              onClick={() => onSelectRepo(r.repoPath)}
            >
              {r.repoName}
            </button>
          ))}
        </div>
      )}
      {kept.length > 0 && <div className="wt-receipt" role="status">{kept.join("；")}</div>}
      {removeErr && <div className="wt-pop-error">{removeErr}</div>}

      <div className="wt-pop-body">
        {derived.length === 0 ? (
          <>
            {mainWt && renderRow(mainWt)}
            <div className="wt-pop-empty">
              {L(
                `暂无派生 Worktree，当前仅主仓 ${activeRepo.mainBranch || "HEAD"}`,
                `No derived worktrees — only main (${activeRepo.mainBranch || "HEAD"})`,
              )}
            </div>
          </>
        ) : (
          <>
            {filteredDerived.length === 0 ? (
              <div className="wt-pop-empty">{L("当前筛选下暂无 Worktree", "No worktrees match this filter")}</div>
            ) : (
              filteredDerived.map(renderRow)
            )}
            {filter === "all" && mainWt && (
              <>
                <div className="wt-section-sep" />
                {renderRow(mainWt)}
              </>
            )}
            {filter === "removable" && hint?.prVerifyHint && <div className="wt-pr-hint"><WorktreePRHint hint={hint} /></div>}
          </>
        )}
      </div>

      <WorktreePopoverFooter
        removableCount={cleanAllPaths?.length ?? removableList.length}
        confirmCleanAll={cleanAllPaths !== null}
        busyPath={busyPath}
        onStartCleanAll={onStartCleanAll}
        onCancelCleanAll={onCancelCleanAll}
        onConfirmCleanAll={() => cleanAllPaths && onRemove(cleanAllPaths)}
      />
    </div>
  );
}

function deriveRepoWorktreeSlices(activeRepo: ProjectWorktrees, filter: WorktreeFilter, agents: Agent[]) {
  const mainWt = activeRepo.worktrees.find((w) => w.isMain) ?? activeRepo.worktrees[0];
  const derived = activeRepo.worktrees.filter((w) => !w.isMain);
  const currentTopicWt = pickCurrentTopicWorktree(derived, mainWt);
  const activeCount = derived.filter((w) => w.agents.some((a) => a.working)).length;
  const removableList = derived.filter((w) => w.removable);
  const peerWorkingAgents = collectPeerWorkingAgents(activeRepo.worktrees, currentTopicWt?.path, agents);
  const filteredDerived = derived.filter((w) => {
    if (filter === "active") return w.agents.some((a) => a.working);
    if (filter === "removable") return w.removable;
    return true;
  });
  return { mainWt, derived, currentTopicWt, activeCount, removableList, peerWorkingAgents, filteredDerived };
}

function useWorktreePopoverState(topic: Topic, repos: ProjectWorktrees[], onSyncWorktrees?: SyncWorktrees) {
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState<WorktreeFilter>("all");
  const [selectedRepoId, setSelectedRepoId] = useState<string>("");
  const [confirmKey, setConfirmKey] = useState<string | null>(null);
  // Freeze the confirmed targets: verification may add rows while the user is deciding.
  const [cleanAllKeys, setCleanAllKeys] = useState<string[] | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);
  const [busyPath, setBusyPath] = useState<string | null>(null);
  const [removeErr, setRemoveErr] = useState<string | null>(null);
  const [kept, setKept] = useState<string[]>([]);
  const popRef = useRef<HTMLDivElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const projectsKey = useMemo(() => topic.projects.map((p) => p.path).join("\0"), [topic.projects]);

  const { detailRepos, loading: detailLoading, applyDetail } = useWorktreeDetail(open, topic.id, projectsKey, refreshTick, repos, onSyncWorktrees);
  const displayRepos = detailRepos ?? repos;
  const gitRepos = useMemo(() => displayRepos.filter((r) => r.isGitRepo && r.worktrees.length > 0), [displayRepos]);
  const selected = selectedRepository(gitRepos, selectedRepoId);
  const { activeRepo, hint, verifying } = usePRVerification(open && Boolean(detailRepos) && !detailLoading, topic.id, selected, 0);
  usePopoverAlignment(open, popRef, selected);

  usePopoverDismiss(open, wrapRef, () => {
    setOpen(false);
    setConfirmKey(null);
    setCleanAllKeys(null);
  });

  const handleToggle = () => {
    const next = !open;
    setOpen(next);
    setKept([]);
    setConfirmKey(null);
    setCleanAllKeys(null);
    setRemoveErr(null);
  };

  const handleRefresh = () => {
    setRefreshTick((n) => n + 1);
  };

  const handleSelectRepo = (repoPath: string) => {
    setSelectedRepoId(repoPath);
    setRemoveErr(null);
    setKept([]);
    setFilter("all");
    setConfirmKey(null);
    setCleanAllKeys(null);
  };

  return {
    open, setOpen, filter, setFilter, confirmKey, setConfirmKey, cleanAllKeys, setCleanAllKeys,
    busyPath, setBusyPath, removeErr, setRemoveErr, kept, setKept, popRef, wrapRef, projectsKey,
    gitRepos, activeRepo, hint, refreshing: detailLoading || verifying, applyDetail,
    handleToggle, handleRefresh, handleSelectRepo,
  };
}

export function WorktreePopover({
  topic, agents, workingAgents, isRouting, repos,
  onSyncWorktrees, onSelectTopic, onBrowseWorktree, onQuotePath, onRemoveWorktrees, onJumpStreaming,
}: WorktreePopoverProps) {
  const st = useWorktreePopoverState(topic, repos, onSyncWorktrees);

  if (!st.activeRepo) {
    return <WorktreeFallbackPill workingAgents={workingAgents} isRouting={isRouting} onJumpStreaming={onJumpStreaming} />;
  }

  const slices = deriveRepoWorktreeSlices(st.activeRepo, st.filter, agents);
  const cleanAllPaths = confirmedPaths(st.cleanAllKeys, slices.removableList);
  // Drop stale confirmations for good, so a later refresh cannot bring them back.
  if (st.cleanAllKeys && !cleanAllPaths) st.setCleanAllKeys(null);
  if (st.confirmKey && !confirmedPaths([st.confirmKey], slices.removableList)) st.setConfirmKey(null);

  const handleRemove = async (paths: string[]) => {
    if (!st.activeRepo || paths.length === 0 || st.busyPath) return;
    const reqTopicId = topic.id;
    const reqProjectsKey = st.projectsKey;
    st.setBusyPath(paths.length === 1 ? paths[0] : "__all__");
    st.setRemoveErr(null);
    try {
      const result = await onRemoveWorktrees(st.activeRepo.projectId, paths, verifiedHeads(slices.derived));
      st.applyDetail(reqTopicId, reqProjectsKey, result.repos);
      st.setKept((result.results ?? []).filter(r => r.branchStatus === "kept").map(r => (slices.derived.find(w => w.path === r.path)?.branch || shortenHomePath(r.path)) + " · " + branchReceipt(r)));
      st.setRemoveErr(result.failed.map(f => f.error).join("；") || null);
      st.setConfirmKey(null);
      st.setCleanAllKeys(null);
    } catch (err) {
      st.setRemoveErr(err instanceof Error ? err.message : String(err));
    } finally {
      st.setBusyPath(null);
    }
  };

  return (
    <div className="live-wt-wrap" ref={st.wrapRef}>
      <WorktreePillTrigger
        open={st.open}
        isTopicWorking={workingAgents.length > 0 || isRouting}
        workingAgents={workingAgents}
        activeRepo={st.activeRepo}
        currentTopicWt={slices.currentTopicWt}
        derivedCount={slices.derived.length}
        peerWorkingAgents={slices.peerWorkingAgents}
        onToggle={st.handleToggle}
      />

      {st.open && (
        <WorktreePopoverDialog
          popRef={st.popRef}
          topicId={topic.id}
          agents={agents}
          gitRepos={st.gitRepos}
          activeRepo={st.activeRepo}
          mainWt={slices.mainWt}
          derived={slices.derived}
          filteredDerived={slices.filteredDerived}
          activeCount={slices.activeCount}
          removableList={slices.removableList}
          filter={st.filter}
          refreshing={st.refreshing}
          busyPath={st.busyPath}
          confirmKey={st.confirmKey}
          cleanAllPaths={cleanAllPaths}
          hint={st.hint}
          kept={st.kept}
          removeErr={st.removeErr}
          onFilterChange={st.setFilter}
          onSelectRepo={st.handleSelectRepo}
          onRefresh={st.handleRefresh}
          onClose={() => st.setOpen(false)}
          onSelectTopic={onSelectTopic}
          onBrowseWorktree={onBrowseWorktree}
          onQuotePath={onQuotePath}
          onToggleConfirm={(key) => {
            st.setCleanAllKeys(null);
            st.setConfirmKey(key);
          }}
          onStartCleanAll={() => {
            st.setConfirmKey(null);
            st.setCleanAllKeys(slices.removableList.map(worktreeKey));
          }}
          onCancelCleanAll={() => st.setCleanAllKeys(null)}
          onRemove={(paths) => void handleRemove(paths)}
        />
      )}
    </div>
  );
}
