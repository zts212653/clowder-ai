import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { BrowsingWorktree } from "../ui/WorktreePopover";
import { api, type ProjectWorktrees, type Topic } from "../lib/api";
import { nextWorktreeRequestSeq, stripWorktreeDetail } from "../lib/worktree";
import { tr } from "../lib/i18n";
import { relayClient } from "../lib/relayClient";

const WORKTREE_REFRESH_DEBOUNCE_MS = 1500;
const EMPTY_WORKTREE_REPOS: ProjectWorktrees[] = [];

export interface UseTopicWorktreesOptions {
  activeTopic: Topic | null;
  activeTopicId: string | null;
  viewingActiveChat: boolean;
  creatingNewTopic: boolean;
  fsReconnectTick: number;
}

export function useTopicWorktrees({
  activeTopic,
  activeTopicId,
  viewingActiveChat,
  creatingNewTopic,
  fsReconnectTick,
}: UseTopicWorktreesOptions) {
  const [worktreeState, setWorktreeState] = useState<{
    topicId: string;
    projectsKey: string;
    repos: ProjectWorktrees[];
    seq: number;
  } | null>(null);
  const [browseWorktree, setBrowseWorktree] = useState<BrowsingWorktree | null>(null);
  const worktreeRefreshTimerRef = useRef<number | null>(null);
  const worktreeTopicRef = useRef<string | null>(null);
  const inFlightRef = useRef<{ topicId: string; controller: AbortController; seq: number } | null>(null);
  const pendingRefreshTopicRef = useRef<string | null>(null);
  const loadWorktreesRef = useRef<(topicId: string | null) => Promise<void>>(async () => {});

  const canLoadWorktrees = useSyncExternalStore(
    (cb) => relayClient.subscribe(cb),
    () => relayClient.isFullControlMode(),
  );
  const topicId = !creatingNewTopic && activeTopic?.projects.length ? activeTopic.id : null;
  const activeProjectPathsKey = useMemo(
    () => (activeTopic ? activeTopic.projects.map((p) => p.path).join("\0") : ""),
    [activeTopic],
  );
  const activeProjectPathsKeyRef = useRef(activeProjectPathsKey);
  activeProjectPathsKeyRef.current = activeProjectPathsKey;
  const allowedTopicIdRef = useRef<string | null>(null);

  const scheduleWorktreeRefresh = useCallback((topicId: string | null) => {
    if (!topicId || allowedTopicIdRef.current !== topicId) return;
    if (worktreeRefreshTimerRef.current !== null) {
      window.clearTimeout(worktreeRefreshTimerRef.current);
    }
    worktreeRefreshTimerRef.current = window.setTimeout(() => {
      worktreeRefreshTimerRef.current = null;
      if (allowedTopicIdRef.current !== topicId) return;
      void loadWorktreesRef.current(topicId);
    }, WORKTREE_REFRESH_DEBOUNCE_MS);
  }, []);

  const commitWorktrees = useCallback((targetTopicId: string, projectsKey: string, repos: ProjectWorktrees[], seq: number) => {
    setWorktreeState((prev) =>
      prev && prev.topicId === targetTopicId && prev.projectsKey === projectsKey && prev.seq > seq
        ? prev
        : { topicId: targetTopicId, projectsKey, repos, seq },
    );
  }, []);

  const loadWorktrees = useCallback(async (topicId: string | null) => {
    if (!topicId || allowedTopicIdRef.current !== topicId || !relayClient.isFullControlMode()) return;
    const currentInFlight = inFlightRef.current;
    if (currentInFlight) {
      if (currentInFlight.topicId === topicId) {
        // Coalesce concurrent refreshes for the same topic to at most 1 in-flight request
        // so slow worktree scans cannot saturate WebView2/Chromium's 6-connection HTTP/1.1 pool.
        pendingRefreshTopicRef.current = topicId;
        return;
      }
      currentInFlight.controller.abort();
      inFlightRef.current = null;
      pendingRefreshTopicRef.current = null;
    }

    const controller = new AbortController();
    const requestProjectsKey = activeProjectPathsKeyRef.current;
    const seq = nextWorktreeRequestSeq();
    inFlightRef.current = { topicId, controller, seq };
    try {
      const repos = await api.getTopicWorktrees(topicId, controller.signal, { summary: true });
      if (!controller.signal.aborted && worktreeTopicRef.current === topicId) {
        commitWorktrees(topicId, requestProjectsKey, repos, seq);
      }
    } catch {
      // keep last known worktree snapshot on transient errors / aborts
    } finally {
      if (inFlightRef.current?.controller === controller) {
        inFlightRef.current = null;
      }
      if (
        !controller.signal.aborted &&
        pendingRefreshTopicRef.current === topicId &&
        allowedTopicIdRef.current === topicId
      ) {
        pendingRefreshTopicRef.current = null;
        scheduleWorktreeRefresh(topicId);
      }
    }
  }, [commitWorktrees, scheduleWorktreeRefresh]);
  loadWorktreesRef.current = loadWorktrees;

  const syncWorktrees = useCallback((targetTopicId: string, projectsKey: string, repos: ProjectWorktrees[], seq = nextWorktreeRequestSeq()) => {
    if (worktreeTopicRef.current !== targetTopicId || activeProjectPathsKeyRef.current !== projectsKey) return;
    if (inFlightRef.current?.topicId === targetTopicId && inFlightRef.current.seq < seq) {
      inFlightRef.current.controller.abort();
      inFlightRef.current = null;
      if (pendingRefreshTopicRef.current === targetTopicId) {
        pendingRefreshTopicRef.current = null;
        scheduleWorktreeRefresh(targetTopicId);
      }
    }
    commitWorktrees(targetTopicId, projectsKey, stripWorktreeDetail(repos), seq);
  }, [commitWorktrees, scheduleWorktreeRefresh]);

  useLayoutEffect(() => {
    allowedTopicIdRef.current = viewingActiveChat ? topicId : null;
    worktreeTopicRef.current = topicId;
    if (viewingActiveChat && topicId && canLoadWorktrees) void loadWorktrees(topicId);
    return () => {
      allowedTopicIdRef.current = null;
      if (worktreeRefreshTimerRef.current !== null) {
        window.clearTimeout(worktreeRefreshTimerRef.current);
        worktreeRefreshTimerRef.current = null;
      }
      inFlightRef.current?.controller.abort();
      inFlightRef.current = null;
      pendingRefreshTopicRef.current = null;
    };
  }, [topicId, viewingActiveChat, activeProjectPathsKey, fsReconnectTick, canLoadWorktrees, loadWorktrees]);

  useEffect(() => {
    setBrowseWorktree(null);
  }, [activeTopicId]);

  const handleRemoveWorktrees = useCallback(
    async (projectId: string, paths: string[], verifiedHeads?: Record<string, string>) => {
      if (!activeTopic) throw new Error(tr("话题已关闭", "Topic closed"));
      const reqTopicId = activeTopic.id;
      const reqProjectsKey = activeProjectPathsKeyRef.current;
      const res = await api.removeTopicWorktrees(reqTopicId, { projectId, paths, verifiedHeads });
      syncWorktrees(reqTopicId, reqProjectsKey, res.repos);
      if (worktreeTopicRef.current === reqTopicId && browseWorktree && res.removed.includes(browseWorktree.path)) {
        setBrowseWorktree(null);
      }
      return res;
    },
    [activeTopic, browseWorktree, syncWorktrees],
  );

  const worktreeReposSnapshot =
    topicId && worktreeState?.topicId === topicId && worktreeState.projectsKey === activeProjectPathsKey
      ? worktreeState.repos
      : undefined;
  const worktreeRepos = worktreeReposSnapshot ?? EMPTY_WORKTREE_REPOS;

  return {
    worktreeRepos,
    worktreeReposSnapshot,
    browseWorktree,
    setBrowseWorktree,
    worktreeTopicRef,
    loadWorktrees,
    syncWorktrees,
    scheduleWorktreeRefresh,
    handleRemoveWorktrees,
  };
}
