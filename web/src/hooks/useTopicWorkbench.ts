import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { InboxFeedback } from "../components/ApprovalWorks";
import { makeWorkCenterTab } from "../components/CenterTabViewer";
import type { OpenWork } from "../ui/MessageWorkCard";
import { api, type Approval, type CompanionSnapshot, type Topic, type Work } from "../lib/api";
import {
  browserCommand,
  emitBrowserSynced,
  subscribeBrowser,
  supportsEmbeddedBrowser,
} from "../lib/desktopBridge";
import { browserRevLedger } from "../lib/desktopBrowserBridge";
import {
  insertDraftInlineTokens,
  insertDraftQuoteBlock,
  updateTopicDraft,
} from "../lib/draftStore";
import { toast } from "../lib/toast";
import { cleanupClosedTabs } from "../lib/cleanupClosedTabs";
import { tr, useI18n } from "../lib/i18n";
import { registerEmbeddedBrowser } from "../lib/openRouter";
import {
  SCENE_OVERLAY_BREAKPOINT_PX,
  SCENE_WIDTH_SPEC,
  clampPaneWidth,
} from "../lib/paneWidth";
import {
  EMPTY_TOPIC_WORKBENCH,
  closeTab,
  resolveBatchClose,
  type CloseScope,
  readWorkbenchStore,
  removeTopicWorkbench,
  returnToApproval,
  sceneWidthFromRatio,
  selectTab,
  setSceneOpen as setWorkbenchSceneOpen,
  setSceneWidthRatio,
  toggleTabPinned,
  upsertTab,
  writeTopicWorkbench,
  type BrowserTab,
  type PreviewTab,
  type TopicWorkbench,
  type WorkbenchTab,
} from "../lib/workbenchTabs";

export interface UseTopicWorkbenchOptions {
  activeTopic: Topic | null;
  activeTopicId: string | null;
  works: Work[];
  approvalsById: Map<string, Approval>;
  companion: CompanionSnapshot | null;
  viewportWidth: number;
  sceneMaxWidth: number;
  comfortableReaderWidth: number;
  defaultSceneWidthPref: number;
  onOpenSearch: () => void;
}

function useWorkbenchStoreActions() {
  const [workbenchByTopic, setWorkbenchByTopic] = useState<Record<string, TopicWorkbench>>(
    () => readWorkbenchStore(),
  );
  const workbenchByTopicRef = useRef<Record<string, TopicWorkbench>>(workbenchByTopic);
  workbenchByTopicRef.current = workbenchByTopic;

  const applyTopicWorkbench = useCallback(
    (topicId: string, updater: (curr: TopicWorkbench) => TopicWorkbench, persist = true) => {
      const existed = topicId in workbenchByTopicRef.current;
      const curr = workbenchByTopicRef.current[topicId] ?? EMPTY_TOPIC_WORKBENCH;
      const next = updater(curr);
      if (next !== curr) {
        const merged = { ...workbenchByTopicRef.current, [topicId]: next };
        workbenchByTopicRef.current = merged;
        setWorkbenchByTopic(merged);
      }
      if (persist && (next !== curr || existed)) writeTopicWorkbench(topicId, next);
    },
    [],
  );

  const selectWorkbenchTab = useCallback(
    (topicId: string, tabId?: string) => applyTopicWorkbench(topicId, (curr) => selectTab(curr, tabId)),
    [applyTopicWorkbench],
  );

  const pending = useRef(new Set<string>());
  const { L } = useI18n();
  const closeWorkbenchTab = useCallback(
    (topicId: string, anchor: string, scope: CloseScope = "current") => {
      const read = () => workbenchByTopicRef.current[topicId];
      const state = read();
      if (!state) return;
      const run = async (targets: WorkbenchTab[]) => {
        const failed = await cleanupClosedTabs(
          targets, anchor, scope, read, next => applyTopicWorkbench(topicId, () => next),
          pending.current, id => browserCommand("destroy", id), id => api.deleteTerminal(id),
        );
        if (failed.length) toast.error(L("部分页签未能关闭", "Some tabs could not be closed"), {
          action: { label: L("重试", "Retry"), onClick: () => void run(failed) },
        });
      };
      void run(resolveBatchClose(state, anchor, scope).closed);
    },
    [applyTopicWorkbench, L],
  );

  const toggleWorkbenchTabPin = useCallback(
    (topicId: string, tabId: string) => {
      if (pending.current.has(tabId)) return;
      applyTopicWorkbench(topicId, (curr) => toggleTabPinned(curr, tabId));
      const tab = workbenchByTopicRef.current[topicId]?.tabs.find((t) => t.id === tabId);
      if (tab?.kind === "browser") {
        void browserCommand("state", tabId, { pinned: tab.pinned }).catch(console.error);
      }
    },
    [applyTopicWorkbench],
  );

  const removeTopicWorkbenchState = useCallback((topicId: string) => {
    if (topicId in workbenchByTopicRef.current) {
      const merged = { ...workbenchByTopicRef.current };
      for (const tab of merged[topicId].tabs) {
        if (tab.kind === "browser") void browserCommand("destroy", tab.id).catch(console.error);
        if (tab.kind === "terminal" && tab.sessionId) void api.deleteTerminal(tab.sessionId).catch(() => {});
      }
      delete merged[topicId];
      workbenchByTopicRef.current = merged;
      setWorkbenchByTopic(merged);
    }
    removeTopicWorkbench(topicId);
  }, []);

  return {
    pending,
    workbenchByTopic,
    workbenchByTopicRef,
    applyTopicWorkbench,
    selectWorkbenchTab,
    closeWorkbenchTab,
    toggleWorkbenchTabPin,
    removeTopicWorkbenchState,
  };
}

function upsertManagedBrowserTab(
  ev: {
    tabId: string;
    topicId?: string;
    title?: string;
    url?: string;
    owner?: string;
    operator?: string;
    operation?: string;
    paused?: boolean;
  },
  workbenchByTopic: Record<string, TopicWorkbench>,
  fallbackTopicId: string | undefined,
  applyTopicWorkbench: (topicId: string, updater: (curr: TopicWorkbench) => TopicWorkbench, persist?: boolean) => void,
) {
  const { tabId, topicId, title, url, owner, operator, operation, paused } = ev;
  for (const [id, state] of Object.entries(workbenchByTopic)) {
    const tab = state.tabs.find((t) => t.id === tabId);
    if (tab?.kind !== "browser") continue;
    const nextUrl = url || tab.url;
    const nextTitle = url ? title || url : tab.title;
    const nextTab: BrowserTab = { ...tab, url: nextUrl, title: nextTitle, owner, operator, operation, paused };
    const unchanged =
      tab.url === nextUrl &&
      tab.title === nextTitle &&
      tab.owner === owner &&
      tab.operator === operator &&
      tab.operation === operation &&
      Boolean(tab.paused) === Boolean(paused);
    if (!unchanged) {
      applyTopicWorkbench(id, (curr) => ({ ...curr, tabs: curr.tabs.map((t) => (t.id === tabId ? nextTab : t)) }), false);
    }
    return;
  }
  if (!owner) return;
  const targetTopicId = topicId || fallbackTopicId;
  if (!targetTopicId) return;
  const created: BrowserTab = {
    id: tabId,
    kind: "browser",
    url: url || "",
    title: title || url || tr("托管标签页", "Managed tab"),
    owner,
    operator,
    operation,
    paused,
  };
  applyTopicWorkbench(
    targetTopicId,
    (curr) => (curr.tabs.some((t) => t.id === tabId) ? curr : { ...curr, tabs: [...curr.tabs, created] }),
    false,
  );
}

function useWorkbenchBrowserBridge(params: {
  pending: React.RefObject<Set<string>>;
  activeTopic: Topic | null;
  activeWorkbenchTabId?: string;
  workbenchByTopicRef: React.RefObject<Record<string, TopicWorkbench>>;
  applyTopicWorkbench: (topicId: string, updater: (curr: TopicWorkbench) => TopicWorkbench, persist?: boolean) => void;
  openWorkbenchTab: (topicId: string, tab: WorkbenchTab) => void;
  closeWorkbenchTab: (topicId: string, tabId: string) => void;
  onOpenSearchRef: React.RefObject<() => void>;
}) {
  const {
    activeTopic, activeWorkbenchTabId, workbenchByTopicRef,
    applyTopicWorkbench, openWorkbenchTab, closeWorkbenchTab,
    pending, onOpenSearchRef,
  } = params;

  const openBrowserTab = useCallback(
    (url: string) => {
      if (!activeTopic) return false;
      const existing =
        url &&
        workbenchByTopicRef.current[activeTopic.id]?.tabs.find(
          (t) => t.kind === "browser" && t.url === url,
        );
      openWorkbenchTab(
        activeTopic.id,
        existing || {
          id: "browser:" + crypto.randomUUID(),
          kind: "browser",
          url,
          title: url || tr("新标签页", "New tab"),
        },
      );
      return true;
    },
    [activeTopic, openWorkbenchTab, workbenchByTopicRef],
  );

  useEffect(() => registerEmbeddedBrowser(openBrowserTab), [openBrowserTab]);

  const activeTopicIdRef = useRef(activeTopic?.id);
  activeTopicIdRef.current = activeTopic?.id;
  const activeWorkbenchTabIdRef = useRef(activeWorkbenchTabId);
  activeWorkbenchTabIdRef.current = activeWorkbenchTabId;
  const openBrowserTabRef = useRef(openBrowserTab);
  openBrowserTabRef.current = openBrowserTab;

  useEffect(() => {
    if (!supportsEmbeddedBrowser()) return;
    let alive = true;
    let syncReqSeq = 0;
    const upsertManagedTab = (ev: Parameters<typeof upsertManagedBrowserTab>[0]) =>
      upsertManagedBrowserTab(ev, workbenchByTopicRef.current, activeTopicIdRef.current, applyTopicWorkbench);
    const focusLiveBrowserTab = (tabId: string) => {
      for (const [id, state] of Object.entries(workbenchByTopicRef.current)) {
        const tab = state.tabs.find((t) => t.id === tabId);
        if (tab?.kind === "browser") {
          openWorkbenchTab(id, tab);
          return;
        }
      }
    };
    const syncHostTabs = () => {
      const reqSeq = ++syncReqSeq;
      const listToken = browserRevLedger.beginList();
      void browserCommand("list", "")
        .then((res) => {
          if (!alive || reqSeq !== syncReqSeq) {
            browserRevLedger.cancelList(listToken);
            return;
          }
          const hostTabs = res.tabs;
          if (!Array.isArray(hostTabs)) {
            browserRevLedger.cancelList(listToken);
            return;
          }
          const { upsertTabs, aliveManaged, isFresh } = browserRevLedger.reconcileList(listToken, hostTabs, res.rev);
          for (const ht of upsertTabs) upsertManagedTab(ht);
          for (const [id, state] of Object.entries(workbenchByTopicRef.current)) {
            const stale = state.tabs.filter(
              (t) => t.kind === "browser" && Boolean(t.owner) && isFresh(t.id) && !aliveManaged.has(t.id),
            );
            if (stale.length === 0) continue;
            applyTopicWorkbench(
              id,
              (curr) => {
                let next = curr;
                for (const s of stale) next = closeTab(s.pinned ? toggleTabPinned(next, s.id) : next, s.id);
                return next;
              },
              false,
            );
          }
          emitBrowserSynced(upsertTabs);
        })
        .catch(() => {
          browserRevLedger.cancelList(listToken);
          // ignore transient sync error when bridge is disconnected
        });
    };
    syncHostTabs();
    const off = subscribeBrowser({
      browser_state: (ev) => {
        upsertManagedTab(ev);
      },
      browser_front: ({ tabId }) => {
        focusLiveBrowserTab(tabId);
      },
      disconnect: () => {
        syncReqSeq++;
      },
      reconnect: syncHostTabs,
      browser_closed: ({ tabId }) => {
        if (pending.current.has(tabId)) return;
        for (const [id, state] of Object.entries(workbenchByTopicRef.current)) {
          const tab = state.tabs.find((t) => t.id === tabId);
          if (tab?.kind !== "browser") continue;
          applyTopicWorkbench(
            id,
            (curr) => closeTab(tab.pinned ? toggleTabPinned(curr, tabId) : curr, tabId),
            false,
          );
        }
      },
      browser_open: ({ tabId, url }) => {
        if (tabId === activeWorkbenchTabIdRef.current) openBrowserTabRef.current(url);
      },
      browser_key: ({ tabId, key }) => {
        const curTopicId = activeTopicIdRef.current;
        if (!curTopicId || tabId !== activeWorkbenchTabIdRef.current) return;
        if (key === "W") closeWorkbenchTab(curTopicId, tabId);
        if (key === "K") onOpenSearchRef.current();
      },
    });
    return () => {
      alive = false;
      off();
    };
  }, [openWorkbenchTab, closeWorkbenchTab, applyTopicWorkbench, workbenchByTopicRef, onOpenSearchRef, pending]);

  return openBrowserTab;
}

function useSceneExpandedEffects(params: {
  activeTopicId: string | null;
  sceneOpen: boolean;
  activeWorkbenchTab: WorkbenchTab | null;
}) {
  const { activeTopicId, sceneOpen, activeWorkbenchTab } = params;
  const [sceneExpanded, setSceneExpanded] = useState(false);

  useEffect(() => { setSceneExpanded(false); }, [activeTopicId]);
  useEffect(() => { if (!sceneOpen || !activeWorkbenchTab) setSceneExpanded(false); }, [sceneOpen, activeWorkbenchTab]);
  useEffect(() => {
    if (!sceneExpanded) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) return;
      if (document.querySelector(".modal-backdrop, dialog[open], .md-lightbox-backdrop")) return;
      setSceneExpanded(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [sceneExpanded]);

  return { sceneExpanded, setSceneExpanded };
}

function computeEffectiveSceneWidth({
  isViewingWorkbenchTab,
  activeWorkbench,
  viewportWidth,
  sceneMaxWidth,
  comfortableReaderWidth,
  defaultSceneWidthPref,
}: {
  isViewingWorkbenchTab: boolean;
  activeWorkbench: TopicWorkbench;
  viewportWidth: number;
  sceneMaxWidth: number;
  comfortableReaderWidth: number;
  defaultSceneWidthPref: number;
}): number {
  if (isViewingWorkbenchTab) {
    return activeWorkbench.sceneWidthRatio !== undefined
      ? sceneWidthFromRatio(activeWorkbench.sceneWidthRatio, viewportWidth, sceneMaxWidth)
      : clampPaneWidth(comfortableReaderWidth, SCENE_WIDTH_SPEC, sceneMaxWidth);
  }
  return activeWorkbench.browseWidthRatio !== undefined
    ? sceneWidthFromRatio(activeWorkbench.browseWidthRatio, viewportWidth, sceneMaxWidth)
    : clampPaneWidth(defaultSceneWidthPref, SCENE_WIDTH_SPEC, sceneMaxWidth);
}

function makeTerminalWorkbenchTab(activeTopic: Topic, cwd?: string): WorkbenchTab {
  const targetCwd = (cwd && cwd.trim()) || activeTopic.projects[0]?.path || "";
  const baseName = targetCwd
    ? targetCwd.replace(/[\\/]+$/, "").split(/[\\/]/).filter(Boolean).pop() || ""
    : "";
  return {
    id: "terminal:" + crypto.randomUUID(),
    kind: "terminal",
    cwd: targetCwd,
    title: baseName ? `${tr("终端", "Terminal")} · ${baseName}` : tr("终端", "Terminal"),
    status: "connecting",
  };
}

function useWorkbenchTabOpenAndQuote({
  activeTopic,
  activeTopicId,
  works,
  viewportWidth,
  sceneMaxWidth,
  applyTopicWorkbench,
  setRefPickerOpen,
  setSceneExpanded,
  setFocusComposerTick,
}: {
  activeTopic: Topic | null;
  activeTopicId: string | null;
  works: Work[];
  viewportWidth: number;
  sceneMaxWidth: number;
  applyTopicWorkbench: ReturnType<typeof useWorkbenchStoreActions>["applyTopicWorkbench"];
  setRefPickerOpen: (open: boolean) => void;
  setSceneExpanded: (expanded: boolean) => void;
  setFocusComposerTick: React.Dispatch<React.SetStateAction<number>>;
}) {
  const openWorkbenchTab = useCallback(
    (topicId: string, tab: WorkbenchTab) => {
      setRefPickerOpen(false);
      applyTopicWorkbench(topicId, (curr) => {
        const next = upsertTab(curr, tab);
        const vp = Math.max(1, viewportWidth);
        const comfortable = Math.min(sceneMaxWidth, Math.max(480, vp * 0.44));
        const currReaderPx = curr.sceneWidthRatio !== undefined ? curr.sceneWidthRatio * vp : 0;
        const shouldEnsureComfortable = !curr.activeTabId && currReaderPx < 400;
        const ratio =
          curr.sceneWidthRatio === undefined || shouldEnsureComfortable
            ? Math.max(curr.sceneWidthRatio ?? 0, comfortable / vp)
            : curr.sceneWidthRatio;
        return setSceneWidthRatio(next, ratio);
      });
    },
    [applyTopicWorkbench, sceneMaxWidth, setRefPickerOpen, viewportWidth],
  );

  const openVisualTab = useCallback(
    (tab: Extract<PreviewTab, { kind: "visual" }>) => {
      if (activeTopicId) openWorkbenchTab(activeTopicId, tab);
    },
    [activeTopicId, openWorkbenchTab],
  );

  const openWorkView: OpenWork = (workId, version, ref, approvalId) => {
    if (!activeTopicId) return;
    const work =
      works.find((w) => w.id === workId || w.slug === workId) ??
      (ref && { ...ref, id: workId, latestVersion: ref.version });
    openWorkbenchTab(
      activeTopicId,
      makeWorkCenterTab(work ?? workId, version, approvalId && ref ? { approvalId, ref } : undefined),
    );
  };

  const quoteInlineInChat = (token: string) => {
    if (!activeTopic || !token.trim()) return;
    const handledLive = insertDraftInlineTokens(activeTopic.id, [token]);
    setSceneExpanded(false);
    if (viewportWidth <= SCENE_OVERLAY_BREAKPOINT_PX) {
      applyTopicWorkbench(activeTopic.id, (curr) => setWorkbenchSceneOpen(curr, false));
    }
    if (!handledLive) setFocusComposerTick((t) => t + 1);
  };
  const quoteInlineInChatRef = useRef(quoteInlineInChat);
  quoteInlineInChatRef.current = quoteInlineInChat;

  const quoteInChat = (text: string) => {
    if (!activeTopic) return;
    updateTopicDraft(activeTopic.id, (prev) => ({ ...prev, text: prev.text ? `${prev.text}\n${text}` : text }));
    setSceneExpanded(false);
    if (viewportWidth <= SCENE_OVERLAY_BREAKPOINT_PX) {
      applyTopicWorkbench(activeTopic.id, (curr) => setWorkbenchSceneOpen(curr, false));
    }
    setFocusComposerTick((t) => t + 1);
  };

  const quoteBlockInChat = (quoteBlock: string) => {
    if (!activeTopic || !quoteBlock) return;
    const handledLive = insertDraftQuoteBlock(activeTopic.id, quoteBlock);
    setSceneExpanded(false);
    if (viewportWidth <= SCENE_OVERLAY_BREAKPOINT_PX) {
      applyTopicWorkbench(activeTopic.id, (curr) => setWorkbenchSceneOpen(curr, false));
    }
    if (!handledLive) setFocusComposerTick((t) => t + 1);
  };

  const openTerminalTab = useCallback(
    (cwd?: string) => {
      if (!activeTopic) return false;
      openWorkbenchTab(activeTopic.id, makeTerminalWorkbenchTab(activeTopic, cwd));
      return true;
    },
    [activeTopic, openWorkbenchTab],
  );

  return { openWorkbenchTab, openVisualTab, openWorkView, openTerminalTab, quoteInlineInChat, quoteInlineInChatRef, quoteInChat, quoteBlockInChat };
}

export function useTopicWorkbench({
  activeTopic,
  activeTopicId,
  works,
  approvalsById,
  companion,
  viewportWidth,
  sceneMaxWidth,
  comfortableReaderWidth,
  defaultSceneWidthPref,
  onOpenSearch,
}: UseTopicWorkbenchOptions) {
  const store = useWorkbenchStoreActions();
  const { workbenchByTopic, workbenchByTopicRef, applyTopicWorkbench, closeWorkbenchTab } = store;

  const [refPickerOpen, setRefPickerOpen] = useState(false);
  const [revealTreeTarget, setRevealTreeTarget] = useState<{ path: string; seq: number } | null>(null);
  const [focusComposerTick, setFocusComposerTick] = useState(0);
  const [feedback, setFeedback] = useState<React.ContextType<typeof InboxFeedback>>(null);
  const [focusRequest, setFocusRequest] = useState<{
    topicId: string;
    messageId: string;
    seq: number;
    targetSeq?: number;
  } | null>(null);
  const focusSeqRef = useRef(0);

  const requestFocusMessage = useCallback((topicId: string, messageId?: string | null, targetSeq?: number) => {
    const trimmed = messageId?.trim();
    if (!topicId || !trimmed) {
      setFocusRequest(null);
      return;
    }
    focusSeqRef.current += 1;
    setFocusRequest({ topicId, messageId: trimmed, targetSeq, seq: focusSeqRef.current });
  }, []);

  const clearFocusMessage = useCallback((seq?: number) => {
    setFocusRequest((curr) => {
      if (!curr) return null;
      if (seq !== undefined && curr.seq !== seq) return curr;
      return null;
    });
  }, []);

  const focusMessageId =
    focusRequest && focusRequest.topicId === activeTopicId ? focusRequest.messageId : null;
  const focusMessageSeq =
    focusRequest && focusRequest.topicId === activeTopicId ? focusRequest.seq : 0;

  const onOpenSearchRef = useRef(onOpenSearch);
  onOpenSearchRef.current = onOpenSearch;

  const activeWorkbench =
    (activeTopic ? workbenchByTopic[activeTopic.id] : undefined) ??
    (activeTopicId ? workbenchByTopic[activeTopicId] : undefined) ??
    EMPTY_TOPIC_WORKBENCH;
  const sceneOpen = activeWorkbench.sceneOpen;
  const workbenchTabs = activeWorkbench.tabs;
  const activeWorkbenchTab = useMemo(
    () => (activeWorkbench.activeTabId ? workbenchTabs.find((t) => t.id === activeWorkbench.activeTabId) ?? null : null),
    [workbenchTabs, activeWorkbench.activeTabId],
  );
  const { sceneExpanded, setSceneExpanded } = useSceneExpandedEffects({
    activeTopicId, sceneOpen, activeWorkbenchTab,
  });

  const openAndQuote = useWorkbenchTabOpenAndQuote({
    activeTopic, activeTopicId, works, viewportWidth, sceneMaxWidth,
    applyTopicWorkbench, setRefPickerOpen, setSceneExpanded, setFocusComposerTick,
  });

  const approvalPin = activeWorkbenchTab?.kind === "work" ? activeWorkbenchTab.approvalPin : undefined;
  const sourceApproval = approvalPin && approvalsById.get(approvalPin.approvalId);

  const focusApproval = (withNote: boolean) => {
    if (!sourceApproval || !approvalPin) return;
    if (withNote) {
      setFeedback({ approvalId: sourceApproval.id, item: approvalPin.ref, consume: () => setFeedback(null) });
    }
    setSceneExpanded(false);
    applyTopicWorkbench(sourceApproval.topicId, (curr) =>
      returnToApproval(curr, viewportWidth <= SCENE_OVERLAY_BREAKPOINT_PX, withNote ? undefined : activeWorkbenchTab?.id),
    );
    requestFocusMessage(sourceApproval.topicId, sourceApproval.cardMessageId || sourceApproval.sourceMessageId);
  };

  const openBrowserTab = useWorkbenchBrowserBridge({
    pending: store.pending,
    activeTopic, activeWorkbenchTabId: activeWorkbenchTab?.id, workbenchByTopicRef,
    applyTopicWorkbench, openWorkbenchTab: openAndQuote.openWorkbenchTab,
    closeWorkbenchTab, onOpenSearchRef,
  });

  const showCompanion = Boolean(
    companion && companion.config.topicId === activeTopic?.id && !(sceneOpen && workbenchTabs.length > 0),
  );
  const isViewingWorkbenchTab = !showCompanion && Boolean(activeWorkbenchTab);
  const effectiveSceneWidth = computeEffectiveSceneWidth({
    isViewingWorkbenchTab, activeWorkbench, viewportWidth, sceneMaxWidth,
    comfortableReaderWidth, defaultSceneWidthPref,
  });

  return {
    workbenchByTopicRef, applyTopicWorkbench, selectWorkbenchTab: store.selectWorkbenchTab,
    closeWorkbenchTab, toggleWorkbenchTabPin: store.toggleWorkbenchTabPin,
    removeTopicWorkbenchState: store.removeTopicWorkbenchState,
    activeWorkbench, sceneOpen, workbenchTabs, activeWorkbenchTab,
    refPickerOpen, setRefPickerOpen, revealTreeTarget, setRevealTreeTarget,
    sceneExpanded, setSceneExpanded, focusComposerTick, setFocusComposerTick,
    focusTargetSeq: focusMessageId ? focusRequest?.targetSeq : undefined,
    feedback, focusMessageId, focusMessageSeq, requestFocusMessage, clearFocusMessage, approvalPin, sourceApproval, focusApproval,
    ...openAndQuote, openBrowserTab, showCompanion, isViewingWorkbenchTab, effectiveSceneWidth,
  };
}
