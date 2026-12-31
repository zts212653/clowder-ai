import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { BrowsingWorktree } from "../ui/WorktreePopover";
import { api, type ProjectWorktrees, type Topic } from "../lib/api";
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
  } | null>(null);
  const [worktreesLoading, setWorktreesLoading] = useState(false);
  const [browseWorktree, setBrowseWorktree] = useState<BrowsingWorktree | null>(null);
  const worktreeRefreshTimerRef = useRef<number | null>(null);
  const worktreeTopicRef = useRef<string | null>(null);
  const inFlightRef = useRef<{ topicId: string; controller: AbortController } | null>(null);
  const pendingRefreshTopicRef = useRef<string | null>(null);
  const loadWorktreesRef = useRef<(topicId: string | null, silent?: boolean) => Promise<void>>(async () => {});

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
      void loadWorktreesRef.current(topicId, true);
    }, WORKTREE_REFRESH_DEBOUNCE_MS);
  }, []);

  const loadWorktrees = useCallback(async (topicId: string | null, silent = false) => {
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
    inFlightRef.current = { topicId, controller };
    if (!silent) setWorktreesLoading(true);
    try {
      const repos = await api.getTopicWorktrees(topicId, controller.signal);
      if (!controller.signal.aborted && worktreeTopicRef.current === topicId) {
        setWorktreeState({ topicId, projectsKey: requestProjectsKey, repos });
      }
    } catch {
      // keep last known worktree snapshot on transient errors / aborts
    } finally {
      if (inFlightRef.current?.controller === controller) {
        inFlightRef.current = null;
      }
      if (!silent && !controller.signal.aborted && worktreeTopicRef.current === topicId) {
        setWorktreesLoading(false);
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
  }, [scheduleWorktreeRefresh]);
  loadWorktreesRef.current = loadWorktrees;

  useLayoutEffect(() => {
    allowedTopicIdRef.current = viewingActiveChat ? topicId : null;
    const sameTopic = worktreeTopicRef.current === topicId;
    worktreeTopicRef.current = topicId;
    setWorktreesLoading(false);
    if (viewingActiveChat && topicId && canLoadWorktrees) void loadWorktrees(topicId, sameTopic);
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
      const res = await api.removeTopicWorktrees(activeTopic.id, { projectId, paths, verifiedHeads });
      if (worktreeTopicRef.current === activeTopic.id) {
        setWorktreeState({ topicId: activeTopic.id, projectsKey: activeProjectPathsKeyRef.current, repos: res.repos });
        if (browseWorktree && res.removed.includes(browseWorktree.path)) setBrowseWorktree(null);
      }
      return res;
    },
    [activeTopic, browseWorktree],
  );

  const worktreeReposSnapshot =
    topicId && worktreeState?.topicId === topicId && worktreeState.projectsKey === activeProjectPathsKey
      ? worktreeState.repos
      : undefined;
  const worktreeRepos = worktreeReposSnapshot ?? EMPTY_WORKTREE_REPOS;

  return {
    worktreeRepos,
    worktreeReposSnapshot,
    worktreesLoading,
    browseWorktree,
    setBrowseWorktree,
    worktreeTopicRef,
    loadWorktrees,
    scheduleWorktreeRefresh,
    handleRemoveWorktrees,
  };
}
