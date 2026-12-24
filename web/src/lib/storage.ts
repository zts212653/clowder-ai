import type { StorageEntry, StorageSnapshot, WorktreeCleanupResult } from "./api";

type StorageRow = StorageEntry & { canReveal?: boolean };

export function canRevealStorage(e: StorageRow, cached?: boolean) {
  if (cached || e.pathExists === false) return false;
  if (e.group === "cli" && e.sizeState === "unmeasured") return false;
  return e.canReveal ?? (!e.unreadableCount || !!e.dirs);
}

export function isEntryCached(e: StorageEntry, snapshot?: StorageSnapshot): boolean {
  if (typeof e.cached === "boolean") return e.cached;
  const groupCached = snapshot?.groups?.[e.group]?.cached;
  if (typeof groupCached === "boolean") return groupCached;
  return Boolean(snapshot?.cached);
}

export function isGroupCached(group: string, items: StorageEntry[], snapshot?: StorageSnapshot): boolean {
  const meta = snapshot?.groups?.[group];
  if (meta && typeof meta.cached === "boolean") return meta.cached;
  if (items.length) return items.every(e => isEntryCached(e, snapshot));
  return Boolean(snapshot?.cached);
}

export function aggregateStorage(entries: StorageEntry[]) {
  const rows: StorageRow[] = [];
  const groups = new Map<string, StorageRow>();
  for (const e of entries) {
    if (e.group !== "clowder" || (e.category !== "memory" && e.category !== "config")) {
      rows.push(e);
      continue;
    }
    let row = groups.get(e.category);
    if (!row) {
      row = { ...e, canReveal: false, bytes: 0, files: 0, skippedCount: 0, unreadableCount: 0, topChildren: [],
        cleanKind: "", cleanTargetId: "", sizeState: "complete" };
      groups.set(e.category, row);
      rows.push(row);
    }
    const incomplete = e.sizeState === "partial" || e.sizeState === "unmeasured";
    if (!e.skippedCount && !e.unreadableCount && (!row.canReveal || incomplete)) {
      row.path = e.path;
      row.canReveal = true;
    }
    if (e.cached === false) row.cached = false;
    row.bytes += e.bytes;
    if (row.sizeState === "unmeasured" && row.bytes) row.sizeState = "partial";
    row.files += e.files;
    row.skippedCount += e.skippedCount;
    row.unreadableCount += e.unreadableCount;
    if (incomplete) {
      row.sizeState = row.bytes ? "partial" : e.sizeState;
    }
    row.topChildren?.push({ name: e.path.split(/[\\/]/).pop() || e.path, bytes: e.bytes, sizeState: e.sizeState });
  }
  return rows;
}

export function isOpenPRWorktree(e: StorageEntry) {
  return e.group === "worktrees" && e.pr?.state === "OPEN";
}

export function isCleanableEntry(e: StorageEntry, snap?: StorageSnapshot) {
  return Boolean(e.cleanKind && e.cleanTargetId && !e.singleOnly && !isOpenPRWorktree(e) && !isEntryCached(e, snap));
}

export function isReviewEntry(e: StorageEntry, snap?: StorageSnapshot) {
  return Boolean(e.cleanKind && e.cleanTargetId && e.singleOnly && !isOpenPRWorktree(e) && !isEntryCached(e, snap));
}

export function cleanableStorageCount(entries: StorageEntry[], snap?: StorageSnapshot) {
  return entries.filter(e => isCleanableEntry(e, snap)).length;
}

export const activeCleanableStorageCount = cleanableStorageCount;

export function reviewStorageCount(entries: StorageEntry[], snap?: StorageSnapshot) {
  return entries.filter(e => isReviewEntry(e, snap)).length;
}

export function buildCleanupReceipt(targets: StorageEntry[], results: WorktreeCleanupResult[], total = targets.length, uncertain = false) {
  const names = new Map(targets.map(e => [e.cleanTargetId, e]));
  const kept = results.filter(r => r.removed && r.branchStatus === "kept")
    .map(r => ({ name: names.get(r.targetId)?.name ?? "", result: r }));
  const skipped = results.filter(r => !r.removed).map(r => ({
    ...r, path: names.get(r.targetId)?.path ?? "", bytes: names.get(r.targetId)?.bytes ?? 0,
  }));
  return { total, uncertain, removed: results.length - skipped.length, skipped, kept, remaining: total - results.length };
}

export function shellCleanupCounts(entries: StorageEntry[], snapshot?: StorageSnapshot): { removable: number; cached: number } {
  let removable = 0;
  let cached = 0;
  for (const e of entries) {
    if (e.cleanKind !== "untracked_shell") continue;
    if (isEntryCached(e, snapshot)) cached++;
    else if (e.cleanTargetId) removable++;
  }
  return { removable, cached };
}

export function storageRows(entries: StorageEntry[], group: string, query: string, only: boolean | "review", snap?: StorageSnapshot) {
  const term = query.trim().toLowerCase();
  return entries.filter(e => (!group || e.group === group) && (!only || (only === "review" ? isReviewEntry(e, snap) : isCleanableEntry(e, snap)))
    && (!term || [e.name, e.path, e.category].some(text => text.toLowerCase().includes(term))
      || ((e.category === "memory" || e.category === "config") && e.topChildren?.some(c => c.name.toLowerCase().includes(term)))))
    .sort((a, b) => b.bytes - a.bytes);
}

export function mergedWorktrees(rows: StorageEntry[], snap?: StorageSnapshot) {
  return rows.filter(e => e.group === "worktrees" && isCleanableEntry(e, snap) && e.projectId);
}

export function storageSize(bytes: number) {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let index = 0;
  while (bytes >= 1024 && index < units.length - 1) {
    bytes /= 1024;
    index++;
  }
  return Number(bytes.toFixed(1)) + " " + units[index];
}

export function storageRepos(items: StorageEntry[]) {
  const repos = new Map<string, StorageEntry[]>();
  for (const item of items) {
    const key = item.repoPath || "";
    const list = repos.get(key);
    if (list) list.push(item);
    else repos.set(key, [item]);
  }
  return repos;
}

export function canPrioritize(e: StorageEntry) {
  return e.pathExists !== false && !e.orphan && e.group !== "cli" && (e.sizeState === "unmeasured" || e.sizeState === "partial");
}

export function groupSize(entries: StorageEntry[], bytes: number, unknown: string) {
  if (entries.length && entries.every(e => e.sizeState === "unmeasured")) return unknown;
  return (entries.some(e => e.sizeState === "partial" || e.sizeState === "unmeasured") ? "≥ " : "") + storageSize(bytes);
}

export function cleanupReason(code?: string) {
  return code === "cleaning_busy" || code === "scanning_busy" || code === "stale_target" ? code : "check_failed";
}

export function storageUpdate(prev: StorageSnapshot | undefined, next: StorageSnapshot) {
  if (next.cleanup && !next.entries?.length) return prev;
  if (
    next.status === "scanning" &&
    prev?.entries?.length &&
    (!next.entries || prev.scannedAt || prev.cached || prev.status === "done" || prev.entries.some(e => e.cleanTargetId))
  ) {
    const scan = next.scan ?? (next.files || next.bytes || next.current ? { current: next.current, files: next.files, bytes: next.bytes } : prev.scan);
    return { ...prev, status: "scanning" as const, error: "", current: next.current || prev.current, scan };
  }
  return next;
}

export function applyStorageScanEvent(
  state: { revision: number; snapshot?: StorageSnapshot },
  next: StorageSnapshot,
  onProgress?: (next: StorageSnapshot) => void,
) {
  if (next.cleanup && !next.entries?.length) return state;
  // Lightweight scanning progress events never carry full entries and must NOT
  // bump revision; otherwise an in-flight auto-scan HTTP response with the cached
  // snapshot would be discarded and leave the initial screen empty.
  if (next.status === "scanning" && !next.entries) {
    onProgress?.(next);
    return state;
  }
  if (next.status === "scanning" && next.scan) onProgress?.(next);
  return { revision: state.revision + 1, snapshot: storageUpdate(state.snapshot, next) };
}

export function storageErrorKey(snapshot?: StorageSnapshot): string {
  return snapshot?.error ? `${snapshot.status}:${snapshot.error}` : "";
}

export function isStorageErrorVisible(hasSummary: boolean, snapshot: StorageSnapshot | undefined, dismissedError: string): boolean {
  return Boolean(hasSummary && snapshot?.status === "error" && storageErrorKey(snapshot) !== dismissedError);
}

export function worktreeLabel(e: StorageEntry, fallback: string, L: (zh: string, en: string) => string) {
  if (e.prNumber) return L("已合入 #", "Merged #") + e.prNumber;
  const pr = e.pr;
  if (!pr) return fallback;
  const state = { OPEN: L("进行中", "Open"), MERGED: L("已合入", "Merged"), CLOSED: L("已关闭", "Closed") }[pr.state];
  const detail = pr.different ? L("当前提交不同", "Different HEAD") :
    pr.state === "MERGED" && e.lifecycle === "unmerged" ? L("当前主线未核实", "Unverified on main") : "";
  return [e.lifecycle === "dirty" && fallback, state + " #" + pr.number, detail].filter(Boolean).join(" · ");
}

type Progress = NonNullable<StorageSnapshot["cleanup"]>;
type Receipt = ReturnType<typeof buildCleanupReceipt>;
type Task = {
  origin: "local" | "recovered";
  total: number;
  progress: Progress;
  targets?: StorageEntry[];
};
type CleanupState =
  | { kind: "idle" }
  | ({ kind: "running" } & Task)
  | { kind: "uncertain"; receipt: Receipt; group?: string; baseline?: ScanBaseline }
  | { kind: "settled"; receipt: Receipt; settledIds: Set<string> };

type ScanBaseline = { scannedAt?: string; groups: Record<string, string | undefined> };

function scanBaseline(snapshot?: StorageSnapshot): ScanBaseline | undefined {
  if (!snapshot?.scannedAt && !snapshot?.groups) return undefined;
  const groups = Object.entries(snapshot.groups ?? {}).map(([key, meta]) => [key, meta.scannedAt]);
  return { scannedAt: snapshot.scannedAt, groups: Object.fromEntries(groups) };
}

function verifiedScan(snapshot: StorageSnapshot, baseline?: ScanBaseline, group?: string) {
  if (!baseline) return false;
  const newer = (stamp?: string, before = baseline.scannedAt) =>
    Boolean(stamp && before && Date.parse(stamp) > Date.parse(before));
  const keys = new Set([...Object.keys(baseline.groups), ...Object.keys(snapshot.groups ?? {})]);
  if (!keys.size) return newer(snapshot.scannedAt);
  const required = group ? [group] : [...keys].filter(key => key !== "cli");
  return required.length > 0 && required.every(key => {
    const meta = snapshot.groups?.[key];
    return meta && !meta.cached && newer(meta.scannedAt, baseline.groups[key]);
  });
}

// Recovery uses the server's ordered progress, never the post-cleanup directory list.
function matchesResults(task: Task, results: WorktreeCleanupResult[]) {
  if (!results.length || results.length > task.total) return false;
  if (task.origin === "local") return results.every((r, i) => r.targetId === task.targets?.[i].cleanTargetId);
  const { completed, currentTargetId, removed, skipped } = task.progress;
  return !!currentTargetId && completed < results.length && completed === removed + skipped
    && results[completed].targetId === currentTargetId
    && results.slice(0, completed).filter(r => r.removed).length === removed;
}

export function createCleanupStore() {
  let state: CleanupState = { kind: "idle" };
  let latest: StorageSnapshot | undefined;
  let lastBaseline: ScanBaseline | undefined;
  let failures = new Map<string, Receipt["skipped"][number]>();
  const listeners = new Set<() => void>();
  function publish(next: CleanupState) {
    state = next;
    listeners.forEach(fn => fn());
  }

  function start(origin: Task["origin"], progress: Progress, targets?: StorageEntry[]) {
    publish({ kind: "running", origin, progress, targets, total: progress.total });
  }

  function disconnected(trigger?: StorageSnapshot) {
    if (state.kind !== "running") return;
    const { origin, targets, progress, total } = state;
    const matches = (e: StorageEntry) => (progress.currentTargetId && e.cleanTargetId === progress.currentTargetId)
      || (progress.currentPath && e.path === progress.currentPath);
    const group = origin === "local" ? targets?.[0]?.group
      : (targets?.find(matches) ?? latest?.entries?.find(matches))?.group;
    publish({ kind: "uncertain", group, baseline: scanBaseline(trigger) ?? lastBaseline ?? scanBaseline(latest),
      receipt: buildCleanupReceipt([], [], total, true) });
  }

  function settle(results: WorktreeCleanupResult[]) {
    if (state.kind !== "running") return;
    const settledIds = new Set(results.map(r => r.targetId));
    if (settledIds.size !== results.length || results.some(r => !r.targetId) || !matchesResults(state, results)) return disconnected();
    const receipt = buildCleanupReceipt(state.targets ?? latest?.entries ?? [], results, state.total);
    failures = new Map(failures);
    for (const r of receipt.skipped) if (r.path) failures.set(r.path, r);
    publish({ kind: "settled", receipt, settledIds });
  }

  function reset() {
    failures = new Map();
    publish({ kind: "idle" });
  }

  function update(snapshot: StorageSnapshot) {
    const { cleanup, cleanupResults, entries, status } = snapshot;
    // Lightweight scan events retain the previous inventory timestamps even without entries.
    const baseline = !cleanup ? scanBaseline(snapshot) : undefined;
    if (baseline) lastBaseline = baseline;
    if (state.kind === "uncertain") {
      if (cleanup || cleanupResults) return;
      const done = status === "done" && !snapshot.cached && entries;
      if (!state.baseline) {
        state.baseline = baseline;
        if (done) latest = snapshot;
      } else if (done && verifiedScan(snapshot, state.baseline, state.group)) {
        latest = snapshot;
        reset();
      }
      return;
    }
    if (entries?.length || (!cleanup && entries)) latest = snapshot;
    if (cleanupResults) return settle(cleanupResults);
    if (!cleanup) {
      if (state.kind === "running" && state.origin === "recovered" && (entries || status)) disconnected(snapshot);
      return;
    }
    if (state.kind === "settled" && (!cleanup.currentTargetId || state.settledIds.has(cleanup.currentTargetId))) return;
    if (state.kind !== "running") return start("recovered", cleanup, latest?.entries ?? undefined);
    if (cleanup.total !== state.total || cleanup.completed < state.progress.completed) return;
    if (state.origin === "recovered" && entries?.length) return start("recovered", cleanup, entries);
    publish({ ...state, progress: cleanup });
  }

  return {
    get: () => state.kind === "running" ? state.progress : undefined,
    busy: () => state.kind === "running",
    receipt: () => "receipt" in state ? state.receipt : undefined,
    failures: () => failures,
    settle, update, disconnected, reset,
    begin(targets: StorageEntry[]) {
      if (state.kind === "running" || state.kind === "uncertain") return;
      start("local", { phase: "checking", total: targets.length, completed: 0, removed: 0, skipped: 0,
        currentPath: targets[0].path, currentTargetId: targets[0].cleanTargetId }, targets);
    },
    dismiss(path?: string) {
      if (path) {
        failures = new Map(failures);
        failures.delete(path);
      }
      if (!path && state.kind === "uncertain") return;
      if (!path || (state.kind === "settled" && state.receipt.skipped.some(r => r.path === path))) publish({ kind: "idle" });
      else publish(state);
    },
    subscribe(fn: () => void) {
      listeners.add(fn);
      return () => { listeners.delete(fn); };
    },
  };
}
