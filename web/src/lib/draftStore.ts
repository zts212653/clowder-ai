import { useCallback, useSyncExternalStore } from "react";
import { tr } from "./i18n.ts";
import { ApiError, isBackendReachabilityError } from "./api/client.ts";
import { isUncertainSendError } from "./mobileSheet.ts";
import type { Attachment, DeliveryMode } from "./api.ts";
import type { FriendDirectTarget } from "./friendDirect.ts";
import { appendInlineTokensToDraftText } from "./composerHighlight.ts";
import { appendQuoteBlockToDraftText } from "./selectionQuote.ts";

export interface DraftAttachment {
  localId: string;
  name: string;
  size: number;
  mimeType: string;
  isImage: boolean;
  isText: boolean;
  lines?: number;
  status: "uploading" | "ready" | "error";
  error?: string;
  previewUrl?: string;
  server?: Attachment;
  preserveOnRemove?: boolean;
  pastedText?: string;
}

export interface TopicDraft {
  text: string;
  attachments: DraftAttachment[];
}

export interface PersistedDraftBucketOptions<T> {
  storageKey: string;
  maxEntries?: number;
  debounceMs?: number;
  migrateSession?: boolean;
  fallbackSession?: boolean;
  pruneMemoryOnSet?: boolean;
  parseEntry(raw: unknown): (T & { updatedAt?: number }) | null;
  serializeEntry(value: T, updatedAt: number): Record<string, unknown> | null;
  equal(a: T | undefined, b: T | undefined): boolean;
}

export interface PersistedDraftBucket<T> {
  get(key: string): T | undefined;
  set(key: string, value: T, opts?: { skipEqualCheck?: boolean }): void;
  clear(key: string, opts?: { flushIfMissing?: boolean }): void;
  subscribe(key: string, listener: () => void): () => void;
  notify(key: string): void;
  flush(): void;
  resetForTest(): void;
}

export const EMPTY_DRAFT: TopicDraft = { text: "", attachments: [] };
export const NEW_TOPIC_DRAFT_KEY = "__new__";

export const DRAFTS_STORAGE_KEY = "clowder-drafts-v1";
const PERSIST_DEBOUNCE_MS = 120;
const MAX_SAVED_DRAFTS = 100;
const FLUSH_EVENTS = ["pagehide", "beforeunload", "blur"] as const;

const inlineInsertersByKey = new Map<string, (tokens: readonly string[]) => void>();
const quoteInsertersByKey = new Map<string, (quoteBlock: string) => void>();

function getStorage(kind: "local" | "session"): Storage | null {
  const name = kind === "local" ? "localStorage" : "sessionStorage";
  try {
    const win = typeof window !== "undefined" ? (window as unknown as Record<string, unknown>) : null;
    if (win && name in win) return (win[name] as Storage | null | undefined) ?? null;
    return (globalThis as Record<string, unknown>)[name] as Storage | undefined ?? null;
  } catch {
    return null;
  }
}

type BucketEntry<T> = { value: T; updatedAt: number };

function parseBucketMap<T>(
  raw: string | null,
  parseEntry: (raw: unknown) => (T & { updatedAt?: number }) | null,
): Map<string, BucketEntry<T>> {
  const out = new Map<string, BucketEntry<T>>();
  if (!raw) return out;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return out;
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (!k) continue;
      const entry = parseEntry(v);
      if (!entry) continue;
      const ts = typeof entry.updatedAt === "number" && Number.isFinite(entry.updatedAt) ? entry.updatedAt : 0;
      out.set(k, { value: entry, updatedAt: ts });
    }
  } catch { /* ignore corrupt persisted drafts */ }
  return out;
}

function bucketEvictionOrder(
  map: Map<string, unknown>,
  protectedKeys: ReadonlySet<string>,
  getTs: (k: string) => number,
): string[] {
  return Array.from(map.keys()).sort(
    (a, b) => (Number(protectedKeys.has(a)) - Number(protectedKeys.has(b))) || getTs(a) - getTs(b),
  );
}

function pruneBucketEntries<V>(
  map: Map<string, V>,
  maxEntries: number,
  protectedKeys: ReadonlySet<string>,
  getTs: (k: string) => number,
  onDelete?: (k: string) => void,
): void {
  if (map.size <= maxEntries) return;
  const removable = bucketEvictionOrder(map, protectedKeys, getTs);
  for (let i = 0; i < removable.length && map.size > maxEntries; i += 1) {
    map.delete(removable[i]);
    onDelete?.(removable[i]);
  }
}

function writeBucketWithQuotaEviction(
  target: Storage,
  merged: Map<string, { payload: Record<string, unknown>; updatedAt: number }>,
  pendingDirty: ReadonlySet<string>,
  storageKey: string,
  onEvict?: (key: string) => void,
): boolean {
  const tryWrite = (): void => {
    if (merged.size === 0) {
      target.removeItem(storageKey);
      return;
    }
    const body: Record<string, Record<string, unknown>> = {};
    for (const [k, entry] of merged.entries()) body[k] = entry.payload;
    target.setItem(storageKey, JSON.stringify(body));
  };
  try {
    tryWrite();
    return true;
  } catch { /* quota or write error: evict oldest non-dirty entries only */ }
  const nonDirty = bucketEvictionOrder(merged, pendingDirty, (k) => merged.get(k)?.updatedAt ?? 0)
    .filter((k) => !pendingDirty.has(k));
  for (const oldest of nonDirty) {
    merged.delete(oldest);
    onEvict?.(oldest);
    try {
      tryWrite();
      return true;
    } catch { /* keep evicting until write succeeds or only dirty entries remain */ }
  }
  return false;
}

export function createPersistedDraftBucket<T>(opts: PersistedDraftBucketOptions<T>): PersistedDraftBucket<T> {
  const maxEntries = opts.maxEntries ?? MAX_SAVED_DRAFTS;
  const debounceMs = opts.debounceMs ?? PERSIST_DEBOUNCE_MS;
  const cache = new Map<string, T>();
  const updatedAtByKey = new Map<string, number>();
  const dirtyKeys = new Set<string>();
  const listenersByKey = new Map<string, Set<() => void>>();
  let hydrated = false;
  let listenersInstalled = false;
  let persistTimer: ReturnType<typeof setTimeout> | null = null;

  const notify = (key: string): void => {
    const subs = listenersByKey.get(key);
    if (!subs) return;
    for (const listener of Array.from(subs)) listener();
  };

  const flush = (): void => {
    if (persistTimer !== null) {
      clearTimeout(persistTimer);
      persistTimer = null;
    }
    if (dirtyKeys.size === 0) return;
    const target = getStorage("local") ?? (opts.fallbackSession ? getStorage("session") : null);
    if (!target) {
      dirtyKeys.clear();
      return;
    }
    let existing: Map<string, BucketEntry<T>>;
    try {
      existing = parseBucketMap(target.getItem(opts.storageKey), opts.parseEntry);
    } catch {
      // Abort write-back when existing storage cannot be read so unknown entries are never wiped.
      return;
    }
    const merged = new Map<string, { payload: Record<string, unknown>; updatedAt: number }>();
    for (const [key, entry] of existing.entries()) {
      const payload = opts.serializeEntry(entry.value, entry.updatedAt);
      if (payload) merged.set(key, { payload, updatedAt: entry.updatedAt });
    }
    const pendingDirty = new Set(dirtyKeys);
    for (const key of pendingDirty) {
      const val = cache.get(key);
      const ts = updatedAtByKey.get(key) ?? Date.now();
      const payload = val !== undefined ? opts.serializeEntry(val, ts) : null;
      if (payload) merged.set(key, { payload, updatedAt: ts });
      else merged.delete(key);
    }
    pruneBucketEntries(merged, maxEntries, pendingDirty, (k) => merged.get(k)?.updatedAt ?? 0);
    const ok = writeBucketWithQuotaEviction(target, merged, pendingDirty, opts.storageKey, (oldest) => {
      if (opts.pruneMemoryOnSet && cache.delete(oldest)) {
        updatedAtByKey.delete(oldest);
        notify(oldest);
      }
    });
    if (ok) dirtyKeys.clear();
  };

  const onVisibilityChange = (): void => {
    if (typeof document !== "undefined" && document.visibilityState === "hidden") flush();
  };

  const onStorageEvent = (e: StorageEvent): void => {
    if (!hydrated || (e.key !== null && e.key !== opts.storageKey)) return;
    const local = getStorage("local");
    if (e.storageArea && local && e.storageArea !== local) return;
    const incoming = e.key === null ? new Map<string, BucketEntry<T>>() : parseBucketMap(e.newValue, opts.parseEntry);
    for (const key of new Set([...cache.keys(), ...incoming.keys()])) {
      if (dirtyKeys.has(key)) continue;
      const next = incoming.get(key);
      if (opts.equal(cache.get(key), next?.value)) continue;
      if (next) {
        cache.set(key, next.value);
        updatedAtByKey.set(key, next.updatedAt);
      } else {
        cache.delete(key);
        updatedAtByKey.delete(key);
      }
      notify(key);
    }
  };

  const ensureReady = (): void => {
    if (!hydrated) {
      hydrated = true;
      const local = getStorage("local");
      try {
        const localEntries = parseBucketMap(local?.getItem(opts.storageKey) ?? null, opts.parseEntry);
        pruneBucketEntries(localEntries, maxEntries, new Set(), (k) => localEntries.get(k)?.updatedAt ?? 0);
        for (const [k, entry] of localEntries.entries()) {
          cache.set(k, entry.value);
          updatedAtByKey.set(k, entry.updatedAt);
        }
      } catch { /* fall back to in-memory cache when storage reads throw */ }
      if (opts.migrateSession) {
        const session = getStorage("session");
        let sessionRaw: string | null = null;
        try {
          sessionRaw = session?.getItem(opts.storageKey) ?? null;
        } catch { /* ignore unreadable sessionStorage */ }
        let migrated = false;
        for (const [k, entry] of parseBucketMap(sessionRaw, opts.parseEntry).entries()) {
          if (!cache.has(k)) {
            cache.set(k, entry.value);
            updatedAtByKey.set(k, entry.updatedAt || Date.now());
            dirtyKeys.add(k);
            migrated = true;
          }
        }
        if (sessionRaw) {
          try { session?.removeItem(opts.storageKey); } catch { /* ignore */ }
        }
        if (migrated) flush();
      }
    }
    if (!listenersInstalled && typeof window !== "undefined") {
      listenersInstalled = true;
      for (const ev of FLUSH_EVENTS) window.addEventListener(ev, flush);
      window.addEventListener("storage", onStorageEvent);
      if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibilityChange);
    }
  };

  const scheduleFlush = (): void => {
    if (typeof window === "undefined") return;
    ensureReady();
    if (persistTimer !== null) clearTimeout(persistTimer);
    persistTimer = setTimeout(() => {
      persistTimer = null;
      flush();
    }, debounceMs);
  };

  return {
    get(key) {
      if (!key) return undefined;
      ensureReady();
      return cache.get(key);
    },
    set(key, value, setOpts) {
      if (!key) return;
      ensureReady();
      if (!setOpts?.skipEqualCheck && opts.equal(cache.get(key), value)) return;
      cache.set(key, value);
      updatedAtByKey.set(key, Date.now());
      dirtyKeys.add(key);
      if (opts.pruneMemoryOnSet) {
        pruneBucketEntries(cache, maxEntries, dirtyKeys, (k) => updatedAtByKey.get(k) ?? 0, (k) => {
          updatedAtByKey.delete(k);
          notify(k);
        });
      }
      notify(key);
      scheduleFlush();
    },
    clear(key, clearOpts) {
      if (!key) return;
      ensureReady();
      const existed = cache.delete(key);
      if (!existed && !clearOpts?.flushIfMissing) return;
      updatedAtByKey.delete(key);
      dirtyKeys.add(key);
      // Flush clears synchronously so a cleared draft never resurrects on restart.
      flush();
      if (existed) notify(key);
    },
    subscribe(key, listener) {
      if (!key) return () => {};
      ensureReady();
      let subs = listenersByKey.get(key);
      if (!subs) listenersByKey.set(key, (subs = new Set()));
      subs.add(listener);
      return () => {
        subs?.delete(listener);
        if (subs?.size === 0) listenersByKey.delete(key);
      };
    },
    notify,
    flush,
    resetForTest() {
      if (persistTimer !== null) {
        clearTimeout(persistTimer);
        persistTimer = null;
      }
      if (typeof window !== "undefined" && listenersInstalled) {
        for (const ev of FLUSH_EVENTS) window.removeEventListener(ev, flush);
        window.removeEventListener("storage", onStorageEvent);
        if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibilityChange);
        listenersInstalled = false;
      }
      cache.clear();
      updatedAtByKey.clear();
      dirtyKeys.clear();
      listenersByKey.clear();
      hydrated = false;
    },
  };
}

function parseTopicDraftEntry(raw: unknown): (TopicDraft & { updatedAt?: number }) | null {
  if (!raw || typeof raw !== "object") return null;
  const val = raw as { text?: unknown; attachments?: unknown; updatedAt?: unknown };
  const text = typeof val.text === "string" ? val.text : "";
  const atts: DraftAttachment[] = Array.isArray(val.attachments)
    ? (val.attachments as DraftAttachment[])
        .filter((a) => a && a.status === "ready" && a.server?.id)
        .map((a) => ({ ...a, previewUrl: a.server?.isImage ? a.server.url : undefined }))
    : [];
  if (!text && atts.length === 0) return null;
  const updatedAt = typeof val.updatedAt === "number" && Number.isFinite(val.updatedAt) ? val.updatedAt : 0;
  return { text, attachments: atts, updatedAt };
}

function serializeTopicDraftEntry(draft: TopicDraft, updatedAt: number): Record<string, unknown> | null {
  const readyAtts = draft.attachments
    .filter((a) => a.status === "ready" && a.server?.id)
    .map(({ pastedText: _omit, preserveOnRemove: _memory, ...rest }) => rest);
  if (!draft.text && readyAtts.length === 0) return null;
  return { text: draft.text, attachments: readyAtts, updatedAt };
}

function draftsEqual(a: TopicDraft | undefined, b: TopicDraft | undefined): boolean {
  const left = a ?? EMPTY_DRAFT;
  const right = b ?? EMPTY_DRAFT;
  if (left.text !== right.text || left.attachments.length !== right.attachments.length) return false;
  for (let i = 0; i < left.attachments.length; i += 1) {
    const la = left.attachments[i];
    const ra = right.attachments[i];
    if (la.localId !== ra.localId || la.status !== ra.status || la.server?.id !== ra.server?.id || la.name !== ra.name) {
      return false;
    }
  }
  return true;
}

const topicBucket = createPersistedDraftBucket<TopicDraft>({
  storageKey: DRAFTS_STORAGE_KEY,
  maxEntries: MAX_SAVED_DRAFTS,
  debounceMs: PERSIST_DEBOUNCE_MS,
  migrateSession: true,
  fallbackSession: true,
  parseEntry: parseTopicDraftEntry,
  serializeEntry: serializeTopicDraftEntry,
  equal: draftsEqual,
});

export function flushPersistedDrafts(): void {
  topicBucket.flush();
}

export function getTopicDraft(key: string): TopicDraft {
  return topicBucket.get(key) ?? EMPTY_DRAFT;
}

export function updateTopicDraft(
  key: string,
  updater: TopicDraft | ((prev: TopicDraft) => TopicDraft),
): void {
  if (!key) return;
  const current = topicBucket.get(key) ?? EMPTY_DRAFT;
  const next = typeof updater === "function" ? updater(current) : updater;
  if (!next.text && next.attachments.length === 0) {
    topicBucket.clear(key);
    return;
  }
  if (next === current) return;
  topicBucket.set(key, next, { skipEqualCheck: true });
}

/**
 * Registers a live Composer's caret-aware inline token inserter for `key`.
 * When registered, `insertDraftInlineTokens(key, ...)` inserts directly at the
 * current caret and focuses the editor; otherwise it falls back to appending to
 * the stored draft with identical boundary spacing.
 */
export function registerDraftInlineInserter(
  key: string,
  inserter: (tokens: readonly string[]) => void,
): () => void {
  if (!key) return () => {};
  inlineInsertersByKey.set(key, inserter);
  return () => {
    if (inlineInsertersByKey.get(key) === inserter) {
      inlineInsertersByKey.delete(key);
    }
  };
}

/**
 * Inserts one or more inline reference tokens (file path, work ref, etc.) into the
 * target draft. Returns true when handled synchronously by a mounted Composer.
 */
export function insertDraftInlineTokens(key: string, tokens: readonly string[]): boolean {
  if (!key || tokens.length === 0) return false;
  const clean = tokens.map((t) => t.trim()).filter(Boolean);
  if (clean.length === 0) return false;
  const activeInserter = inlineInsertersByKey.get(key);
  if (activeInserter) {
    activeInserter(clean);
    return true;
  }
  updateTopicDraft(key, (prev) => ({
    ...prev,
    text: appendInlineTokensToDraftText(prev.text, clean),
  }));
  return false;
}

/**
 * Registers a live Composer's quote-block inserter for `key` so selection quotes
 * record an atomic undo step, fold inline chips, and place the caret right after
 * the inserted blockquote.
 */
export function registerDraftQuoteInserter(
  key: string,
  inserter: (quoteBlock: string) => void,
): () => void {
  if (!key) return () => {};
  quoteInsertersByKey.set(key, inserter);
  return () => {
    if (quoteInsertersByKey.get(key) === inserter) {
      quoteInsertersByKey.delete(key);
    }
  };
}

/**
 * Appends a formatted Markdown quote block to the target draft. Returns true when
 * handled synchronously by a mounted Composer.
 */
export function insertDraftQuoteBlock(key: string, quoteBlock: string): boolean {
  if (!key || !quoteBlock) return false;
  const activeInserter = quoteInsertersByKey.get(key);
  if (activeInserter) {
    activeInserter(quoteBlock);
    return true;
  }
  updateTopicDraft(key, (prev) => ({
    ...prev,
    text: appendQuoteBlockToDraftText(prev.text, quoteBlock),
  }));
  return false;
}

export function deleteTopicDraft(key: string): void {
  if (sends.delete(key)) topicBucket.notify(key);
  topicBucket.clear(key);
}

export function subscribeTopicDraft(key: string, listener: () => void): () => void {
  return topicBucket.subscribe(key, listener);
}

export function useTopicDraft(
  key: string,
): [TopicDraft, (updater: TopicDraft | ((prev: TopicDraft) => TopicDraft)) => void] {
  const subscribe = useCallback(
    (onStoreChange: () => void) => subscribeTopicDraft(key, onStoreChange),
    [key],
  );
  const getSnapshot = useCallback(() => getTopicDraft(key), [key]);
  const draft = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const setDraft = useCallback(
    (updater: TopicDraft | ((prev: TopicDraft) => TopicDraft)) => {
      updateTopicDraft(key, updater);
    },
    [key],
  );
  return [draft, setDraft];
}

export function resetDraftStoreForTest(): void {
  sends.clear();
  topicBucket.resetForTest();
  inlineInsertersByKey.clear();
  quoteInsertersByKey.clear();
}

export type SendRecoveryKind = "fail" | "unknown" | "saved" | "notice";

export type SendRetryMeta =
  | { mode: "topic"; delivery: DeliveryMode }
  | { mode: "direct"; target: FriendDirectTarget; outboundText: string };

export interface SendRecoveryState {
  message: string;
  draft?: TopicDraft;
  kind?: SendRecoveryKind;
  summaryDraft?: TopicDraft;
  retryMeta?: SendRetryMeta;
}

interface SendState {
  sending: boolean;
  sendingStartedAt: number | null;
  pendingDraft: TopicDraft | null;
  recovery: SendRecoveryState | null;
}

const idle: SendState = { sending: false, sendingStartedAt: null, pendingDraft: null, recovery: null };
const sends = new Map<string, SendState>();

/**
 * Delay before surfacing the "Sending" tray above the composer so normal fast sends
 * (local SQLite writes or typical cat-group relay round-trips) never flash or bounce the input.
 */
export const SENDING_TRAY_DELAY_MS = 800;

export function getSendingTrayRemainingDelayMs(
  state: Pick<SendState, "sending" | "sendingStartedAt" | "recovery">,
  now: number = Date.now(),
  delayMs: number = SENDING_TRAY_DELAY_MS,
): number {
  if (!state.sending || state.recovery) return 0;
  if (state.sendingStartedAt === null) return delayMs;
  const elapsed = Math.max(0, now - state.sendingStartedAt);
  return elapsed >= delayMs ? 0 : delayMs - elapsed;
}

export function formatDraftSummary(draft: TopicDraft | null | undefined): string {
  if (!draft) return "";
  const text = draft.text.replace(/\s+/g, " ").trim();
  const files = draft.attachments.map((a) => a.name).filter(Boolean).join(" · ");
  return [text, files].filter(Boolean).join(" · ");
}

export function getDraftSend(key: string): SendState {
  return sends.get(key) ?? idle;
}

export function useDraftSend(key: string) {
  return useSyncExternalStore(
    useCallback((listener) => subscribeTopicDraft(key, listener), [key]),
    () => getDraftSend(key),
    () => idle,
  );
}

function setSend(key: string, state: SendState) {
  if (!key) return;
  if (state.sending || state.pendingDraft || state.recovery) sends.set(key, state);
  else sends.delete(key);
  topicBucket.notify(key);
}

export function reportTopicRefreshFailure(key: string, error: unknown) {
  const state = getDraftSend(key);
  if (state.recovery) return;
  const detail = error instanceof Error ? error.message : String(error);
  setSend(key, { ...state, recovery: {
    kind: "notice",
    message: tr("话题列表刷新失败：", "Topic list refresh failed: ") + detail,
  } });
}

export function dismissRecovery(key: string) {
  const state = getDraftSend(key);
  setSend(key, { ...state, recovery: null });
}

export function mergeRestoredDraft(current: TopicDraft, restored: TopicDraft): TopicDraft {
  const attachments = [...current.attachments];
  for (const a of restored.attachments) {
    const i = attachments.findIndex(b => a.localId === b.localId || (a.server?.id && a.server.id === b.server?.id));
    if (i < 0) attachments.push(a);
    else if (a.preserveOnRemove) attachments[i] = { ...attachments[i], preserveOnRemove: true };
  }
  return { text: [current.text, restored.text].filter(Boolean).join("\n"), attachments };
}

export function recoverFailedSend(
  key: string,
  draft: TopicDraft,
  error: unknown,
  retryMeta?: SendRetryMeta,
) {
  const state = getDraftSend(key);
  const message = error instanceof Error ? error.message : String(error);
  const apiError = error instanceof ApiError ? error : undefined;
  const saved = apiError?.data?.messageSaved;
  // A status-only result must not displace an earlier draft awaiting manual recovery.
  function showNotice(notice: string, kind: SendRecoveryKind, summaryDraft?: TopicDraft) {
    const previous =
      state.recovery?.draft && state.recovery.draft !== draft ? state.recovery.draft : undefined;
    const hint = previous
      ? tr("（可恢复的是此前的草稿，请先核对消息和队列。）", " Check messages and the queue before restoring the earlier draft.")
      : "";
    setSend(key, {
      ...state,
      pendingDraft: null,
      recovery: {
        draft: previous,
        retryMeta: previous ? state.recovery?.retryMeta : undefined,
        kind,
        summaryDraft: summaryDraft ?? state.recovery?.summaryDraft,
        message: notice + hint,
      },
    });
  }
  if (saved === true) {
    showNotice(tr("本次消息已发出，但成员未能接单。", "Message saved, but delivery failed. ") + message, "saved");
    return;
  }
  if (saved !== false && (isBackendReachabilityError(error) || isUncertainSendError(message) ||
      apiError?.status === 429 || (apiError?.status ?? 0) >= 500)) {
    const attachments = draft.attachments.map(a => ({ ...a, preserveOnRemove: true }));
    const protectedDraft = { ...draft, attachments };
    setSend(key, {
      ...state,
      pendingDraft: null,
      recovery: {
        kind: "unknown",
        message: tr("发送结果未知，请先核对消息和队列。", "Check messages and the queue before retrying."),
        draft: protectedDraft,
        summaryDraft: protectedDraft,
        retryMeta,
      },
    });
  } else if (getTopicDraft(key) === EMPTY_DRAFT) {
    updateTopicDraft(key, draft);
    showNotice(tr("发送失败，已恢复草稿：", "Send failed. Draft restored: ") + message, "fail", draft);
  } else {
    setSend(key, {
      ...state,
      pendingDraft: null,
      recovery: { kind: "fail", message, draft, summaryDraft: draft, retryMeta },
    });
  }
}

export function canRetryRecovery(
  recovery: SendRecoveryState | null | undefined,
  opts: { sending: boolean; hasOnDirectSend: boolean },
): boolean {
  if (opts.sending || !recovery?.draft || (recovery.kind ?? "fail") !== "fail") return false;
  const meta = recovery.retryMeta;
  if (!meta) return false;
  if (meta.mode === "direct") {
    return opts.hasOnDirectSend && meta.outboundText.trim().length > 0;
  }
  return (
    recovery.draft.text.trim().length > 0 ||
    recovery.draft.attachments.some((a) => a.status === "ready" && a.server?.id)
  );
}

export async function sendDraft(
  key: string,
  draft: TopicDraft,
  send: () => Promise<void>,
  opts?: { preserveCurrentDraft?: boolean; retryMeta?: SendRetryMeta; clearRecoveryOnSuccess?: boolean },
) {
  const state = getDraftSend(key);
  if (state.sending) return;
  const initialRecovery = state.recovery?.draft ? state.recovery : null;
  setSend(key, {
    sending: true,
    sendingStartedAt: Date.now(),
    pendingDraft: draft,
    recovery: initialRecovery,
  });
  if (!opts?.preserveCurrentDraft) {
    updateTopicDraft(key, EMPTY_DRAFT);
  }
  try {
    await send();
    const cur = getDraftSend(key);
    if (
      cur.recovery &&
      (cur.recovery.draft === draft || (opts?.clearRecoveryOnSuccess && cur.recovery === initialRecovery))
    ) {
      setSend(key, { ...cur, recovery: null });
    }
  } catch (error) {
    if (getDraftSend(key).sending) recoverFailedSend(key, draft, error, opts?.retryMeta);
  } finally {
    setSend(key, { ...getDraftSend(key), sending: false, sendingStartedAt: null, pendingDraft: null });
  }
}

export async function retryRecoveryDraft(params: {
  draftKey: string;
  target: TopicDraft;
  recovery: SendRecoveryState | null;
  onSend: (content: string, attachmentIds: string[], delivery: DeliveryMode, snapshot: TopicDraft) => Promise<void>;
  onDirectSend?: (target: FriendDirectTarget, text: string, snapshot: TopicDraft) => Promise<void>;
}): Promise<boolean> {
  const { draftKey, target, recovery, onSend, onDirectSend } = params;
  if (!canRetryRecovery(recovery, { sending: getDraftSend(draftKey).sending, hasOnDirectSend: Boolean(onDirectSend) })) {
    return false;
  }
  const meta = recovery!.retryMeta!;
  if (meta.mode === "direct") {
    if (!onDirectSend) return false;
    await sendDraft(
      draftKey,
      target,
      () => onDirectSend(meta.target, meta.outboundText, target),
      { preserveCurrentDraft: true, retryMeta: meta, clearRecoveryOnSuccess: true },
    );
    return true;
  }
  const readyIds = target.attachments
    .filter((a) => a.status === "ready" && a.server?.id)
    .map((a) => a.server!.id);
  await sendDraft(
    draftKey,
    target,
    () => onSend(target.text.trim(), readyIds, meta.delivery, target),
    { preserveCurrentDraft: true, retryMeta: meta, clearRecoveryOnSuccess: true },
  );
  return true;
}

export function draftForCreatedTopic(id: string, draft: TopicDraft): TopicDraft {
  return {
    ...draft,
    attachments: draft.attachments.map(a => {
      if (!a.server) return a;
      const url = "/api/v1/topics/" + encodeURIComponent(id) + "/attachments/" + encodeURIComponent(a.server.id);
      return { ...a, server: { ...a.server, url }, previewUrl: a.isImage ? url : a.previewUrl };
    }),
  };
}
