import { useCallback, useState, useSyncExternalStore } from "react";
import { relayClient } from "./relayClient.ts";

export const APPROVAL_DRAFT_STORAGE_KEY = "clowder-approval-drafts-v1";
export const MAX_APPROVAL_DRAFTS = 100;
const FLUSH_DEBOUNCE_MS = 120;
const FLUSH_EVENTS = ["pagehide", "beforeunload", "blur"] as const;

export interface ApprovalDraft {
  pickedOptId?: string;
  customNote?: string;
  rejectReason?: string;
  rejectOpen?: boolean;
  updatedAt: number;
}

type DraftPatch = Partial<Omit<ApprovalDraft, "updatedAt">>;
type DraftMap = Map<string, ApprovalDraft>;

const cache: DraftMap = new Map();
const dirtyKeys = new Set<string>();
const listeners = new Map<string, Set<() => void>>();
let hydrated = false;
let listenersInstalled = false;
let flushTimer: ReturnType<typeof setTimeout> | null = null;

function getStorage(): Storage | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

export function resolveApprovalDraftKey(approvalId: string, hostId?: string): string {
  if (!approvalId) return "";
  let scope = "";
  if (hostId !== undefined && hostId !== "") scope = hostId;
  else if (relayClient.isRemoteMode()) {
    const active = relayClient.getActiveHostId();
    if (!active) return "";
    scope = active;
  }
  return JSON.stringify([scope, approvalId]);
}

export function isDraftEmpty(d: DraftPatch | null | undefined): boolean {
  return !d || (d.pickedOptId === undefined && !d.customNote && !d.rejectReason && !d.rejectOpen);
}

function normalizeDraft(raw: unknown): ApprovalDraft | null {
  if (!raw || typeof raw !== "object") return null;
  const src = raw as Record<string, unknown>;
  const draft: ApprovalDraft = {
    updatedAt: typeof src.updatedAt === "number" && Number.isFinite(src.updatedAt) ? src.updatedAt : 0,
  };
  if (typeof src.pickedOptId === "string") draft.pickedOptId = src.pickedOptId;
  if (typeof src.customNote === "string" && src.customNote.length > 0) draft.customNote = src.customNote;
  if (typeof src.rejectReason === "string" && src.rejectReason.length > 0) draft.rejectReason = src.rejectReason;
  if (src.rejectOpen === true) draft.rejectOpen = true;
  return isDraftEmpty(draft) ? null : draft;
}

export function applyDraftUpdate(
  prev: ApprovalDraft | undefined,
  updater: (prev: ApprovalDraft | undefined) => DraftPatch,
): ApprovalDraft | undefined {
  return normalizeDraft({ ...updater(prev), updatedAt: Date.now() }) ?? undefined;
}

function sameDraft(a: ApprovalDraft | undefined, b: ApprovalDraft | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.pickedOptId === b.pickedOptId &&
    a.customNote === b.customNote &&
    a.rejectReason === b.rejectReason &&
    a.rejectOpen === b.rejectOpen
  );
}

function parseStoredMap(raw: string | null): DraftMap {
  const out: DraftMap = new Map();
  if (!raw) return out;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return out;
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      const normalized = normalizeDraft(v);
      if (normalized) out.set(k, normalized);
    }
  } catch { /* ignore corrupt persisted drafts */ }
  return out;
}

function emitKey(key: string): void {
  const set = listeners.get(key);
  if (!set) return;
  for (const fn of Array.from(set)) fn();
}

function sortByEvictionOrder(map: DraftMap, protectedKeys: ReadonlySet<string>): string[] {
  return Array.from(map.entries())
    .sort((a, b) => (Number(protectedKeys.has(a[0])) - Number(protectedKeys.has(b[0]))) || a[1].updatedAt - b[1].updatedAt)
    .map(([k]) => k);
}

function pruneMap(map: DraftMap, protectedKeys: ReadonlySet<string>, notify = false): void {
  if (map.size <= MAX_APPROVAL_DRAFTS) return;
  for (const k of sortByEvictionOrder(map, protectedKeys)) {
    if (map.size <= MAX_APPROVAL_DRAFTS) break;
    map.delete(k);
    if (notify) emitKey(k);
  }
}

export function flushApprovalDrafts(): void {
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  if (dirtyKeys.size === 0) return;
  const storage = getStorage();
  if (!storage) {
    dirtyKeys.clear();
    return;
  }

  let base: DraftMap = new Map();
  try {
    base = parseStoredMap(storage.getItem(APPROVAL_DRAFT_STORAGE_KEY));
  } catch { /* proceed with dirty keys if existing storage cannot be read */ }
  for (const k of dirtyKeys) {
    const val = cache.get(k);
    if (val) base.set(k, val);
    else base.delete(k);
  }
  pruneMap(base, dirtyKeys);

  const tryWrite = () => {
    if (base.size === 0) storage.removeItem(APPROVAL_DRAFT_STORAGE_KEY);
    else storage.setItem(APPROVAL_DRAFT_STORAGE_KEY, JSON.stringify(Object.fromEntries(base)));
  };
  try {
    tryWrite();
    dirtyKeys.clear();
    return;
  } catch { /* quota or write error: evict oldest non-dirty entries first */ }

  for (const k of sortByEvictionOrder(base, dirtyKeys)) {
    base.delete(k);
    if (cache.delete(k)) emitKey(k);
    try {
      tryWrite();
      dirtyKeys.clear();
      return;
    } catch { /* keep evicting until write succeeds or storage proves unusable */ }
  }
}

function scheduleFlush(): void {
  if (flushTimer !== null) clearTimeout(flushTimer);
  flushTimer = setTimeout(flushApprovalDrafts, FLUSH_DEBOUNCE_MS);
}

function onVisibilityChange(): void {
  if (typeof document !== "undefined" && document.visibilityState === "hidden") flushApprovalDrafts();
}

function onStorageEvent(event: StorageEvent): void {
  const storage = getStorage();
  if (storage && event.storageArea && event.storageArea !== storage) return;
  if (event.key !== APPROVAL_DRAFT_STORAGE_KEY && event.key !== null) return;
  const incoming = event.key === null ? new Map<string, ApprovalDraft>() : parseStoredMap(event.newValue);
  const changed: string[] = [];
  for (const k of new Set<string>([...cache.keys(), ...incoming.keys()])) {
    if (dirtyKeys.has(k)) continue;
    const next = incoming.get(k);
    if (sameDraft(cache.get(k), next)) continue;
    if (next) cache.set(k, next);
    else cache.delete(k);
    changed.push(k);
  }
  for (const k of changed) emitKey(k);
}

function ensureReady(): void {
  if (!hydrated) {
    hydrated = true;
    const storage = getStorage();
    if (storage) {
      try {
        const stored = parseStoredMap(storage.getItem(APPROVAL_DRAFT_STORAGE_KEY));
        pruneMap(stored, new Set());
        for (const [k, v] of stored.entries()) cache.set(k, v);
      } catch { /* fall back to in-memory cache when storage reads throw */ }
    }
  }
  if (!listenersInstalled && typeof window !== "undefined") {
    listenersInstalled = true;
    for (const ev of FLUSH_EVENTS) window.addEventListener(ev, flushApprovalDrafts);
    window.addEventListener("storage", onStorageEvent);
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibilityChange);
  }
}

export function getApprovalDraftSnapshot(key: string): ApprovalDraft | undefined {
  if (!key) return undefined;
  ensureReady();
  return cache.get(key);
}

export function subscribeApprovalDraft(key: string, listener: () => void): () => void {
  if (!key) return () => {};
  ensureReady();
  let set = listeners.get(key);
  if (!set) listeners.set(key, (set = new Set()));
  set.add(listener);
  return () => {
    set.delete(listener);
    if (set.size === 0) listeners.delete(key);
  };
}

export function updateApprovalDraft(key: string, updater: (prev: ApprovalDraft | undefined) => DraftPatch): void {
  if (!key) return;
  ensureReady();
  const prev = cache.get(key);
  const next = applyDraftUpdate(prev, updater);
  if (sameDraft(prev, next)) return;
  if (next) cache.set(key, next);
  else cache.delete(key);
  dirtyKeys.add(key);
  pruneMap(cache, dirtyKeys, true);
  emitKey(key);
  scheduleFlush();
}

export function clearApprovalDraft(key: string): void {
  if (!key) return;
  ensureReady();
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  const existed = cache.delete(key);
  dirtyKeys.add(key);
  flushApprovalDrafts();
  if (existed) emitKey(key);
}

export function useApprovalDraft(key: string) {
  const [localDraft, setLocalDraft] = useState<ApprovalDraft | undefined>(undefined);
  const subscribe = useCallback((cb: () => void) => subscribeApprovalDraft(key, cb), [key]);
  const getSnapshot = useCallback(() => getApprovalDraftSnapshot(key), [key]);
  const storeDraft = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const update = useCallback(
    (updater: (prev: ApprovalDraft | undefined) => DraftPatch) => {
      if (key) updateApprovalDraft(key, updater);
      else setLocalDraft((prev) => applyDraftUpdate(prev, updater));
    },
    [key],
  );
  const clear = useCallback(() => {
    if (key) clearApprovalDraft(key);
    else setLocalDraft(undefined);
  }, [key]);
  return { draft: key ? storeDraft : localDraft, update, clear };
}

export function resetApprovalDraftStoreForTest(): void {
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  if (listenersInstalled && typeof window !== "undefined") {
    for (const ev of FLUSH_EVENTS) window.removeEventListener(ev, flushApprovalDrafts);
    window.removeEventListener("storage", onStorageEvent);
    if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibilityChange);
  }
  cache.clear();
  dirtyKeys.clear();
  listeners.clear();
  hydrated = false;
  listenersInstalled = false;
}
