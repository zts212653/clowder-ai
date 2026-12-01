import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { ComposerDraftConsumption } from '@/components/composer-draft-consumption';
import { mergeHydratedDraft } from '@/components/durable-composer-draft-helpers';
import { apiSessionIdentity } from '@/utils/api-session-identity';
import {
  abandonRecoveredSubmission,
  type ComposerDraft,
  currentSession,
  type DraftFile,
  emptyDraft,
  emptySignature,
  flush,
  fromSaved,
  isEmpty,
  mergeDraft,
  mergeList,
  queueDraftSave,
  readAfterSend,
  readEdit,
  readSaved,
  reconcileEdit,
  rememberEdit,
  rememberSubmission,
  type Scope,
  type Show,
  submittedCoversDraft,
  waitForDraftWrites,
  withoutSubmitted,
  writeDraft,
} from './server-composer-draft-persistence';

export type { ComposerDraft, DraftFile } from './server-composer-draft-persistence';

/**
 * The owner's draft of each conversation lives on the server, so a refresh or another device continues it, and a
 * draft sent or cleared elsewhere does not come back. Opening a conversation shows the server's draft (what this
 * browser kept is only a quick first view), unless the owner typed before the server answered. Edits are written
 * back under the last known revision (a conflict takes the server's revision and writes again); an edit still
 * waiting is written at once when the conversation changes or the page goes away, so nothing typed is lost.
 */
export function useServerComposerDraft(input: {
  threadId: string;
  enabled: boolean;
  draft: ComposerDraft;
  /** Shows a saved draft in the input; what it returns settles once the input shows all of it (attachments are read back).
   *  `current` says whether the input still belongs to that conversation: what arrives after a switch is dropped. */
  restore: (draft: ComposerDraft, current: () => boolean) => void | Promise<unknown>;
  /** IME is composing: keep the transient text, but no draft write/delete may persist uncommitted pinyin. */
  holdWrites?: boolean;
  /** Bumped for every composer edit, including composition input. A later edit wins over an older server restore. */
  revision?: number;
  /** The initial mirror was read from this observed account, not from an unscoped legacy key. */
  ownerMirror?: boolean;
  /** The sender's exact signature includes selected files before they have uploaded descriptors. */
  sendSignature?: string;
  onRecoveryEdit?: (threadId: string) => void;
}) {
  const session = useSyncExternalStore(
    apiSessionIdentity.subscribe,
    apiSessionIdentity.getSnapshot,
    apiSessionIdentity.getSnapshot,
  );
  const scope = useMemo<Scope>(
    () => ({ session, known: new Map(), edits: new Map(), pending: new Map(), sends: new Map() }),
    [session],
  );
  const opening = useRef<{
    threadId: string;
    recoverySignature: string;
    revision: number;
    images?: { visible: DraftFile[]; complete: DraftFile[] };
  }>();
  // An opening starts unshown. A slow restore can queue edits using the saved attachment descriptors,
  // and only flushes them if the owner leaves before all attachments are available.
  const shown = useRef<string | null>(null);
  const hydration = useRef<Promise<void>>(Promise.resolve());
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const [restoreRevision, setRestoreRevision] = useState(0);
  const latest = useRef(input);
  latest.current = input;
  const { threadId, enabled } = input;
  // A conflict's merge goes into the input (attachments only: the words there may have moved on); nothing is written
  // while its attachments are read back.
  const show: Show = (id, merged) => {
    if (!currentSession(scope) || latest.current.threadId !== id) return;
    const owner = opening.current;
    const isCurrent = () => currentSession(scope) && opening.current === owner && latest.current.threadId === id;
    shown.current = null;
    void Promise.resolve(latest.current.restore({ ...merged, text: latest.current.draft.text }, isCurrent)).then(
      () => {
        if (isCurrent()) shown.current = id;
      },
      () => undefined,
    );
  };
  const signature = JSON.stringify(input.draft);
  const holdWrites = input.holdWrites === true;
  useEffect(() => {
    if (!enabled || !session.ownerUserId) return;
    const opened = JSON.stringify(latest.current.draft);
    const owner: NonNullable<typeof opening.current> = {
      threadId,
      recoverySignature: opened,
      revision: latest.current.revision ?? 0,
    };
    opening.current = owner;
    const isCurrent = () => currentSession(scope) && opening.current === owner && latest.current.threadId === threadId;
    shown.current = null;
    const recovery = readEdit(scope, threadId);
    if (recovery?.beforeRead) scope.edits.set(threadId, recovery);
    const openedRevision = latest.current.revision ?? 0;
    // Reopening can race the write flushed on the previous departure.
    const readDraft = () => readSaved(scope, threadId);
    const afterAdmissions = async () => {
      while (isCurrent() && scope.sends.has(threadId)) await Promise.all(scope.sends.get(threadId) ?? []);
      await waitForDraftWrites(scope, threadId);
      return isCurrent() ? readDraft() : undefined;
    };
    hydration.current = afterAdmissions()
      .then(async (body) => {
        if (!body || !isCurrent()) return;
        const saved = fromSaved(body.draft);
        const { edit: waiting, submitted } = reconcileEdit(scope, threadId, saved, body.revision);
        const mirrored = body.revision === 0 && input.ownerMirror ? (JSON.parse(opened) as ComposerDraft) : saved;
        const resumed = waiting?.base ? mergeDraft(waiting.base, waiting.draft, saved) : (waiting?.draft ?? mirrored);
        scope.known.set(threadId, { revision: body.revision, signature: JSON.stringify(saved) });
        const now = latest.current.draft;
        // What the owner typed before the server answered stays; the server's attachments they haven't seen join it.
        const typedSinceOpen = openedRevision !== (latest.current.revision ?? 0) || opened !== JSON.stringify(now);
        const initial = JSON.parse(opened) as ComposerDraft;
        const merged = typedSinceOpen
          ? mergeDraft(
              submitted ? withoutSubmitted(initial, submitted) : initial,
              submitted ? withoutSubmitted(now, submitted) : now,
              resumed,
            )
          : resumed;
        if (JSON.stringify(now) !== JSON.stringify(merged)) {
          owner.images = { visible: now.images, complete: merged.images };
          // A draft whose attachments can't be read back is as unknown as an unreachable one.
          const ok = await Promise.resolve(latest.current.restore(merged, isCurrent)).then(
            () => true,
            () => false,
          );
          if (!isCurrent()) return;
          owner.images = undefined;
          if (!ok) {
            scope.known.delete(threadId);
            scope.pending.delete(threadId);
            return;
          }
        }
        shown.current = threadId;
        // The restore can queue attachment state in React. Save the committed composer on its next render.
        setRestoreRevision((revision) => revision + 1);
      })
      // An unreachable draft leaves this tab's composer as it is; the next edit writes again.
      .catch(() => undefined);
    return () => {
      if (opening.current === owner) opening.current = undefined;
    };
  }, [threadId, enabled, scope, session.ownerUserId]);
  useEffect(() => {
    const server = scope.known.get(threadId);
    const view = opening.current;
    const restoreImages = view?.images;
    // Keep any previous committed edit queued while the native IME owns its candidate text.
    if (!enabled || holdWrites || !currentSession(scope)) return;
    if (scope.sends.has(threadId)) {
      scope.pending.set(threadId, JSON.parse(signature) as ComposerDraft);
      return;
    }
    const recovered = readEdit(scope, threadId);
    const edited =
      (!server && view && view.revision !== (input.revision ?? 0)) ||
      (!restoreImages &&
        shown.current === threadId &&
        (signature !== JSON.stringify(recovered?.draft) ||
          (input.sendSignature !== undefined && input.sendSignature !== recovered?.submission?.attempt?.signature)));
    if (edited && abandonRecoveredSubmission(scope, threadId, JSON.parse(signature) as ComposerDraft))
      latest.current.onRecoveryEdit?.(threadId);
    if (!server) {
      const recovery = scope.edits.get(threadId);
      if (
        recovery &&
        view?.threadId === threadId &&
        (recovery.beforeRead || view.revision !== (input.revision ?? 0)) &&
        view.recoverySignature !== signature &&
        currentSession(scope)
      ) {
        view.recoverySignature = signature;
        rememberEdit(scope, threadId, { ...recovery, draft: JSON.parse(signature) as ComposerDraft });
      }
      return;
    }
    if (!restoreImages && shown.current !== threadId) return;
    const draft = JSON.parse(signature) as ComposerDraft;
    if (restoreImages) {
      draft.images = mergeList(restoreImages.visible, draft.images, restoreImages.complete, (file) => file.url);
    }
    if (server.signature === JSON.stringify(draft)) {
      scope.pending.delete(threadId);
      return;
    }
    scope.pending.set(threadId, draft);
    if (restoreImages) return;
    const timer = setTimeout(() => flush(scope, show), 600);
    return () => clearTimeout(timer);
  }, [threadId, enabled, signature, input.sendSignature, input.revision, holdWrites, restoreRevision, scope]);
  useEffect(() => () => flush(scope, show), [threadId, scope]);
  useEffect(() => {
    const leave = () => flush(scope, show, true);
    window.addEventListener('pagehide', leave);
    return () => window.removeEventListener('pagehide', leave);
  }, [scope]);

  return {
    recoveredAttemptKey: (id: string, signature: string) => {
      if (!currentSession(scope)) return;
      const attempt = readEdit(scope, id)?.submission?.attempt;
      return attempt?.signature === signature ? attempt.key : undefined;
    },
    /** Before a tray reload: writes what is still waiting and answers whether nothing typed here would be lost. */
    async persistForReload(expected: ComposerDraft): Promise<boolean> {
      if (!enabled) return isEmpty(expected);
      const expectedSignature = JSON.stringify(expected);
      const stillCurrent = () =>
        currentSession(scope) &&
        latest.current.threadId === threadId &&
        !latest.current.holdWrites &&
        !scope.sends.has(threadId) &&
        JSON.stringify(latest.current.draft) === expectedSignature;
      if (!stillCurrent()) return false;
      await waitForDraftWrites(scope, threadId);
      if (!stillCurrent()) return false;
      const known = scope.known.get(threadId);
      if (!known) return isEmpty(expected) && !readEdit(scope, threadId);
      if (shown.current !== threadId) return false;
      // Visible words the server does not have yet are written now. An empty input writes only a clear that is
      // already waiting: a draft deliberately left on the server after a send is never overwritten from here.
      if (!isEmpty(expected) && known.signature !== expectedSignature) scope.pending.set(threadId, expected);
      if (scope.pending.has(threadId)) {
        flush(scope, show);
        await waitForDraftWrites(scope, threadId);
        if (!stillCurrent()) return false;
      }
      if (isEmpty(expected)) return !scope.pending.has(threadId) && !readEdit(scope, threadId)?.draft.text.trim();
      return scope.known.get(threadId)?.signature === expectedSignature;
    },
    holdRecoveredDraft: (draft: ComposerDraft): boolean => {
      if (!enabled || !scope.session.ownerUserId || !currentSession(scope) || latest.current.holdWrites) return false;
      if (!isEmpty(latest.current.draft) || scope.sends.has(threadId) || readEdit(scope, threadId)) return false;
      const known = scope.known.get(threadId);
      if (known && known.signature !== emptySignature) return false;
      rememberEdit(scope, threadId, { draft, base: emptyDraft, beforeRead: known ? undefined : true });
      return true;
    },
    async whenDraftReady(id: string): Promise<boolean> {
      await hydration.current;
      return (
        currentSession(scope) &&
        latest.current.threadId === id &&
        latest.current.enabled &&
        shown.current === id &&
        scope.known.has(id)
      );
    },
    /** Pause autosaving the outgoing snapshot without putting the draft service on the send path. */
    beginSend: (
      sent: string,
      submitted: ComposerDraft,
      owned = () => true,
      attempt?: { key: string; signature: string },
    ) => {
      const before = scope.known.get(sent);
      const controller = new AbortController();
      const unsubscribe = apiSessionIdentity.subscribe(() => {
        if (!currentSession(scope)) controller.abort();
      });
      if (!currentSession(scope)) controller.abort();
      let resolveAdmission: () => void = () => {};
      const admission = new Promise<void>((resolve) => {
        resolveAdmission = resolve;
      });
      const activeSends = scope.sends.get(sent) ?? new Set();
      const observedRevision = rememberSubmission(scope, sent, submitted, attempt);
      activeSends.add(admission);
      scope.sends.set(sent, activeSends);
      scope.pending.set(sent, submitted);
      const release = () => {
        unsubscribe();
        activeSends.delete(admission);
        if (!activeSends.size) scope.sends.delete(sent);
        resolveAdmission();
        if (owned() && currentSession(scope)) flush(scope, show);
      };
      let consumed: ComposerDraftConsumption | undefined;
      // The host supplies its current draft after removing the submitted snapshot;
      // newer edits can still arrive while the consumed revision is reconciled.
      const settle = (remaining?: ComposerDraft) => {
        if (!remaining) {
          release();
          return;
        }
        const held = readEdit(scope, sent);
        if (
          owned() &&
          currentSession(scope) &&
          held?.submission &&
          (!attempt || held.submission.attempt?.key === attempt.key)
        ) {
          rememberEdit(scope, sent, isEmpty(remaining) ? undefined : { draft: remaining, base: emptyDraft }, held);
        }
        if (latest.current.threadId === sent) {
          opening.current = undefined; // Reject the pending opening read as well as its attachment restore.
          shown.current = null;
        }
        scope.pending.set(sent, remaining);
        return queueDraftSave(scope, sent, async () => {
          if (!owned() || !currentSession(scope)) return;
          const saved = scope.known.get(sent);
          // An earlier autosave can finish after send; use its revision only if all of its content was sent.
          const expected =
            before && saved?.savedHere && submittedCoversDraft(submitted, saved.signature)
              ? saved.revision
              : observedRevision;
          const stored =
            consumed && (!saved || saved.revision <= consumed.revision)
              ? { draft: emptyDraft, revision: consumed.revision }
              : await readAfterSend(scope, sent, expected, owned);
          if (!owned() || !currentSession(scope)) return;
          if (!stored) {
            scope.known.delete(sent);
            return;
          }
          const server = stored.draft;
          const serverSignature = JSON.stringify(server);
          scope.known.set(sent, { revision: stored.revision, signature: serverSignature });
          if (activeSends.size > 1) return; // The later send owns the local composer.
          const local = scope.pending.get(sent) ?? remaining;
          scope.pending.delete(sent);
          const displayedText = before || server.text.trim() !== submitted.text.trim() ? server.text : '';
          const merged = {
            ...mergeDraft(emptyDraft, local, server),
            text: mergeHydratedDraft(displayedText, local.text),
          };
          const view = opening.current;
          const active = () =>
            mounted.current &&
            owned() &&
            currentSession(scope) &&
            activeSends.size === 1 &&
            latest.current.threadId === sent &&
            opening.current === view;
          if (active() && JSON.stringify(merged) !== JSON.stringify(local)) {
            await latest.current.restore(merged, active);
          }
          if (active()) shown.current = sent;
          const heldEdit = readEdit(scope, sent);
          if (heldEdit && JSON.stringify(local) === JSON.stringify(emptyDraft))
            rememberEdit(scope, sent, undefined, heldEdit);
          // Only genuine unsent changes can be written against the new revision, once.
          if (!isEmpty(local) && owned() && activeSends.size === 1) {
            const write = { ...merged, text: mergeHydratedDraft(server.text, local.text) };
            if (JSON.stringify(write) !== serverSignature) {
              if (!(await writeDraft(sent, write, scope, show))) scope.known.delete(sent);
            }
          } else if (
            displayedText !== server.text &&
            JSON.stringify(scope.pending.get(sent)) === JSON.stringify(merged)
          ) {
            // The matching text may be an unseen revision. Keep it on the server and out of automatic writes.
            scope.pending.delete(sent);
          }
        })
          .catch(() => {
            if (owned()) scope.known.delete(sent);
          })
          .finally(release);
      };
      return {
        settle,
        signal: controller.signal,
        observed: {
          revision: observedRevision ?? ('current' as const),
          consumed: (receipt: ComposerDraftConsumption) => {
            if (
              receipt.threadId === sent &&
              (observedRevision === undefined || receipt.expectedRevision === observedRevision)
            )
              consumed = receipt;
          },
        },
      };
    },
  };
}
