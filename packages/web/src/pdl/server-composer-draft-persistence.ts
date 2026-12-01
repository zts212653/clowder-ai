import type { ContextAttachment, FileContent, ImageContent } from '@cat-cafe/shared';
import { enqueueComposerDraftSave, waitForComposerDraftSaves } from '@/components/durable-composer-draft-save-queue';
import { apiFetch } from '@/utils/api-client';
import { type ApiSessionIdentity, apiSessionIdentity } from '@/utils/api-session-identity';
import { inApiSession } from '@/utils/in-api-session';

/** An uploaded attachment the draft keeps as the server stored it: an image, or a file with its name, type and size. */
export type DraftFile = Pick<ImageContent, 'type' | 'url'> | FileContent;
/** images: the uploaded attachments in the input; a picked file is uploaded only when it is sent. */
export type ComposerDraft = { text: string; images: DraftFile[]; contexts: ContextAttachment[]; replyTo?: string };
type SavedDraft = {
  text?: string;
  replyTo?: string;
  contentBlocks?: ({ type: string; url?: string; attachment?: ContextAttachment } | FileContent)[];
};

const draftPath = (threadId: string) => `/api/threads/${encodeURIComponent(threadId)}/composer-draft`;

export function fromSaved(draft: SavedDraft | null | undefined): ComposerDraft {
  const blocks = draft?.contentBlocks ?? [];
  return {
    text: draft?.text ?? '',
    images: blocks.flatMap((block): DraftFile[] =>
      block.type === 'file' && 'fileName' in block
        ? [block]
        : block.type === 'image' && block.url
          ? [{ type: 'image', url: block.url }]
          : [],
    ),
    contexts: blocks.flatMap((block) =>
      block.type === 'context_attachment' && 'attachment' in block && block.attachment ? [block.attachment] : [],
    ),
    ...(draft?.replyTo ? { replyTo: draft.replyTo } : {}),
  };
}

/** The server's list with this tab's own changes since `base` applied: what this tab added is added, what it removed
 *  stays removed, and what arrived from elsewhere is kept. */
export function mergeList<T>(base: T[], ours: T[], server: T[], key: (item: T) => string): T[] {
  const had = new Set(base.map(key)),
    has = new Set(ours.map(key));
  const kept = server.filter((item) => !had.has(key(item)) || has.has(key(item)));
  const seen = new Set(kept.map(key));
  return [...kept, ...ours.filter((item) => !had.has(key(item)) && !seen.has(key(item)))];
}

/** Apply this tab's edits over the latest server draft. */
export function mergeDraft(base: ComposerDraft, ours: ComposerDraft, server: ComposerDraft): ComposerDraft {
  const replyTo = ours.replyTo === base.replyTo ? server.replyTo : ours.replyTo;
  return {
    text: ours.text === base.text ? server.text : ours.text,
    images: mergeList(base.images, ours.images, server.images, (file) => file.url),
    contexts: mergeList(base.contexts, ours.contexts, server.contexts, (attachment) => attachment.id),
    ...(replyTo ? { replyTo } : {}),
  };
}
export const isEmpty = (draft: ComposerDraft) =>
  !draft.text.trim() && !draft.images.length && !draft.contexts.length && !draft.replyTo;
export const emptyDraft: ComposerDraft = { text: '', images: [], contexts: [] };
export const emptySignature = JSON.stringify(emptyDraft);
type Edit = {
  draft: ComposerDraft;
  base?: ComposerDraft;
  beforeRead?: true;
  submission?: { draft: ComposerDraft; revision?: number; attempt?: { key: string; signature: string } };
};
type KnownDraft = { revision: number; signature: string; savedHere?: true };
export type Scope = {
  session: ApiSessionIdentity;
  known: Map<string, KnownDraft>;
  pending: Map<string, ComposerDraft>;
  edits: Map<string, Edit>;
  sends: Map<string, Set<Promise<void>>>;
};
export type DraftSendRevision = number | 'current';
export type Show = (threadId: string, merged: ComposerDraft) => void;

export const currentSession = (scope: Scope) => apiSessionIdentity.getSnapshot() === scope.session;
const storedEditKey = (ownerUserId: string | null, threadId: string) =>
  'cat-cafe:composer-edit:' + encodeURIComponent(ownerUserId ?? '') + ':' + encodeURIComponent(threadId);
const editKey = (scope: Scope, threadId: string) => storedEditKey(scope.session.ownerUserId, threadId);

function isStoredDraft(value: unknown): value is ComposerDraft {
  if (!value || typeof value !== 'object') return false;
  const draft = value as Partial<ComposerDraft>;
  return (
    typeof draft.text === 'string' &&
    Array.isArray(draft.images) &&
    Array.isArray(draft.contexts) &&
    (draft.replyTo === undefined || typeof draft.replyTo === 'string')
  );
}

function readStoredEdit(ownerUserId: string | null, threadId: string): Edit | undefined {
  try {
    const raw = localStorage.getItem(storedEditKey(ownerUserId, threadId));
    if (!raw) return undefined;
    const edit = JSON.parse(raw) as Partial<Edit> | null;
    if (edit && isStoredDraft(edit.draft) && (edit.base === undefined || isStoredDraft(edit.base))) {
      const submission = edit.submission;
      const validSubmission =
        submission &&
        isStoredDraft(submission.draft) &&
        (submission.revision === undefined ||
          (Number.isSafeInteger(submission.revision) && submission.revision >= 0)) &&
        (!submission.attempt ||
          (typeof submission.attempt.key === 'string' && typeof submission.attempt.signature === 'string'));
      return {
        draft: edit.draft,
        base: edit.base,
        beforeRead: edit.beforeRead === true ? true : undefined,
        ...(validSubmission ? { submission } : {}),
      };
    }
  } catch {
    // Browser storage can be unavailable. The edit remains usable in this page.
  }
  return undefined;
}

export function readEdit(scope: Scope, threadId: string): Edit | undefined {
  return scope.edits.get(threadId) ?? readStoredEdit(scope.session.ownerUserId, threadId);
}

/** The persisted operation can be recovered before its key is in this tab's send state. */
export function readStoredComposerAttemptKey(ownerUserId: string | null, threadId: string): string | undefined {
  return readStoredEdit(ownerUserId, threadId)?.submission?.attempt?.key;
}

export function rememberEdit(scope: Scope, threadId: string, edit?: Edit, previous?: Edit): void {
  if (edit) scope.edits.set(threadId, edit);
  else scope.edits.delete(threadId);
  try {
    if (edit) localStorage.setItem(editKey(scope, threadId), JSON.stringify(edit));
    else if (previous && localStorage.getItem(editKey(scope, threadId)) === JSON.stringify(previous)) {
      localStorage.removeItem(editKey(scope, threadId));
    }
  } catch {
    // Keep the in-page edit until the server acknowledges it.
  }
}

/** The local recovery copy carries the operation until its message receipt, across a whole page lifetime. */
export function rememberSubmission(
  scope: Scope,
  threadId: string,
  draft: ComposerDraft,
  attempt?: { key: string; signature: string },
) {
  const before = scope.known.get(threadId);
  const prior = readEdit(scope, threadId)?.submission;
  const repeated = attempt && prior?.attempt?.key === attempt.key && prior.attempt.signature === attempt.signature;
  const submission = repeated
    ? prior
    : {
        draft,
        ...(before && !scope.sends.has(threadId) ? { revision: before.revision } : {}),
        ...(attempt ? { attempt } : {}),
      };
  rememberEdit(scope, threadId, {
    draft,
    ...(before ? { base: JSON.parse(before.signature) as ComposerDraft } : {}),
    submission,
  });
  return submission.revision;
}

/** Editing the recovered composer starts another intent, even if the same words are typed again later. */
export function abandonRecoveredSubmission(scope: Scope, threadId: string, draft: ComposerDraft): boolean {
  const edit = readEdit(scope, threadId);
  if (!edit?.submission?.attempt) return false;
  rememberEdit(scope, threadId, { ...edit, draft, submission: undefined }, edit);
  return true;
}

/** Remove only the submitted snapshot; text and attachments added afterwards remain unsent. */
export function withoutSubmitted(draft: ComposerDraft, submitted: ComposerDraft): ComposerDraft {
  return {
    text:
      draft.text.trim() === submitted.text.trim()
        ? ''
        : draft.text.startsWith(submitted.text)
          ? draft.text.slice(submitted.text.length)
          : draft.text,
    images: mergeList(submitted.images, draft.images, [], (item) => JSON.stringify(item)),
    contexts: mergeList(submitted.contexts, draft.contexts, [], (item) => JSON.stringify(item)),
    ...(draft.replyTo && draft.replyTo !== submitted.replyTo ? { replyTo: draft.replyTo } : {}),
  };
}

/** A later empty server revision retires the in-flight snapshot, even if this page lost its HTTP receipt. */
export function reconcileEdit(scope: Scope, threadId: string, saved: ComposerDraft, revision: number) {
  const edit = readEdit(scope, threadId);
  const submission = edit?.submission;
  if (!edit || !submission || submission.revision === undefined || revision <= submission.revision || !isEmpty(saved))
    return { edit };
  const local = edit.base ? mergeDraft(edit.base, edit.draft, saved) : edit.draft;
  const remaining = withoutSubmitted(local, submission.draft);
  const next = isEmpty(remaining) ? undefined : { draft: remaining, base: saved };
  rememberEdit(scope, threadId, next, edit);
  return { edit: next, submitted: submission.draft };
}

// Abort while apiFetch waits for a refreshed session too, to avoid retrying a body as a different owner.
export async function inDraftSession<T>(
  scope: Scope,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T | undefined> {
  return inApiSession(scope.session, run);
}

export function readSaved(scope: Scope, threadId: string, fresh = false) {
  return inDraftSession(scope, async (signal) => {
    const response = await apiFetch(draftPath(threadId), { signal }, fresh ? { afterCurrentGet: true } : undefined);
    if (response.ok) return (await response.json()) as { draft: SavedDraft | null; revision: number };
    return undefined;
  });
}

export function flush(scope: Scope, show: Show, keepalive = false) {
  for (const [threadId, draft] of scope.pending) flushThread(scope, threadId, draft, show, keepalive);
}

function flushThread(scope: Scope, threadId: string, pending: ComposerDraft, show: Show, keepalive: boolean) {
  const queuedOn = scope.known.get(threadId)?.signature;
  const submission = readEdit(scope, threadId)?.submission;
  const edit = {
    draft: pending,
    base: queuedOn ? (JSON.parse(queuedOn) as ComposerDraft) : undefined,
    ...(submission ? { submission } : {}),
  };
  rememberEdit(scope, threadId, edit);
  if (scope.sends.has(threadId)) return;
  scope.pending.delete(threadId);
  const run = () => {
    if (!currentSession(scope)) return;
    const now = scope.known.get(threadId)?.signature;
    const draft =
      queuedOn && now && now !== queuedOn && edit.base
        ? mergeDraft(edit.base, edit.draft, JSON.parse(now) as ComposerDraft)
        : edit.draft;
    if (draft !== edit.draft && JSON.stringify(draft) !== JSON.stringify(edit.draft)) show(threadId, draft);
    return writeDraft(threadId, draft, scope, show, false, keepalive).then((saved) => {
      if (saved && scope.edits.get(threadId) === edit) {
        const known = scope.known.get(threadId);
        // A draft save acknowledges content, not the unknown outcome of the message operation.
        const retained = edit.submission?.attempt
          ? {
              ...edit,
              draft,
              base: draft,
              submission: {
                ...edit.submission,
                revision:
                  known && submittedCoversDraft(edit.submission.draft, known.signature)
                    ? known.revision
                    : edit.submission.revision,
              },
            }
          : undefined;
        rememberEdit(scope, threadId, retained, edit);
      }
    });
  };
  void queueDraftSave(scope, threadId, run).catch(() => undefined);
}

/** Serialize draft writes as well as the base read they may need, for each account and conversation. */
const writing = new Map<string, Promise<unknown>>();
export function queueDraftSave<T>(scope: Scope, threadId: string, run: () => Promise<T> | T): Promise<T> {
  const key = editKey(scope, threadId);
  const tail = enqueueComposerDraftSave(threadId, async () => run());
  writing.set(key, tail);
  const release = () => {
    if (writing.get(key) === tail) writing.delete(key);
  };
  void tail.then(release, release);
  return tail;
}
export async function waitForDraftWrites(scope: Scope, threadId: string): Promise<void> {
  await writing.get(editKey(scope, threadId))?.catch(() => undefined);
  await waitForComposerDraftSaves(threadId);
}

export async function writeDraft(
  threadId: string,
  draft: ComposerDraft,
  scope: Scope,
  show: Show,
  retried = false,
  keepalive = false,
): Promise<boolean> {
  const expectedRevision = scope.known.get(threadId)?.revision;
  if (expectedRevision === undefined) return false;
  const empty = isEmpty(draft);
  if (empty && expectedRevision === 0) return true;
  const result = await inDraftSession(scope, async (signal) => {
    const response = await apiFetch(draftPath(threadId), {
      signal,
      method: empty ? 'DELETE' : 'PUT',
      headers: { 'Content-Type': 'application/json' },
      keepalive,
      body: JSON.stringify(
        empty
          ? { expectedRevision }
          : {
              expectedRevision,
              text: draft.text,
              ...(draft.images.length || draft.contexts.length
                ? {
                    contentBlocks: [
                      ...draft.images,
                      ...draft.contexts.map((attachment) => ({ type: 'context_attachment', attachment })),
                    ],
                  }
                : {}),
              ...(draft.replyTo ? { replyTo: draft.replyTo } : {}),
            },
      ),
    });
    if (response.status === 409) return { conflict: true as const };
    if (!response.ok) return undefined;
    return (await response.json()) as { draft?: { revision?: number } | null; revision?: number };
  });
  if (!result) return false;
  if ('conflict' in result) {
    if (retried) return false;
    const body = await readSaved(scope, threadId, true);
    if (!body || !currentSession(scope)) return false;
    const before = scope.known.get(threadId)?.signature;
    const server = fromSaved(body.draft);
    const merged = mergeDraft(before ? (JSON.parse(before) as ComposerDraft) : draft, draft, server);
    scope.known.set(threadId, { revision: body.revision, signature: JSON.stringify(server) });
    if (JSON.stringify(merged) !== JSON.stringify(draft)) show(threadId, merged);
    return writeDraft(threadId, merged, scope, show, true, keepalive);
  }
  scope.known.set(threadId, {
    revision: result.draft?.revision ?? result.revision ?? 0,
    signature: JSON.stringify(draft),
    savedHere: true,
  });
  return true;
}

/** A delayed save may contain the earlier part of this send, but it may also hold other draft content. */
export function submittedCoversDraft(submitted: ComposerDraft, savedSignature: string) {
  const saved = JSON.parse(savedSignature) as ComposerDraft;
  const submittedFiles = new Set(submitted.images.map((file) => JSON.stringify(file)));
  const submittedContexts = new Set(submitted.contexts.map((context) => JSON.stringify(context)));
  return (
    submitted.text.startsWith(saved.text) &&
    (!saved.replyTo || submitted.replyTo === saved.replyTo) &&
    saved.images.every((file) => submittedFiles.has(JSON.stringify(file))) &&
    saved.contexts.every((context) => submittedContexts.has(JSON.stringify(context)))
  );
}

/** A send may consume only its captured revision; a newer tab's draft remains canonical. */
export async function readAfterSend(
  scope: Scope,
  threadId: string,
  expectedRevision: number | undefined,
  owned: () => boolean,
) {
  if (!currentSession(scope) || !owned()) return undefined;
  if (expectedRevision) {
    const cleared = await inDraftSession(scope, async (signal) => {
      const response = await apiFetch(draftPath(threadId), {
        signal,
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedRevision }),
      });
      if (response.ok)
        return { draft: emptyDraft, revision: ((await response.json()) as { revision: number }).revision };
      return response.status === 409 ? ('conflict' as const) : undefined;
    });
    if (cleared !== 'conflict') return cleared;
  }
  if (!owned()) return undefined;
  const saved = await readSaved(scope, threadId, true);
  return saved ? { draft: fromSaved(saved.draft), revision: saved.revision } : undefined;
}
