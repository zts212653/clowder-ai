import { useCallback, useSyncExternalStore } from "react";
import { relayClient } from "./relayClient.ts";

export const APPROVAL_DRAFT_STORAGE_KEY = "clowder-approval-drafts-v1";
export const MAX_APPROVAL_DRAFTS = 100;
const FLUSH_DEBOUNCE_MS = 120;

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
  if (hostId !== undefined && hostId !== "") {
    scope = hostId;
  } else if (relayClient.isRemoteMode()) {
    const active = relayClient.getActiveHostId();
    if (!active) return "";
    scope = active;
  }
  return JSON.stringify([scope, approvalId]);
}

function normalizeDraft(raw: unknown): ApprovalDraft | null {
  if (!raw || typeof raw !== "object") return null;
  const src = raw as Record<string, unknown>;
  const draft: ApprovalDraft = {
    updatedAt: typeof src.updatedAt === "number" && Number.isFinite(src.updatedAt) ? src.updatedAt : Date.now(),
  };
  if (typeof src.pickedOptId === "string") draft.pickedOptId = src.pickedOptId;
  if (typeof src.customNote === "string" && src.customNote.length > 0) draft.customNote = src.customNote;
  if (typeof src.rejectReason === "string" && src.rejectReason.length > 0) draft.rejectReason = src.rejectReason;
  if (src.rejectOpen === true) draft.rejectOpen = true;
  return isDraftEmpty(draft) ? null : draft;
}

export function isDraftEmpty(d: DraftPatch | null | undefined): boolean {
  if (!d) return true;
  return d.pickedOptId === undefined && !d.customNote && !d.rejectReason && !d.rejectOpen;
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
  } catch {
    // Ignore corrupt persisted drafts.
  }
  return out;
}

function pruneMap(map: DraftMap, protectedKeys: ReadonlySet<string>, limit = MAX_APPROVAL_DRAFTS): void {
  if (map.size <= limit) return;
  const sorted = Array.from(map.entries()).sort((a, b) => a[1].updatedAt - b[1].updatedAt);
  for (const [k] of sorted) {
    if (map.size <= limit) break;
    if (!protectedKeys.has(k)) map.delete(k);
  }
  if (map.size <= limit) return;
  for (const [k] of sorted) {
    if (map.size <= limit) break;
    map.delete(k);
  }
}

function emitKey(key: string): void {
  const set = listeners.get(key);
  if (!set) return;
  for (const fn of Array.from(set)) fn();
}

function serializeMap(map: DraftMap): string {
  const obj: Record<string, ApprovalDraft> = {};
  for (const [k, v] of map.entries()) obj[k] = v;
  return JSON.stringify(obj);
}

export function flushApprovalDrafts(): void {
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  const storage = getStorage();
  if (!storage) return;

  pruneMap(cache, dirtyKeys, MAX_APPROVAL_DRAFTS);
  const candidates = Array.from(cache.entries()).sort((a, b) => a[1].updatedAt - b[1].updatedAt);
  const tryWrite = () => {
    if (cache.size === 0) storage.removeItem(APPROVAL_DRAFT_STORAGE_KEY);
    else storage.setItem(APPROVAL_DRAFT_STORAGE_KEY, serializeMap(cache));
  };

  try {
    tryWrite();
    dirtyKeys.clear();
    return;
  } catch {
    // Quota or write error: evict oldest non-dirty entries first to keep active edits.
  }

  for (const [k] of candidates) {
    if (dirtyKeys.has(k)) continue;
    cache.delete(k);
    emitKey(k);
    try {
      tryWrite();
      dirtyKeys.clear();
      return;
    } catch {
      // Keep evicting older non-dirty entries.
    }
  }

  for (const [k] of candidates) {
    if (!cache.has(k)) continue;
    cache.delete(k);
    emitKey(k);
    try {
      tryWrite();
      dirtyKeys.clear();
      return;
    } catch {
      // Storage may be completely unavailable; keep remaining in-memory edits only.
    }
  }
}

function scheduleFlush(): void {
  if (flushTimer !== null) return;
  flushTimer = setTimeout(flushApprovalDrafts, FLUSH_DEBOUNCE_MS);
}

function onVisibilityChange(): void {
  if (typeof document !== "undefined" && document.visibilityState === "hidden") {
    flushApprovalDrafts();
  }
}

function onStorageEvent(event: StorageEvent): void {
  if (event.key !== APPROVAL_DRAFT_STORAGE_KEY && event.key !== null) return;
  const incoming = event.key === null ? new Map<string, ApprovalDraft>() : parseStoredMap(event.newValue);
  const changed = new Set<string>();
  const allKeys = new Set<string>([...cache.keys(), ...incoming.keys()]);

  for (const k of allKeys) {
    if (dirtyKeys.has(k)) continue;
    const prev = cache.get(k);
    const next = incoming.get(k);
    if (sameDraft(prev, next)) continue;
    if (next) cache.set(k, next);
    else cache.delete(k);
    changed.add(k);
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
        pruneMap(stored, new Set(), MAX_APPROVAL_DRAFTS);
        for (const [k, v] of stored.entries()) cache.set(k, v);
      } catch {
        // Fall back to in-memory cache when storage reads throw.
      }
    }
  }
  if (!listenersInstalled && typeof window !== "undefined") {
    listenersInstalled = true;
    window.addEventListener("pagehide", flushApprovalDrafts);
    window.addEventListener("beforeunload", flushApprovalDrafts);
    window.addEventListener("blur", flushApprovalDrafts);
    window.addEventListener("storage", onStorageEvent);
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange);
    }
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
  if (!set) {
    set = new Set();
    listeners.set(key, set);
  }
  set.add(listener);
  return () => {
    set.delete(listener);
    if (set.size === 0) listeners.delete(key);
  };
}

export function updateApprovalDraft(
  key: string,
  updater: (prev: ApprovalDraft | undefined) => DraftPatch,
): void {
  if (!key) return;
  ensureReady();
  const prev = cache.get(key);
  const next = normalizeDraft({ ...updater(prev), updatedAt: Date.now() }) ?? undefined;
  if (sameDraft(prev, next)) return;

  if (next) cache.set(key, next);
  else cache.delete(key);
  dirtyKeys.add(key);
  pruneMap(cache, dirtyKeys, MAX_APPROVAL_DRAFTS);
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
  const subscribe = useCallback(
    (onStoreChange: () => void) => subscribeApprovalDraft(key, onStoreChange),
    [key],
  );
  const getSnapshot = useCallback(() => getApprovalDraftSnapshot(key), [key]);
  const draft = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const update = useCallback(
    (updater: (prev: ApprovalDraft | undefined) => DraftPatch) => updateApprovalDraft(key, updater),
    [key],
  );
  const clear = useCallback(() => clearApprovalDraft(key), [key]);
  return { draft, update, clear };
}

export function resetApprovalDraftStoreForTest(): void {
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  if (listenersInstalled && typeof window !== "undefined") {
    window.removeEventListener("pagehide", flushApprovalDrafts);
    window.removeEventListener("beforeunload", flushApprovalDrafts);
    window.removeEventListener("blur", flushApprovalDrafts);
    window.removeEventListener("storage", onStorageEvent);
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", onVisibilityChange);
    }
  }
  cache.clear();
  dirtyKeys.clear();
  listeners.clear();
  hydrated = false;
  listenersInstalled = false;
}
