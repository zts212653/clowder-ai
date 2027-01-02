import { forgetVideoDraft, pruneVideoDrafts } from "./videoDraftCache.ts";
import { useCallback, useSyncExternalStore } from "react";
import { tr } from "./i18n.ts";
import { ApiError, isBackendReachabilityError } from "./api/client.ts";
import { isUncertainSendError } from "./mobileSheet.ts";
import type { Attachment, MessageQuote } from "./api.ts";
import { appendInlineTokensToDraftText } from "./composerHighlight.ts";
import { sanitizeDraftQuote } from "./messageQuote.ts";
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
  /** Zero-copy local file/directory reference pasted/dropped/picked in a local work topic. */
  localPath?: { path: string; isDir?: boolean };
  preserveOnRemove?: boolean;
  pastedText?: string;
  relayVideo?: { hostId: string; topicId: string };
}

export interface TopicDraft {
  text: string;
  attachments: DraftAttachment[];
  quote?: MessageQuote;
}

export interface DraftInserters {
  inlineTokens?: (tokens: readonly string[]) => void;
  quoteBlock?: (quoteBlock: string) => void;
  focus?: () => void;
}

export const EMPTY_DRAFT: TopicDraft = { text: "", attachments: [] };
export const NEW_TOPIC_DRAFT_KEY = "__new__";
export function newTopicDraftKey(hostId = ""): string {
  const h = hostId.trim();
  return h ? `${NEW_TOPIC_DRAFT_KEY}:${h}` : NEW_TOPIC_DRAFT_KEY;
}
export const DRAFTS_STORAGE_KEY = "clowder-drafts-v1";
const DRAFT_KEY_PREFIX = "clowder-draft:v1:";
const PERSIST_DEBOUNCE_MS = 120;

const draftCache = new Map<string, TopicDraft>();
const pendingWrites = new Set<string>();
const listenersByKey = new Map<string, Set<() => void>>();
const insertersByKey = new Map<string, DraftInserters>();
let persistTimer: ReturnType<typeof setTimeout> | null = null;
let windowListenersInstalled = false;
let legacyMigrated = false;

function draftStorageKey(key: string): string {
  return DRAFT_KEY_PREFIX + encodeURIComponent(key);
}

function getLocalStorage(): Storage | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function persistedAttachment({ pastedText: _omit, preserveOnRemove: _memory, ...rest }: DraftAttachment) {
  // Camera preview blobs are scoped to one document, including in previously saved drafts.
  const preview = rest.previewUrl;
  const previewUrl = typeof preview === "string" && !preview.startsWith("blob:")
    ? preview
    : rest.server?.isImage ? rest.server.url : undefined;
  return { ...rest, previewUrl };
}

// This localStorage entry only carries metadata for a manual receipt check.
// The tab-scoped recording cache has a separate lifetime and contains no errors.
function storedAttachments(items: DraftAttachment[]): DraftAttachment[] {
  const saved: DraftAttachment[] = [];
  for (const a of items) {
    if (a?.status === "ready" && a.server?.id) {
      saved.push(persistedAttachment(a));
    } else if (
      a?.status === "ready" &&
      a.localPath &&
      typeof a.localPath.path === "string" &&
      a.localPath.path.trim() !== ""
    ) {
      saved.push(persistedAttachment(a));
    } else if (a?.relayVideo && (a.status === "uploading" || a.status === "error") &&
      typeof a.name === "string" && typeof a.mimeType === "string" && Number.isSafeInteger(a.size) &&
      typeof a.localId === "string" && /^[a-zA-Z0-9_-]{8,64}$/.test(a.localId) &&
      typeof a.relayVideo.hostId === "string" && a.relayVideo.hostId.trim() &&
      typeof a.relayVideo.topicId === "string" && a.relayVideo.topicId.trim()) {
      const { localId, name, size, mimeType, relayVideo: { hostId, topicId } } = a;
      saved.push({ localId, name, size, mimeType, relayVideo: { hostId, topicId },
        isImage: false, isText: false, status: "error" });
    }
  }
  return saved;
}

function sanitizeDraft(raw: unknown): TopicDraft | null {
  if (!raw || typeof raw !== "object") return null;
  const val = raw as { text?: unknown; attachments?: unknown; quote?: unknown };
  // Blank-only text is the residue of a composer that looked empty, never something worth restoring.
  const text = typeof val.text === "string" && val.text.trim() ? val.text : "";
  const attachments: DraftAttachment[] = Array.isArray(val.attachments)
    ? storedAttachments(val.attachments as DraftAttachment[])
    : [];
  const quote = sanitizeDraftQuote(val.quote);
  if (!text && attachments.length === 0 && !quote) return null;
  return quote ? { text, attachments, quote } : { text, attachments };
}

function serializeDraft(draft: TopicDraft | undefined): TopicDraft | null {
  if (!draft) return null;
  const attachments = storedAttachments(draft.attachments);
  const quote = sanitizeDraftQuote(draft.quote);
  if (!draft.text && attachments.length === 0 && !quote) return null;
  return quote ? { text: draft.text, attachments, quote } : { text: draft.text, attachments };
}

function removePersistedDraft(key: string): void {
  const storage = getLocalStorage();
  if (!storage) return;
  try {
    storage.removeItem(draftStorageKey(key));
  } catch {
    // ignore storage errors
  }
}

function ensureLegacyMigrated(): void {
  if (legacyMigrated) return;
  const storage = getLocalStorage();
  if (!storage) return;
  legacyMigrated = true;
  let raw: string | null = null;
  try {
    raw = storage.getItem(DRAFTS_STORAGE_KEY);
  } catch {
    return;
  }
  if (!raw) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    try {
      storage.removeItem(DRAFTS_STORAGE_KEY);
    } catch {
      // ignore
    }
    return;
  }
  if (parsed && typeof parsed === "object") {
    let allSucceeded = true;
    for (const [key, val] of Object.entries(parsed as Record<string, unknown>)) {
      if (!key) continue;
      const entry = sanitizeDraft(val);
      if (!entry) continue;
      const singleKey = draftStorageKey(key);
      try {
        if (storage.getItem(singleKey) === null) {
          storage.setItem(singleKey, JSON.stringify(entry));
        }
      } catch {
        allSucceeded = false;
      }
    }
    if (!allSucceeded) return;
  }
  try {
    storage.removeItem(DRAFTS_STORAGE_KEY);
  } catch {
    // ignore
  }
}

function onVisibilityChange(): void {
  if (typeof document !== "undefined" && document.visibilityState === "hidden") {
    flushPersistedDrafts();
  }
}

function installWindowListeners(): void {
  if (typeof window === "undefined" || windowListenersInstalled) return;
  windowListenersInstalled = true;
  void pruneVideoDrafts();
  window.addEventListener("pagehide", flushPersistedDrafts);
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibilityChange);
  }
}

export function flushPersistedDrafts(): void {
  if (persistTimer !== null) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  if (pendingWrites.size === 0) return;
  const storage = getLocalStorage();
  const keys = Array.from(pendingWrites);
  pendingWrites.clear();
  if (!storage) return;
  for (const key of keys) {
    const entry = serializeDraft(draftCache.get(key));
    const singleKey = draftStorageKey(key);
    try {
      if (entry) storage.setItem(singleKey, JSON.stringify(entry));
      else storage.removeItem(singleKey);
    } catch {
      // Keep memory draft usable when storage quota/access fails.
    }
  }
}

function schedulePersistDraft(key: string): void {
  if (typeof window === "undefined") return;
  installWindowListeners();
  pendingWrites.add(key);
  if (persistTimer !== null) clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    persistTimer = null;
    flushPersistedDrafts();
  }, PERSIST_DEBOUNCE_MS);
}

function notifyKey(key: string): void {
  const subs = listenersByKey.get(key);
  if (!subs) return;
  for (const listener of subs) listener();
}

export function getTopicDraft(key: string): TopicDraft {
  if (!key) return EMPTY_DRAFT;
  ensureLegacyMigrated();
  const cached = draftCache.get(key);
  if (cached) return cached;
  installWindowListeners();
  let loaded: TopicDraft | null = null;
  const storage = getLocalStorage();
  if (storage) {
    try {
      const raw = storage.getItem(draftStorageKey(key));
      if (raw) loaded = sanitizeDraft(JSON.parse(raw));
    } catch {
      loaded = null;
    }
  }
  const result = loaded ?? EMPTY_DRAFT;
  draftCache.set(key, result);
  return result;
}

export function updateTopicDraft(
  key: string,
  updater: TopicDraft | ((prev: TopicDraft) => TopicDraft),
): void {
  if (!key) return;
  ensureLegacyMigrated();
  const current = getTopicDraft(key);
  const next = typeof updater === "function" ? updater(current) : updater;
  if (!next.text && next.attachments.length === 0 && !next.quote) {
    const wasPending = pendingWrites.delete(key);
    const hadContent = current !== EMPTY_DRAFT;
    draftCache.set(key, EMPTY_DRAFT);
    // Remove synchronously even on cold cache so a cleared/just-sent draft never resurrects.
    removePersistedDraft(key);
    if (hadContent || wasPending) notifyKey(key);
    return;
  }
  if (next === current) return;
  draftCache.set(key, next);
  notifyKey(key);
  if (!serializeDraft(next)) {
    pendingWrites.delete(key);
    removePersistedDraft(key);
    return;
  }
  schedulePersistDraft(key);
}

export function registerDraftInserters(key: string, inserters: DraftInserters): () => void {
  if (!key) return () => {};
  insertersByKey.set(key, inserters);
  return () => {
    if (insertersByKey.get(key) === inserters) insertersByKey.delete(key);
  };
}

export function insertDraftInlineTokens(key: string, tokens: readonly string[]): boolean {
  if (!key || tokens.length === 0) return false;
  const clean = tokens.map((t) => t.trim()).filter(Boolean);
  if (clean.length === 0) return false;
  const active = insertersByKey.get(key)?.inlineTokens;
  if (active) {
    active(clean);
    return true;
  }
  updateTopicDraft(key, (prev) => ({
    ...prev,
    text: appendInlineTokensToDraftText(prev.text, clean),
  }));
  return false;
}

export function insertDraftQuoteBlock(key: string, quoteBlock: string): boolean {
  if (!key || !quoteBlock) return false;
  const active = insertersByKey.get(key)?.quoteBlock;
  if (active) {
    active(quoteBlock);
    return true;
  }
  updateTopicDraft(key, (prev) => ({
    ...prev,
    text: appendQuoteBlockToDraftText(prev.text, quoteBlock),
  }));
  return false;
}

export function setTopicDraftQuote(key: string, quote: MessageQuote | null): void {
  if (!key) return;
  const clean = quote ? sanitizeDraftQuote(quote) : undefined;
  updateTopicDraft(key, (prev) => {
    if (!clean) {
      if (!prev.quote) return prev;
      const { quote: _drop, ...rest } = prev;
      return rest;
    }
    return { ...prev, quote: clean };
  });
  if (clean) {
    insertersByKey.get(key)?.focus?.();
  }
}

export function deleteTopicDraft(key: string): void {
  if (sends.delete(key)) notifyKey(key);
  if (!key) return;
  ensureLegacyMigrated();
  const wasPending = pendingWrites.delete(key);
  for (const att of getTopicDraft(key).attachments) if (att.relayVideo) forgetVideoDraft(att);
  const hadContent = draftCache.get(key) !== undefined && draftCache.get(key) !== EMPTY_DRAFT;
  draftCache.delete(key);
  removePersistedDraft(key);
  if (hadContent || wasPending) notifyKey(key);
}

export function subscribeTopicDraft(key: string, listener: () => void): () => void {
  if (!key) return () => {};
  installWindowListeners();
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
    if (cur.size === 0) listenersByKey.delete(key);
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
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", onVisibilityChange);
    }
    windowListenersInstalled = false;
  }
  draftCache.clear();
  pendingWrites.clear();
  listenersByKey.clear();
  insertersByKey.clear();
  legacyMigrated = false;
}

export type SendRecoveryKind = "fail" | "unknown" | "saved" | "notice";

export interface SendRecovery {
  kind: SendRecoveryKind;
  message: string;
  draft?: TopicDraft;
}

interface SendState {
  sending: boolean;
  recovery: SendRecovery | null;
}

const idle: SendState = { sending: false, recovery: null };
const sends = new Map<string, SendState>();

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

function setSend(key: string, state: SendState): void {
  if (!key) return;
  if (state.sending || state.recovery) sends.set(key, state);
  else sends.delete(key);
  notifyKey(key);
}

export function reportTopicRefreshFailure(key: string, error: unknown): void {
  const state = getDraftSend(key);
  if (state.recovery) return;
  const detail = error instanceof Error ? error.message : String(error);
  setSend(key, {
    ...state,
    recovery: {
      kind: "notice",
      message: tr("话题列表刷新失败：", "Topic list refresh failed: ") + detail,
    },
  });
}

export function dismissRecovery(key: string): void {
  const state = getDraftSend(key);
  setSend(key, { ...state, recovery: null });
}

export function mergeRestoredDraft(current: TopicDraft, restored: TopicDraft): TopicDraft {
  const attachments = [...current.attachments];
  for (const a of restored.attachments) {
    const i = attachments.findIndex(
      (b) =>
        a.localId === b.localId ||
        (a.server?.id && a.server.id === b.server?.id) ||
        (a.localPath?.path && a.localPath.path === b.localPath?.path),
    );
    if (i < 0) attachments.push(a);
    else if (a.preserveOnRemove) attachments[i] = { ...attachments[i], preserveOnRemove: true };
  }
  const quote = current.quote ?? restored.quote;
  return {
    text: [current.text, restored.text].filter(Boolean).join("\n"),
    attachments,
    ...(quote ? { quote } : {}),
  };
}

export function recoverFailedSend(key: string, draft: TopicDraft, error: unknown): void {
  const state = getDraftSend(key);
  const message = error instanceof Error ? error.message : String(error);
  const apiError = error instanceof ApiError ? error : undefined;
  const saved = apiError?.data?.messageSaved;
  const previous =
    state.recovery?.draft && state.recovery.draft !== draft ? state.recovery.draft : undefined;

  if (saved === true) {
    const hint = previous
      ? tr("（可恢复的是此前的草稿，请先核对消息和队列。）", " Check messages and the queue before restoring the earlier draft.")
      : "";
    setSend(key, {
      sending: false,
      recovery: { kind: "saved", message: message + hint, draft: previous },
    });
    return;
  }
  if (
    saved !== false &&
    (isBackendReachabilityError(error) ||
      isUncertainSendError(message) ||
      apiError?.status === 429 ||
      (apiError?.status ?? 0) >= 500)
  ) {
    const protectedDraft: TopicDraft = {
      ...draft,
      attachments: draft.attachments.map((a) => ({ ...a, preserveOnRemove: true })),
    };
    setSend(key, {
      sending: false,
      recovery: {
        kind: "unknown",
        message: tr("发送结果未知，请先核对消息和队列。", "Check messages and the queue before retrying."),
        draft: protectedDraft,
      },
    });
    return;
  }
  if (getTopicDraft(key) === EMPTY_DRAFT) {
    updateTopicDraft(key, draft);
    const hint = previous
      ? tr("（另有一条更早的草稿待恢复。）", " (An earlier draft is still available to restore.)")
      : "";
    setSend(key, {
      sending: false,
      recovery: { kind: "fail", message: message + hint, draft: previous },
    });
    return;
  }
  setSend(key, {
    sending: false,
    recovery: { kind: "fail", message, draft },
  });
}

export async function sendDraft(
  key: string,
  draft: TopicDraft,
  send: () => Promise<void>,
): Promise<void> {
  const state = getDraftSend(key);
  if (state.sending) return;
  setSend(key, { sending: true, recovery: state.recovery?.draft ? state.recovery : null });
  updateTopicDraft(key, EMPTY_DRAFT);
  try {
    await send();
  } catch (error) {
    if (getDraftSend(key).sending) recoverFailedSend(key, draft, error);
  } finally {
    const cur = getDraftSend(key);
    if (cur.sending) setSend(key, { ...cur, sending: false });
  }
}

export function draftForCreatedTopic(id: string, draft: TopicDraft): TopicDraft {
  return {
    ...draft,
    attachments: draft.attachments.map((a) => {
      if (!a.server) return a;
      const url = "/api/v1/topics/" + encodeURIComponent(id) + "/attachments/" + encodeURIComponent(a.server.id);
      return { ...a, server: { ...a.server, url }, previewUrl: a.isImage ? url : a.previewUrl };
    }),
  };
}
