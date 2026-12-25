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

interface PersistedDraftEntry {
  text: string;
  attachments: DraftAttachment[];
  updatedAt?: number;
}

export const EMPTY_DRAFT: TopicDraft = { text: "", attachments: [] };
export const NEW_TOPIC_DRAFT_KEY = "__new__";

export const DRAFTS_STORAGE_KEY = "clowder-drafts-v1";
const PERSIST_DEBOUNCE_MS = 120;
const MAX_SAVED_DRAFTS = 100;

let draftsMap: Record<string, TopicDraft> | null = null;
const updatedAtByKey = new Map<string, number>();
const dirtyKeys = new Set<string>();
const listenersByKey = new Map<string, Set<() => void>>();
const inlineInsertersByKey = new Map<string, (tokens: readonly string[]) => void>();
const quoteInsertersByKey = new Map<string, (quoteBlock: string) => void>();
let persistTimer: ReturnType<typeof setTimeout> | null = null;
let windowListenersInstalled = false;

function getStorage(kind: "local" | "session"): Storage | null {
  if (typeof window === "undefined") return null;
  try {
    return kind === "local" ? window.localStorage : window.sessionStorage;
  } catch {
    return null;
  }
}

function sanitizePersistedMap(raw: string | null): Record<string, PersistedDraftEntry> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as Record<
      string,
      { text?: unknown; attachments?: unknown; updatedAt?: unknown }
    >;
    if (!parsed || typeof parsed !== "object") return {};
    const out: Record<string, PersistedDraftEntry> = {};
    for (const [key, val] of Object.entries(parsed)) {
      if (!key || !val || typeof val !== "object") continue;
      const text = typeof val.text === "string" ? val.text : "";
      const atts: DraftAttachment[] = Array.isArray(val.attachments)
        ? (val.attachments as DraftAttachment[])
            .filter((a) => a && a.status === "ready" && a.server?.id)
            .map((a) => ({
              ...a,
              previewUrl: a.server?.isImage ? a.server.url : undefined,
            }))
        : [];
      const updatedAt =
        typeof val.updatedAt === "number" && Number.isFinite(val.updatedAt) ? val.updatedAt : 0;
      if (text || atts.length > 0) {
        out[key] = { text, attachments: atts, updatedAt };
      }
    }
    return out;
  } catch {
    return {};
  }
}

function serializeDraftEntry(
  draft: TopicDraft | undefined,
  updatedAt: number,
): PersistedDraftEntry | null {
  if (!draft) return null;
  const readyAtts = draft.attachments
    .filter((a) => a.status === "ready" && a.server?.id)
    .map(({ pastedText: _omit, preserveOnRemove: _memory, ...rest }) => rest);
  if (!draft.text && readyAtts.length === 0) return null;
  return { text: draft.text, attachments: readyAtts, updatedAt };
}

function draftsEqual(a: TopicDraft | undefined, b: TopicDraft | undefined): boolean {
  const left = a ?? EMPTY_DRAFT;
  const right = b ?? EMPTY_DRAFT;
  if (left.text !== right.text) return false;
  if (left.attachments.length !== right.attachments.length) return false;
  for (let i = 0; i < left.attachments.length; i += 1) {
    const la = left.attachments[i];
    const ra = right.attachments[i];
    if (
      la.localId !== ra.localId ||
      la.status !== ra.status ||
      la.server?.id !== ra.server?.id ||
      la.name !== ra.name
    ) {
      return false;
    }
  }
  return true;
}

function onVisibilityChange(): void {
  if (typeof document !== "undefined" && document.visibilityState === "hidden") {
    flushPersistedDrafts();
  }
}

function onStorageEvent(e: StorageEvent): void {
  if (!draftsMap) return;
  if (e.key !== null && e.key !== DRAFTS_STORAGE_KEY) return;
  const local = getStorage("local");
  if (e.storageArea && local && e.storageArea !== local) return;

  const incoming = sanitizePersistedMap(e.newValue);
  const allKeys = new Set([...Object.keys(draftsMap), ...Object.keys(incoming)]);
  for (const key of allKeys) {
    if (dirtyKeys.has(key)) continue;
    const prev = draftsMap[key];
    const nextEntry = incoming[key];
    const nextDraft = nextEntry
      ? { text: nextEntry.text, attachments: nextEntry.attachments }
      : undefined;
    if (draftsEqual(prev, nextDraft)) continue;
    if (nextDraft) {
      draftsMap[key] = nextDraft;
      updatedAtByKey.set(key, nextEntry.updatedAt ?? 0);
    } else {
      delete draftsMap[key];
      updatedAtByKey.delete(key);
    }
    notifyKey(key);
  }
}

function installWindowListeners(): void {
  if (typeof window === "undefined" || windowListenersInstalled) return;
  windowListenersInstalled = true;
  window.addEventListener("pagehide", flushPersistedDrafts);
  window.addEventListener("beforeunload", flushPersistedDrafts);
  window.addEventListener("blur", flushPersistedDrafts);
  window.addEventListener("storage", onStorageEvent);
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibilityChange);
  }
}

function loadPersistedDrafts(): Record<string, TopicDraft> {
  if (typeof window === "undefined") return {};
  const local = getStorage("local");
  const session = getStorage("session");

  const localEntries = sanitizePersistedMap(local?.getItem(DRAFTS_STORAGE_KEY) ?? null);
  const sessionRaw = session?.getItem(DRAFTS_STORAGE_KEY) ?? null;
  const sessionEntries = sanitizePersistedMap(sessionRaw);

  const out: Record<string, TopicDraft> = {};
  for (const [key, entry] of Object.entries(localEntries)) {
    out[key] = { text: entry.text, attachments: entry.attachments };
    updatedAtByKey.set(key, entry.updatedAt ?? 0);
  }

  let migratedFromSession = false;
  for (const [key, entry] of Object.entries(sessionEntries)) {
    if (!(key in out)) {
      out[key] = { text: entry.text, attachments: entry.attachments };
      updatedAtByKey.set(key, entry.updatedAt || Date.now());
      dirtyKeys.add(key);
      migratedFromSession = true;
    }
  }

  if (sessionRaw) {
    try {
      session?.removeItem(DRAFTS_STORAGE_KEY);
    } catch {
      // ignore storage cleanup errors
    }
  }

  draftsMap = out;
  if (migratedFromSession) {
    flushPersistedDrafts();
  }
  return out;
}

function writeMergedDraftsWithEviction(
  target: Storage,
  merged: Record<string, PersistedDraftEntry>,
  protectedKeys: Set<string>,
): void {
  const keys = Object.keys(merged);
  if (keys.length > MAX_SAVED_DRAFTS) {
    const removable = keys
      .filter((k) => !protectedKeys.has(k))
      .sort((a, b) => (merged[a].updatedAt ?? 0) - (merged[b].updatedAt ?? 0));
    const excess = keys.length - MAX_SAVED_DRAFTS;
    for (let i = 0; i < excess && i < removable.length; i += 1) {
      delete merged[removable[i]];
    }
  }

  const evictOrder = Object.keys(merged)
    .filter((k) => !protectedKeys.has(k))
    .sort((a, b) => (merged[a].updatedAt ?? 0) - (merged[b].updatedAt ?? 0));

  while (true) {
    try {
      if (Object.keys(merged).length === 0) {
        target.removeItem(DRAFTS_STORAGE_KEY);
      } else {
        target.setItem(DRAFTS_STORAGE_KEY, JSON.stringify(merged));
      }
      return;
    } catch {
      const oldest = evictOrder.shift();
      if (!oldest) return;
      delete merged[oldest];
    }
  }
}

export function flushPersistedDrafts(): void {
  if (persistTimer !== null) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  if (typeof window === "undefined" || !draftsMap || dirtyKeys.size === 0) return;

  const target = getStorage("local") ?? getStorage("session");
  if (!target) return;

  const merged = sanitizePersistedMap(target.getItem(DRAFTS_STORAGE_KEY));
  const pendingDirty = new Set(dirtyKeys);

  for (const key of pendingDirty) {
    const entry = serializeDraftEntry(draftsMap[key], updatedAtByKey.get(key) ?? Date.now());
    if (entry) {
      merged[key] = entry;
    } else {
      delete merged[key];
    }
  }

  writeMergedDraftsWithEviction(target, merged, pendingDirty);
  dirtyKeys.clear();
}

function schedulePersistDrafts(): void {
  if (typeof window === "undefined") return;
  installWindowListeners();
  if (persistTimer !== null) {
    clearTimeout(persistTimer);
  }
  persistTimer = setTimeout(() => {
    persistTimer = null;
    flushPersistedDrafts();
  }, PERSIST_DEBOUNCE_MS);
}

function ensureDraftsMap(): Record<string, TopicDraft> {
  if (!draftsMap) {
    draftsMap = loadPersistedDrafts();
    installWindowListeners();
  }
  return draftsMap;
}

function notifyKey(key: string): void {
  const subs = listenersByKey.get(key);
  if (!subs) return;
  for (const listener of subs) {
    listener();
  }
}

export function getTopicDraft(key: string): TopicDraft {
  if (!key) return EMPTY_DRAFT;
  return ensureDraftsMap()[key] ?? EMPTY_DRAFT;
}

export function updateTopicDraft(
  key: string,
  updater: TopicDraft | ((prev: TopicDraft) => TopicDraft),
): void {
  if (!key) return;
  const map = ensureDraftsMap();
  const current = map[key] ?? EMPTY_DRAFT;
  const next = typeof updater === "function" ? updater(current) : updater;
  if (!next.text && next.attachments.length === 0) {
    if (!(key in map)) return;
    delete map[key];
    updatedAtByKey.delete(key);
    dirtyKeys.add(key);
    notifyKey(key);
    // Flush clears synchronously so a just-sent message draft never resurrects on restart.
    flushPersistedDrafts();
    return;
  }
  if (next === current) return;
  map[key] = next;
  updatedAtByKey.set(key, Date.now());
  dirtyKeys.add(key);
  notifyKey(key);
  schedulePersistDrafts();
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
  if (sends.delete(key)) notifyKey(key);
  if (!key) return;
  const map = ensureDraftsMap();
  if (!(key in map)) return;
  delete map[key];
  updatedAtByKey.delete(key);
  dirtyKeys.add(key);
  notifyKey(key);
  flushPersistedDrafts();
}

export function subscribeTopicDraft(key: string, listener: () => void): () => void {
  if (!key) return () => {};
  ensureDraftsMap();
  let subs = listenersByKey.get(key);
  if (!subs) {
    subs = new Set();
    listenersByKey.set(key, subs);
  }
  subs.add(listener);
  return () => {
    const cur = listenersByKey.get(key);
    if (!cur) return;
    cur.delete(listener);
    if (cur.size === 0) {
      listenersByKey.delete(key);
    }
  };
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
  if (persistTimer !== null) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  if (typeof window !== "undefined" && windowListenersInstalled) {
    window.removeEventListener("pagehide", flushPersistedDrafts);
    window.removeEventListener("beforeunload", flushPersistedDrafts);
    window.removeEventListener("blur", flushPersistedDrafts);
    window.removeEventListener("storage", onStorageEvent);
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", onVisibilityChange);
    }
    windowListenersInstalled = false;
  }
  draftsMap = null;
  updatedAtByKey.clear();
  dirtyKeys.clear();
  listenersByKey.clear();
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
  notifyKey(key);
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
