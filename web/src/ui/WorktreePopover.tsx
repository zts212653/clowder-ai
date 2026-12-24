import { api, ApiError, type PRHint, type RemoveWorktreesResult } from "../lib/api";
import { branchReceipt, WorktreePRHint } from "./WorktreePRHint";
import { selectedRepository, verifiedHeads } from "../lib/worktree";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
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

interface WorktreePopoverProps {
  topic: Topic;
  agents: Agent[];
  workingAgents: Agent[];
  isRouting: boolean;
  repos: ProjectWorktrees[];
  loading: boolean;
  onRefresh: () => void | Promise<void>;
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

function usePRVerification(open: boolean, topic: Topic, selected: ProjectWorktrees | null,
  setBusyPath: (value: string | null) => void, setRemoveErr: (value: string | null) => void) {
  const { L } = useI18n();
  const request = useRef<AbortController | null>(null);
  const [verified, setVerified] = useState<{ repo: ProjectWorktrees; hint: PRHint }>();
  useEffect(() => {
    setVerified(undefined);
    return () => { request.current?.abort(); };
  }, [open, selected?.repoPath, topic.id]);

  const activeRepo = useMemo(() => {
    if (!verified || !selected?.github || selected.repoPath !== verified.repo.repoPath ||
        selected.mainBranch !== verified.repo.mainBranch) return selected;
    const proofs = new Map(verified.repo.worktrees.filter(w => w.prNumber).map(w => [w.path, w]));
    return { ...selected, worktrees: selected.worktrees.map(w => {
      const proof = proofs.get(w.path);
      if (!proof || !w.head || w.head !== proof.head || w.branch !== proof.branch ||
          w.lifecycle !== "unmerged" || w.isMain || w.prunable) return w;
      return { ...w, lifecycle: proof.lifecycle, removable: proof.removable, prNumber: proof.prNumber };
    }) };
  }, [verified, selected]);

  useEffect(() => {
    if (!verified || !activeRepo) return;
    if (!activeRepo.github || verified.repo.mainBranch !== activeRepo.mainBranch) { setVerified(undefined); return; }
    const valid = new Set(activeRepo.worktrees.filter(w => w.prNumber).map(w => w.path));
    if (verified.repo.worktrees.some(w => w.prNumber && !valid.has(w.path))) {
      setVerified({ ...verified, repo: activeRepo });
    }
  }, [selected, activeRepo, verified]);

  async function verify() {
    if (!selected || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setBusyPath("__verify__");
    setRemoveErr(null);
    try {
      const result = await api.verifyTopicWorktrees(topic.id, selected.projectId, selected.repoPath, controller.signal);
      const repo = selectedRepository(result.repos, selected.repoPath);
      if (!controller.signal.aborted && repo?.repoPath === selected.repoPath) setVerified({ repo, hint: { prVerifyHint: result.prVerifyHint, prUnverifiedCount: result.prUnverifiedCount } });
    } catch (err) {
      if (!controller.signal.aborted) setRemoveErr(err instanceof ApiError && err.status === 403
        ? L("仅本机支持核验", "Verify on the local desktop") : String(err));
    } finally { request.current = null; setBusyPath(null); }
  }

  return { activeRepo, hint: verified?.hint, verify, resetVerification: () => setVerified(undefined) };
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
  candidates: number;
  filter: WorktreeFilter;
  loading: boolean;
  busyPath: string | null;
  confirmPath: string | null;
  confirmCleanAll: boolean;
  hint: PRHint | undefined;
  kept: string[];
  removeErr: string | null;
  onFilterChange: (next: WorktreeFilter) => void;
  onSelectRepo: (repoPath: string) => void;
  onVerify: () => void;
  onRefresh: () => void;
  onClose: () => void;
  onSelectTopic: (topicId: string) => void;
  onBrowseWorktree: (wt: BrowsingWorktree) => void;
  onQuotePath: (refText: string) => void;
  onToggleConfirm: (path: string | null) => void;
  onStartCleanAll: () => void;
  onCancelCleanAll: () => void;
  onRemove: (paths: string[]) => void;
}

function WorktreePopoverDialog({
  popRef, topicId, agents, gitRepos, activeRepo, mainWt, derived, filteredDerived,
  activeCount, removableList, candidates, filter, loading, busyPath, confirmPath,
  confirmCleanAll, hint, kept, removeErr, onFilterChange, onSelectRepo, onVerify,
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
      confirmPath={confirmPath}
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
        loading={loading}
        onFilterChange={onFilterChange}
        onRefresh={onRefresh}
      />

      {(gitRepos.length > 1 || candidates > 0) && (
        <div className="wt-repo-tabs">
          {gitRepos.length > 1 && gitRepos.map((r) => (
            <button
              key={r.repoPath}
              type="button"
              className={`wt-filter-btn${r.repoPath === activeRepo.repoPath ? " is-active" : ""}`}
              onClick={() => onSelectRepo(r.repoPath)}
            >
              {r.repoName}
            </button>
          ))}
          {candidates > 0 && (
            <button className="wt-filter-btn wt-verify" disabled={!!busyPath || loading} onClick={onVerify}>
              {busyPath === "__verify__" ? L("核验中…", "Verifying…") : L("核验 PR", "Verify PRs") + " (" + candidates + ")"}
            </button>
          )}
        </div>
      )}
      {hint?.prVerifyHint && <div className="wt-repo-tabs"><WorktreePRHint hint={hint} /></div>}
      {hint && !hint.prVerifyHint && candidates > 0 && !derived.some(w => w.prNumber) && (
        <div className="wt-receipt" role="status">{L("未找到可确认合入的 PR", "No verified merges found")}</div>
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
          </>
        )}
      </div>

      <WorktreePopoverFooter
        removableCount={removableList.length}
        confirmCleanAll={confirmCleanAll}
        busyPath={busyPath}
        onStartCleanAll={onStartCleanAll}
        onCancelCleanAll={onCancelCleanAll}
        onConfirmCleanAll={() => onRemove(removableList.map((w) => w.path))}
      />
    </div>
  );
}

function deriveRepoWorktreeSlices(activeRepo: ProjectWorktrees, filter: WorktreeFilter, agents: Agent[]) {
  const mainWt = activeRepo.worktrees.find((w) => w.isMain) ?? activeRepo.worktrees[0];
  const derived = activeRepo.worktrees.filter((w) => !w.isMain);
  const candidates = activeRepo.github ? derived.filter(w => w.lifecycle === "unmerged").length : 0;
  const currentTopicWt = derived.find((w) => w.isCurrentTopic) ?? mainWt;
  const activeCount = derived.filter((w) => w.agents.some((a) => a.working)).length;
  const removableList = derived.filter((w) => w.removable);
  const peerWorkingAgents = collectPeerWorkingAgents(activeRepo.worktrees, currentTopicWt?.path, agents);
  const filteredDerived = derived.filter((w) => {
    if (filter === "active") return w.agents.some((a) => a.working);
    if (filter === "removable") return w.removable;
    return true;
  });
  return { mainWt, derived, candidates, currentTopicWt, activeCount, removableList, peerWorkingAgents, filteredDerived };
}

function useWorktreePopoverState(topic: Topic, repos: ProjectWorktrees[], onRefresh: () => void | Promise<void>) {
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState<WorktreeFilter>("all");
  const [selectedRepoId, setSelectedRepoId] = useState<string>("");
  const [confirmPath, setConfirmPath] = useState<string | null>(null);
  const [confirmCleanAll, setConfirmCleanAll] = useState(false);
  const [busyPath, setBusyPath] = useState<string | null>(null);
  const [removeErr, setRemoveErr] = useState<string | null>(null);
  const [kept, setKept] = useState<string[]>([]);
  const popRef = useRef<HTMLDivElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);

  const gitRepos = useMemo(() => repos.filter((r) => r.isGitRepo && r.worktrees.length > 0), [repos]);
  const selected = selectedRepository(gitRepos, selectedRepoId);
  const { activeRepo, hint, verify, resetVerification } = usePRVerification(open, topic, selected, setBusyPath, setRemoveErr);
  usePopoverAlignment(open, popRef, selected);

  useEffect(() => {
    setOpen(false);
    setFilter("all");
    setConfirmPath(null);
    setConfirmCleanAll(false);
    setRemoveErr(null);
  }, [topic.id]);

  usePopoverDismiss(open, wrapRef, () => {
    setOpen(false);
    setConfirmPath(null);
    setConfirmCleanAll(false);
  });

  const handleToggle = () => {
    const next = !open;
    setOpen(next);
    setKept([]);
    resetVerification();
    setConfirmPath(null);
    setConfirmCleanAll(false);
    setRemoveErr(null);
    if (next) void onRefresh();
  };

  const handleSelectRepo = (repoPath: string) => {
    setSelectedRepoId(repoPath);
    setRemoveErr(null);
    setKept([]);
    setFilter("all");
    setConfirmPath(null);
    setConfirmCleanAll(false);
  };

  return {
    open, setOpen, filter, setFilter, confirmPath, setConfirmPath, confirmCleanAll, setConfirmCleanAll,
    busyPath, setBusyPath, removeErr, setRemoveErr, kept, setKept, popRef, wrapRef,
    gitRepos, activeRepo, hint, verify, handleToggle, handleSelectRepo,
  };
}

export function WorktreePopover({
  topic, agents, workingAgents, isRouting, repos, loading,
  onRefresh, onSelectTopic, onBrowseWorktree, onQuotePath, onRemoveWorktrees, onJumpStreaming,
}: WorktreePopoverProps) {
  const st = useWorktreePopoverState(topic, repos, onRefresh);

  if (!st.activeRepo) {
    return <WorktreeFallbackPill workingAgents={workingAgents} isRouting={isRouting} onJumpStreaming={onJumpStreaming} />;
  }

  const slices = deriveRepoWorktreeSlices(st.activeRepo, st.filter, agents);

  const handleRemove = async (paths: string[]) => {
    if (!st.activeRepo || paths.length === 0 || st.busyPath) return;
    st.setBusyPath(paths.length === 1 ? paths[0] : "__all__");
    st.setRemoveErr(null);
    try {
      const result = await onRemoveWorktrees(st.activeRepo.projectId, paths, verifiedHeads(slices.derived));
      st.setKept((result.results ?? []).filter(r => r.branchStatus === "kept").map(r => (slices.derived.find(w => w.path === r.path)?.branch || shortenHomePath(r.path)) + " · " + branchReceipt(r)));
      st.setRemoveErr(result.failed.map(f => f.error).join("；") || null);
      st.setConfirmPath(null);
      st.setConfirmCleanAll(false);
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
          candidates={slices.candidates}
          filter={st.filter}
          loading={loading}
          busyPath={st.busyPath}
          confirmPath={st.confirmPath}
          confirmCleanAll={st.confirmCleanAll}
          hint={st.hint}
          kept={st.kept}
          removeErr={st.removeErr}
          onFilterChange={st.setFilter}
          onSelectRepo={st.handleSelectRepo}
          onVerify={() => void st.verify()}
          onRefresh={() => void onRefresh()}
          onClose={() => st.setOpen(false)}
          onSelectTopic={onSelectTopic}
          onBrowseWorktree={onBrowseWorktree}
          onQuotePath={onQuotePath}
          onToggleConfirm={(path) => {
            st.setConfirmCleanAll(false);
            st.setConfirmPath(path);
          }}
          onStartCleanAll={() => {
            st.setConfirmPath(null);
            st.setConfirmCleanAll(true);
          }}
          onCancelCleanAll={() => st.setConfirmCleanAll(false)}
          onRemove={(paths) => void handleRemove(paths)}
        />
      )}
    </div>
  );
}
