import { useSyncExternalStore } from "react";
import { ApiError, isBackendReachabilityError } from "./api/client.ts";
import type { Attachment, DeliveryMode, Message, MessageQuote, TopicQueueSnapshot } from "./api/topicsTypes.ts";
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

export interface OptimisticMessageEntry extends Omit<SendOptimisticMessageOptions, "senderName" | "content" | "attachments" | "quote"> {
  clientId: string;
  status: OptimisticSendStatus;
  uncertain?: boolean;
  startedAt: number;
  error?: string;
  message: Message;
}

const EMPTY_LIST: readonly OptimisticMessageEntry[] = [];

let nextClientSeq = 1;
const entriesById = new Map<string, OptimisticMessageEntry>();
const scopeOrder = new Map<string, string[]>();
const scopeSnapshot = new Map<string, readonly OptimisticMessageEntry[]>();
const scopeListeners = new Map<string, Set<() => void>>();
const entryListeners = new Map<string, Set<() => void>>();
const claimedByScope = new Map<string, Set<string>>();

export function isOptimisticMessageId(id: string | undefined): boolean {
  return Boolean(id?.startsWith(OPTIMISTIC_MESSAGE_PREFIX));
}

export function buildOptimisticScopeKey(hostId: string, topicId: string): string {
  return `${hostId}:${topicId}`;
}

function subscribeMap(map: Map<string, Set<() => void>>, key: string, listener: () => void): () => void {
  if (!key) return () => {};
  let set = map.get(key);
  if (!set) {
    set = new Set();
    map.set(key, set);
  }
  set.add(listener);
  return () => {
    const cur = map.get(key);
    cur?.delete(listener);
    if (cur?.size === 0) map.delete(key);
  };
}

function notifyMap(map: Map<string, Set<() => void>>, key: string): void {
  const subs = map.get(key);
  if (!subs) return;
  for (const fn of Array.from(subs)) fn();
}

function emitScope(scopeKey: string): void {
  const list = (scopeOrder.get(scopeKey) ?? [])
    .map((id) => entriesById.get(id))
    .filter((e): e is OptimisticMessageEntry => Boolean(e));
  if (list.length === 0) {
    scopeOrder.delete(scopeKey);
    scopeSnapshot.delete(scopeKey);
  } else {
    scopeSnapshot.set(scopeKey, list);
  }
  notifyMap(scopeListeners, scopeKey);
}

function claimConfirmedId(scopeKey: string, msgId: string | undefined): void {
  if (!scopeKey || !msgId) return;
  let set = claimedByScope.get(scopeKey);
  if (!set) {
    set = new Set();
    claimedByScope.set(scopeKey, set);
  }
  set.add(msgId);
  while (set.size > MAX_CLAIMED_IDS_PER_SCOPE) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
}

function sameAttachmentList(confirmed: Message, entry: OptimisticMessageEntry): boolean {
  const atts = confirmed.attachments ?? [];
  return atts.length === entry.attachmentIds.length && entry.attachmentIds.every((id, i) => atts[i]?.id === id);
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
  const claimed = claimedByScope.get(entry.scopeKey);
  return confirmed.find(
    (m) => !claimed?.has(m.id) && !extraUsed?.has(m.id) && matchesConfirmedMessage(m, entry),
  );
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

export function getOptimisticMessages(scopeKey: string): readonly OptimisticMessageEntry[] {
  return scopeKey ? (scopeSnapshot.get(scopeKey) ?? EMPTY_LIST) : EMPTY_LIST;
}

export function getOptimisticEntry(clientId: string): OptimisticMessageEntry | undefined {
  return entriesById.get(clientId);
}

export function useOptimisticMessages(scopeKey: string): readonly OptimisticMessageEntry[] {
  return useSyncExternalStore(
    (cb) => subscribeMap(scopeListeners, scopeKey, cb),
    () => getOptimisticMessages(scopeKey),
    () => EMPTY_LIST,
  );
}

export function useOptimisticEntry(clientId: string): OptimisticMessageEntry | undefined {
  const active = isOptimisticMessageId(clientId);
  return useSyncExternalStore(
    (cb) => (active ? subscribeMap(entryListeners, clientId, cb) : () => {}),
    () => (active ? getOptimisticEntry(clientId) : undefined),
    () => undefined,
  );
}

function removeEntry(clientId: string): void {
  const entry = entriesById.get(clientId);
  if (!entry) return;
  entriesById.delete(clientId);
  const next = (scopeOrder.get(entry.scopeKey) ?? []).filter((id) => id !== clientId);
  if (next.length === 0) scopeOrder.delete(entry.scopeKey);
  else scopeOrder.set(entry.scopeKey, next);
  emitScope(entry.scopeKey);
  notifyMap(entryListeners, clientId);
}

function reconcileUncertainEntries(scopeKey: string, confirmed: readonly Message[]): void {
  const ids = scopeOrder.get(scopeKey);
  if (!ids?.length || !confirmed.length) return;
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
      const hit = serverMsgs ? findUnclaimedMatch(cur, serverMsgs) : undefined;
      if (hit) {
        claimConfirmedId(cur.scopeKey, hit.id);
        cur.onSettled?.({ message: hit });
        removeEntry(clientId);
        return;
      }
    }
    const res = await entry.post();
    const cur = entriesById.get(clientId);
    if (res.message?.id) claimConfirmedId((cur ?? entry).scopeKey, res.message.id);
    (cur ?? entry).onSettled?.(res);
    if (cur) removeEntry(clientId);
  } catch (err) {
    const cur = entriesById.get(clientId);
    if (!cur) return;
    if (err instanceof ApiError && err.data?.messageSaved === true) {
      removeEntry(clientId);
      cur.onSavedError?.(err);
      return;
    }
    const rawMsg =
      err instanceof Error && err.message.trim()
        ? err.message.trim()
        : tr("发送失败，请重试", "Failed to send — please retry");
    const uncertain = verifyBeforePost || isUncertainFailure(err, rawMsg);
    if (uncertain) {
      const hit = findUnclaimedMatch(cur, cur.getConfirmedMessages?.() ?? []);
      if (hit) {
        claimConfirmedId(cur.scopeKey, hit.id);
        removeEntry(clientId);
        return;
      }
    }
    const errMsg = uncertain
      ? tr("发送结果未知，请先核对消息后再重试", "Delivery uncertain — check messages before retrying")
      : rawMsg;
    const failed: OptimisticMessageEntry = { ...cur, status: "failed", uncertain, error: errMsg };
    entriesById.set(clientId, failed);
    emitScope(failed.scopeKey);
    notifyMap(entryListeners, clientId);
    failed.onFailure?.(errMsg, err);
  }
}

export function sendOptimisticMessage(opts: SendOptimisticMessageOptions): string {
  if (opts.getConfirmedMessages) reconcileUncertainEntries(opts.scopeKey, opts.getConfirmedMessages());
  const clientId = `${OPTIMISTIC_MESSAGE_PREFIX}${nextClientSeq++}`;
  const now = Date.now();
  const message: Message = {
    id: clientId,
    topicId: opts.topicId,
    seq: 0,
    channel: "public",
    senderType: "user",
    senderName: opts.senderName?.trim() || undefined,
    content: opts.content.trim(),
    attachments: opts.attachments?.length ? opts.attachments : undefined,
    quote: opts.quote,
    status: "complete",
    createdAt: new Date(now).toISOString(),
  };
  const { senderName: _sn, content: _c, attachments: _a, quote: _q, ...rest } = opts;
  entriesById.set(clientId, {
    ...rest,
    clientId,
    status: "sending",
    startedAt: now,
    message,
    attachmentIds: [...opts.attachmentIds],
  });
  const ids = scopeOrder.get(opts.scopeKey);
  if (ids) ids.push(clientId);
  else scopeOrder.set(opts.scopeKey, [clientId]);
  emitScope(opts.scopeKey);
  notifyMap(entryListeners, clientId);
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
  entriesById.set(clientId, {
    ...cur,
    afterMaxSeq: verifyBeforePost
      ? cur.afterMaxSeq
      : Math.max(cur.afterMaxSeq, cur.getCurrentMaxSeq?.() ?? cur.afterMaxSeq),
    status: "sending",
    startedAt: Date.now(),
    error: undefined,
  });
  emitScope(cur.scopeKey);
  notifyMap(entryListeners, clientId);
  void runAttempt(clientId, verifyBeforePost);
}

export function dismissOptimisticMessage(clientId: string): void {
  removeEntry(clientId);
}

export function purgeOptimisticMessagesForTopic(topicId: string): void {
  if (!topicId) return;
  const scopes = new Set<string>();
  for (const [id, entry] of Array.from(entriesById)) {
    if (entry.topicId !== topicId) continue;
    scopes.add(entry.scopeKey);
    removeEntry(id);
  }
  for (const sk of scopes) claimedByScope.delete(sk);
}

export function resetOptimisticMessagesForTest(): void {
  nextClientSeq = 1;
  entriesById.clear();
  scopeOrder.clear();
  scopeSnapshot.clear();
  scopeListeners.clear();
  entryListeners.clear();
  claimedByScope.clear();
}

/** Appends optimistic user bubbles after confirmed messages, suppressing 1-to-1 matched in-flight/uncertain echoes. */
export function mergeOptimisticMessages(
  confirmed: readonly Message[],
  entries: readonly OptimisticMessageEntry[],
): Message[] {
  if (entries.length === 0) return confirmed as Message[];
  const matched = new Set<string>();
  const tail: Message[] = [];
  for (const entry of entries) {
    if (entry.status === "sending" || (entry.status === "failed" && entry.uncertain)) {
      const hit = findUnclaimedMatch(entry, confirmed, matched);
      if (hit) {
        matched.add(hit.id);
        continue;
      }
    }
    tail.push(entry.message);
  }
  return tail.length === 0 ? (confirmed as Message[]) : [...confirmed, ...tail];
}
