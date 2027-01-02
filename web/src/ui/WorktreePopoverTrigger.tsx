import { GitFork } from "lucide-react";
import { Suspense, lazy, useMemo, useState } from "react";
import type {
  Agent,
  ProjectWorktrees,
  Topic,
  WorktreeAgent,
  WorktreeEntry,
} from "../lib/api";
import { useI18n } from "../lib/i18n";
import { pickCurrentTopicWorktree, selectedRepository } from "../lib/worktree";
import { AVATAR_SIZE, AgentAvatar } from "./AgentAvatar";
import { WaitingDots, WorkingIndicator } from "./WorkingIndicator";
import type { BrowsingWorktree, RemoveWorktrees, SyncWorktrees } from "./WorktreePopover";
import "./WorktreeTrigger.css";

const LazyWorktreePopover = lazy(() =>
  import("./WorktreePopover").then((m) => ({ default: m.WorktreePopover })),
);

export function resolveWorktreeAgent(agents: Agent[], wa: WorktreeAgent): Agent {
  const existing = agents.find((a) => a.id === wa.agentId);
  if (existing) return existing;
  return {
    id: wa.agentId,
    name: wa.agentId,
    displayName: wa.displayName || wa.agentId,
    avatar: "",
    color: "#2383e2",
    adapter: wa.adapter || "mock",
    model: "",
    reasoningEffort: "",
    aliases: [],
    available: true,
    createdAt: "",
    updatedAt: "",
  };
}

export function collectPeerWorkingAgents(
  worktrees: WorktreeEntry[],
  currentPath: string | undefined,
  agents: Agent[],
) {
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

export function WorktreeFallbackPill({
  workingAgents,
  isRouting,
  onJumpStreaming,
}: {
  workingAgents: Agent[];
  isRouting: boolean;
  onJumpStreaming?: () => void;
}) {
  const { L } = useI18n();
  const visibleWorkingAgents = workingAgents.slice(0, 3);
  const extraWorkingCount = Math.max(0, workingAgents.length - visibleWorkingAgents.length);
  const isTopicWorking = workingAgents.length > 0 || isRouting;
  const workingNamesLabel = workingAgents.map((a) => a.displayName).join(L("、", ", "));

  if (!isTopicWorking) return null;
  if (visibleWorkingAgents.length > 0) {
    const content = (
      <>
        <WorkingIndicator size={12} />
        <span className="working-avatar-stack">
          {visibleWorkingAgents.map((a) => (
            <span key={a.id} className="working-avatar-item">
              <AgentAvatar agent={a} size={AVATAR_SIZE.compact} />
            </span>
          ))}
        </span>
        {extraWorkingCount > 0 && (
          <span className="working-avatar-more">+{extraWorkingCount}</span>
        )}
      </>
    );
    if (onJumpStreaming) {
      return (
        <button
          type="button"
          className="status-tag is-working-avatars is-clickable"
          title={L(`${workingNamesLabel} 正在处理（点击定位）`, `${workingNamesLabel} working (click to jump)`)}
          aria-label={L(`${workingNamesLabel} 正在处理`, `${workingNamesLabel} working`)}
          onClick={onJumpStreaming}
        >
          {content}
        </button>
      );
    }
    return (
      <span
        className="status-tag is-working-avatars"
        title={L(`${workingNamesLabel} 正在处理`, `${workingNamesLabel} working`)}
        aria-label={L(`${workingNamesLabel} 正在处理`, `${workingNamesLabel} working`)}
      >
        {content}
      </span>
    );
  }
  return (
    <span
      className="status-tag is-working-routing"
      title={L("正在分派成员", "Assigning member")}
      aria-label={L("正在分派成员", "Assigning member")}
    >
      <WorkingIndicator size={12} />
      <WaitingDots />
    </span>
  );
}

interface WorktreePillTriggerProps {
  open: boolean;
  isTopicWorking: boolean;
  workingAgents: Agent[];
  activeRepo: ProjectWorktrees;
  currentTopicWt: WorktreeEntry | undefined;
  derivedCount: number;
  peerWorkingAgents: { agent: Agent; branch: string }[];
  onToggle: () => void;
}

export function WorktreePillTrigger({
  open,
  isTopicWorking,
  workingAgents,
  activeRepo,
  currentTopicWt,
  derivedCount,
  peerWorkingAgents,
  onToggle,
}: WorktreePillTriggerProps) {
  const { L } = useI18n();
  const visibleWorkingAgents = workingAgents.slice(0, 3);
  const extraWorkingCount = Math.max(0, workingAgents.length - visibleWorkingAgents.length);
  const workingNamesLabel = workingAgents.map((a) => a.displayName).join(L("、", ", "));
  const branchLabel = currentTopicWt?.branch ?? activeRepo.mainBranch ?? "HEAD";

  return (
    <button
      type="button"
      className={`live-wt-pill${isTopicWorking ? " is-working" : ""}${open ? " is-open" : ""}`}
      aria-expanded={open}
      aria-haspopup="dialog"
      title={
        isTopicWorking
          ? L(
              `${workingNamesLabel || "成员"}活跃中 · 点击查看 Worktree`,
              `${workingNamesLabel || "Members"} active · View worktrees`,
            )
          : L(
              `查看 ${activeRepo.repoName} 的 Worktree 与成员分布`,
              `View worktrees and active members for ${activeRepo.repoName}`,
            )
      }
      onClick={onToggle}
    >
      {isTopicWorking ? (
        <>
          <WorkingIndicator size={12} />
          {visibleWorkingAgents.length > 0 ? (
            <span className="working-avatar-stack">
              {visibleWorkingAgents.map((a) => (
                <span key={a.id} className="working-avatar-item">
                  <AgentAvatar agent={a} size={AVATAR_SIZE.compact} />
                </span>
              ))}
            </span>
          ) : (
            <WaitingDots />
          )}
          {extraWorkingCount > 0 && (
            <span className="working-avatar-more">+{extraWorkingCount}</span>
          )}
          <span className="live-wt-ico is-blue" aria-hidden="true">
            <GitFork size={13} strokeWidth={1.9} />
          </span>
          <span className="live-wt-branch">{branchLabel}</span>
        </>
      ) : (
        <>
          <span
            className={`live-wt-ico${currentTopicWt && !currentTopicWt.isMain ? " is-active" : ""}`}
            aria-hidden="true"
          >
            <GitFork size={13} strokeWidth={1.9} />
          </span>
          <span className="live-wt-branch">{branchLabel}</span>
          {derivedCount > 0 && peerWorkingAgents.length > 0 && (
            <span className="wt-pill-peers">
              {peerWorkingAgents.slice(0, 2).map((p) => (
                <span
                  key={`${p.agent.id}:${p.branch}`}
                  className="wt-pill-peer-av"
                  title={L(
                    `${p.agent.displayName} 活跃于 ${p.branch}`,
                    `${p.agent.displayName} active on ${p.branch}`,
                  )}
                >
                  <AgentAvatar agent={p.agent} size={AVATAR_SIZE.compact} />
                  <span className="wt-agent-working-dot is-sm" />
                </span>
              ))}
            </span>
          )}
        </>
      )}
    </button>
  );
}

export interface WorktreePopoverTriggerProps {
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

export function WorktreePopoverTrigger(props: WorktreePopoverTriggerProps) {
  const [activated, setActivated] = useState(false);
  const gitRepos = useMemo(
    () => props.repos.filter((r) => r.isGitRepo && r.worktrees.length > 0),
    [props.repos],
  );
  const activeRepo = selectedRepository(gitRepos, "");

  if (!activeRepo) {
    return (
      <WorktreeFallbackPill
        workingAgents={props.workingAgents}
        isRouting={props.isRouting}
        onJumpStreaming={props.onJumpStreaming}
      />
    );
  }

  const mainWt = activeRepo.worktrees.find((w) => w.isMain) ?? activeRepo.worktrees[0];
  const derived = activeRepo.worktrees.filter((w) => !w.isMain);
  const currentTopicWt = pickCurrentTopicWorktree(derived, mainWt);
  const peerWorkingAgents = collectPeerWorkingAgents(
    activeRepo.worktrees,
    currentTopicWt?.path,
    props.agents,
  );

  const triggerPill = (
    <div className="live-wt-wrap">
      <WorktreePillTrigger
        open={activated}
        isTopicWorking={props.workingAgents.length > 0 || props.isRouting}
        workingAgents={props.workingAgents}
        activeRepo={activeRepo}
        currentTopicWt={currentTopicWt}
        derivedCount={derived.length}
        peerWorkingAgents={peerWorkingAgents}
        onToggle={() => setActivated(true)}
      />
    </div>
  );

  if (!activated) return triggerPill;

  return (
    <Suspense fallback={triggerPill}>
      <LazyWorktreePopover {...props} initialOpen />
    </Suspense>
  );
}
