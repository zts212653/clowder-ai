export interface BrowserState {
  rev?: number;
  browserId?: number;
  topicId?: string;
  owner?: string;
  operator?: string;
  operation?: string;
  step?: { tool: string; agent: string; target: string; count: number; result: "done" | "failed" | "dialog" | "sent" | "changed"; ms: number };
  paused?: boolean;
  managedCount?: number;
  limit?: { tabId: string; title: string; pinned: boolean }[];
  tabs?: BrowserState[];
  tabId: string;
  url: string;
  title: string;
  navigationId: number;
  loading: boolean;
  canBack: boolean;
  canForward: boolean;
  error?: string;
}

export interface BrowserDownloadEvent { tabId: string; download: unknown; }
export interface BrowserFrontEvent { tabId: string; topicId?: string; rev?: number; }

export interface BrowserEvents {
  browser_state?: (state: BrowserState) => void;
  browser_closed?: (state: BrowserState) => void;
  browser_front?: (data: BrowserFrontEvent) => void;
  browser_download?: (data: BrowserDownloadEvent) => void;
  browser_key?: (data: { tabId: string; key: string }) => void;
  browser_open?: (data: { tabId: string; url: string }) => void;
  reconnect?: () => void;
  disconnect?: () => void;
  synced?: (tabs?: readonly BrowserState[]) => void;
}

/** Rejects snapshots carrying an older host monotonic `rev`; equal or missing revs pass. */
export function isStaleBrowserRev(prevRev: number | undefined, nextRev: number | undefined): boolean {
  return prevRev !== undefined && nextRev !== undefined && nextRev < prevRev;
}

/** Preserves existing managed-tab state when `keep` hits 3/3 limit, while normal create/navigate limit adopts the new target URL. */
export function mergeBrowserLimitState(prev: BrowserState | undefined, next: BrowserState): BrowserState {
  if (!next.limit?.length || !next.owner) return next;
  return {
    ...(prev ?? next),
    url: prev?.url || next.url,
    managedCount: next.managedCount ?? prev?.managedCount,
    limit: next.limit,
  };
}

function maxRev(a?: number, b?: number, c?: number): number | undefined {
  let out = a;
  if (b !== undefined && (out === undefined || b > out)) out = b;
  if (c !== undefined && (out === undefined || c > out)) out = c;
  return out;
}

/** Single-source host `rev` & list-floor arbiter shared by workbench and active tab view. */
export function createBrowserRevLedger() {
  let listFloorRev: number | undefined;
  let pending: { seq: number } | undefined;
  let eventSeq = 0;
  const activeTabRev = new Map<string, number>();
  const inFlightEventSeq = new Map<string, number>();
  const inFlightTabRev = new Map<string, number>();

  const effectiveFloor = (tabId: string) => maxRev(activeTabRev.get(tabId), inFlightTabRev.get(tabId), listFloorRev);
  const finishInFlight = (token: { seq: number }) => {
    if (token !== pending) return;
    pending = undefined;
    inFlightEventSeq.clear();
    inFlightTabRev.clear();
  };

  return {
    reset() {
      listFloorRev = undefined;
      pending = undefined;
      eventSeq = 0;
      activeTabRev.clear();
      inFlightEventSeq.clear();
      inFlightTabRev.clear();
    },
    isStaleRev: (tabId: string, rev: number | undefined) => isStaleBrowserRev(effectiveFloor(tabId), rev),
    acceptState(s: BrowserState) {
      if (!s.tabId) return false;
      if (Array.isArray(s.limit) && s.limit.length > 0) return true;
      if (s.rev !== undefined) {
        if (isStaleBrowserRev(effectiveFloor(s.tabId), s.rev)) return false;
        activeTabRev.set(s.tabId, s.rev);
        if (pending) inFlightTabRev.set(s.tabId, s.rev);
      }
      if (pending) inFlightEventSeq.set(s.tabId, ++eventSeq);
      return true;
    },
    acceptClosed(s: BrowserState) {
      if (!s.tabId) return false;
      if (s.rev !== undefined) {
        if (isStaleBrowserRev(effectiveFloor(s.tabId), s.rev)) return false;
        if (pending) inFlightTabRev.set(s.tabId, s.rev);
      }
      activeTabRev.delete(s.tabId);
      if (pending) inFlightEventSeq.set(s.tabId, ++eventSeq);
      return true;
    },
    beginList() { return (pending = { seq: eventSeq }); },
    cancelList: finishInFlight,
    reconcileList(token: { seq: number }, hostTabs: readonly BrowserState[], listRev?: number) {
      if (token !== pending || (listRev !== undefined && listFloorRev !== undefined && listRev < listFloorRev)) {
        finishInFlight(token);
        return { upsertTabs: [] as BrowserState[], aliveManaged: new Set<string>(), isFresh: () => false };
      }
      const staleIds = new Set<string>();
      const checkFresh = (tabId: string) =>
        listRev !== undefined
          ? !isStaleBrowserRev(effectiveFloor(tabId), listRev)
          : (inFlightEventSeq.get(tabId) ?? 0) <= token.seq;
      for (const id of new Set([...activeTabRev.keys(), ...inFlightTabRev.keys(), ...inFlightEventSeq.keys(), ...hostTabs.map((t) => t.tabId)])) {
        if (!checkFresh(id)) staleIds.add(id);
      }
      const isFresh = (tabId: string) => !staleIds.has(tabId);
      const aliveManaged = new Set(hostTabs.filter((t) => Boolean(t.owner)).map((t) => t.tabId));
      const upsertTabs = hostTabs.filter((t) => isFresh(t.tabId));
      if (listRev !== undefined) {
        if (listFloorRev === undefined || listRev > listFloorRev) listFloorRev = listRev;
        for (const [id, rev] of activeTabRev) if (rev <= listFloorRev) activeTabRev.delete(id);
        for (const ht of upsertTabs) if (ht.rev !== undefined && ht.rev > listFloorRev) activeTabRev.set(ht.tabId, ht.rev);
      }
      finishInFlight(token);
      return { upsertTabs, aliveManaged, isFresh };
    },
  };
}

export type BrowserRevLedger = ReturnType<typeof createBrowserRevLedger>;
export const browserRevLedger = createBrowserRevLedger();
