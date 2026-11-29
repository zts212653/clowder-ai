'use client';

import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useChatStore } from '@/stores/chatStore';
import { useLabelStore } from '@/stores/label-store';
import {
  projectSidebarRows,
  type SidebarSnapshotRow,
  useSidebarProjectionStore,
} from '@/stores/sidebarProjectionStore';
import { useToastStore } from '@/stores/toastStore';
import { apiFetch } from '@/utils/api-client';
import { notifyHandledMentionRead } from '@/utils/mention-read-receipt';
import { executeSidebarFieldCommand } from '@/utils/sidebar-commands';
import {
  bootstrapSidebarThreadSnapshot,
  ensureAllSidebarThreadsLoaded,
  ensureSidebarThreadIdsLoaded,
  invalidateSidebarProjection,
  loadMoreSidebarThreads,
  refreshSidebarThreadSnapshot,
  searchSidebarThreads,
  setSidebarGroupThreadIds,
} from '@/utils/sidebar-thread-snapshot';
import { invalidateThreadAttentionPreferences } from '@/utils/thread-attention-invalidation';
import { BootcampListModal } from '../BootcampListModal';
import { BootcampIcon } from '../icons/BootcampIcon';
import { resolveShellCopy, useShellCopy } from '../shell/shell-copy';
import { readShellLanguage } from '../shell/shell-language';
import type { ShellDestination } from '../shell/shell-navigation';
import { readShellPresentation, useShellPresentation } from '../shell/shell-presentation';
import { AttentionArrangeToolbar } from './AttentionArrangeToolbar';
import { AttentionClusterHeader, AttentionClusterMember } from './AttentionCluster';
import { AttentionGroupableThreadRow } from './AttentionGroupableThreadRow';
import { readProjectNames, writeProjectNames } from './active-workspace';
import {
  type AttentionListRow,
  type AttentionRenderItem,
  arrangeAttentionRows,
  flattenAttentionRows,
} from './attention-clusters';
import { orderAttentionList } from './attention-list-order';
import { collapsedGroupPeek } from './collapsed-group-peek';
import { DirectoryPickerModal, type NewThreadOptions } from './DirectoryPickerModal';
import { LabelFilterBar } from './LabelFilterBar';
import {
  SearchGroupAction,
  SearchGroupFeedback,
  type SearchGroupSuccess,
  SearchGroupTip,
  useSearchGroupTip,
} from './SearchGroupFeedback';
import { SearchGroupOrganizer } from './SearchGroupOrganizer';
import { SectionGroup } from './SectionGroup';
import { SidebarGroupSegmentV2 } from './SidebarGroupSegmentV2';
import { SidebarTabIcon } from './SidebarTabIcon';
import { SidebarViewBarV2 } from './SidebarViewBarV2';
import type { SearchGroupRequest } from './search-group-types';
import { useSidebarRowSignals } from './sidebar-draft-decoration';
import { sidebarHeaderCopy } from './sidebar-header.shell-copy';
import {
  createSidebarTabState,
  readBrowserSidebarTabPreference,
  sidebarTabReducer,
  writeBrowserSidebarTabPreference,
} from './sidebar-tab-state';
import { ThreadDeleteConfirmDialog } from './ThreadDeleteConfirmDialog';
import { ThreadItem } from './ThreadItem';
import { ThreadOrganizerModal } from './ThreadOrganizerModal';
import { type ArrangeSignalSlot, hasThreadRowSignals } from './ThreadRowSignals';
import { ThreadSidebarV2Header } from './ThreadSidebarV2Header';
import { openTheaterReplay } from './theater-navigation';
import { pushThreadRouteWithHistory } from './thread-navigation';
import { isGroupableThread, matchesThreadSearch } from './thread-search';
import {
  saveThreadLabels as handleUpdateLabels,
  saveThreadPreferredCats as handleUpdatePreferredCats,
} from './thread-settings-commands';
import { threadSignalsCopy } from './thread-signals.shell-copy';
import {
  buildSidebarTabContent,
  buildSidebarTabs,
  getProjectPaths,
  naturalTabForThread,
  projectDisplayName,
  type SidebarTabId,
  type ThreadGroup,
} from './thread-utils';
import { useAttentionArrangeSession } from './use-attention-arrange-session';
import { useAttentionClusters } from './use-attention-clusters';
import { sidebarReadingRowKey, useAttentionListOrder, useSidebarReadingSession } from './use-attention-list-order';
import { useAttentionPreview } from './use-attention-preview';
import { useCollapseState } from './use-collapse-state';
import { useGroupDecisions } from './use-group-decisions';
import { useProjectPins } from './use-project-pins';
import { useScrollAnchor } from './use-scroll-anchor';
import { useThreadDeletion } from './use-thread-deletion';
import { VirtualAttentionList } from './VirtualAttentionList';
import { VIRTUAL_THREAD_LIST_THRESHOLD, VirtualThreadList, type VirtualThreadListHandle } from './VirtualThreadList';

interface ThreadSidebarProps {
  onClose?: () => void;
  className?: string;
  /** URL/layout truth used to gate the one-time initial tab bootstrap. */
  routeThreadId: string;
  /**
   * F322 v2: a Café destination (记忆) that is the current page while the sidebar stays visible. No conversation row is
   * current then, and the conversation the store still remembers must be reachable by a click like any other.
   */
  activeDestination?: ShellDestination | null;
}

interface TrashedThread {
  id: string;
  title: string | null;
}

function notifySidebarFeedback(
  type: 'success' | 'error' | 'info',
  key: keyof typeof sidebarHeaderCopy.zh.feedback,
  duration = 6000,
) {
  // Read the current presentation at delivery, including a language switch while the request was pending.
  // Classic always uses its original Chinese text, independent of the persisted v2 language.
  const copy = resolveShellCopy(sidebarHeaderCopy, readShellPresentation() === 'v2' ? readShellLanguage() : 'zh');
  useToastStore.getState().addToast({ type, ...copy.feedback[key], duration });
}

function isTimeoutError(error: unknown): boolean {
  return error instanceof Error && error.name === 'TimeoutError';
}

function findReconciledThread(beforeThreadIds: ReadonlySet<string>, opts: NewThreadOptions): SidebarSnapshotRow | null {
  const expectedTitle = opts.title;
  if (!expectedTitle?.trim()) return null;
  const expectedProjectPath = opts.projectPath ?? 'default';
  const candidates = useSidebarProjectionStore
    .getState()
    .rows.filter(
      (row) => !beforeThreadIds.has(row.id) && row.projectPath === expectedProjectPath && row.title === expectedTitle,
    );
  return candidates.length === 1 ? (candidates[0] ?? null) : null;
}

function groupKeyForSection(group: ThreadGroup<SidebarSnapshotRow>): string {
  return group.projectPath ?? group.type;
}

function projectSectionLabel(group: ThreadGroup<SidebarSnapshotRow>, projectNames: Map<string, string>): string {
  const projectPath = group.projectPath;
  if (!projectPath) return group.label;
  return projectNames.get(projectPath) ?? group.label;
}

function forProjectPath<T>(projectPath: string | undefined, build: (projectPath: string) => T): T | undefined {
  if (!projectPath) return undefined;
  return build(projectPath);
}

function forOpenableProject<T>(projectPath: string | undefined, build: (projectPath: string) => T): T | undefined {
  if (!projectPath) return undefined;
  if (projectPath === 'default') return undefined;
  return build(projectPath);
}

export function ThreadSidebar({ onClose, className, routeThreadId, activeDestination = null }: ThreadSidebarProps) {
  const [showBootcampList, setShowBootcampList] = useState(false);
  const isV2 = useShellPresentation() === 'v2';
  const rowCopy = useShellCopy(threadSignalsCopy);
  const sidebarCopy = useShellCopy(sidebarHeaderCopy);
  const { currentThreadId, setCurrentProject } = useChatStore(
    useShallow((s) => ({
      currentThreadId: s.currentThreadId,
      setCurrentProject: s.setCurrentProject,
    })),
  );
  // The conversation the user is in. The store keeps remembering the last one while a Café destination (记忆) is the
  // current page, but then the user is not in it: it is not highlighted, clicking it navigates, and deleting or
  // archiving it must not move the user off the page they are on.
  const currentConversationId = activeDestination === null ? currentThreadId : null;
  const { rows, sidebarMeta, pendingThreadCommands, refreshing, loadingMore } = useSidebarProjectionStore(
    useShallow((state) => ({
      rows: state.rows,
      sidebarMeta: state.sidebarMeta,
      pendingThreadCommands: state.pendingThreadCommands,
      refreshing: state.refreshing,
      loadingMore: state.loadingMore,
    })),
  );
  const threads = useMemo(() => projectSidebarRows({ rows, pendingThreadCommands }), [pendingThreadCommands, rows]);
  const hasMoreSidebarThreads = sidebarMeta?.hasMore === true;
  const isLoadingThreads = refreshing;
  const [remoteSearchRows, setRemoteSearchRows] = useState<SidebarSnapshotRow[]>([]);
  const [isSearchingRemote, setIsSearchingRemote] = useState(false);
  const [creationPhase, setCreationPhase] = useState<'idle' | 'submitting' | 'reconciling'>('idle');
  const isCreating = creationPhase !== 'idle';
  const [showPicker, setShowPicker] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [labelFilter, setLabelFilter] = useState<string | null>(null);
  const [bindFailure, setBindFailure] = useState<{ failed: number; total: number } | null>(null);
  const bindWarning = bindFailure
    ? (isV2 ? sidebarCopy : sidebarHeaderCopy.zh).sessionBindWarning(bindFailure.failed, bindFailure.total)
    : null;
  // F095 Phase D: Trash bin state
  const [showTrash, setShowTrash] = useState(false);
  const [trashedThreads, setTrashedThreads] = useState<TrashedThread[]>([]);
  const [isLoadingTrash, setIsLoadingTrash] = useState(false);
  // F070: governance health by project path
  const [govHealth, setGovHealth] = useState<Record<string, string>>({});
  const [tabState, dispatchTabEvent] = useReducer(sidebarTabReducer, null, () => {
    const preference = readBrowserSidebarTabPreference();
    return createSidebarTabState(preference.tab, preference.persisted);
  });
  const activeTab = tabState.activeTab;

  // F095 Phase E: scroll anchor for reorder stability
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const virtualThreadListRef = useRef<VirtualThreadListHandle>(null);
  const tabRefs = useRef<Record<SidebarTabId, HTMLButtonElement | null>>({
    pinned: null,
    recent: null,
    project: null,
    system: null,
    favorites: null,
  });
  const tabScrollRef = useRef<HTMLDivElement>(null);
  const [canScrollLeft, setCanScrollLeft] = useState(false);
  const [canScrollRight, setCanScrollRight] = useState(false);
  // F095 Phase F: custom project display names
  const [projectNames, setProjectNames] = useState(() =>
    readProjectNames(typeof localStorage !== 'undefined' ? localStorage : { getItem: () => null, setItem: () => {} }),
  );

  const loadThreads = useCallback(async () => {
    // Run both immediately: a slow IndexedDB read must never delay or overwrite
    // a newer canonical HTTP snapshot.
    await Promise.allSettled([bootstrapSidebarThreadSnapshot(), refreshSidebarThreadSnapshot()]);
  }, []);

  useEffect(() => {
    void loadThreads();
    void useChatStore.getState().fetchGlobalBubbleDefaults();
    void useLabelStore.getState().fetchLabels();
  }, [loadThreads]);

  useEffect(() => {
    const handleOnline = () => {
      void invalidateSidebarProjection();
      void useChatStore.getState().fetchGlobalBubbleDefaults();
    };
    window.addEventListener('online', handleOnline);
    return () => window.removeEventListener('online', handleOnline);
  }, []);

  useEffect(() => {
    const activeButton = tabRefs.current[activeTab];
    if (!activeButton || typeof activeButton.scrollIntoView !== 'function') return;
    activeButton.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [activeTab]);

  // F070: Fetch governance health for all registered external projects
  useEffect(() => {
    (async () => {
      try {
        const res = await apiFetch('/api/governance/health');
        if (!res.ok) return;
        const data = (await res.json()) as { projects: { projectPath: string; status: string }[] };
        const map: Record<string, string> = {};
        for (const p of data.projects) {
          map[p.projectPath] = p.status;
        }
        setGovHealth(map);
      } catch {
        // Best effort
      }
    })();
  }, []);

  const navigateToThread = useCallback((threadId: string) => {
    pushThreadRouteWithHistory(threadId, typeof window !== 'undefined' ? window : undefined);
  }, []);

  const openNewConversationPage = useCallback(() => {
    setShowPicker(false);
    navigateToThread('default');
    if (typeof window !== 'undefined' && window.innerWidth < 768) onClose?.();
  }, [navigateToThread, onClose]);

  const createInProject = useCallback(
    async (opts: NewThreadOptions) => {
      console.log('[createInProject] called with opts=', JSON.stringify(opts));
      const beforeSnapshot = useSidebarProjectionStore.getState();
      const beforeThreadIds = new Set(beforeSnapshot.rows.map((row) => row.id));
      const canReconcileByDifference = beforeSnapshot.hasCanonicalSnapshot;
      let createdThreadId: string | null = null;
      let navigationCommitted = false;
      setCreationPhase('submitting');
      setShowPicker(false);
      try {
        const res = await apiFetch(`/api/threads`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ...(opts.projectPath ? { projectPath: opts.projectPath } : {}),
            ...(opts.preferredCats?.length ? { preferredCats: opts.preferredCats } : {}),
            ...(opts.title ? { title: opts.title } : {}),
            ...(opts.pinned ? { pinned: opts.pinned } : {}),
            ...(opts.backlogItemId ? { backlogItemId: opts.backlogItemId } : {}),
          }),
        });
        if (!res.ok) {
          const errBody = await res.text().catch(() => '(no body)');
          console.error('[createInProject] POST /api/threads failed:', res.status, errBody);
          notifySidebarFeedback('error', 'createRejected');
          return;
        }
        const thread = (await res.json()) as { id?: unknown };
        if (typeof thread.id !== 'string' || thread.id.length === 0) {
          notifySidebarFeedback('error', 'createInvalidId');
          return;
        }
        createdThreadId = thread.id;

        // F33: Bind external sessions after thread creation (best-effort, parallel)
        if (opts.sessionBindings?.length) {
          const results = await Promise.allSettled(
            opts.sessionBindings.map(({ catId, cliSessionId }) =>
              apiFetch(`/api/threads/${createdThreadId}/sessions/${catId}/bind`, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ cliSessionId }),
              }),
            ),
          );
          const failed = results.filter((r) => r.status === 'rejected' || (r.status === 'fulfilled' && !r.value.ok));
          if (failed.length > 0) {
            setBindFailure({ failed: failed.length, total: results.length });
            setTimeout(() => setBindFailure(null), 6000);
          }
        }

        if (opts.projectPath) setCurrentProject(opts.projectPath);
        await invalidateSidebarProjection();
        navigateToThread(createdThreadId);
        navigationCommitted = true;
        // Auto-close sidebar on mobile after creating a new conversation
        if (typeof window !== 'undefined' && window.innerWidth < 768) {
          onClose?.();
        }
      } catch (err) {
        console.error('[createInProject] exception:', err);
        if (createdThreadId) {
          // The POST response is authoritative. A later projection/binding/UI
          // failure must never turn a known creation into an ambiguous result.
          if (!navigationCommitted) navigateToThread(createdThreadId);
          return;
        }
        if (isTimeoutError(err)) {
          setCreationPhase('reconciling');
          const refreshed = await invalidateSidebarProjection();
          const reconciledThread =
            refreshed && canReconcileByDifference ? findReconciledThread(beforeThreadIds, opts) : null;
          if (reconciledThread) {
            if (reconciledThread.projectPath !== 'default') setCurrentProject(reconciledThread.projectPath);
            notifySidebarFeedback('success', 'createConfirmed');
            navigateToThread(reconciledThread.id);
            if (typeof window !== 'undefined' && window.innerWidth < 768) onClose?.();
          } else {
            notifySidebarFeedback('info', 'createUnconfirmed');
          }
        } else {
          notifySidebarFeedback('error', 'createRequestFailed');
        }
      } finally {
        setCreationPhase('idle');
      }
    },
    [setCurrentProject, navigateToThread, onClose],
  );

  // F095 Phase D: Load trashed threads
  const loadTrash = useCallback(async (afterCurrentGet = false) => {
    setIsLoadingTrash(true);
    try {
      const res = await apiFetch('/api/threads?deleted=true', undefined, { afterCurrentGet });
      if (!res.ok) return;
      const data = await res.json();
      setTrashedThreads(data.threads ?? []);
    } catch {
      // Silently ignore
    } finally {
      setIsLoadingTrash(false);
    }
  }, []);

  const handleToggleTrash = useCallback(() => {
    setShowTrash((prev) => {
      const next = !prev;
      if (next) void loadTrash();
      return next;
    });
  }, [loadTrash]);

  const handleRestore = useCallback(
    async (threadId: string) => {
      try {
        const res = await apiFetch(`/api/threads/${threadId}/restore`, { method: 'POST' });
        if (!res.ok) return;
        invalidateThreadAttentionPreferences();
        await invalidateSidebarProjection();
        await loadTrash(true);
      } catch {
        // The restore may have committed even when its response was lost.
        invalidateThreadAttentionPreferences();
        await invalidateSidebarProjection();
        await loadTrash(true);
      }
    },
    [loadTrash],
  );

  const {
    deleteTarget,
    deletingIds,
    requestDelete: handleDeleteRequest,
    confirmDelete: handleDeleteConfirm,
    cancelDelete,
  } = useThreadDeletion({
    currentThreadId: currentConversationId,
    navigateToThread,
    showTrash,
    loadTrash,
  });

  const handleRename = useCallback(async (threadId: string, title: string) => {
    const nextTitle = title.trim();
    if (!nextTitle) return;
    const ok = await executeSidebarFieldCommand({
      threadId,
      field: 'title',
      value: nextTitle,
      request: (signal) =>
        apiFetch(`/api/threads/${threadId}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: nextTitle }),
          signal,
        }),
    });
    if (!ok) {
      notifySidebarFeedback('error', 'renameFailed', 5000);
    }
  }, []);

  const handleTogglePin = useCallback((threadId: string, pinned: boolean) => {
    void executeSidebarFieldCommand({
      threadId,
      field: 'pinned',
      value: pinned,
      request: (signal) =>
        apiFetch(`/api/threads/${threadId}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ pinned }),
          signal,
        }),
    }).then((ok) => {
      if (!ok) {
        notifySidebarFeedback('error', 'pinFailed', 5000);
      }
    });
  }, []);

  const handleToggleFavorite = useCallback((threadId: string, favorited: boolean) => {
    void executeSidebarFieldCommand({
      threadId,
      field: 'favorited',
      value: favorited,
      request: (signal) =>
        apiFetch(`/api/threads/${threadId}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ favorited }),
          signal,
        }),
    });
  }, []);

  // F252 Phase E: route replay to the always-mounted AppShell host.
  const handleReplay = useCallback((threadId: string) => openTheaterReplay(threadId), []);

  const handleSelect = useCallback(
    (threadId: string) => {
      // Always clear unread badge — user clicking the thread = "I've seen it"
      useSidebarProjectionStore.getState().beginSidebarCommand(threadId, 'attention', {
        unreadCount: 0,
        hasUserMention: false,
      });
      useChatStore.getState().clearUnread(threadId);
      // Read selection at the action boundary so changing it does not replace
      // every memoized row's onSelect handler. A Café destination still needs
      // navigation back to the remembered conversation.
      const selectedConversationId = activeDestination === null ? useChatStore.getState().currentThreadId : null;
      if (threadId === selectedConversationId) return;
      // Let the new thread restore projectPath after the route switch.
      // Pre-navigation global store writes can stall SPA thread navigation.
      navigateToThread(threadId);
      // Auto-close sidebar on mobile after selecting a thread
      if (typeof window !== 'undefined' && window.innerWidth < 768) {
        onClose?.();
      }
    },
    [activeDestination, navigateToThread, onClose],
  );

  // F095 Phase F: Project action handlers
  const handleOpenInFinder = useCallback(async (path: string) => {
    await apiFetch('/api/workspace/reveal-project', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectPath: path }),
    });
  }, []);

  const handleRenameProject = useCallback((path: string, name: string) => {
    setProjectNames((prev) => {
      const next = new Map(prev);
      // If name matches default, remove override
      if (name === projectDisplayName(path)) {
        next.delete(path);
      } else {
        next.set(path, name);
      }
      writeProjectNames(next, localStorage);
      return next;
    });
  }, []);

  const handleArchiveThreads = useCallback(
    async (path: string) => {
      if (useSidebarProjectionStore.getState().sidebarMeta?.hasMore) {
        await ensureAllSidebarThreadsLoaded();
      }
      const allThreads = projectSidebarRows(useSidebarProjectionStore.getState());
      // P1-1: Exclude system threads — they have separate delete protection.
      const targets = allThreads.filter(
        (t) => t.projectPath === path && t.id !== 'default' && !t.isHubThread && !t.systemKind,
      );
      await Promise.allSettled(targets.map((t) => apiFetch(`/api/threads/${t.id}`, { method: 'DELETE' })));
      if (targets.length > 0) invalidateThreadAttentionPreferences();
      // P2-1: If current thread was archived, redirect to default
      if (currentConversationId && targets.some((t) => t.id === currentConversationId)) {
        navigateToThread('default');
      }
      await loadThreads();
      if (showTrash) void loadTrash();
    },
    [loadThreads, currentConversationId, navigateToThread, showTrash, loadTrash],
  );

  const handleQuickCreate = useCallback(
    (path: string) => {
      void createInProject({ projectPath: path });
    },
    [createInProject],
  );

  const normalizedQuery = searchQuery.trim().toLowerCase();
  const liveThreads = threads;

  // Server-side search when only the first-screen slice is loaded so older threads stay discoverable.
  useEffect(() => {
    if (!normalizedQuery || !hasMoreSidebarThreads) {
      setRemoteSearchRows([]);
      setIsSearchingRemote(false);
      return;
    }
    const controller = new AbortController();
    setIsSearchingRemote(true);
    const timer = window.setTimeout(() => {
      void searchSidebarThreads(normalizedQuery, controller.signal)
        .then((matches) => {
          if (!controller.signal.aborted) {
            setRemoteSearchRows(matches);
          }
        })
        .catch(() => {
          if (!controller.signal.aborted) setRemoteSearchRows([]);
        })
        .finally(() => {
          if (!controller.signal.aborted) setIsSearchingRemote(false);
        });
    }, 150);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [normalizedQuery, hasMoreSidebarThreads]);

  const searchableThreads = useMemo(() => {
    if (!normalizedQuery || remoteSearchRows.length === 0) return liveThreads;
    const seen = new Set(liveThreads.map((t) => t.id));
    const extras = remoteSearchRows.filter((row) => !seen.has(row.id));
    return extras.length > 0 ? [...liveThreads, ...extras] : liveThreads;
  }, [liveThreads, normalizedQuery, remoteSearchRows]);
  const {
    clusters: attentionClusters,
    isOpen: isAttentionClusterOpen,
    toggle: toggleAttentionCluster,
    titleFor: attentionClusterTitle,
    rename: renameAttentionCluster,
    savedGroups: attentionSavedGroups,
    recentGroupIds: attentionRecentGroupIds,
    mutateGroup: mutateAttentionGroup,
    preferenceError: attentionPreferenceError,
    groupLoadState: attentionLoadState,
    groupLoadError: attentionLoadError,
    reloadGroups: reloadAttentionGroups,
    openGroup: openAttentionGroup,
    keepGroupCollapsed: keepAttentionGroupCollapsed,
    memberSort: attentionMemberSort,
    changeMemberSort: changeAttentionMemberSort,
    pendingSort: attentionPendingSort,
    collapsedPeek: attentionCollapsedPeek,
    toggleCollapsedPeek: toggleAttentionCollapsedPeek,
  } = useAttentionClusters(liveThreads, currentThreadId, normalizedQuery);
  const groupDecisions = useGroupDecisions(isV2);
  const [classicArrangeMode, setClassicArrangeMode] = useState(false);
  const attentionPlainView = activeTab === 'favorites' || activeTab === 'system';
  const arrangeSession = useAttentionArrangeSession(
    liveThreads,
    attentionClusters,
    attentionMemberSort,
    groupDecisions.threadIds,
    attentionPlainView,
  );
  const attentionArrangeMode = isV2 ? arrangeSession.active : classicArrangeMode;
  const [arrangeHint, setArrangeHint] = useState<{
    threadId: string;
    text: string;
    summary: string;
    feedback: string;
  } | null>(null);
  useEffect(() => {
    if (!arrangeHint) return;
    const timer = window.setTimeout(() => setArrangeHint(null), 4000);
    return () => window.clearTimeout(timer);
  }, [arrangeHint]);
  const finishAttentionArrange = useCallback(() => {
    arrangeSession.finish();
    setClassicArrangeMode(false);
    setArrangeHint(null);
  }, [arrangeSession.finish]);
  const [searchGroupRequest, setSearchGroupRequest] = useState<SearchGroupRequest | null>(null);
  const searchGroupOperation = useRef(0);
  const [searchGroupSuccess, setSearchGroupSuccess] = useState<SearchGroupSuccess | null>(null);
  const [locateGroupId, setLocateGroupId] = useState<string | null>(null);
  const searchGroupTip = useSearchGroupTip();
  const openSearchGroup = useCallback(
    (request: SearchGroupRequest) => {
      finishAttentionArrange();
      setSearchGroupRequest(request);
    },
    [finishAttentionArrange],
  );
  const organizeThread = useCallback((threadId: string) => openSearchGroup({ query: '', threadId }), [openSearchGroup]);
  const searchGroupMatches = useMemo(
    () =>
      normalizedQuery
        ? searchableThreads.filter(
            (thread) => isGroupableThread(thread) && matchesThreadSearch(thread, normalizedQuery),
          )
        : [],
    [searchableThreads, normalizedQuery],
  );
  const [draggedAttentionThreadId, setDraggedAttentionThreadId] = useState<string | null>(null);
  const draggedAttentionThreadIdRef = useRef<string | null>(null);
  const attentionClusterByThreadId = useMemo(() => {
    const byThreadId = new Map<string, (typeof attentionClusters)[number]>();
    for (const cluster of attentionClusters) {
      for (const memberId of cluster.memberIds) byThreadId.set(memberId, cluster);
    }
    return byThreadId;
  }, [attentionClusters]);
  const commitAttentionThreadDrop = useCallback(
    (sourceThreadId: string, targetThreadId: string, after = false) => {
      if (sourceThreadId === targetThreadId) return;
      const targetCluster = attentionClusterByThreadId.get(targetThreadId);
      if (targetCluster?.groupId) {
        const sameGroup = targetCluster.memberIds.includes(sourceThreadId);
        if (isV2 && attentionPlainView && sameGroup) return;
        const mode = attentionMemberSort[targetCluster.anchor];
        if (isV2 && sameGroup && mode !== 'manual') {
          setArrangeHint({
            threadId: sourceThreadId,
            text: mode === 'running-first' ? rowCopy.arrangeRunningHint : rowCopy.arrangeRecentHint,
            summary: mode === 'running-first' ? rowCopy.arrangeRunningSummary : rowCopy.arrangeRecentSummary,
            feedback: mode === 'running-first' ? rowCopy.arrangeRunningFeedback : rowCopy.arrangeRecentFeedback,
          });
          return;
        }
        const members = targetCluster.memberIds.filter((id) => id !== sourceThreadId);
        const beforeThreadId = after ? members[members.indexOf(targetThreadId) + 1] : targetThreadId;
        void mutateAttentionGroup({
          action: 'move',
          groupId: targetCluster.groupId,
          threadId: sourceThreadId,
          ...(!isV2 || sameGroup ? { beforeThreadId } : {}),
        }).then((result) => {
          if (result.ok) arrangeSession.apply(sourceThreadId, result.preferences.groups);
        });
        return;
      }
      const threadIds = targetCluster
        ? [...new Set([...targetCluster.memberIds, sourceThreadId])]
        : [targetThreadId, sourceThreadId];
      void mutateAttentionGroup({ action: 'create', threadIds }).then((result) => {
        if (result.ok) arrangeSession.apply(sourceThreadId, result.preferences.groups);
      });
    },
    [
      attentionClusterByThreadId,
      mutateAttentionGroup,
      attentionMemberSort,
      attentionPlainView,
      isV2,
      rowCopy,
      arrangeSession.apply,
    ],
  );
  const commitAttentionClusterDrop = useCallback(
    (sourceThreadId: string, targetCluster: (typeof attentionClusters)[number]) => {
      if (targetCluster.memberIds.includes(sourceThreadId)) {
        const mode = attentionMemberSort[targetCluster.anchor];
        if (isV2 && mode !== 'manual') {
          setArrangeHint({
            threadId: sourceThreadId,
            text: mode === 'running-first' ? rowCopy.arrangeRunningHint : rowCopy.arrangeRecentHint,
            summary: mode === 'running-first' ? rowCopy.arrangeRunningSummary : rowCopy.arrangeRecentSummary,
            feedback: mode === 'running-first' ? rowCopy.arrangeRunningFeedback : rowCopy.arrangeRecentFeedback,
          });
        }
        return;
      }
      if (targetCluster.groupId) {
        void mutateAttentionGroup({
          action: 'move',
          groupId: targetCluster.groupId,
          threadId: sourceThreadId,
        }).then((result) => {
          if (result.ok) arrangeSession.apply(sourceThreadId, result.preferences.groups);
        });
        return;
      }
      void mutateAttentionGroup({
        action: 'create',
        threadIds: [...new Set([...targetCluster.memberIds, sourceThreadId])],
      }).then((result) => {
        if (result.ok) arrangeSession.apply(sourceThreadId, result.preferences.groups);
      });
    },
    [mutateAttentionGroup, arrangeSession.apply, attentionMemberSort, isV2, rowCopy],
  );
  const removeAttentionThreadFromGroup = useCallback(
    (threadId: string) => {
      const sourceCluster = attentionClusterByThreadId.get(threadId);
      if (!sourceCluster?.groupId) return;
      void mutateAttentionGroup({ action: 'remove', groupId: sourceCluster.groupId, threadId }).then((result) => {
        if (result.ok) arrangeSession.apply(threadId, result.preferences.groups);
      });
    },
    [attentionClusterByThreadId, mutateAttentionGroup, arrangeSession.apply],
  );
  const filteredThreads = useMemo(
    () => searchableThreads.filter((thread) => matchesThreadSearch(thread, normalizedQuery)),
    [searchableThreads, normalizedQuery],
  );

  const { labels } = useLabelStore();

  const labelFilteredThreads = useMemo(() => {
    if (!labelFilter) return filteredThreads;
    if (labelFilter === '__uncategorized__') {
      return filteredThreads.filter((t) => !t.labels || t.labels.length === 0);
    }
    return filteredThreads.filter((t) => t.labels?.includes(labelFilter));
  }, [filteredThreads, labelFilter]);

  const labelAssignableThreads = useMemo(() => liveThreads.filter((t) => t.id !== 'default'), [liveThreads]);

  const uncategorizedCount = useMemo(
    () =>
      hasMoreSidebarThreads && sidebarMeta
        ? sidebarMeta.uncategorizedCount
        : labelAssignableThreads.filter((t) => !t.labels || t.labels.length === 0).length,
    [hasMoreSidebarThreads, sidebarMeta, labelAssignableThreads],
  );

  const [showOrganizer, setShowOrganizer] = useState(false);

  // Full-list sidebar modes (Project grouping, label filters, batch organizer, search-group organizer)
  // expand the first-screen slice on demand.
  useEffect(() => {
    if (!hasMoreSidebarThreads) return;
    if (activeTab === 'project' || labelFilter !== null || showOrganizer || searchGroupRequest !== null) {
      void ensureAllSidebarThreadsLoaded();
    }
  }, [hasMoreSidebarThreads, activeTab, labelFilter, showOrganizer, searchGroupRequest]);

  const savedGroupMemberIds = useMemo(
    () => attentionSavedGroups.flatMap((group) => group.threadIds),
    [attentionSavedGroups],
  );
  useEffect(() => setSidebarGroupThreadIds(savedGroupMemberIds), [savedGroupMemberIds]);

  // Hydrate members that are missing from the current snapshot.
  useEffect(() => {
    if (!hasMoreSidebarThreads || savedGroupMemberIds.length === 0) return;
    const loadedIds = new Set(rows.map((row) => row.id));
    const missingMemberIds = savedGroupMemberIds.filter((id) => id && !loadedIds.has(id));
    if (missingMemberIds.length > 0) {
      void ensureSidebarThreadIdsLoaded(missingMemberIds);
    }
  }, [hasMoreSidebarThreads, savedGroupMemberIds, rows]);
  const [suggestLoading, setSuggestLoading] = useState(false);
  const [suggestions, setSuggestions] = useState<Map<string, string[]> | undefined>();
  const pendingNewLabelsRef = useRef<{ name: string; color: string }[]>([]);
  const pendingNameAssignmentsRef = useRef<Map<string, string[]>>(new Map());

  const uncategorizedThreads = useMemo(
    () => labelAssignableThreads.filter((t) => !t.labels || t.labels.length === 0),
    [labelAssignableThreads],
  );

  const ORGANIZER_TITLE = 'Thread 整理助手';

  const buildTriggerContent = useCallback(() => {
    const uncatList = uncategorizedThreads
      .slice(0, 50)
      .map((t) => `- id: "${t.id}" title: "${t.title || t.id}"`)
      .join('\n');

    if (labels.length > 0) {
      const labelInfo = labels.map((l) => `${l.name} (${l.id})`).join(', ');
      return [
        '帮我整理未分类的 thread。',
        '',
        `当前有 ${uncategorizedThreads.length} 个未分类 thread，可用标签：${labelInfo}`,
        '',
        '## 未分类 Thread',
        uncatList,
        '',
        '请在回复末尾附上机器可读建议（用 HTML 注释包裹，modal 会自动解析）：',
        '<!-- SUGGESTIONS_JSON:{"threadId1":["labelId1"],"threadId2":["labelId2","labelId3"]} -->',
        'key = thread id，value = 建议的 label id 数组。只用上面列出的 id。',
      ].join('\n');
    }

    return [
      '帮我整理未分类的 thread。当前没有任何标签，请先建议一套标签体系再分类。',
      '',
      `当前有 ${uncategorizedThreads.length} 个未分类 thread（无标签）`,
      '',
      '## 未分类 Thread',
      uncatList,
      '',
      '请在回复末尾附上机器可读建议（用 HTML 注释包裹，modal 会自动解析）：',
      '<!-- SUGGESTIONS_JSON:{"newLabels":[{"name":"标签名","color":"#hex"}],"assignments":{"threadId1":["标签名"]}} -->',
      'newLabels = 建议创建的标签（名称+十六进制颜色），assignments = 每个 thread 建议的标签名数组。',
    ].join('\n');
  }, [labels, uncategorizedThreads]);

  const findOrCreateOrganizerThread = useCallback(async () => {
    const existing = useSidebarProjectionStore.getState().rows.find((thread) => thread.title === ORGANIZER_TITLE);
    if (existing) return existing;

    const res = await apiFetch('/api/threads', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: ORGANIZER_TITLE }),
    });
    if (!res.ok) throw new Error(`${res.status}`);
    const created = await res.json();
    await loadThreads();
    return created as { id: string };
  }, [loadThreads]);

  const parseSuggestionsJson = useCallback(
    async (jsonStr: string) => {
      const parsed = JSON.parse(jsonStr) as Record<string, unknown>;
      const validThreadIds = new Set(uncategorizedThreads.map((t) => t.id));
      if ('newLabels' in parsed) {
        const { extractPendingLabelSuggestions } = await import('@/utils/batch-apply-labels');
        const result = extractPendingLabelSuggestions(parsed, validThreadIds);
        if (!result) return new Map<string, string[]>();
        pendingNewLabelsRef.current = result.pendingLabels;
        pendingNameAssignmentsRef.current = result.nameAssignments;
        const map = new Map<string, string[]>();
        for (const [tid, names] of result.nameAssignments) {
          map.set(
            tid,
            names.map((n) => `pending:${n}`),
          );
        }
        return map;
      }
      pendingNewLabelsRef.current = [];
      pendingNameAssignmentsRef.current = new Map();
      const { filterSuggestions } = await import('@/utils/batch-apply-labels');
      const validLabelIds = new Set(labels.map((l) => l.id));
      return filterSuggestions(parsed, validThreadIds, validLabelIds);
    },
    [uncategorizedThreads, labels],
  );

  const handleOrganizeWithCat = useCallback(async () => {
    setShowOrganizer(true);
    setSuggestLoading(true);
    setSuggestions(undefined);
    try {
      const target = await findOrCreateOrganizerThread();
      const threadId = target.id;
      const sentAt = Date.now();

      const triggerRes = await apiFetch('/api/messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: buildTriggerContent(), threadId }),
      });
      if (!triggerRes.ok) {
        notifySidebarFeedback('error', 'organizerSendFailed', 5000);
        return;
      }

      for (let i = 0; i < 30; i++) {
        await new Promise((r) => setTimeout(r, 2000));
        const msgRes = await apiFetch(`/api/messages?threadId=${encodeURIComponent(threadId)}&limit=5`);
        if (!msgRes.ok) continue;
        const data = await msgRes.json();
        const catMsgs = (data.messages ?? []).filter(
          (m: { catId?: string; timestamp: number; isDraft?: boolean }) =>
            m.catId && m.timestamp > sentAt && !m.isDraft,
        );
        if (catMsgs.length === 0) continue;
        const withJson = catMsgs.find((m: { content: string }) => /<!-- SUGGESTIONS_JSON:/.test(m.content as string));
        if (!withJson) continue;
        const match = (withJson.content as string).match(/<!-- SUGGESTIONS_JSON:([\s\S]*?) -->/);
        if (match?.[1]) {
          try {
            setSuggestions(await parseSuggestionsJson(match[1]));
          } catch {
            /* JSON malformed — modal stays usable without pre-fill */
          }
          break;
        }
      }
    } catch {
      notifySidebarFeedback('error', 'organizerAnalysisFailed', 5000);
    } finally {
      setSuggestLoading(false);
    }
  }, [findOrCreateOrganizerThread, buildTriggerContent, parseSuggestionsJson]);

  const handleSuggestAll = useCallback(async () => {
    setSuggestLoading(true);
    setSuggestions(undefined);
    try {
      const target = await findOrCreateOrganizerThread();
      const threadId = target.id;
      const sentAt = Date.now();

      const triggerRes = await apiFetch('/api/messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: buildTriggerContent(), threadId }),
      });
      if (!triggerRes.ok) return;

      for (let i = 0; i < 30; i++) {
        await new Promise((r) => setTimeout(r, 2000));
        const msgRes = await apiFetch(`/api/messages?threadId=${encodeURIComponent(threadId)}&limit=5`);
        if (!msgRes.ok) continue;
        const data = await msgRes.json();
        const catMsgs = (data.messages ?? []).filter(
          (m: { catId?: string; timestamp: number; isDraft?: boolean }) =>
            m.catId && m.timestamp > sentAt && !m.isDraft,
        );
        if (catMsgs.length === 0) continue;
        const withJson = catMsgs.find((m: { content: string }) => /<!-- SUGGESTIONS_JSON:/.test(m.content as string));
        if (!withJson) continue;
        const match = (withJson.content as string).match(/<!-- SUGGESTIONS_JSON:([\s\S]*?) -->/);
        if (match?.[1]) {
          try {
            setSuggestions(await parseSuggestionsJson(match[1]));
          } catch {
            /* JSON malformed — modal stays usable without pre-fill */
          }
          break;
        }
      }
    } catch {
      /* network error — loading will stop, modal stays usable */
    } finally {
      setSuggestLoading(false);
    }
  }, [findOrCreateOrganizerThread, buildTriggerContent, parseSuggestionsJson]);

  const handleBatchApplyLabels = useCallback(async (assignments: Map<string, string[]>) => {
    const { batchApplyLabels, createAndResolveLabels } = await import('@/utils/batch-apply-labels');
    const updateLabels = async (threadId: string, labels: string[]) => {
      const ok = await executeSidebarFieldCommand({
        threadId,
        field: 'labels',
        value: labels,
        request: (signal) =>
          apiFetch(`/api/threads/${threadId}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ labels }),
            signal,
          }),
      });
      if (!ok) throw new Error(`failed to update labels for ${threadId}`);
    };

    let resolvedAssignments = assignments;
    if (pendingNewLabelsRef.current.length > 0) {
      const { useLabelStore } = await import('@/stores/label-store');
      const usedNames = new Set<string>();
      const nameAssignments = new Map<string, string[]>();
      for (const [tid, labelIds] of assignments) {
        const names = labelIds.filter((id) => id.startsWith('pending:')).map((id) => id.slice(8));
        if (names.length > 0) {
          nameAssignments.set(tid, names);
          for (const n of names) usedNames.add(n);
        }
      }
      const usedPending = pendingNewLabelsRef.current.filter((spec) => usedNames.has(spec.name));
      const resolved = await createAndResolveLabels(usedPending, nameAssignments, (name, color) =>
        useLabelStore.getState().createLabel(name, color),
      );
      resolvedAssignments = new Map<string, string[]>();
      for (const [tid, labelIds] of assignments) {
        const realIds = labelIds.filter((id) => !id.startsWith('pending:'));
        const newIds = resolved.get(tid) ?? [];
        const merged = [...realIds, ...newIds];
        if (merged.length > 0) resolvedAssignments.set(tid, merged);
      }
      setSuggestions(resolvedAssignments);
      pendingNewLabelsRef.current = [];
      pendingNameAssignmentsRef.current = new Map();
    }

    const { failedThreadIds } = await batchApplyLabels(resolvedAssignments, updateLabels);
    if (failedThreadIds.length === 0) {
      setSuggestions(undefined);
      setShowOrganizer(false);
    }
    return { failedThreadIds };
  }, []);

  const unreadIds = useMemo(() => {
    const ids = new Set<string>();
    for (const thread of threads) {
      if (thread.unreadCount > 0) ids.add(thread.id);
    }
    return ids;
  }, [threads]);

  // F072: Mark all threads as read
  const [isMarkingAllRead, setIsMarkingAllRead] = useState(false);
  const handleMarkAllRead = useCallback(async () => {
    setIsMarkingAllRead(true);
    const commandIds = threads
      .filter((thread) => thread.unreadCount > 0 || thread.hasUserMention)
      .map((thread) =>
        useSidebarProjectionStore.getState().beginSidebarCommand(thread.id, 'attention', {
          unreadCount: 0,
          hasUserMention: false,
        }),
      );
    try {
      const res = await apiFetch('/api/threads/read/mark-all', { method: 'POST' });
      if (res.ok) {
        const receipt: unknown = await res.json().catch(() => null);
        useChatStore.getState().clearAllUnread();
        notifyHandledMentionRead(receipt);
        await invalidateSidebarProjection();
      } else {
        for (const commandId of commandIds) useSidebarProjectionStore.getState().failSidebarCommand(commandId);
      }
    } catch (err) {
      for (const commandId of commandIds) useSidebarProjectionStore.getState().failSidebarCommand(commandId);
      console.debug('[F072] mark-all-read failed:', err);
    } finally {
      setIsMarkingAllRead(false);
    }
  }, [threads]);

  // V9 sidebar tabs: keep grouping derived from filtered thread data, using authoritative full
  // counts from sidebarMeta while unfiltered and deferred pages remain unloaded.
  const { pinnedProjects, toggleProjectPin } = useProjectPins();
  const tabs = useMemo(() => {
    const derived = buildSidebarTabs(labelFilteredThreads, pinnedProjects, unreadIds);
    if (normalizedQuery || labelFilter || !hasMoreSidebarThreads || !sidebarMeta) return derived;
    return derived.map((tab) => ({ ...tab, count: sidebarMeta.tabCounts[tab.id] ?? tab.count }));
  }, [
    labelFilteredThreads,
    pinnedProjects,
    unreadIds,
    normalizedQuery,
    labelFilter,
    hasMoreSidebarThreads,
    sidebarMeta,
  ]);
  const activeTabContent = useMemo(
    () => buildSidebarTabContent(activeTab, labelFilteredThreads, pinnedProjects, unreadIds),
    [activeTab, labelFilteredThreads, pinnedProjects, unreadIds],
  );
  const flatAttentionItems = useMemo(() => {
    if (activeTabContent.kind !== 'flat' || (activeTab !== 'pinned' && activeTab !== 'recent')) return null;
    const arranged = arrangeAttentionRows(activeTabContent.threads, liveThreads, attentionClusters, activeTab);
    return isV2 || arranged.some((item) => item.kind === 'cluster') ? arranged : null;
  }, [activeTab, activeTabContent, attentionClusters, liveThreads, isV2]);
  const recentThreadIds = useMemo(
    () =>
      new Set(
        buildSidebarTabContent('recent', labelFilteredThreads, pinnedProjects, unreadIds).threads.map(
          (thread) => thread.id,
        ),
      ),
    [labelFilteredThreads, pinnedProjects, unreadIds],
  );
  const currentThread = useMemo(
    () => labelFilteredThreads.find((thread) => thread.id === currentThreadId),
    [labelFilteredThreads, currentThreadId],
  );
  const projectThreadGroups = useMemo(
    () => buildSidebarTabContent('project', labelFilteredThreads, pinnedProjects, unreadIds).projectGroups ?? [],
    [labelFilteredThreads, pinnedProjects, unreadIds],
  );
  const unfilteredProjectThreadGroups = useMemo(
    () => buildSidebarTabContent('project', liveThreads, pinnedProjects, unreadIds).projectGroups ?? [],
    [liveThreads, pinnedProjects, unreadIds],
  );
  const unfilteredRecentThreadIds = useMemo(
    () =>
      new Set(
        buildSidebarTabContent('recent', liveThreads, pinnedProjects, unreadIds).threads.map((thread) => thread.id),
      ),
    [liveThreads, pinnedProjects, unreadIds],
  );
  const threadGroups = activeTab === 'project' ? projectThreadGroups : [];

  const { isCollapsed, toggleGroup, expandAll, collapseAll } = useCollapseState({
    threadGroups: projectThreadGroups,
    searchQuery: normalizedQuery,
    currentThreadId,
  });
  const attentionLists = useMemo(() => {
    const lists: Record<string, AttentionRenderItem[]> = {};
    if (flatAttentionItems) lists.flat = flatAttentionItems;
    if (activeTab === 'project') {
      const sections = projectThreadGroups
        .filter((group) => !isCollapsed(groupKeyForSection(group)))
        .flatMap((group) => group.archivedGroups ?? [group])
        .filter((section) => !isCollapsed(groupKeyForSection(section)));
      for (const section of sections) {
        lists[groupKeyForSection(section)] = arrangeAttentionRows(
          section.threads,
          section.threads,
          attentionClusters,
          'project',
        );
      }
    }
    return lists;
  }, [activeTab, attentionClusters, flatAttentionItems, isCollapsed, projectThreadGroups]);
  const readingScope = JSON.stringify([activeTab, normalizedQuery, labelFilter]);
  const arrangeScopeRef = useRef(readingScope);
  useEffect(() => {
    if (isV2 && arrangeScopeRef.current !== readingScope) finishAttentionArrange();
    arrangeScopeRef.current = readingScope;
  }, [readingScope, finishAttentionArrange, isV2]);
  const readingSession = useSidebarReadingSession(scrollContainerRef, isV2, readingScope);
  const orderedAttentionRows = useAttentionListOrder(
    attentionLists,
    isAttentionClusterOpen,
    attentionMemberSort,
    `${readingScope}:${attentionArrangeMode}`,
    normalizedQuery,
    isV2 ? false : attentionArrangeMode,
    readingSession.held,
  );
  const peekByAnchor = useMemo(() => {
    const peeks = new Map<string, ReturnType<typeof collapsedGroupPeek>>();
    for (const row of Object.values(orderedAttentionRows).flat()) {
      if (row.kind === 'cluster-header')
        peeks.set(row.cluster.anchor, collapsedGroupPeek(row.members, groupDecisions.threadIds));
    }
    return peeks;
  }, [orderedAttentionRows, groupDecisions.threadIds]);
  const {
    lists: normalAttentionListRows,
    reveal: revealAttentionPreview,
    projectRows: previewAttentionRows,
  } = useAttentionPreview(orderedAttentionRows, currentConversationId, isV2 && !normalizedQuery);
  const attentionListRows = arrangeSession.project(normalAttentionListRows);
  const previewFocusRef = useRef<string | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Published preview rows determine when the new title exists in the DOM.
  useEffect(() => {
    if (!previewFocusRef.current) return;
    const next = [...(scrollContainerRef.current?.querySelectorAll<HTMLElement>('[data-thread-id]') ?? [])].find(
      (element) => element.dataset.threadId === previewFocusRef.current,
    );
    const title = next?.querySelector<HTMLElement>('[role="link"]');
    if (title) {
      previewFocusRef.current = null;
      title.focus({ preventScroll: true });
    }
  }, [attentionListRows]);
  const flatAttentionRows = attentionListRows.flat ?? null;
  const plainV2Rows = useMemo<AttentionListRow[]>(
    () =>
      activeTabContent.threads.map((thread) => ({
        kind: 'thread',
        key: `thread:${thread.id}`,
        thread,
      })),
    [activeTabContent.threads],
  );
  const rowSignals = useSidebarRowSignals(liveThreads, isV2, groupDecisions);
  const threadRowHeight = useCallback(
    (row: SidebarSnapshotRow) => (!isV2 ? 80 : hasThreadRowSignals(rowSignals(row)) ? 76 : 52),
    [isV2, rowSignals],
  );
  const beginAttentionArrange = useCallback(() => {
    if (!isV2) {
      setClassicArrangeMode(true);
      return;
    }
    if (arrangeSession.active) return;
    const full = { ...orderedAttentionRows };
    const visible = { ...normalAttentionListRows };
    if (activeTabContent.kind === 'flat' && !full.flat) {
      // Plain tabs keep their existing title order and do not acquire Group presentation.
      full.flat = plainV2Rows;
      visible.flat = plainV2Rows;
    }
    if (activeTab === 'project') {
      // Capture hidden sections only at entry; everyday preview/reading consumers stay unchanged.
      for (const section of projectThreadGroups.flatMap((group) => group.archivedGroups ?? [group])) {
        const key = groupKeyForSection(section);
        if (full[key]) continue;
        const items = arrangeAttentionRows(section.threads, section.threads, attentionClusters, 'project');
        full[key] = flattenAttentionRows(
          orderAttentionList(items, isAttentionClusterOpen, attentionMemberSort, undefined, true).items,
          isAttentionClusterOpen,
          normalizedQuery,
        );
        visible[key] = normalizedQuery ? full[key] : previewAttentionRows(full[key]);
      }
    }
    const mounted = new Map(
      [
        ...(scrollContainerRef.current?.querySelectorAll<HTMLElement>(
          '[data-attention-draggable-thread] [data-thread-id]',
        ) ?? []),
      ].map((element) => [element.dataset.threadId, element]),
    );
    const signals = Object.fromEntries(
      liveThreads.map((row) => {
        const facts = rowSignals(row);
        const line = mounted.get(row.id)?.querySelector<HTMLElement>('[data-testid="thread-row-signals"]');
        const slot: ArrangeSignalSlot = {
          height: line?.getBoundingClientRect().height || (hasThreadRowSignals(facts) ? 20 : 0),
          rowHeight: mounted.get(row.id)?.getBoundingClientRect().height || undefined,
          timeWidth:
            mounted.get(row.id)?.querySelector('[data-testid="thread-row-time"]')?.getBoundingClientRect().width ||
            undefined,
          containerHeight:
            mounted.get(row.id)?.closest('[data-sidebar-row-key]')?.getBoundingClientRect().height || undefined,
          split: line?.dataset.signalSplit === 'true',
          presence: facts.presence.status !== 'idle',
          unread: facts.unreadCount > 0,
          mention: facts.hasUserMention,
          draft: facts.hasDraft,
          decision: Boolean(facts.hasPendingDecision),
          emphasized: facts.unreadCount > 0 || facts.hasUserMention || facts.presence.status === 'error',
        };
        return [row.id, slot];
      }),
    );
    const headerHeights: Record<string, Record<string, number>> = {};
    for (const element of scrollContainerRef.current?.querySelectorAll<HTMLElement>(
      '[data-sidebar-list][data-sidebar-row-key]',
    ) ?? []) {
      const list = element.dataset.sidebarList ?? 'flat';
      const header = element.querySelector<HTMLElement>('[data-attention-cluster][data-expanded="false"]');
      if (header)
        (headerHeights[list] ??= {})[`cluster:${header.dataset.attentionCluster}`] =
          element.getBoundingClientRect().height;
    }
    arrangeSession.begin(full, visible, signals, groupDecisions.threadIds, headerHeights);
  }, [
    isV2,
    orderedAttentionRows,
    normalAttentionListRows,
    activeTabContent.kind,
    plainV2Rows,
    activeTab,
    projectThreadGroups,
    attentionClusters,
    isAttentionClusterOpen,
    attentionMemberSort,
    normalizedQuery,
    previewAttentionRows,
    arrangeSession.begin,
    arrangeSession.active,
    liveThreads,
    rowSignals,
    groupDecisions.threadIds,
  ]);
  const attentionRowHeight = useCallback(
    (row: AttentionListRow) => {
      if (!isV2) return 80;
      const heldHeight = readingSession.heights[sidebarReadingRowKey(row)];
      if (!arrangeSession.active && heldHeight !== undefined) return heldHeight;
      // Include the Group's 4px outer spacing and 1px top/bottom border in initial virtual slots.
      if (row.kind === 'cluster-header') {
        if (row.arrangeHeader) {
          const header = row.arrangeHeader;
          const extra =
            attentionCollapsedPeek[row.cluster.anchor] !== false && (header.peekIds.length > 0 || header.more)
              ? 4 + header.peekIds.length * 28 + Number(header.more) * 28
              : 0;
          return row.expanded ? 37 : Math.max(header.height ?? 0, 42 + Number(header.presence) * 24 + extra);
        }
        const peek = peekByAnchor.get(row.cluster.anchor);
        const extra =
          attentionCollapsedPeek[row.cluster.anchor] !== false && peek && peek.total > 0
            ? 4 + peek.entries.length * 28 + (peek.total > peek.entries.length ? 28 : 0)
            : 0;
        const hasPresence = row.members.some((member) => member.presence.status !== 'idle');
        return row.expanded ? 37 : (hasPresence ? 66 : 42) + extra;
      }
      if (row.kind === 'cluster-remainder') return 37;
      const thread = row.kind === 'thread' ? row.thread : row.member;
      const slot = arrangeSession.signalSlots[thread.id];
      if (slot?.containerHeight) return slot.containerHeight;
      return (
        (slot ? (slot.rowHeight ?? 52 + (slot.height ? slot.height + 4 : 0)) : threadRowHeight(thread)) +
        (row.kind === 'cluster-member' && row.isLast ? 5 : 0)
      );
    },
    [
      isV2,
      threadRowHeight,
      peekByAnchor,
      attentionCollapsedPeek,
      readingSession.heights,
      arrangeSession.signalSlots,
      arrangeSession.active,
    ],
  );

  const filterKey =
    normalizedQuery.length === 0 && labelFilter === null ? '' : JSON.stringify([normalizedQuery, labelFilter]);

  useEffect(() => {
    const firstNonEmptyTab = tabs.find((tab) => tab.count > 0);
    dispatchTabEvent({
      type: 'filter-reconciled',
      filterKey,
      activeTabHasThreads: activeTabContent.threads.length > 0,
      firstNonEmptyTab: firstNonEmptyTab ? firstNonEmptyTab.id : null,
    });
  }, [activeTabContent.threads.length, filterKey, tabs]);

  useEffect(() => {
    if (tabState.initialThreadResolved) return;
    if (currentThreadId !== routeThreadId) return;
    if (routeThreadId === 'default') {
      dispatchTabEvent({
        type: 'initial-thread-reconciled',
        visibleInActiveTab: true,
        destinationTab: null,
      });
      return;
    }
    if (!currentThread) return;
    dispatchTabEvent({
      type: 'initial-thread-reconciled',
      visibleInActiveTab: activeTabContent.threads.some((thread) => thread.id === currentThread.id),
      destinationTab: naturalTabForThread(currentThread, recentThreadIds),
    });
  }, [
    activeTabContent.threads,
    currentThread,
    currentThreadId,
    recentThreadIds,
    routeThreadId,
    tabState.initialThreadResolved,
  ]);

  const handleSelectTab = useCallback(
    (tab: SidebarTabId) => {
      writeBrowserSidebarTabPreference(tab);
      dispatchTabEvent({ type: 'user-selected-tab', tab, filterKey });
    },
    [filterKey],
  );

  // Tab overflow scroll: show arrow buttons when tabs overflow the row
  const updateTabScrollState = useCallback(() => {
    const el = tabScrollRef.current;
    if (!el) return;
    setCanScrollLeft(el.scrollLeft > 1);
    setCanScrollRight(el.scrollLeft < el.scrollWidth - el.clientWidth - 1);
  }, []);

  const scrollTabs = useCallback((dir: 'left' | 'right') => {
    tabScrollRef.current?.scrollBy({ left: dir === 'left' ? -120 : 120, behavior: 'smooth' });
  }, []);

  useEffect(() => {
    updateTabScrollState();
  }, [tabs, updateTabScrollState]);

  useEffect(() => {
    window.addEventListener('resize', updateTabScrollState);
    const el = tabScrollRef.current;
    let observer: ResizeObserver | undefined;
    if (el) {
      observer = new ResizeObserver(() => updateTabScrollState());
      observer.observe(el);
    }
    return () => {
      window.removeEventListener('resize', updateTabScrollState);
      observer?.disconnect();
    };
  }, [updateTabScrollState]);

  const existingProjects = useMemo(() => {
    const localPaths = getProjectPaths(liveThreads);
    if (!hasMoreSidebarThreads || !sidebarMeta?.projectPaths.length) return localPaths;
    const merged = [...sidebarMeta.projectPaths];
    const seen = new Set(merged);
    for (const path of localPaths) {
      if (!seen.has(path)) {
        seen.add(path);
        merged.push(path);
      }
    }
    return merged;
  }, [liveThreads, hasMoreSidebarThreads, sidebarMeta]);
  const hasLabelFilters = labels.length > 0 || uncategorizedCount > 0;
  const showTabRow = tabs.length > 0 || hasLabelFilters;
  const activeTabIsEmpty =
    activeTabContent.kind === 'project' ? threadGroups.length === 0 : activeTabContent.threads.length === 0;

  const selectedThreadInActiveTab = useMemo(
    () => activeTabContent.threads.find((thread) => thread.id === currentThreadId),
    [activeTabContent.threads, currentThreadId],
  );
  const revealMissingVirtualThread = useCallback(
    (threadId: string) => {
      if (activeTabContent.kind !== 'flat') return;
      const index = flatAttentionRows
        ? flatAttentionRows.findIndex((row) =>
            row.kind === 'thread'
              ? row.thread.id === threadId
              : row.kind === 'cluster-member' && row.member.id === threadId,
          )
        : activeTabContent.threads.findIndex((thread) => thread.id === threadId);
      if (index >= 0) virtualThreadListRef.current?.ensureIndexVisible(index);
    },
    [activeTabContent, flatAttentionRows],
  );

  // F095 Phase E: Scroll anchor — keeps visible content in place when threads reorder
  const renderedSidebarRows = useMemo(
    () =>
      flatAttentionRows ??
      (activeTabContent.kind === 'project' ? Object.values(attentionListRows).flat() : activeTabContent.threads),
    [flatAttentionRows, attentionListRows, activeTabContent],
  );
  const { onScroll: handleScrollAnchor } = useScrollAnchor(scrollContainerRef, renderedSidebarRows, {
    selectedThread: selectedThreadInActiveTab
      ? {
          threadId: selectedThreadInActiveTab.id,
          isWorking: selectedThreadInActiveTab.presence?.status === 'working',
        }
      : null,
    onSelectedThreadMissing: revealMissingVirtualThread,
  });

  const canLoadMoreRecent = activeTab === 'recent' && !normalizedQuery && !labelFilter && hasMoreSidebarThreads;

  const handleSidebarScroll = useCallback(() => {
    handleScrollAnchor();
    if (!canLoadMoreRecent || loadingMore) return;
    const container = scrollContainerRef.current;
    if (!container) return;
    const distanceToBottom = container.scrollHeight - container.scrollTop - container.clientHeight;
    if (distanceToBottom < 240) {
      void loadMoreSidebarThreads();
    }
  }, [handleScrollAnchor, canLoadMoreRecent, loadingMore]);

  const sidebarWidthClass = className === undefined ? 'w-60' : className;

  const scrollToActiveThread = useCallback(() => {
    if (isV2) finishAttentionArrange();
    if (!currentThreadId || !scrollContainerRef.current) return;
    const activeThread = liveThreads.find((thread) => thread.id === currentThreadId);
    if (!activeThread) return;

    const needsFilterClear = searchQuery.trim() !== '' || labelFilter !== null;
    if (searchQuery.trim()) setSearchQuery('');
    if (labelFilter) setLabelFilter(null);

    const ownerKeys: string[] = [];
    for (const group of unfilteredProjectThreadGroups) {
      if (!group.threads.some((thread) => thread.id === currentThreadId)) continue;
      ownerKeys.push(groupKeyForSection(group));
      const archivedOwner = group.archivedGroups?.find((archivedGroup) =>
        archivedGroup.threads.some((thread) => thread.id === currentThreadId),
      );
      if (archivedOwner) ownerKeys.push(groupKeyForSection(archivedOwner));
      break;
    }
    const collapsedOwnerKeys = ownerKeys.filter(isCollapsed);
    const needsGroupExpand = collapsedOwnerKeys.length > 0;
    for (const ownerKey of collapsedOwnerKeys) toggleGroup(ownerKey);

    const targetCluster = isV2
      ? attentionClusters.find((cluster) => cluster.memberIds.includes(currentThreadId))
      : undefined;
    if (targetCluster) {
      if (!isAttentionClusterOpen(targetCluster)) toggleAttentionCluster(targetCluster);
      revealAttentionPreview(targetCluster.anchor);
    }

    const targetTab = naturalTabForThread(activeThread, unfilteredRecentThreadIds);
    const targetFlatThreads =
      targetTab === 'project'
        ? null
        : buildSidebarTabContent(targetTab, liveThreads, pinnedProjects, unreadIds).threads;
    const currentFullAttentionRows = isV2 ? orderedAttentionRows.flat : flatAttentionRows;
    const targetFullAttentionRows =
      activeTab === targetTab &&
      !needsFilterClear &&
      currentFullAttentionRows &&
      (!isV2 ||
        !targetCluster ||
        currentFullAttentionRows.some(
          (row) => row.kind === 'cluster-header' && row.cluster.anchor === targetCluster.anchor && row.expanded,
        ))
        ? currentFullAttentionRows
        : targetFlatThreads && (targetTab === 'pinned' || targetTab === 'recent')
          ? flattenAttentionRows(
              orderAttentionList(
                arrangeAttentionRows(targetFlatThreads, liveThreads, attentionClusters, targetTab),
                isAttentionClusterOpen,
                !isV2 && attentionArrangeMode ? {} : attentionMemberSort,
                undefined,
                isV2,
              ).items,
              isAttentionClusterOpen,
              '',
            )
          : null;
    const targetAttentionRows =
      isV2 && targetFullAttentionRows
        ? previewAttentionRows(targetFullAttentionRows, currentThreadId)
        : targetFullAttentionRows;
    const needsTabSwitch = activeTab !== targetTab;
    if (needsTabSwitch) handleSelectTab(targetTab);

    const scrollAndHighlight = (allowVirtualScroll = true) => {
      const element = Array.from(
        scrollContainerRef.current?.querySelectorAll<HTMLElement>('[data-thread-id]') ?? [],
      ).find((candidate) => candidate.dataset.threadId === currentThreadId);
      if (!element) {
        if (allowVirtualScroll && targetFlatThreads) {
          const attentionIndex = targetAttentionRows?.findIndex((row) => {
            if (row.kind === 'thread') return row.thread.id === currentThreadId;
            if (row.kind === 'cluster-member') return row.member.id === currentThreadId;
            if (isV2 && row.kind === 'cluster-header' && row.expanded) return false;
            return row.cluster.memberIds.includes(currentThreadId);
          });
          const index =
            attentionIndex !== undefined && attentionIndex >= 0
              ? attentionIndex
              : targetFlatThreads.findIndex((thread) => thread.id === currentThreadId);
          if (index >= 0 && virtualThreadListRef.current) {
            virtualThreadListRef.current.scrollToIndex(index);
            requestAnimationFrame(() => scrollAndHighlight(false));
          }
        }
        return;
      }
      element.scrollIntoView({ block: 'center', behavior: 'smooth' });
      element.classList.add('ring-2', 'ring-cafe-accent', 'ring-opacity-60');
      setTimeout(() => element.classList.remove('ring-2', 'ring-cafe-accent', 'ring-opacity-60'), 1200);
    };

    if (needsFilterClear || needsGroupExpand || needsTabSwitch || targetCluster) {
      requestAnimationFrame(() => requestAnimationFrame(() => scrollAndHighlight()));
    } else {
      scrollAndHighlight();
    }
  }, [
    isV2,
    previewAttentionRows,
    revealAttentionPreview,
    toggleAttentionCluster,
    activeTab,
    finishAttentionArrange,
    attentionArrangeMode,
    attentionMemberSort,
    flatAttentionRows,
    orderedAttentionRows,
    attentionClusters,
    currentThreadId,
    handleSelectTab,
    isCollapsed,
    isAttentionClusterOpen,
    labelFilter,
    liveThreads,
    pinnedProjects,
    searchQuery,
    toggleGroup,
    unfilteredProjectThreadGroups,
    unfilteredRecentThreadIds,
    unreadIds,
  ]);

  const revealSearchGroup = (
    groupId: string,
    memberIds = attentionSavedGroups.find((group) => group.id === groupId)?.threadIds ?? [],
  ) => {
    void openAttentionGroup(groupId);
    setSearchQuery('');
    setLabelFilter(null);
    if (
      activeTab !== 'project' &&
      activeTab !== 'recent' &&
      !(activeTab === 'pinned' && liveThreads.some((thread) => memberIds.includes(thread.id) && thread.pinned))
    ) {
      handleSelectTab('recent');
    }
    for (const group of unfilteredProjectThreadGroups) {
      if (group.threads.some((thread) => memberIds.includes(thread.id)) && isCollapsed(groupKeyForSection(group)))
        toggleGroup(groupKeyForSection(group));
    }
    setLocateGroupId(groupId);
  };
  useEffect(() => {
    if (!locateGroupId || searchGroupRequest || normalizedQuery) return;
    const index = flatAttentionRows?.findIndex(
      (row) => row.kind === 'cluster-header' && row.cluster.groupId === locateGroupId,
    );
    if (index !== undefined && index >= 0) virtualThreadListRef.current?.scrollToIndex(index);
    const frame = requestAnimationFrame(() => {
      const element = scrollContainerRef.current?.querySelector<HTMLElement>(
        `[data-attention-cluster="group:${locateGroupId}"]`,
      );
      if (element) {
        element.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        setLocateGroupId(null);
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [locateGroupId, flatAttentionRows, searchGroupRequest, normalizedQuery, activeTab]);
  const searchGroupAction =
    searchGroupMatches.length > 0 ? (
      <SearchGroupAction
        count={searchGroupMatches.length}
        loadState={attentionLoadState}
        errorMessage={attentionLoadError}
        onOpen={() => openSearchGroup({ query: searchQuery.trim() })}
        onRetry={() => void reloadAttentionGroups()}
      />
    ) : null;

  const renderThreadItem = useCallback(
    (thread: SidebarSnapshotRow, indented = false) => {
      const groupable = isGroupableThread(thread);
      return (
        <AttentionGroupableThreadRow
          key={thread.id}
          threadId={thread.id}
          threadTitle={thread.title}
          groupable={groupable}
          arrangeMode={attentionArrangeMode}
          animateArrange={!isV2}
          draggedThreadId={draggedAttentionThreadId}
          onEnterArrange={beginAttentionArrange}
          allowInsertion={Boolean(
            isV2 &&
              !attentionPlainView &&
              attentionArrangeMode &&
              attentionMemberSort[attentionClusterByThreadId.get(thread.id)?.anchor ?? ''] === 'manual' &&
              attentionClusterByThreadId.get(thread.id)?.memberIds.includes(draggedAttentionThreadId ?? ''),
          )}
          dropHint={arrangeHint?.threadId === thread.id ? arrangeHint.text : undefined}
          onDragStartThread={(threadId) => {
            setArrangeHint(null);
            setDraggedAttentionThreadId(thread.id);
            draggedAttentionThreadIdRef.current = threadId;
          }}
          onDragEndThread={() => {
            draggedAttentionThreadIdRef.current = null;
            setDraggedAttentionThreadId(null);
          }}
          getDraggedThreadId={() => draggedAttentionThreadIdRef.current}
          onDropThread={commitAttentionThreadDrop}
        >
          <ThreadItem
            id={thread.id}
            title={thread.title}
            arrangeFeedback={arrangeHint?.threadId === thread.id ? arrangeHint.feedback : undefined}
            participants={thread.participants}
            lastActiveAt={thread.lastActiveAt}
            isActive={currentConversationId === thread.id}
            onSelect={handleSelect}
            onDelete={handleDeleteRequest}
            isDeleting={deletingIds.has(thread.id)}
            onRename={handleRename}
            onTogglePin={handleTogglePin}
            onToggleFavorite={handleToggleFavorite}
            onUpdatePreferredCats={handleUpdatePreferredCats}
            onUpdateLabels={handleUpdateLabels}
            onOrganize={groupable && attentionLoadState === 'ready' ? organizeThread : undefined}
            onReplay={handleReplay}
            isPinned={thread.pinned}
            isFavorited={thread.favorited}
            presence={thread.presence}
            unreadCount={thread.unreadCount}
            hasUserMention={thread.hasUserMention}
            hasPendingDecision={groupDecisions.status === 'ready' && groupDecisions.threadIds.has(thread.id)}
            arrangeSignalSlot={isV2 ? arrangeSession.signalSlots[thread.id] : undefined}
            projectPath={thread.projectPath}
            indented={indented}
            preferredCats={thread.preferredCats}
            threadLabels={thread.labels}
            isHubThread={thread.isHubThread}
            systemKind={thread.systemKind}
          />
        </AttentionGroupableThreadRow>
      );
    },
    [
      attentionArrangeMode,
      arrangeSession.signalSlots,
      arrangeHint,
      beginAttentionArrange,
      attentionClusterByThreadId,
      attentionMemberSort,
      attentionPlainView,
      isV2,
      attentionLoadState,
      organizeThread,
      commitAttentionThreadDrop,
      currentConversationId,
      deletingIds,
      draggedAttentionThreadId,
      groupDecisions,
      handleDeleteRequest,
      handleRename,
      handleReplay,
      handleSelect,
      handleToggleFavorite,
      handleTogglePin,
    ],
  );

  const renderAttentionRowContent = useCallback(
    (row: AttentionListRow) => {
      if (row.kind === 'thread') {
        return (
          <div key={row.key} className={isV2 ? undefined : 'h-20'}>
            {renderThreadItem(row.thread)}
          </div>
        );
      }
      if (row.kind === 'cluster-remainder') {
        const remainder = (
          <button
            key={row.key}
            type="button"
            className={
              isV2
                ? 'shell-focusable block h-8 w-full min-w-0 rounded-b-[9px] pl-[51px] pr-[11px] text-left text-xs'
                : 'shell-focusable ml-12 h-8 rounded px-1 text-xs'
            }
            style={{ color: 'var(--shell-muted)' }}
            onClick={() => {
              previewFocusRef.current = row.nextThreadId;
              if (arrangeSession.active) arrangeSession.reveal(row.cluster.anchor);
              revealAttentionPreview(row.cluster.anchor);
            }}
          >
            {rowCopy.remaining(row.remainingCount)}
          </button>
        );
        return isV2 ? (
          <SidebarGroupSegmentV2 key={row.key} segment="end">
            {remainder}
          </SidebarGroupSegmentV2>
        ) : (
          remainder
        );
      }
      if (row.kind === 'cluster-member') {
        return (
          <AttentionClusterMember
            key={row.key}
            cluster={row.cluster}
            member={row.member}
            isFirst={row.isFirst}
            isLast={row.isLast}
            renderThread={renderThreadItem}
          />
        );
      }
      return (
        <div
          key={row.key}
          role="group"
          className={isV2 ? 'min-h-8' : 'h-20'}
          aria-label={
            isV2
              ? sidebarCopy.groupAccessibleName(attentionClusterTitle(row.cluster))
              : `对话组：${attentionClusterTitle(row.cluster)}`
          }
          data-attention-drop-group={row.cluster.anchor}
          onDragOver={(event) => {
            if (!draggedAttentionThreadId || row.cluster.memberIds.includes(draggedAttentionThreadId)) return;
            event.preventDefault();
            if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
          }}
          onDrop={(event) => {
            event.preventDefault();
            const sourceThreadId =
              draggedAttentionThreadIdRef.current || event.dataTransfer?.getData('text/plain') || null;
            if (sourceThreadId) commitAttentionClusterDrop(sourceThreadId, row.cluster);
            draggedAttentionThreadIdRef.current = null;
            setDraggedAttentionThreadId(null);
          }}
        >
          <AttentionClusterHeader
            cluster={row.cluster}
            members={row.members}
            expanded={row.expanded}
            displayTitle={attentionClusterTitle(row.cluster)}
            onToggle={() => {
              if (arrangeSession.active) arrangeSession.toggle(row.cluster.anchor);
              toggleAttentionCluster(row.cluster);
            }}
            onRename={(alias) => renameAttentionCluster(row.cluster, alias)}
            onAdd={() => openSearchGroup({ query: '', groupId: row.cluster.groupId })}
            memberSort={!isV2 && attentionArrangeMode ? 'manual' : attentionMemberSort[row.cluster.anchor]}
            onMemberSort={(mode) => {
              void changeAttentionMemberSort(row.cluster, mode);
            }}
            onResetMemberSort={() => {
              void changeAttentionMemberSort(row.cluster, null);
            }}
            sortingDisabled={
              attentionArrangeMode || attentionLoadState !== 'ready' || attentionPendingSort.has(row.cluster.anchor)
            }
            peek={peekByAnchor.get(row.cluster.anchor)}
            arrangeHeader={row.arrangeHeader}
            decisionThreadIds={groupDecisions.threadIds}
            peekEnabled={attentionCollapsedPeek[row.cluster.anchor] !== false}
            decisionsConfirmed={groupDecisions.status === 'ready'}
            currentId={currentConversationId}
            onSelectPeek={(threadId) => {
              void keepAttentionGroupCollapsed(row.cluster);
              handleSelect(threadId);
            }}
            onTogglePeek={() => {
              void toggleAttentionCollapsedPeek(row.cluster);
            }}
          />
        </div>
      );
    },
    [
      isV2,
      rowCopy,
      sidebarCopy,
      revealAttentionPreview,
      arrangeSession.active,
      arrangeSession.reveal,
      arrangeSession.toggle,
      attentionArrangeMode,
      attentionMemberSort,
      attentionPendingSort,
      attentionLoadState,
      changeAttentionMemberSort,
      attentionClusterTitle,
      openSearchGroup,
      commitAttentionClusterDrop,
      draggedAttentionThreadId,
      renameAttentionCluster,
      renderThreadItem,
      toggleAttentionCluster,
      peekByAnchor,
      attentionCollapsedPeek,
      groupDecisions.status,
      currentConversationId,
      handleSelect,
      toggleAttentionCollapsedPeek,
      keepAttentionGroupCollapsed,
    ],
  );

  const renderAttentionRow = useCallback(
    (row: AttentionListRow, listKey = 'flat') => {
      const thread = row.kind === 'thread' ? row.thread : row.kind === 'cluster-member' ? row.member : undefined;
      const heldHeight =
        row.kind === 'cluster-header'
          ? !row.expanded
            ? row.arrangeHeader?.height
            : undefined
          : thread
            ? arrangeSession.signalSlots[thread.id]?.containerHeight
            : undefined;
      return isV2 ? (
        <div
          key={row.key}
          data-sidebar-row-key={sidebarReadingRowKey(row)}
          data-sidebar-list={listKey}
          style={{ minHeight: heldHeight ?? readingSession.heights[sidebarReadingRowKey(row)] }}
        >
          {renderAttentionRowContent(row)}
        </div>
      ) : (
        renderAttentionRowContent(row)
      );
    },
    [isV2, readingSession.heights, renderAttentionRowContent, arrangeSession.signalSlots],
  );

  const renderProjectSection = useCallback(
    (group: ThreadGroup<SidebarSnapshotRow>) => {
      const groupKey = groupKeyForSection(group);
      const projectPath = group.projectPath;

      return (
        <SectionGroup
          key={groupKey}
          label={projectSectionLabel(group, projectNames)}
          count={group.threads.length}
          isCollapsed={isCollapsed(groupKey)}
          onToggle={() => toggleGroup(groupKey)}
          projectPath={projectPath}
          governanceStatus={forProjectPath(projectPath, (path) => govHealth[path])}
          onToggleProjectPin={forProjectPath(projectPath, (path) => () => toggleProjectPin(path))}
          isProjectPinned={forProjectPath(projectPath, (path) => pinnedProjects.has(path))}
          onQuickCreate={forProjectPath(projectPath, (path) => () => handleQuickCreate(path))}
          onOpenInFinder={forOpenableProject(projectPath, (path) => () => handleOpenInFinder(path))}
          onRenameProject={forProjectPath(projectPath, (path) => (name: string) => handleRenameProject(path, name))}
          onArchiveThreads={forProjectPath(projectPath, (path) => () => handleArchiveThreads(path))}
        >
          {attentionListRows[groupKey]?.map((row) => renderAttentionRow(row, groupKey))}
        </SectionGroup>
      );
    },
    [
      govHealth,
      handleArchiveThreads,
      handleOpenInFinder,
      handleQuickCreate,
      handleRenameProject,
      attentionListRows,
      isCollapsed,
      pinnedProjects,
      projectNames,
      renderAttentionRow,
      toggleGroup,
      toggleProjectPin,
    ],
  );

  const renderProjectTabGroup = useCallback(
    (group: ThreadGroup<SidebarSnapshotRow>) => {
      const groupKey = groupKeyForSection(group);
      if (group.type !== 'archived-container') return renderProjectSection(group);

      return (
        <SectionGroup
          key={groupKey}
          label={group.label}
          icon="archive"
          count={group.threads.length}
          isCollapsed={isCollapsed(groupKey)}
          onToggle={() => toggleGroup(groupKey)}
        >
          {group.archivedGroups?.map((archivedGroup) => renderProjectSection(archivedGroup))}
        </SectionGroup>
      );
    },
    [isCollapsed, renderProjectSection, toggleGroup],
  );

  const arrangeToolbar = (
    <AttentionArrangeToolbar
      compact={isV2}
      hint={arrangeHint}
      draggedThreadId={draggedAttentionThreadId}
      canRemoveDragged={Boolean(
        draggedAttentionThreadId && attentionClusterByThreadId.get(draggedAttentionThreadId)?.groupId,
      )}
      onRemoveDragged={(threadId) => {
        removeAttentionThreadFromGroup(threadId);
        draggedAttentionThreadIdRef.current = null;
        setDraggedAttentionThreadId(null);
      }}
      onDone={() => {
        draggedAttentionThreadIdRef.current = null;
        setDraggedAttentionThreadId(null);
        finishAttentionArrange();
      }}
    />
  );
  return (
    <>
      <aside
        className={`${sidebarWidthClass} flex flex-col h-full ${isV2 ? '' : 'bg-[var(--console-panel-bg)]'}`}
        style={isV2 ? { background: 'var(--shell-frame)', borderRight: '1px solid var(--shell-hairline)' } : undefined}
        data-shell-sidebar={isV2 ? 'v2' : undefined}
        data-chat-background-surface={isV2 ? 'frame' : undefined}
      >
        {isV2 ? (
          <ThreadSidebarV2Header
            creationPhase={creationPhase}
            onNewThread={openNewConversationPage}
            onCollapse={onClose}
            searchQuery={searchQuery}
            onSearchQueryChange={setSearchQuery}
            bindWarning={bindWarning}
            uncategorizedCount={uncategorizedCount}
            onOrganizeWithCat={handleOrganizeWithCat}
            onOpenOrganizer={() => setShowOrganizer(true)}
            onOpenBootcamp={() => setShowBootcampList(true)}
            unreadCount={unreadIds.size}
            isMarkingAllRead={isMarkingAllRead}
            onMarkAllRead={handleMarkAllRead}
            activeDestination={activeDestination}
          />
        ) : (
          <>
            <div className="px-3 pt-3 pb-2 flex items-center justify-between">
              <span className="text-sm font-semibold text-cafe-black">对话</span>
              <div className="flex items-center gap-1.5">
                {uncategorizedCount > 0 && (
                  <button
                    type="button"
                    onClick={handleOrganizeWithCat}
                    className="p-1.5 rounded-lg text-cafe-muted hover:bg-[var(--console-hover-bg)] hover:text-conn-amber-text transition-colors"
                    title={`猫猫帮你分类 (${uncategorizedCount} 未分类)`}
                  >
                    <SparkleIcon />
                  </button>
                )}
                {uncategorizedCount > 0 && (
                  <button
                    type="button"
                    onClick={() => setShowOrganizer(true)}
                    className="p-1.5 rounded-lg text-cafe-muted hover:bg-[var(--console-hover-bg)] hover:text-cafe-secondary transition-colors"
                    title={`手动批量分类 (${uncategorizedCount} 未分类)`}
                  >
                    <GridIcon />
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setShowBootcampList(true)}
                  className="p-1.5 rounded-lg text-cafe-accent hover:bg-accent-50 transition-colors"
                  title="猫猫训练营"
                  data-testid="sidebar-bootcamp"
                  data-guide-id="sidebar.bootcamp"
                >
                  <BootcampIcon className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => setShowPicker(true)}
                  disabled={isCreating}
                  className="console-button-primary text-xs disabled:opacity-40"
                  data-guide-id="sidebar.new-thread"
                >
                  {creationPhase === 'reconciling' ? '请求超时，核对中…' : isCreating ? '...' : '+ 新对话'}
                </button>
              </div>
            </div>

            {bindWarning && (
              <div className="px-3 py-1.5 bg-conn-amber-bg border-b border-conn-amber-ring text-micro text-conn-amber-text">
                {bindWarning}
              </div>
            )}

            <div className="px-3 pb-2">
              <div className="flex items-center gap-1.5">
                <input
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="搜索对话、项目或 ID..."
                  className="flex-1 min-w-0 rounded-lg bg-[var(--console-card-soft-bg)] px-2.5 py-1.5 text-xs text-cafe-secondary placeholder:text-cafe-muted focus:outline-none focus:ring-1 focus:ring-[var(--console-input-stroke)]"
                />
                {unreadIds.size > 0 && (
                  <button
                    type="button"
                    onClick={handleMarkAllRead}
                    disabled={isMarkingAllRead}
                    className="shrink-0 rounded-md bg-transparent px-2 py-0.5 text-micro text-cafe-secondary hover:bg-[var(--console-hover-bg)] hover:text-cafe-black disabled:opacity-40 transition-colors whitespace-nowrap"
                    data-testid="mark-all-read-btn"
                  >
                    {isMarkingAllRead ? '...' : '全部已读'}
                  </button>
                )}
              </div>
            </div>
          </>
        )}

        <div
          ref={scrollContainerRef}
          data-testid="sidebar-thread-list"
          onScroll={handleSidebarScroll}
          className="flex-1 overflow-y-auto [scrollbar-width:thin] [scrollbar-color:color-mix(in_srgb,var(--cafe-text-muted)_72%,transparent)_transparent] [&::-webkit-scrollbar]:w-2.5 [&::-webkit-scrollbar-track]:bg-transparent [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:border-[3px] [&::-webkit-scrollbar-thumb]:border-solid [&::-webkit-scrollbar-thumb]:border-transparent [&::-webkit-scrollbar-thumb]:bg-clip-content [&::-webkit-scrollbar-thumb]:[background-color:color-mix(in_srgb,var(--cafe-text-muted)_72%,transparent)]"
        >
          {isLoadingThreads && threads.length === 0 && (
            <div className="text-center py-4 text-xs text-cafe-muted">{isV2 ? sidebarCopy.loading : '加载中...'}</div>
          )}

          {showTabRow &&
            isV2 &&
            (attentionArrangeMode ? (
              arrangeToolbar
            ) : (
              <SidebarViewBarV2
                tabs={tabs}
                activeTab={activeTab}
                onSelectTab={handleSelectTab}
                labels={labels}
                labelFilter={labelFilter}
                onLabelFilter={setLabelFilter}
                uncategorizedCount={uncategorizedCount}
              />
            ))}
          {showTabRow && !isV2 && (
            <div
              className="sticky top-0 z-10 flex items-stretch border-b border-cafe-subtle bg-[var(--console-panel-bg)] pt-2 px-2"
              data-testid="sidebar-tabs-row"
              data-scroll-occluder="true"
            >
              {canScrollLeft && (
                <button
                  type="button"
                  onClick={() => scrollTabs('left')}
                  className="flex flex-shrink-0 items-center justify-center w-5 rounded-t-md text-cafe-muted hover:bg-[var(--console-hover-bg)] hover:text-cafe-accent"
                  aria-label="向左滚动"
                  data-testid="sidebar-tab-scroll-left"
                >
                  <svg
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth={2}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    className="h-3.5 w-3.5"
                    aria-hidden="true"
                  >
                    <path d="M15 18l-6-6 6-6" />
                  </svg>
                </button>
              )}
              <div
                ref={tabScrollRef}
                onScroll={updateTabScrollState}
                className="min-w-0 flex-1 overflow-x-auto overflow-y-hidden [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
                data-testid="sidebar-tabs-scroll"
              >
                <div className="flex w-max mx-auto" role="tablist" aria-label="对话分类">
                  {tabs.map((tab) => (
                    <button
                      key={tab.id}
                      ref={(node) => {
                        tabRefs.current[tab.id] = node;
                      }}
                      type="button"
                      role="tab"
                      aria-selected={activeTab === tab.id}
                      onClick={() => handleSelectTab(tab.id)}
                      className={`flex flex-shrink-0 items-center gap-1 rounded-t-md border-b-2 px-1.5 py-1.5 text-micro font-medium transition-colors ${
                        activeTab === tab.id
                          ? 'border-cafe-accent text-cafe-accent'
                          : 'border-transparent text-cafe-muted hover:bg-[var(--console-hover-bg)] hover:text-cafe-secondary'
                      }`}
                      data-testid={`sidebar-tab-${tab.id}`}
                    >
                      <SidebarTabIcon id={tab.id} className="h-3.5 w-3.5 shrink-0" />
                      <span>{tab.label}</span>
                    </button>
                  ))}
                </div>
              </div>
              <LabelFilterBar
                labels={labels}
                selectedFilter={labelFilter}
                onSelect={setLabelFilter}
                uncategorizedCount={uncategorizedCount}
              />
              {canScrollRight && (
                <button
                  type="button"
                  onClick={() => scrollTabs('right')}
                  className="flex flex-shrink-0 items-center justify-center w-5 rounded-t-md text-cafe-muted hover:bg-[var(--console-hover-bg)] hover:text-cafe-accent"
                  aria-label="向右滚动"
                  data-testid="sidebar-tab-scroll-right"
                >
                  <svg
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth={2}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    className="h-3.5 w-3.5"
                    aria-hidden="true"
                  >
                    <path d="M9 6l6 6-6 6" />
                  </svg>
                </button>
              )}
            </div>
          )}

          <div className="space-y-1 pt-1.5" data-testid="sidebar-tab-content">
            {searchGroupSuccess && (
              <SearchGroupFeedback
                key={searchGroupSuccess.operationId}
                success={searchGroupSuccess}
                onCommand={mutateAttentionGroup}
                onClose={() => setSearchGroupSuccess(null)}
                onLocate={() => revealSearchGroup(searchGroupSuccess.groupId)}
              />
            )}
            {searchGroupRequest ? (
              <SearchGroupOrganizer
                request={searchGroupRequest}
                threads={liveThreads}
                groups={attentionSavedGroups}
                recentGroupIds={attentionRecentGroupIds}
                renderThread={renderThreadItem}
                onCommand={mutateAttentionGroup}
                onReload={reloadAttentionGroups}
                onClose={() => setSearchGroupRequest(null)}
                onSaved={(preferences, groupId, count) => {
                  setSearchGroupRequest(null);
                  setSearchGroupSuccess({
                    operationId: ++searchGroupOperation.current,
                    groupId,
                    count,
                    undo: preferences.undo,
                  });
                  searchGroupTip.dismiss();
                  revealSearchGroup(groupId, preferences.groups.find((group) => group.id === groupId)?.threadIds);
                }}
              />
            ) : (
              <>
                {attentionArrangeMode && !isV2 && arrangeToolbar}
                {activeTabContent.kind === 'flat' && (
                  <>
                    <div
                      className="flex items-center justify-between px-3 py-1 text-micro text-cafe-muted"
                      data-testid="flat-toolbar"
                    >
                      <span>
                        {(() => {
                          const displayCount =
                            canLoadMoreRecent && sidebarMeta
                              ? sidebarMeta.tabCounts.recent
                              : activeTabContent.threads.length;
                          return isV2
                            ? (normalizedQuery ? sidebarCopy.matchCount : sidebarCopy.conversationCount)(displayCount)
                            : `${displayCount} ${normalizedQuery ? '条匹配' : '个对话'}`;
                        })()}
                      </span>
                      {searchGroupAction}
                      <button
                        type="button"
                        onClick={scrollToActiveThread}
                        className="flex items-center justify-center rounded p-1 text-cafe-muted transition-colors hover:bg-[var(--console-hover-bg)] hover:text-cafe-accent"
                        data-testid="select-open-session-btn"
                        aria-label={isV2 ? sidebarCopy.locate : '定位当前对话'}
                        title={isV2 ? sidebarCopy.locate : '定位当前对话'}
                      >
                        <LocateThreadIcon />
                      </button>
                    </div>
                    {searchGroupMatches.length > 1 && !searchGroupTip.dismissed && (
                      <SearchGroupTip onDismiss={searchGroupTip.dismiss} />
                    )}
                    {attentionPreferenceError && (
                      <div
                        role="alert"
                        className="mx-3 mb-1 rounded-md bg-conn-amber-bg px-2 py-1 text-micro text-conn-amber-text"
                      >
                        {attentionPreferenceError}
                      </div>
                    )}
                    {activeTabContent.threads.length >= VIRTUAL_THREAD_LIST_THRESHOLD ? (
                      flatAttentionRows || isV2 ? (
                        <VirtualAttentionList
                          ref={virtualThreadListRef}
                          rows={flatAttentionRows ?? plainV2Rows}
                          getRowHeight={isV2 ? attentionRowHeight : undefined}
                          scrollContainerRef={scrollContainerRef}
                          renderItem={renderAttentionRow}
                        />
                      ) : (
                        <VirtualThreadList
                          ref={virtualThreadListRef}
                          threads={activeTabContent.threads}
                          scrollContainerRef={scrollContainerRef}
                          renderItem={renderThreadItem}
                        />
                      )
                    ) : flatAttentionRows ? (
                      flatAttentionRows.map((row) => renderAttentionRow(row))
                    ) : (
                      activeTabContent.threads.map((thread) => renderThreadItem(thread))
                    )}
                    {canLoadMoreRecent && sidebarMeta && (
                      <div className="px-3 py-2">
                        <button
                          type="button"
                          onClick={() => void loadMoreSidebarThreads()}
                          disabled={loadingMore}
                          data-testid="sidebar-load-more-btn"
                          className="w-full rounded-lg bg-[var(--console-card-soft-bg)] px-2.5 py-1.5 text-center text-micro text-cafe-muted transition-colors hover:bg-[var(--console-hover-bg)] hover:text-cafe-secondary disabled:opacity-50"
                        >
                          {loadingMore
                            ? isV2
                              ? sidebarCopy.loadingMore
                              : '正在加载更多…'
                            : isV2
                              ? sidebarCopy.loadMore(activeTabContent.threads.length, sidebarMeta.tabCounts.recent)
                              : `加载更多（已显示 ${activeTabContent.threads.length}/${sidebarMeta.tabCounts.recent}）`}
                        </button>
                      </div>
                    )}
                  </>
                )}

                {activeTabContent.kind === 'project' && (threadGroups.length > 0 || searchGroupMatches.length > 0) && (
                  <div
                    className="flex items-center justify-between px-3 py-1 text-micro text-cafe-muted"
                    data-testid="project-toolbar"
                  >
                    <span>
                      {isV2 ? sidebarCopy.projectCount(threadGroups.length) : `${threadGroups.length} 个项目`}
                    </span>
                    {searchGroupAction}
                    <div className="flex items-center gap-0.5">
                      <button
                        type="button"
                        onClick={scrollToActiveThread}
                        className="flex items-center justify-center rounded p-1 text-cafe-muted transition-colors hover:bg-[var(--console-hover-bg)] hover:text-cafe-accent"
                        data-testid="project-select-open-session-btn"
                        aria-label={isV2 ? sidebarCopy.locate : '定位当前对话'}
                        title={isV2 ? sidebarCopy.locate : '定位当前对话'}
                      >
                        <LocateThreadIcon />
                      </button>
                      <button
                        type="button"
                        onClick={expandAll}
                        className="flex items-center justify-center rounded p-1 text-cafe-muted transition-colors hover:bg-[var(--console-hover-bg)] hover:text-cafe-accent"
                        data-testid="expand-all-btn"
                        aria-label={isV2 ? sidebarCopy.expandProjects : '展开全部项目'}
                        title={isV2 ? sidebarCopy.expandAll : '展开全部'}
                      >
                        <svg
                          aria-hidden="true"
                          className="h-3.5 w-3.5"
                          viewBox="0 0 16 16"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth={1.4}
                        >
                          <path d="M5 7l3-3 3 3" />
                          <path d="M5 9l3 3 3-3" />
                        </svg>
                      </button>
                      <button
                        type="button"
                        onClick={collapseAll}
                        className="flex items-center justify-center rounded p-1 text-cafe-muted transition-colors hover:bg-[var(--console-hover-bg)] hover:text-cafe-accent"
                        data-testid="collapse-all-btn"
                        aria-label={isV2 ? sidebarCopy.collapseProjects : '折叠全部项目'}
                        title={isV2 ? sidebarCopy.collapseAll : '折叠全部'}
                      >
                        <svg
                          aria-hidden="true"
                          className="h-3.5 w-3.5"
                          viewBox="0 0 16 16"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth={1.4}
                        >
                          <path d="M5 4l3 3 3-3" />
                          <path d="M5 12l3-3 3 3" />
                        </svg>
                      </button>
                    </div>
                  </div>
                )}

                {activeTabContent.kind === 'project' && searchGroupMatches.length > 1 && !searchGroupTip.dismissed && (
                  <SearchGroupTip onDismiss={searchGroupTip.dismiss} />
                )}
                {activeTabContent.kind === 'project' && threadGroups.map((group) => renderProjectTabGroup(group))}

                {(normalizedQuery.length > 0 || labelFilter) && activeTabIsEmpty && (
                  <div className="px-3 py-4 text-xs text-cafe-muted">
                    {isSearchingRemote
                      ? isV2
                        ? sidebarCopy.searching
                        : '搜索中…'
                      : isV2
                        ? sidebarCopy.noMatches
                        : '没有匹配的对话'}
                  </div>
                )}
              </>
            )}
          </div>
        </div>

        {/* F095 Phase D: Trash bin section */}
        <div className="mx-2 mt-1 mb-2">
          <button
            type="button"
            onClick={handleToggleTrash}
            className="flex w-full items-center gap-2 h-9 px-2.5 rounded-xl bg-[var(--console-card-soft-bg)] text-xs text-cafe-secondary hover:text-cafe-accent transition-colors"
            data-testid="trash-bin-toggle"
          >
            <svg
              aria-hidden="true"
              className="h-[15px] w-[15px] flex-shrink-0"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
            >
              <path d="M3 6h18M19 6v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6m3 0V4a2 2 0 012-2h4a2 2 0 012 2v2" />
            </svg>
            <span className="flex-1 text-left">
              {isV2 ? sidebarCopy.trash : '回收站'}
              {trashedThreads.length > 0 ? ` (${trashedThreads.length})` : ''}
            </span>
            <svg
              aria-hidden="true"
              className={`h-3 w-3 flex-shrink-0 transition-transform ${showTrash ? 'rotate-180' : ''}`}
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
            >
              <path d="M6 9l6 6 6-6" />
            </svg>
          </button>
          {showTrash && (
            <div className="max-h-48 overflow-y-auto mt-1">
              {isLoadingTrash && (
                <div className="px-3 py-2 text-micro text-cafe-muted">{isV2 ? sidebarCopy.loading : '加载中...'}</div>
              )}
              {!isLoadingTrash && trashedThreads.length === 0 && (
                <div className="px-3 py-2 text-micro text-cafe-muted">
                  {isV2 ? sidebarCopy.trashEmpty : '回收站是空的'}
                </div>
              )}
              {trashedThreads.map((t) => (
                <div
                  key={t.id}
                  className="flex items-center gap-2 px-3 py-1.5 text-xs text-cafe-secondary hover:bg-[var(--console-hover-bg)] rounded-lg group"
                >
                  <span className="truncate flex-1">{t.title ?? (isV2 ? sidebarCopy.untitled : '未命名对话')}</span>
                  <button
                    type="button"
                    onClick={() => handleRestore(t.id)}
                    className="sm:opacity-0 sm:group-hover:opacity-100 text-micro text-cafe-accent hover:text-cafe-interactive transition-all shrink-0"
                    data-testid={`restore-btn-${t.id}`}
                  >
                    {isV2 ? sidebarCopy.restore : '恢复'}
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      </aside>

      {showPicker && (
        <DirectoryPickerModal
          existingProjects={existingProjects}
          onSelect={createInProject}
          onCancel={() => setShowPicker(false)}
        />
      )}

      {/* I-1: Delete confirmation dialog (F095-G: typed confirmation for system threads) */}
      {deleteTarget && (
        <ThreadDeleteConfirmDialog
          key={deleteTarget.id}
          thread={deleteTarget}
          onCancel={cancelDelete}
          onConfirm={handleDeleteConfirm}
        />
      )}

      <BootcampListModal
        open={showBootcampList}
        onClose={() => setShowBootcampList(false)}
        currentThreadId={currentThreadId}
      />

      {showOrganizer && (
        <ThreadOrganizerModal
          open={showOrganizer}
          onClose={() => {
            setShowOrganizer(false);
            setSuggestions(undefined);
            pendingNewLabelsRef.current = [];
            pendingNameAssignmentsRef.current = new Map();
          }}
          threads={uncategorizedThreads}
          labels={[
            ...labels,
            ...pendingNewLabelsRef.current.map((spec) => ({
              id: `pending:${spec.name}`,
              name: spec.name,
              color: spec.color,
              sortOrder: 0,
              createdBy: 'auto',
              createdAt: Date.now(),
            })),
          ]}
          onApply={handleBatchApplyLabels}
          onSuggestAll={handleSuggestAll}
          initialSuggestions={suggestions}
          loading={suggestLoading}
        />
      )}
    </>
  );
}

function LocateThreadIcon() {
  return (
    <svg
      aria-hidden="true"
      className="h-3.5 w-3.5"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.4}
    >
      <circle cx="8" cy="8" r="5.5" />
      <line x1="8" y1="2.5" x2="8" y2="6" />
      <line x1="8" y1="10" x2="8" y2="13.5" />
      <line x1="2.5" y1="8" x2="6" y2="8" />
      <line x1="10" y1="8" x2="13.5" y2="8" />
    </svg>
  );
}

function SparkleIcon() {
  return (
    <svg
      aria-hidden="true"
      className="h-3.5 w-3.5"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M9.94 15.5A2 2 0 0 0 8.5 14.06l-6.14-1.58a.5.5 0 0 1 0-.96L8.5 9.94A2 2 0 0 0 9.94 8.5l1.58-6.14a.5.5 0 0 1 .96 0l1.58 6.14a2 2 0 0 0 1.44 1.44l6.14 1.58a.5.5 0 0 1 0 .96l-6.14 1.58a2 2 0 0 0-1.44 1.44l-1.58 6.14a.5.5 0 0 1-.96 0z" />
      <path d="M20 3v4M22 5h-4" />
    </svg>
  );
}

function GridIcon() {
  return (
    <svg
      aria-hidden="true"
      className="h-3.5 w-3.5"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <rect x="3" y="3" width="7" height="7" rx="1" />
      <rect x="14" y="3" width="7" height="7" rx="1" />
      <rect x="3" y="14" width="7" height="7" rx="1" />
      <rect x="14" y="14" width="7" height="7" rx="1" />
    </svg>
  );
}
