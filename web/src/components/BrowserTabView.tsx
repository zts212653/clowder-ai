import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { Agent } from "../lib/api";
import {
  BrowserCommandError,
  browserCommand,
  browserControl,
  isWindowsDesktopChrome,
  reconnectDesktopBridge,
  retryLimitedPage,
  subscribeBrowser,
  supportsEmbeddedBrowser,
  type BrowserState,
} from "../lib/desktopBridge";
import { browserRevLedger, mergeBrowserLimitState } from "../lib/desktopBrowserBridge";
import { tr, useI18n } from "../lib/i18n";
import { writeTextToClipboard } from "../lib/messageCopy";
import { openExternalLink } from "../lib/openRouter";
import type { BrowserTab } from "../lib/workbenchTabs";
import {
  BrowserAgentBar,
  BrowserEdgeResizers,
  BrowserStatusOverlay,
  BrowserToolbar,
  type BrowserEventBanner,
} from "./BrowserTabParts";
import { useBrowserViewport } from "./useBrowserViewport";
import "./BrowserTabView.css";

export { BrowserAgentBar } from "./BrowserTabParts";

function useBrowserEdgeResize(slot: RefObject<HTMLDivElement | null>, enabled: boolean) {
  const [edge, setEdge] = useState<{ left: number; top: number }>();
  useLayoutEffect(() => {
    const node = slot.current;
    if (!node || !enabled) return;
    const measure = () => {
      const { left, top } = node.getBoundingClientRect();
      setEdge({ left, top });
    };
    const resize = new ResizeObserver(measure);
    resize.observe(node);
    window.addEventListener("resize", measure);
    measure();
    return () => {
      resize.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [slot, enabled]);
  return edge;
}

function useBrowserTransientFlags(loading: boolean, navigationId: number | undefined) {
  const [slow, setSlow] = useState(false);
  const [notice, setNotice] = useState<{ text: string; warning?: boolean }>();

  useEffect(() => {
    setSlow(false);
    if (!loading) return;
    const timer = setTimeout(() => setSlow(true), 6000);
    return () => clearTimeout(timer);
  }, [loading, navigationId]);

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(undefined), 1600);
    return () => clearTimeout(timer);
  }, [notice]);

  return { slow, notice, setNotice };
}

function useBrowserTabSync(
  tab: BrowserTab,
  topicId: string,
  supported: boolean,
  address: RefObject<HTMLInputElement | null>,
  onReleased: (id: string) => void,
) {
  const [url, setURL] = useState(tab.url);
  const [state, setState] = useState<BrowserState>();
  const [error, setError] = useState("");
  const [releasing, setReleasing] = useState(false);
  const [controlBusy, setControlBusy] = useState(false);
  const [disconnected, setDisconnected] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);
  const [eventBanner, setEventBanner] = useState<BrowserEventBanner>();
  const fail = useCallback((e: Error) => setError(e.message), []);
  const current = state?.url || tab.url;
  const initial = useRef(tab.url);
  const pinned = useRef(tab.pinned);
  const isManagedRef = useRef(Boolean(tab.owner));
  isManagedRef.current = Boolean(tab.owner || state?.owner);
  const seenDisconnect = useRef(false);
  const stateReady = useRef(false);
  const listSynced = useRef(false);
  const refreshSeq = useRef(0);
  pinned.current = tab.pinned;
  const loading = state?.loading ?? Boolean(current);
  const { slow, notice, setNotice } = useBrowserTransientFlags(loading, state?.navigationId);

  const applyState = useCallback((next: BrowserState) => {
    if (!next.tabId || !browserRevLedger.acceptState(next)) return;
    setState((prev) => mergeBrowserLimitState(prev, next));
  }, []);

  const finishSynced = useCallback(() => {
    if (!seenDisconnect.current || !stateReady.current || !listSynced.current) return;
    seenDisconnect.current = false;
    listSynced.current = false;
    setEventBanner({ kind: "ok", text: tr("已恢复连接 · 归属已同步", "Reconnected · ownership synced") });
  }, []);

  useEffect(() => {
    if (!eventBanner || eventBanner.kind === "error") return;
    const timer = setTimeout(() => setEventBanner(undefined), 4000);
    return () => clearTimeout(timer);
  }, [eventBanner]);

  const refresh = useCallback(() => {
    if (!supported || !initial.current) return;
    const seq = ++refreshSeq.current;
    const req = isManagedRef.current
      ? browserCommand("state", tab.id, { pinned: pinned.current })
      : browserCommand("create", tab.id, { url: initial.current, pinned: pinned.current, topicId }).then((s) =>
          s.limit ? s : browserCommand("state", tab.id, { pinned: pinned.current }),
        );
    void req
      .then((s) => {
        if (seq !== refreshSeq.current) return;
        applyState(s);
        stateReady.current = true;
        setDisconnected(false);
        setReconnecting(false);
        setError("");
        if (seenDisconnect.current && !listSynced.current) setEventBanner({ kind: "ok", text: tr("已恢复连接", "Reconnected") });
        finishSynced();
      })
      .catch((e: Error) => {
        if (seq !== refreshSeq.current) return;
        const bridgeDown = !(e instanceof BrowserCommandError) || e.disconnected;
        if (bridgeDown) {
          seenDisconnect.current = true;
          stateReady.current = false;
          setDisconnected(true);
        } else {
          setDisconnected(false);
        }
        setReconnecting(false);
        fail(e);
      });
  }, [supported, tab.id, topicId, applyState, fail, finishSynced]);

  useEffect(() => {
    if (!supported) return;
    const off = subscribeBrowser({
      browser_state: (s) => {
        if (s.tabId !== tab.id) return;
        setState((prev) => mergeBrowserLimitState(prev, s));
        if (!s.error) setError("");
      },
      browser_closed: (s) => {
        if (s.tabId === tab.id) setEventBanner({ kind: "neutral", text: tr("该标签页已由宿主或会话关闭", "This tab was closed by the host or session") });
      },
      browser_download: (ev) => {
        if (ev.tabId === tab.id) setEventBanner({ kind: "ok", text: tr("已触发文件下载", "File download started") });
      },
      browser_key: (e) => {
        if (e.tabId === tab.id && e.key === "L") { address.current?.focus(); address.current?.select(); }
      },
      disconnect: () => {
        refreshSeq.current++;
        seenDisconnect.current = true;
        stateReady.current = false;
        listSynced.current = false;
        setDisconnected(true);
        setReconnecting(false);
        setEventBanner(undefined);
      },
      reconnect: refresh,
      synced: (tabs) => {
        const matched = tabs?.find((t) => t.tabId === tab.id);
        if (matched) applyState(matched);
        if (seenDisconnect.current) { listSynced.current = true; finishSynced(); }
      },
    });
    refresh();
    return () => { refreshSeq.current++; off(); };
  }, [tab.id, supported, refresh, address, applyState, finishSynced]);

  useEffect(() => {
    initial.current = current;
    if (document.activeElement !== address.current) setURL(current);
  }, [current, address]);

  const notifyKept = (next: BrowserState) => {
    if (!next.limit) {
      setEventBanner({ kind: "ok", text: tr("已转为你的自有标签页，解除自动回收", "Kept as your tab; auto-close disabled") });
    }
  };

  const run = (action: string, target = current) => {
    const seq = refreshSeq.current;
    setError("");
    void browserCommand(action, tab.id, { url: target, pinned: pinned.current, topicId })
      .then((s) => { if (seq === refreshSeq.current && s.tabId) applyState(s); })
      .catch((e: Error) => { if (seq === refreshSeq.current) fail(e); });
  };

  useLayoutEffect(
    () => retryLimitedPage(state?.owner ? undefined : state, (next) => { setState(next); run("create", next.url); }),
    [state, tab.id],
  );

  const runGuarded = async (setBusy: (v: boolean) => void, work: (isCurrent: () => boolean) => Promise<void>) => {
    const seq = refreshSeq.current;
    const isCurrent = () => seq === refreshSeq.current;
    setBusy(true);
    try {
      await work(isCurrent);
    } catch (e) {
      if (isCurrent()) fail(e as Error);
    } finally {
      setBusy(false);
    }
  };

  const runControl = (action: "pause" | "resume" | "keep") => {
    setError("");
    return runGuarded(setControlBusy, async (isCurrent) => {
      const next = await browserControl(action, tab.id);
      if (!isCurrent()) return;
      applyState(next);
      if (action === "keep") notifyKept(next);
    });
  };

  const replacePage = (id: string) => {
    const keepAfter = Boolean(state?.owner);
    return runGuarded(setReleasing, async (isCurrent) => {
      await browserCommand("destroy", id);
      onReleased(id);
      if (!keepAfter) return;
      const next = await browserControl("keep", tab.id);
      if (!isCurrent()) return;
      applyState(next);
      notifyKept(next);
    });
  };

  const cleanManagedTabs = () =>
    runGuarded(setReleasing, async (isCurrent) => {
      const res = await browserCommand("clean_managed", "");
      if (!isCurrent() || browserRevLedger.isStaleRev(tab.id, res.rev)) return;
      setState((prev) => (prev ? { ...prev, rev: res.rev ?? prev.rev, managedCount: res.managedCount ?? 0 } : prev));
      setEventBanner({ kind: "ok", text: tr("已清理未暂停的托管标签页", "Cleaned unpaused managed tabs") });
    });

  const cancelKeep = () => setState((prev) => (prev ? { ...prev, limit: undefined } : prev));
  const reconnect = () => { setReconnecting(true); reconnectDesktopBridge(); };

  return {
    url, setURL, state, error, slow, notice, setNotice, releasing,
    controlBusy, disconnected, reconnecting, eventBanner, setEventBanner,
    fail, current, loading, run, runControl, replacePage, cleanManagedTabs, cancelKeep, reconnect,
  };
}

export function BrowserTabView({
  tab,
  topicId = "",
  agents = [],
  onQuote,
  onReleased,
  onPendingUrl,
  windowFixed,
}: {
  tab: BrowserTab;
  topicId?: string;
  agents?: Agent[];
  windowFixed: boolean;
  onReleased: (id: string) => void;
  onPendingUrl?: (url: string) => void;
  onQuote: (url: string, title: string) => void;
}) {
  const { L } = useI18n();
  const supported = supportsEmbeddedBrowser();
  const address = useRef<HTMLInputElement>(null);
  const {
    url, setURL, state, error, slow, notice, setNotice, releasing,
    controlBusy, disconnected, reconnecting, eventBanner, setEventBanner,
    fail, current, loading, run, runControl, replacePage, cleanManagedTabs, cancelKeep, reconnect,
  } = useBrowserTabSync(tab, topicId, supported, address, onReleased);
  const limit = state?.limit;
  useLayoutEffect(() => {
    if (limit && !state?.owner && current && current !== tab.url) onPendingUrl?.(current);
  }, [limit, state?.owner, current, tab.url, onPendingUrl]);
  const issue = error || state?.error;
  const waiting = loading && ((!state?.canBack && !state?.title) || slow);
  const { slot, covered } = useBrowserViewport(tab.id, supported && !!current && !issue && !waiting && !limit, fail);
  const useEdgeResize = supported && isWindowsDesktopChrome() && !windowFixed;
  const edge = useBrowserEdgeResize(slot, useEdgeResize);

  const external = () => void openExternalLink(current);
  const copy = () => {
    void writeTextToClipboard(current).then((ok) =>
      setNotice(ok ? { text: L("已复制", "Copied") } : { text: L("复制失败", "Copy failed"), warning: true }),
    );
  };

  return (
    <div className="browser-view">
      {useEdgeResize && edge && <BrowserEdgeResizers edge={edge} />}
      <BrowserToolbar
        addressRef={address}
        url={url}
        current={current}
        state={state}
        loading={loading}
        issue={issue}
        limit={limit}
        notice={notice}
        onUrlChange={setURL}
        onRun={run}
        onNotice={setNotice}
        onCopy={copy}
        onQuote={() => {
          onQuote(current, tab.title);
          setNotice({ text: L("已插入输入框", "Inserted into draft") });
        }}
        onExternal={external}
      />
      <BrowserAgentBar
        state={state}
        agents={agents}
        busy={controlBusy}
        disconnected={disconnected}
        reconnecting={reconnecting}
        eventBanner={eventBanner}
        onControl={(action) => void runControl(action)}
        onReconnect={reconnect}
        onDismissBanner={() => setEventBanner(undefined)}
      />
      <div className="browser-slot" ref={slot}>
        {(!supported || limit || issue || slow || !current || waiting || covered) && (
          <BrowserStatusOverlay
            supported={supported}
            limit={limit}
            keepMode={Boolean(state?.owner && limit)}
            managedCount={state?.managedCount}
            issue={issue}
            slow={slow}
            current={current}
            waiting={waiting}
            covered={covered}
            releasing={releasing}
            onReplacePage={(id) => void replacePage(id)}
            onCleanManaged={() => void cleanManagedTabs()}
            onCancelKeep={cancelKeep}
            onRetry={() => run("navigate")}
            onExternal={external}
            onCopy={copy}
          />
        )}
      </div>
    </div>
  );
}
