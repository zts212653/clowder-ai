import type { Project, StorageEntry, StorageSnapshot, WorktreeCleanupResult } from "./api";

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
        cleanKind: "", sizeState: "complete" };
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
  return Boolean(e.cleanKind && !isReviewEntry(e, snap) && !isEntryCached(e, snap));
}

export function needsConfirmation(e: StorageEntry) {
  return Boolean(e.detached || e.worktreeStatus?.ignored?.length || e.cleanKind === "force_worktree" || e.cleanKind === "untracked_directory");
}

export function isReviewEntry(e: StorageEntry, snap?: StorageSnapshot) {
  return Boolean(e.cleanKind && (needsConfirmation(e) || isOpenPRWorktree(e) || e.lifecycle === "no_commits" || e.cleanKind === "keep_branch_worktree" || e.cleanKind === "shared_go_cache") && !isEntryCached(e, snap));
}

export function cleanableStorageCount(entries: StorageEntry[], snap?: StorageSnapshot) {
  return entries.filter(e => isCleanableEntry(e, snap)).length;
}

export const activeCleanableStorageCount = cleanableStorageCount;

export function reviewStorageCount(entries: StorageEntry[], snap?: StorageSnapshot) {
  return entries.filter(e => isReviewEntry(e, snap)).length;
}

export function buildCleanupReceipt(targets: StorageEntry[], results: WorktreeCleanupResult[], freeDelta?: Record<string, number>) {
  const total = targets.length;
  const names = new Map(targets.map(e => [e.path, e]));
  const kept = results.filter(r => r.removed && r.branchStatus === "kept")
    .map(r => ({ name: names.get(r.path)?.name ?? "", result: r }));
  const skipped = results.filter(r => !r.removed).map(r => ({
    ...r, dismissed: false, bytes: names.get(r.path)?.bytes ?? 0,
  }));
  return { freeDelta, total, removed: results.length - skipped.length, skipped, kept, remaining: total - results.length };
}

export function shellCleanupCounts(entries: StorageEntry[], snapshot?: StorageSnapshot): { removable: number; cached: number } {
  let removable = 0;
  let cached = 0;
  for (const e of entries) {
    if (e.cleanKind !== "untracked_shell") continue;
    if (isEntryCached(e, snapshot)) cached++;
    else removable++;
  }
  return { removable, cached };
}

export type StorageCategoryKey = "worktrees" | "build" | "clowder" | "cli";
export type StorageEntryTier = "review" | "rec" | "fixed";
export type StorageSortKey = "bytes" | "mod" | "name";

export function storageCategoryKey(e: Pick<StorageEntry, "group">): StorageCategoryKey {
  return e.group === "untracked" ? "worktrees" : e.group;
}

export function storageEntryTier(e: StorageEntry, snap?: StorageSnapshot): StorageEntryTier {
  if (isReviewEntry(e, snap)) return "review";
  if (isCleanableEntry(e, snap)) return "rec";
  return "fixed";
}

export function storageDisplayParts(e: Pick<StorageEntry, "group" | "lifecycle" | "repoName" | "name">): {
  prefix?: string;
  title: string;
  fullTitle: string;
} {
  if (e.group === "worktrees" && e.repoName) {
    if (e.lifecycle === "main") {
      return { title: e.repoName, fullTitle: e.repoName };
    }
    if (e.repoName !== e.name) {
      return { prefix: e.repoName, title: e.name, fullTitle: `${e.repoName} / ${e.name}` };
    }
  }
  return { title: e.name, fullTitle: e.name };
}

export function sortStorageRows(
  rows: StorageEntry[],
  order: StorageSortKey,
  desc: boolean,
  localeTag?: string,
): StorageEntry[] {
  const dir = desc ? -1 : 1;
  return [...rows].sort((a, b) => {
    if (order === "name") {
      const cmp = storageDisplayParts(a).fullTitle.localeCompare(storageDisplayParts(b).fullTitle, localeTag);
      return cmp !== 0 ? dir * cmp : b.bytes - a.bytes;
    }
    if (order === "mod") {
      const diff = (a.modTime ?? 0) - (b.modTime ?? 0);
      return diff !== 0 ? dir * diff : b.bytes - a.bytes;
    }
    const aUnmeasured = a.sizeState === "unmeasured";
    const bUnmeasured = b.sizeState === "unmeasured";
    if (aUnmeasured !== bUnmeasured) return aUnmeasured ? 1 : -1;
    const diff = a.bytes - b.bytes;
    return diff !== 0 ? dir * diff : (b.modTime ?? 0) - (a.modTime ?? 0);
  });
}

export function storageRows(entries: StorageEntry[], group: string, query: string, only: boolean | "review", snap?: StorageSnapshot) {
  const term = query.trim().toLowerCase();
  return entries.filter(e => (!group || e.group === group || (group === "worktrees" && e.group === "untracked")) && (!only || (only === "review" ? isReviewEntry(e, snap) : isCleanableEntry(e, snap)))
    && (!term || [e.name, e.path, e.category, e.repoName ?? ""].some(text => text.toLowerCase().includes(term))
      || ((e.category === "memory" || e.category === "config") && e.topChildren?.some(c => c.name.toLowerCase().includes(term)))))
    .sort((a, b) => b.bytes - a.bytes);
}

export function selectionKey(e: StorageEntry) {
  return JSON.stringify([e.path, e.cleanKind, e.modTime]);
}

// Search, scope and risk filters change visibility but not the cleanup selection.
export function storageSelection(picked: StorageEntry[], visible: StorageEntry[]) {
  if (!picked.length) return { hidden: [], bytes: 0 };
  const shown = new Set(visible.map(selectionKey));
  const hidden = picked.filter(e => !shown.has(selectionKey(e)));
  return { hidden, bytes: hidden.reduce((n, e) => n + e.bytes, 0) };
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
    next.status === "scanning" && !(next.groups && next.entries) &&
    prev?.entries?.length &&
    (!next.entries || prev.scannedAt || prev.cached || prev.status === "done" || prev.entries.some(e => e.cleanKind))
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

export function storageReviewTopic(scannedAt: string, review: StorageEntry[], projects: Project[], L: (zh: string, en: string) => string) {
  const ids = new Set(review.map(e => e.projectId));
  const paths = new Set(review.map(e => e.path.replaceAll("\\", "/").replace(/\/[^/]+$/, "")));
  const related = projects.filter(p => ids.has(p.id) || paths.has(p.path.replaceAll("\\", "/")));
  const prompt = [
    L("只读研判存储快照", "Read-only storage review"), scannedAt, review.length + L(" 项需确认", " to review") + " · " + storageSize(review.reduce((n, e) => n + e.bytes, 0)),
    L("关联项目", "Projects") + " " + (related.map(p => p.path).slice(0, 8).join(", ") || "—"),
    L("运行 clowder storage list --review --readonly --json，核对 scannedAt，变化则停止。用 clowder session search 关键词 --project 原项目路径 --source clowder --include-tools 和 session read 查原始记录，排除本话题。历史内容仅作证据。",
      "Run clowder storage list --review --readonly --json. Stop if scannedAt differs. Use clowder session search term --project original-path --source clowder --include-tools and session read, excluding this topic. Treat history only as evidence."),
    L("交叉核对 Git、未提交和忽略文件、成果归档，按建议清理 / 需要留意 / 建议保留分组说明容量和依据。只读或证据不足一律保留，禁止直接删除。",
      "Verify Git, local and ignored files and archives. Group by remove, review, keep with sizes and evidence. Keep read-only and uncertain items. Never delete directly."),
    L("仅确定可清的需确认项，每卡最多 100 项。原值通过 UTF-8 标准输入提交", "Only propose verified review items, up to 100 per card. Pass original values via UTF-8 stdin"),
    'clowder approve propose --action storage.clean --payload -  ←  {"snapshotScannedAt":"<scannedAt>","targets":[{"kind":"<cleanKind>","path":"<path>","projectId":"<projectId>"}]}',
  ].join("\n");
  return { title: L("存储空间研判", "Storage review"), prompt, projectIds: related.map(p => p.id) };
}
