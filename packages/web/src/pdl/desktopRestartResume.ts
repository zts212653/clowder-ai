'use client';

import { ContextAttachmentDraftsSchema } from '@cat-cafe/shared';
import { z } from 'zod';
import { CHAT_THREAD_ROUTE_EVENT, getThreadIdFromPathname } from '@/components/ThreadSidebar/thread-navigation';
import {
  getContextAttachmentDraft,
  getThreadDraft,
  hasPendingThreadDraft,
  syncContextAttachmentDraftToStorage,
  syncDraftToStorage,
  syncReplyDraftToStorage,
  threadReplyDrafts,
} from '@/components/thread-drafts';
import { useChatStore } from '@/stores/chatStore';
import { apiSessionIdentity } from '@/utils/api-session-identity';

/** The one-shot file the host writes before restarting; this is the page half of the same shape. */
export interface DesktopRestartDraftReply {
  id: string;
  content?: string;
  senderCatId?: string | null;
}
export interface DesktopRestartDraft {
  text?: string;
  contexts?: import('@cat-cafe/shared').ContextAttachment[];
  reply?: DesktopRestartDraftReply | null;
}
export interface DesktopRestartWorkbench {
  open: boolean;
  active: string | null;
  tabs: string[];
}
export interface DesktopRestartQueue {
  /** Messages still waiting; they stay server-owned and are never replayed by this restore. */
  pending: number;
  /** Messages already processing before the restart. */
  running: number;
}
export interface DesktopRestartRoute {
  pathname: string;
  search: string;
  hash: string;
}
export interface DesktopRestartSnapshot {
  version: 1;
  savedAt: number;
  threadId: string;
  /**
   * The observed session owner at capture time. Draft storage is scoped by owner and re-hydrates
   * when the owner first appears, so the restore must wait for (and match) this identity.
   * Optional for snapshots written before owner scoping.
   */
  ownerUserId?: string;
  route?: DesktopRestartRoute;
  reading?: { messageId: string; block?: string } | null;
  draft?: DesktopRestartDraft | null;
  workbench?: DesktopRestartWorkbench | null;
  queue?: DesktopRestartQueue | null;
}

export const DESKTOP_RESTART_SNAPSHOT_VERSION = 1;
const MAX_ID = 256;
const MAX_ROUTE = 2_048;
const MAX_TEXT = 20_000;
const MAX_REPLY = 16_000;
const MAX_CONTEXTS = 20;
const MAX_CONTEXT_BYTES = 32 * 1024;
const MAX_CONTEXT_TOTAL_BYTES = 128 * 1024;
const MAX_TABS = 20;
const MAX_TAB_KEY = 1024;
const MAX_QUEUE = 1_000;
const MAX_SNAPSHOT_BYTES = 256 * 1024;
/** Desktop launch identity (version/launch nonce) must never travel in a resume URL. */
const DESKTOP_IDENTITY_PARAM_PREFIX = '__clowder_desktop_';
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

const boundedString = (value: unknown, max: number, allowEmpty = false): value is string =>
  typeof value === 'string' && value.length <= max && (allowEmpty || value.length > 0);

const isLocalPathname = (value: unknown): value is string => {
  if (!boundedString(value, MAX_ROUTE) || !value.startsWith('/') || value.startsWith('//') || value.includes('\\')) {
    return false;
  }
  if (CONTROL_CHARACTERS.test(value)) return false;
  try {
    return new URL(value, 'https://route.invalid').origin === 'https://route.invalid';
  } catch {
    return false;
  }
};

const isSearch = (value: unknown): value is string =>
  boundedString(value, MAX_ROUTE, true) && (value === '' || value.startsWith('?')) && !CONTROL_CHARACTERS.test(value);

const isHash = (value: unknown): value is string =>
  boundedString(value, MAX_ROUTE, true) &&
  (value === '' || value.startsWith('#')) &&
  !CONTROL_CHARACTERS.test(value) &&
  !value.includes('\\');

/** Same-origin route only; identity parameters and external/protocol-relative paths are dropped. */
function stripDesktopIdentity(search: string): string {
  if (!search) return search;
  const params = new URLSearchParams(search);
  let changed = false;
  for (const key of [...params.keys()]) {
    if (key.startsWith(DESKTOP_IDENTITY_PARAM_PREFIX)) {
      params.delete(key);
      changed = true;
    }
  }
  if (!changed) return search;
  const next = params.toString();
  return next ? `?${next}` : '';
}

const utf8Length = (value: unknown): number => {
  try {
    return new TextEncoder().encode(JSON.stringify(value)).length;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
};

const safeCount = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) ? Math.min(MAX_QUEUE, Math.max(0, Math.floor(value))) : 0;

function normalizedDraft(input: DesktopRestartDraft | null | undefined): DesktopRestartDraft | null {
  if (!input) return null;
  const draft: DesktopRestartDraft = {};
  if (typeof input.text === 'string' && input.text.length) draft.text = input.text.slice(0, MAX_TEXT);
  const parsed = ContextAttachmentDraftsSchema.safeParse(input.contexts ?? []);
  if (parsed.success && parsed.data.length) {
    const contexts: import('@cat-cafe/shared').ContextAttachment[] = [];
    let total = 0;
    for (const context of parsed.data.slice(0, MAX_CONTEXTS)) {
      const bytes = utf8Length(context);
      if (bytes > MAX_CONTEXT_BYTES || total + bytes > MAX_CONTEXT_TOTAL_BYTES) continue;
      total += bytes;
      contexts.push(context);
    }
    if (contexts.length) draft.contexts = contexts;
  }
  if (input.reply && boundedString(input.reply.id, MAX_ID)) {
    const senderCatId = input.reply.senderCatId;
    draft.reply = {
      id: input.reply.id,
      ...(typeof input.reply.content === 'string' ? { content: input.reply.content.slice(0, MAX_REPLY) } : {}),
      ...(senderCatId === null
        ? { senderCatId: null }
        : typeof senderCatId === 'string'
          ? { senderCatId: senderCatId.slice(0, MAX_ID) }
          : {}),
    };
  }
  return Object.keys(draft).length ? draft : null;
}

function normalizedQueue(input: DesktopRestartQueue | null | undefined): DesktopRestartQueue | null {
  if (!input) return null;
  const pending = safeCount(input.pending);
  const running = safeCount(input.running);
  return pending || running ? { pending, running } : null;
}

function readingFromLocation(location: Pick<Location, 'search'> | undefined) {
  if (!location) return null;
  const params = new URLSearchParams(location.search);
  const messageId = params.get('message') ?? params.get('messageId');
  if (!boundedString(messageId, MAX_ID)) return null;
  const block = params.get('block');
  return { messageId, ...(boundedString(block, MAX_ID, true) ? { block } : {}) };
}

function captureWorkbench(document: Document | undefined): DesktopRestartWorkbench {
  const state = document?.defaultView?.clowderChat?.emit('workspace:restart-state', undefined);
  const panel = workbenchSchema.safeParse(state);
  if (!panel.success) return { open: false, active: null, tabs: [] };
  const { open, active, tabs } = panel.data;
  const recent = tabs.slice(-MAX_TABS);
  if (active && !recent.includes(active)) recent[0] = active;
  return { open, active, tabs: recent };
}

function captureRoute(location: Location | undefined): DesktopRestartRoute | undefined {
  if (!location) return undefined;
  const pathname = location.pathname.slice(0, MAX_ROUTE);
  if (!isLocalPathname(pathname)) return undefined;
  const search = stripDesktopIdentity(location.search.slice(0, MAX_ROUTE));
  const hash = location.hash.slice(0, MAX_ROUTE);
  return {
    pathname,
    search: isSearch(search) ? search : '',
    hash: isHash(hash) ? hash : '',
  };
}

/**
 * Read the live page into the shape the host stores. Only references are kept (thread/message ids,
 * draft text, context attachments, open workbench tabs), never message bodies or queued payloads.
 */
export function captureDesktopRestartSnapshot(input: {
  threadId: string;
  location?: Location;
  document?: Document;
  draft?: DesktopRestartDraft | null;
  queue?: DesktopRestartQueue | null;
  ownerUserId?: string | null;
  now?: number;
}): DesktopRestartSnapshot {
  const location = input.location ?? (typeof window === 'undefined' ? undefined : window.location);
  const doc = input.document ?? (typeof document === 'undefined' ? undefined : document);
  const reading = readingFromLocation(location);
  const draft = normalizedDraft(input.draft);
  const workbench = captureWorkbench(doc);
  const queue = normalizedQueue(input.queue);
  const route = captureRoute(location);
  const ownerUserId = boundedString(input.ownerUserId, MAX_ID) ? input.ownerUserId : undefined;
  return {
    version: DESKTOP_RESTART_SNAPSHOT_VERSION,
    savedAt: input.now ?? Date.now(),
    threadId: boundedString(input.threadId, MAX_ID) ? input.threadId : 'default',
    ...(ownerUserId ? { ownerUserId } : {}),
    ...(route ? { route } : {}),
    ...(reading ? { reading } : {}),
    ...(draft ? { draft } : {}),
    ...(workbench ? { workbench } : {}),
    ...(queue ? { queue } : {}),
  };
}

const id = z.string().min(1).max(MAX_ID);
const count = z.number().int().min(0).max(MAX_QUEUE);
const tab = z.string().min(1).max(MAX_TAB_KEY);
const workbenchSchema = z
  .object({
    open: z.boolean(),
    tabs: z.array(tab),
    active: tab.nullable(),
  })
  .strict()
  .refine((panel) => !panel.active || panel.tabs.includes(panel.active));
const snapshotSchema = z
  .object({
    version: z.literal(DESKTOP_RESTART_SNAPSHOT_VERSION),
    savedAt: z.number().int().positive(),
    threadId: id,
    ownerUserId: id.optional(),
    route: z
      .object({
        pathname: z.string().refine(isLocalPathname),
        search: z.string().refine(isSearch).transform(stripDesktopIdentity),
        hash: z.string().refine(isHash),
      })
      .strict()
      .optional(),
    reading: z
      .object({ messageId: id, block: z.string().max(MAX_ID).optional() })
      .strict()
      .nullish(),
    draft: z
      .object({
        text: z.string().max(MAX_TEXT).optional(),
        contexts: ContextAttachmentDraftsSchema.max(MAX_CONTEXTS)
          .refine(
            (items) =>
              items.every((item) => utf8Length(item) <= MAX_CONTEXT_BYTES) &&
              utf8Length(items) <= MAX_CONTEXT_TOTAL_BYTES,
          )
          .optional(),
        reply: z
          .object({
            id,
            content: z.string().max(MAX_REPLY).optional(),
            senderCatId: id.nullish(),
          })
          .strict()
          .nullish(),
      })
      .strict()
      .nullish(),
    workbench: workbenchSchema.refine((panel) => panel.tabs.length <= MAX_TABS).nullish(),
    queue: z.object({ pending: count, running: count }).strict().nullish(),
  })
  .strict();

export function readDesktopRestartSnapshot(value: unknown): DesktopRestartSnapshot | null {
  const parsed = snapshotSchema.safeParse(value);
  return parsed.success && utf8Length(parsed.data) <= MAX_SNAPSHOT_BYTES ? parsed.data : null;
}

export interface DesktopRestartRestoreResult {
  threadId: string;
  navigated: boolean;
  draftRestored: boolean;
  /** The host already persisted the queue; this is only the one-line hint text. */
  queueNotice: string;
  workbench?: DesktopRestartWorkbench;
}

/** The live address without desktop identity parameters; the origin never changes. */
function resumeUrl(win: Window): URL {
  const url = new URL(win.location.href);
  for (const key of [...url.searchParams.keys()]) {
    if (key.startsWith(DESKTOP_IDENTITY_PARAM_PREFIX)) url.searchParams.delete(key);
  }
  return url;
}

function commitResumeUrl(win: Window, url: URL, pathname: string): boolean {
  if (url.origin !== win.location.origin || url.pathname !== pathname) return false;
  win.history.replaceState(win.history.state, '', url.pathname + url.search + url.hash);
  win.dispatchEvent(new Event(CHAT_THREAD_ROUTE_EVENT));
  return true;
}

function applyReading(url: URL, reading: NonNullable<DesktopRestartSnapshot['reading']>) {
  url.searchParams.set('message', reading.messageId);
  if (reading.block) url.searchParams.set('block', reading.block);
  else url.searchParams.delete('block');
}

/** Open the saved conversation only from the neutral root, keeping the saved view hash. */
function openSnapshotThread(win: Window, snapshot: DesktopRestartSnapshot): boolean {
  const url = resumeUrl(win);
  const pathname = `/thread/${encodeURIComponent(snapshot.threadId)}`;
  url.pathname = pathname;
  if (snapshot.route) url.hash = snapshot.route.hash;
  if (snapshot.reading) applyReading(url, snapshot.reading);
  return commitResumeUrl(win, url, pathname);
}

/** The launch already named this conversation: only add the reading anchor it did not carry. */
function addSnapshotReading(win: Window, reading: NonNullable<DesktopRestartSnapshot['reading']>): boolean {
  const url = resumeUrl(win);
  applyReading(url, reading);
  return commitResumeUrl(win, url, win.location.pathname);
}

/**
 * Apply the route, reading anchor and draft. The draft is written through the existing
 * thread-drafts store so the composer picks it up normally. A newer draft already in that store is
 * never overwritten, and the queue is never re-sent. It is safe to run after the console mounted:
 * the browser route event makes the console follow the restored conversation.
 *
 * An owner-bound snapshot is fail-closed: it is discarded unless the caller supplies (or the live
 * store already observed) that exact owner. Callers must not invoke this before the owner is known;
 * `useDesktopRestartResume` waits for the identity first.
 */
export function restoreDesktopRestartSnapshot(
  snapshot: DesktopRestartSnapshot,
  options: { window?: Window; ownerUserId?: string | null } = {},
): DesktopRestartRestoreResult {
  const win = options.window ?? (typeof window === 'undefined' ? undefined : window);
  const ownerUserId =
    options.ownerUserId === undefined ? apiSessionIdentity.getSnapshot().ownerUserId : options.ownerUserId;
  if (snapshot.ownerUserId && snapshot.ownerUserId !== ownerUserId) {
    return { threadId: snapshot.threadId, navigated: false, draftRestored: false, queueNotice: '' };
  }
  const currentThreadId = win ? getThreadIdFromPathname(win.location.pathname) : 'default';
  let navigated = false;
  let draftRestored = false;

  if (snapshot.draft) {
    // Storage survives a restart on its own. Only fill a gap; a draft typed after the snapshot is newer.
    if (!hasPendingThreadDraft(snapshot.threadId)) {
      if (snapshot.draft.text?.trim()) {
        syncDraftToStorage(snapshot.threadId, snapshot.draft.text);
        draftRestored = true;
      }
      if (snapshot.draft.contexts?.length) {
        syncContextAttachmentDraftToStorage(snapshot.threadId, snapshot.draft.contexts);
        draftRestored = true;
      }
      if (snapshot.draft.reply) {
        syncReplyDraftToStorage(snapshot.threadId, {
          id: snapshot.draft.reply.id,
          threadId: snapshot.threadId,
          content: snapshot.draft.reply.content ?? '',
          senderCatId: snapshot.draft.reply.senderCatId ?? null,
        });
        draftRestored = true;
      }
    }
  }

  if (win) {
    const pathname = win.location.pathname;
    const shouldOpenThread = snapshot.threadId !== 'default' && currentThreadId !== snapshot.threadId;
    // An explicit launch address wins over the snapshot; only the neutral root is replaced.
    if (shouldOpenThread && pathname === '/') {
      navigated = openSnapshotThread(win, snapshot);
    } else if (
      snapshot.reading &&
      currentThreadId === snapshot.threadId &&
      !new URLSearchParams(win.location.search).has('message') &&
      !new URLSearchParams(win.location.search).has('messageId')
    ) {
      navigated = addSnapshotReading(win, snapshot.reading);
    }
  }

  const queue = snapshot.queue;
  const waiting = queue ? queue.pending + queue.running : 0;
  return {
    threadId: snapshot.threadId,
    navigated,
    draftRestored,
    queueNotice: waiting
      ? `更新前有 ${waiting} 条任务，排队 ${queue?.pending}，运行中 ${queue?.running}，正在同步状态`
      : '',
    ...(snapshot.workbench ? { workbench: snapshot.workbench } : {}),
  };
}

/**
 * Capture what the current page would need after a restart. Called on the restart click, so the
 * snapshot reflects the input and reading position at that exact moment.
 */
export function captureCurrentDesktopRestartSnapshot(threadId?: string): DesktopRestartSnapshot | null {
  if (typeof window === 'undefined' || typeof document === 'undefined') return null;
  const currentThreadId = threadId ?? getThreadIdFromPathname(window.location.pathname);
  const state = useChatStore.getState();
  const thread = state.getThreadState(currentThreadId);
  const queue = thread.queue;
  const pending = queue.filter((entry) => entry.status === 'queued').length;
  const running = Math.max(
    queue.filter((entry) => entry.status === 'processing').length,
    Object.keys(thread.activeInvocations).length,
    thread.hasActiveInvocation || thread.isLoading ? 1 : 0,
  );
  return captureDesktopRestartSnapshot({
    threadId: currentThreadId,
    document,
    location: window.location,
    ownerUserId: apiSessionIdentity.getSnapshot().ownerUserId,
    draft: {
      text: getThreadDraft(currentThreadId),
      contexts: [...getContextAttachmentDraft(currentThreadId)],
      reply: threadReplyDrafts.get(currentThreadId) ?? null,
    },
    queue: pending || running ? { pending, running } : null,
  });
}
