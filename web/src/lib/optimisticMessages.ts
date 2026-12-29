import { useSyncExternalStore } from "react";
import { ApiError, isBackendReachabilityError } from "./api/client.ts";
import type {
  Attachment,
  DeliveryMode,
  Message,
  MessageQuote,
  TopicQueueSnapshot,
} from "./api/topicsTypes.ts";
import { tr } from "./i18n.ts";
import { isUncertainSendError } from "./mobileSheet.ts";

export const OPTIMISTIC_MESSAGE_PREFIX = "__opt_msg__";
export const PENDING_SPINNER_DELAY_MS = 1000;
const MAX_CLAIMED_IDS_PER_SCOPE = 64;

export type OptimisticSendStatus = "sending" | "failed";

export interface OptimisticPostResult {
  message?: Message;
  queued?: boolean;
  queue?: TopicQueueSnapshot;
}

export interface OptimisticMessageEntry {
  clientId: string;
  scopeKey: string;
  topicId: string;
  afterMaxSeq: number;
  getCurrentMaxSeq?: () => number;
  getConfirmedMessages?: () => readonly Message[];
  verifyUnsent?: () => Promise<readonly Message[] | null>;
  status: OptimisticSendStatus;
  uncertain?: boolean;
  startedAt: number;
  error?: string;
  message: Message;
  attachmentIds: string[];
  delivery?: DeliveryMode;
  post: () => Promise<OptimisticPostResult>;
  onSettled?: (res: OptimisticPostResult) => void;
  onSavedError?: (error: ApiError) => void;
  onFailure?: (message: string, err: unknown) => void;
}

const EMPTY_LIST: readonly OptimisticMessageEntry[] = [];

let nextClientSeq = 1;
const entriesById = new Map<string, OptimisticMessageEntry>();
const scopeOrder = new Map<string, string[]>();
const scopeSnapshot = new Map<string, readonly OptimisticMessageEntry[]>();
const scopeListeners = new Map<string, Set<() => void>>();
const entryListeners = new Map<string, Set<() => void>>();
const claimedConfirmedByScope = new Map<string, Set<string>>();

export function isOptimisticMessageId(id: string | undefined): boolean {
  return Boolean(id && id.startsWith(OPTIMISTIC_MESSAGE_PREFIX));
}

export function buildOptimisticScopeKey(hostId: string, topicId: string): string {
  return `${hostId}:${topicId}`;
}

function claimConfirmedId(scopeKey: string, msgId: string | undefined): void {
  if (!scopeKey || !msgId) return;
  let set = claimedConfirmedByScope.get(scopeKey);
  if (!set) {
    set = new Set();
    claimedConfirmedByScope.set(scopeKey, set);
  }
  set.add(msgId);
  while (set.size > MAX_CLAIMED_IDS_PER_SCOPE) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
}

function isConfirmedClaimed(scopeKey: string, msgId: string): boolean {
  return Boolean(claimedConfirmedByScope.get(scopeKey)?.has(msgId));
}

function sameAttachmentList(confirmed: Message, entry: OptimisticMessageEntry): boolean {
  const confirmedAtts = confirmed.attachments ?? [];
  if (confirmedAtts.length !== entry.attachmentIds.length) return false;
  if (confirmedAtts.length === 0) return true;
  for (let i = 0; i < entry.attachmentIds.length; i += 1) {
    if (confirmedAtts[i]?.id !== entry.attachmentIds[i]) return false;
  }
  return true;
}

function matchesConfirmedMessage(confirmed: Message, entry: OptimisticMessageEntry): boolean {
  return (
    confirmed.topicId === entry.topicId &&
    confirmed.senderType === "user" &&
    confirmed.seq > entry.afterMaxSeq &&
    confirmed.content.trim() === entry.message.content &&
    sameAttachmentList(confirmed, entry) &&
    (confirmed.quote?.messageId ?? "") === (entry.message.quote?.messageId ?? "") &&
    (confirmed.quote?.snippet ?? "") === (entry.message.quote?.snippet ?? "")
  );
}

function findUnclaimedMatch(
  entry: OptimisticMessageEntry,
  confirmed: readonly Message[],
  extraUsed?: ReadonlySet<string>,
): Message | undefined {
  for (const m of confirmed) {
    if (isConfirmedClaimed(entry.scopeKey, m.id)) continue;
    if (extraUsed?.has(m.id)) continue;
    if (matchesConfirmedMessage(m, entry)) return m;
  }
  return undefined;
}

function isUncertainFailure(err: unknown, errMsg: string): boolean {
  const apiError = err instanceof ApiError ? err : undefined;
  if (apiError?.data?.messageSaved === false) return false;
  return (
    isBackendReachabilityError(err) ||
    isUncertainSendError(errMsg) ||
    apiError?.status === 429 ||
    (apiError?.status ?? 0) >= 500
  );
}

function rebuildScopeSnapshot(scopeKey: string): void {
  const ids = scopeOrder.get(scopeKey);
  if (!ids || ids.length === 0) {
    scopeOrder.delete(scopeKey);
    scopeSnapshot.delete(scopeKey);
    return;
  }
  const list: OptimisticMessageEntry[] = [];
  for (const id of ids) {
    const e = entriesById.get(id);
    if (e) list.push(e);
  }
  if (list.length === 0) {
    scopeOrder.delete(scopeKey);
    scopeSnapshot.delete(scopeKey);
  } else {
    scopeSnapshot.set(scopeKey, list);
  }
}

function emitScope(scopeKey: string): void {
  rebuildScopeSnapshot(scopeKey);
  const subs = scopeListeners.get(scopeKey);
  if (!subs) return;
  for (const fn of Array.from(subs)) fn();
}

function emitEntry(clientId: string): void {
  const subs = entryListeners.get(clientId);
  if (!subs) return;
  for (const fn of Array.from(subs)) fn();
}

function subscribeScope(scopeKey: string, listener: () => void): () => void {
  if (!scopeKey) return () => {};
  let set = scopeListeners.get(scopeKey);
  if (!set) {
    set = new Set();
    scopeListeners.set(scopeKey, set);
  }
  set.add(listener);
  return () => {
    const cur = scopeListeners.get(scopeKey);
    if (!cur) return;
    cur.delete(listener);
    if (cur.size === 0) scopeListeners.delete(scopeKey);
  };
}

function subscribeEntry(clientId: string, listener: () => void): () => void {
  if (!clientId) return () => {};
  let set = entryListeners.get(clientId);
  if (!set) {
    set = new Set();
    entryListeners.set(clientId, set);
  }
  set.add(listener);
  return () => {
    const cur = entryListeners.get(clientId);
    if (!cur) return;
    cur.delete(listener);
    if (cur.size === 0) entryListeners.delete(clientId);
  };
}

export function getOptimisticMessages(scopeKey: string): readonly OptimisticMessageEntry[] {
  if (!scopeKey) return EMPTY_LIST;
  return scopeSnapshot.get(scopeKey) ?? EMPTY_LIST;
}

export function getOptimisticEntry(clientId: string): OptimisticMessageEntry | undefined {
  return entriesById.get(clientId);
}

export function useOptimisticMessages(scopeKey: string): readonly OptimisticMessageEntry[] {
  return useSyncExternalStore(
    (cb) => subscribeScope(scopeKey, cb),
    () => getOptimisticMessages(scopeKey),
    () => EMPTY_LIST,
  );
}

export function useOptimisticEntry(clientId: string): OptimisticMessageEntry | undefined {
  const active = isOptimisticMessageId(clientId);
  return useSyncExternalStore(
    (cb) => (active ? subscribeEntry(clientId, cb) : () => {}),
    () => (active ? getOptimisticEntry(clientId) : undefined),
    () => undefined,
  );
}

function removeEntry(clientId: string): void {
  const entry = entriesById.get(clientId);
  if (!entry) return;
  entriesById.delete(clientId);
  const ids = scopeOrder.get(entry.scopeKey);
  if (ids) {
    const next = ids.filter((id) => id !== clientId);
    if (next.length === 0) scopeOrder.delete(entry.scopeKey);
    else scopeOrder.set(entry.scopeKey, next);
  }
  emitScope(entry.scopeKey);
  emitEntry(clientId);
}

function reconcileUncertainEntries(scopeKey: string, confirmed: readonly Message[]): void {
  const ids = scopeOrder.get(scopeKey);
  if (!ids || ids.length === 0 || confirmed.length === 0) return;
  for (const id of [...ids]) {
    const entry = entriesById.get(id);
    if (!entry || entry.status !== "failed" || !entry.uncertain) continue;
    const hit = findUnclaimedMatch(entry, confirmed);
    if (hit) {
      claimConfirmedId(scopeKey, hit.id);
      removeEntry(id);
    }
  }
}

async function runAttempt(clientId: string, verifyBeforePost = false): Promise<void> {
  const entry = entriesById.get(clientId);
  if (!entry) return;
  try {
    if (verifyBeforePost && entry.verifyUnsent) {
      const serverMsgs = await entry.verifyUnsent();
      const cur = entriesById.get(clientId);
      if (!cur) return;
      if (serverMsgs) {
        const hit = findUnclaimedMatch(cur, serverMsgs);
        if (hit) {
          claimConfirmedId(cur.scopeKey, hit.id);
          cur.onSettled?.({ message: hit });
          removeEntry(clientId);
          return;
        }
      }
    }
    const res = await entry.post();
    const cur = entriesById.get(clientId);
    if (!cur) {
      if (res.message?.id) claimConfirmedId(entry.scopeKey, res.message.id);
      entry.onSettled?.(res);
      return;
    }
    if (res.message?.id) claimConfirmedId(cur.scopeKey, res.message.id);
    cur.onSettled?.(res);
    removeEntry(clientId);
  } catch (err) {
    const cur = entriesById.get(clientId);
    if (!cur) return;
    if (err instanceof ApiError && err.data?.messageSaved === true) {
      removeEntry(clientId);
      cur.onSavedError?.(err);
      return;
    }
    const rawMsg = err instanceof Error && err.message.trim()
      ? err.message.trim()
      : tr("发送失败，请重试", "Failed to send — please retry");
    const uncertain = verifyBeforePost || isUncertainFailure(err, rawMsg);
    if (uncertain) {
      const confirmed = cur.getConfirmedMessages?.() ?? [];
      const hit = findUnclaimedMatch(cur, confirmed);
      if (hit) {
        claimConfirmedId(cur.scopeKey, hit.id);
        removeEntry(clientId);
        return;
      }
    }
    const errMsg = uncertain
      ? tr("发送结果未知，请先核对消息后再重试", "Delivery uncertain — check messages before retrying")
      : rawMsg;
    const failed: OptimisticMessageEntry = {
      ...cur,
      status: "failed",
      uncertain,
      error: errMsg,
    };
    entriesById.set(clientId, failed);
    emitScope(failed.scopeKey);
    emitEntry(clientId);
    failed.onFailure?.(errMsg, err);
  }
}

export interface SendOptimisticMessageOptions {
  scopeKey: string;
  topicId: string;
  afterMaxSeq: number;
  getCurrentMaxSeq?: () => number;
  getConfirmedMessages?: () => readonly Message[];
  verifyUnsent?: () => Promise<readonly Message[] | null>;
  senderName?: string;
  content: string;
  attachments?: Attachment[];
  attachmentIds: string[];
  delivery?: DeliveryMode;
  quote?: MessageQuote;
  post: () => Promise<OptimisticPostResult>;
  onSettled?: (res: OptimisticPostResult) => void;
  onSavedError?: (error: ApiError) => void;
  onFailure?: (message: string, err: unknown) => void;
}

export function sendOptimisticMessage(opts: SendOptimisticMessageOptions): string {
  if (opts.getConfirmedMessages) {
    reconcileUncertainEntries(opts.scopeKey, opts.getConfirmedMessages());
  }
  const clientId = `${OPTIMISTIC_MESSAGE_PREFIX}${nextClientSeq++}`;
  const now = Date.now();
  const trimmed = opts.content.trim();
  const message: Message = {
    id: clientId,
    topicId: opts.topicId,
    seq: 0,
    channel: "public",
    senderType: "user",
    senderName: opts.senderName?.trim() || undefined,
    content: trimmed,
    attachments: opts.attachments && opts.attachments.length > 0 ? opts.attachments : undefined,
    quote: opts.quote,
    status: "complete",
    createdAt: new Date(now).toISOString(),
  };
  const entry: OptimisticMessageEntry = {
    clientId,
    scopeKey: opts.scopeKey,
    topicId: opts.topicId,
    afterMaxSeq: opts.afterMaxSeq,
    getCurrentMaxSeq: opts.getCurrentMaxSeq,
    getConfirmedMessages: opts.getConfirmedMessages,
    verifyUnsent: opts.verifyUnsent,
    status: "sending",
    startedAt: now,
    message,
    attachmentIds: [...opts.attachmentIds],
    delivery: opts.delivery,
    post: opts.post,
    onSettled: opts.onSettled,
    onSavedError: opts.onSavedError,
    onFailure: opts.onFailure,
  };
  entriesById.set(clientId, entry);
  const ids = scopeOrder.get(opts.scopeKey);
  if (ids) ids.push(clientId);
  else scopeOrder.set(opts.scopeKey, [clientId]);
  emitScope(opts.scopeKey);
  emitEntry(clientId);
  void runAttempt(clientId, false);
  return clientId;
}

export function retryOptimisticMessage(clientId: string): void {
  const cur = entriesById.get(clientId);
  if (!cur || cur.status !== "failed") return;
  if (cur.uncertain && cur.getConfirmedMessages) {
    const hit = findUnclaimedMatch(cur, cur.getConfirmedMessages());
    if (hit) {
      claimConfirmedId(cur.scopeKey, hit.id);
      removeEntry(clientId);
      return;
    }
  }
  const verifyBeforePost = Boolean(cur.uncertain);
  const retrying: OptimisticMessageEntry = {
    ...cur,
    afterMaxSeq: verifyBeforePost
      ? cur.afterMaxSeq
      : Math.max(cur.afterMaxSeq, cur.getCurrentMaxSeq?.() ?? cur.afterMaxSeq),
    status: "sending",
    startedAt: Date.now(),
    error: undefined,
  };
  entriesById.set(clientId, retrying);
  emitScope(retrying.scopeKey);
  emitEntry(clientId);
  void runAttempt(clientId, verifyBeforePost);
}

export function dismissOptimisticMessage(clientId: string): void {
  removeEntry(clientId);
}

export function purgeOptimisticMessagesForTopic(topicId: string): void {
  if (!topicId) return;
  const toRemove: string[] = [];
  const scopesToClear = new Set<string>();
  for (const [id, entry] of entriesById) {
    if (entry.topicId === topicId) {
      toRemove.push(id);
      scopesToClear.add(entry.scopeKey);
    }
  }
  for (const id of toRemove) removeEntry(id);
  for (const sk of scopesToClear) claimedConfirmedByScope.delete(sk);
}

export function resetOptimisticMessagesForTest(): void {
  nextClientSeq = 1;
  entriesById.clear();
  scopeOrder.clear();
  scopeSnapshot.clear();
  scopeListeners.clear();
  entryListeners.clear();
  claimedConfirmedByScope.clear();
}

/**
 * Appends active optimistic user messages after confirmed server messages, suppressing any
 * in-flight or uncertain placeholder already echoed by SSE/sync (matched 1-to-1).
 */
export function mergeOptimisticMessages(
  confirmed: readonly Message[],
  entries: readonly OptimisticMessageEntry[],
): Message[] {
  if (entries.length === 0) return confirmed as Message[];
  const matchedConfirmedIds = new Set<string>();
  const tail: Message[] = [];
  for (const entry of entries) {
    if (entry.status === "sending" || (entry.status === "failed" && entry.uncertain)) {
      const hit = findUnclaimedMatch(entry, confirmed, matchedConfirmedIds);
      if (hit) {
        matchedConfirmedIds.add(hit.id);
        continue;
      }
    }
    tail.push(entry.message);
  }
  return tail.length === 0 ? (confirmed as Message[]) : [...confirmed, ...tail];
}
