import {
  api,
  subscribeGlobalEvents,
  type CLIUpdateSnapshot,
  type CLIUpdateStatus,
  type CLIWorkingTopicRef,
} from "./api.ts";
import { relayClient } from "./relayClient.ts";

export interface CLIUpdateViewState {
  snapshot: CLIUpdateSnapshot;
  loaded: boolean;
  dismissed: boolean;
  noticeableCLIs: CLIUpdateStatus[];
  actionError: string;
}

const DEFAULT_SNAPSHOT: CLIUpdateSnapshot = {
  clis: [],
  checking: false,
  updatableCount: 0,
  autoCheck: true,
};

const MIN_FOCUS_REFRESH_MS = 3 * 60_000;
const DIGITS_RE = /^\d+$/;

function splitFirst(s: string, sep: string): [string, string] {
  const idx = s.indexOf(sep);
  if (idx < 0) return [s, ""];
  return [s.slice(0, idx), s.slice(idx + sep.length)];
}

function parseStrictInt(s: string): number | null {
  return DIGITS_RE.test(s) ? Number(s) : null;
}

/** Reports whether version a is strictly newer than version b (mirrors backend cliupdate.Newer). */
export function isVersionNewer(a: string, b: string): boolean {
  const na = a.trim().replace(/^v/, "");
  const nb = b.trim().replace(/^v/, "");
  if (!na || !nb || na === nb) return false;

  const [an, apre] = splitFirst(na, "-");
  const [bn, bpre] = splitFirst(nb, "-");
  const x = an.split(".");
  const y = bn.split(".");
  const maxLen = Math.max(x.length, y.length);
  for (let i = 0; i < maxLen; i++) {
    const p = i < x.length ? (parseStrictInt(x[i]) ?? 0) : 0;
    const q = i < y.length ? (parseStrictInt(y[i]) ?? 0) : 0;
    if (p !== q) return p > q;
  }

  if (apre === bpre) return false;
  if (apre === "") return true;
  if (bpre === "") return false;

  const px = apre.split(".");
  const py = bpre.split(".");
  const minPre = Math.min(px.length, py.length);
  for (let i = 0; i < minPre; i++) {
    const p = parseStrictInt(px[i]);
    const q = parseStrictInt(py[i]);
    if (p !== null && q !== null) {
      if (p !== q) return p > q;
    } else if (px[i] !== py[i]) {
      return px[i] > py[i];
    }
  }
  return px.length > py.length;
}

function mergeDismissedVersions(
  serverMap?: Record<string, string>,
  pendingMap?: Record<string, string>,
): Record<string, string> {
  const merged: Record<string, string> = {};
  const add = (src?: Record<string, string>) => {
    if (!src) return;
    for (const [id, rawVer] of Object.entries(src)) {
      const ver = (rawVer || "").trim();
      if (!id || !ver) continue;
      const prev = merged[id];
      if (!prev || isVersionNewer(ver, prev)) {
        merged[id] = ver;
      }
    }
  };
  add(serverMap);
  add(pendingMap);
  return merged;
}

function isCLIVersionDismissed(
  cli: CLIUpdateStatus,
  dismissedVersions: Record<string, string>,
): boolean {
  const dVer = dismissedVersions[cli.id];
  if (!dVer || !cli.latest) return false;
  return !isVersionNewer(cli.latest, dVer);
}

let state: CLIUpdateViewState = {
  snapshot: DEFAULT_SNAPSHOT,
  loaded: false,
  dismissed: false,
  noticeableCLIs: [],
  actionError: "",
};

// Optimistic in-flight watermarks (at most one per CLI) so stale SSE snapshots cannot flash the pill back.
let pendingDismissed: Record<string, string> = {};

const listeners = new Set<() => void>();
let monitorRefs = 0;
let stopMonitorFn: (() => void) | null = null;
let lastFetchAtMs = 0;
let latestRevision = 0;
let monitorHostId = "";

function emit(): void {
  for (const fn of [...listeners]) fn();
}

function setState(patch: Partial<CLIUpdateViewState>): void {
  state = { ...state, ...patch };
  emit();
}

function computeViewPatch(next: CLIUpdateSnapshot): Pick<CLIUpdateViewState, "dismissed" | "noticeableCLIs"> {
  const clis = next.clis || [];
  const effectiveDismissed = mergeDismissedVersions(next.dismissedVersions, pendingDismissed);
  const updatable = clis.filter((c) => c.installed && c.updateAvailable);
  const noticeableCLIs = updatable.filter((c) => !isCLIVersionDismissed(c, effectiveDismissed));
  const anyBusy =
    Boolean(next.batch?.running) ||
    clis.some((c) => c.state === "installing" || c.state === "updating" || c.state === "verifying");
  const dismissed = Boolean(!anyBusy && updatable.length > 0 && noticeableCLIs.length === 0);
  return { dismissed, noticeableCLIs };
}

function applySnapshot(next: CLIUpdateSnapshot): void {
  // Requests and SSE can complete out of order. Equal revisions may refresh view metadata.
  if (next.revision !== undefined) {
    if (next.revision < latestRevision) return;
    latestRevision = next.revision;
  }
  const { dismissed, noticeableCLIs } = computeViewPatch(next);
  setState({
    snapshot: next,
    loaded: true,
    dismissed,
    noticeableCLIs,
  });
}

export function getCLIUpdateState(): CLIUpdateViewState {
  return state;
}

/** Count of CLI updates to surface in ambient navigation badges and corner reminders. */
export function getCLIUpdateBadgeCount(view: CLIUpdateViewState): number {
  if (!view.snapshot.autoCheck) return 0;
  return view.noticeableCLIs.length;
}

export function subscribeCLIUpdateState(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export async function fetchCLIUpdatesOnce(): Promise<CLIUpdateSnapshot | null> {
  lastFetchAtMs = Date.now();
  try {
    const snap = await api.getCLIUpdates();
    applySnapshot(snap);
    return snap;
  } catch {
    return null;
  }
}

export async function checkCLIUpdatesNow(force = true): Promise<CLIUpdateSnapshot | null> {
  setState({ actionError: "" });
  try {
    const snap = await api.checkCLIUpdates(force);
    applySnapshot(snap);
    return snap;
  } catch (err) {
    setState({ actionError: err instanceof Error ? err.message : String(err) });
    return null;
  }
}

export async function setCLIAutoCheck(enabled: boolean): Promise<void> {
  setState({ actionError: "" });
  const saved = await api.setCLIUpdateAutoCheck(enabled);
  setState({
    snapshot: { ...state.snapshot, autoCheck: saved.enabled },
  });
}

export async function upgradeOneCLI(
  id: string,
  force = false,
): Promise<{ ok: true } | { ok: false; workingTopics: CLIWorkingTopicRef[]; error: string }> {
  setState({ actionError: "" });
  try {
    const res = await api.upgradeCLI(id, force);
    if (!res.ok) {
      return res;
    }
    applySnapshot(res.snapshot);
    return { ok: true };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    setState({ actionError: msg });
    return { ok: false, workingTopics: [], error: msg };
  }
}

export async function upgradeAllCLIsNow(force = false): Promise<void> {
  setState({ actionError: "" });
  try {
    const snap = await api.upgradeAllCLIs(force);
    applySnapshot(snap);
  } catch (err) {
    setState({ actionError: err instanceof Error ? err.message : String(err) });
  }
}

export async function installOneCLI(
  id: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  setState({ actionError: "" });
  try {
    const snap = await api.installCLI(id);
    applySnapshot(snap);
    return { ok: true };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    setState({ actionError: msg });
    return { ok: false, error: msg };
  }
}

export async function cancelOneCLI(
  id: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  setState({ actionError: "" });
  try {
    const snap = await api.cancelCLIUpdate(id);
    applySnapshot(snap);
    return { ok: true };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    setState({ actionError: msg });
    return { ok: false, error: msg };
  }
}

export async function dismissCLIUpdateNotice(): Promise<void> {
  const versions: Record<string, string> = {};
  for (const c of state.noticeableCLIs) {
    const ver = (c.latest || "").trim();
    if (c.id && ver) {
      versions[c.id] = ver;
    }
  }
  if (Object.keys(versions).length === 0) {
    setState({ dismissed: true, noticeableCLIs: [] });
    return;
  }

  pendingDismissed = mergeDismissedVersions(pendingDismissed, versions);
  const { dismissed, noticeableCLIs } = computeViewPatch(state.snapshot);
  setState({ dismissed, noticeableCLIs });

  try {
    const snap = await api.dismissCLIUpdates(versions);
    const nextPending: Record<string, string> = {};
    const serverDismissed = snap.dismissedVersions || {};
    for (const [id, pVer] of Object.entries(pendingDismissed)) {
      const sVer = serverDismissed[id];
      const sent = versions[id];
      const ackedByServer = Boolean(sVer && !isVersionNewer(pVer, sVer));
      const sameAsSent = Boolean(sent && !isVersionNewer(pVer, sent));
      if (!ackedByServer && !sameAsSent) {
        nextPending[id] = pVer;
      }
    }
    pendingDismissed = nextPending;
    applySnapshot(snap);
  } catch {
    // Keep optimistic suppression for the rest of this session if persistence fails transiently.
  }
}

/** Test-only reset helper. */
export function resetCLIUpdateForTest(): void {
  lastFetchAtMs = 0;
  latestRevision = 0;
  monitorHostId = "";
  pendingDismissed = {};
  state = {
    snapshot: DEFAULT_SNAPSHOT,
    loaded: false,
    dismissed: false,
    noticeableCLIs: [],
    actionError: "",
  };
  emit();
}

export function startCLIUpdateMonitor(): () => void {
  monitorRefs += 1;
  if (monitorRefs > 1 && stopMonitorFn) {
    return () => {
      monitorRefs = Math.max(0, monitorRefs - 1);
      if (monitorRefs === 0 && stopMonitorFn) {
        stopMonitorFn();
        stopMonitorFn = null;
      }
    };
  }

  const nextHostId = relayClient.getActiveHostId();
  if (monitorHostId !== nextHostId) {
    monitorHostId = nextHostId;
    lastFetchAtMs = 0;
    latestRevision = 0;
    pendingDismissed = {};
    state = {
      snapshot: DEFAULT_SNAPSHOT,
      loaded: false,
      dismissed: false,
      noticeableCLIs: [],
      actionError: "",
    };
    emit();
  }

  void fetchCLIUpdatesOnce();

  const unsubGlobal = subscribeGlobalEvents({
    onCLIUpdateState: (snap) => applySnapshot(snap),
    onCLIUpdateAutoCheck: (enabled) => {
      setState({ snapshot: { ...state.snapshot, autoCheck: enabled } });
    },
    onReconnect: () => {
      void fetchCLIUpdatesOnce();
    },
  });

  const onVisible = () => {
    if (document.visibilityState !== "visible") return;
    if (Date.now() - lastFetchAtMs >= MIN_FOCUS_REFRESH_MS) {
      void fetchCLIUpdatesOnce();
    }
  };
  document.addEventListener("visibilitychange", onVisible);
  window.addEventListener("focus", onVisible);

  stopMonitorFn = () => {
    unsubGlobal();
    document.removeEventListener("visibilitychange", onVisible);
    window.removeEventListener("focus", onVisible);
  };

  return () => {
    monitorRefs = Math.max(0, monitorRefs - 1);
    if (monitorRefs === 0 && stopMonitorFn) {
      stopMonitorFn();
      stopMonitorFn = null;
    }
  };
}
