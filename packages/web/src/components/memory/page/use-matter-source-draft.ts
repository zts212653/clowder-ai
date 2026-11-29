'use client';
import type { MatterEntryView } from '@cat-cafe/shared';
import { useEffect, useState } from 'react';
import type { MatterSourceDraft } from './MemoryMatterSourceForm';
import type { MatterRefusal } from './use-matter-mutation';

/**
 * Where a corrected entry's line of replacements ends on this page: an active entry, a retired one, or an entry the
 * page has not loaded. A replacement can be an earlier entry on a later page (a correction deduplicated into it), so
 * an unloaded end is unknown, never retired.
 */
function lineEnd(
  entries: MatterEntryView[],
  target: MatterEntryView,
): { state: 'current'; entryId: string } | { state: 'retired' } | { state: 'unloaded' } {
  const byId = new Map(entries.map((entry) => [entry.entryId, entry]));
  const seen = new Set([target.entryId]);
  let current = target;
  while (current.supersededBy) {
    const next = byId.get(current.supersededBy);
    if (!next || seen.has(next.entryId)) return { state: 'unloaded' };
    seen.add(next.entryId);
    current = next;
  }
  if (current.status === 'active') return { state: 'current', entryId: current.entryId };
  return current.status === 'retired' ? { state: 'retired' } : { state: 'unloaded' };
}

/** Refusals about the page's state rather than the owner's input: a newer page can answer them. */
const STATE_REFUSALS: ReadonlySet<string> = new Set(['stale_revision', 'entry_superseded', 'entry_retired']);
const sameDraft = (a: MatterSourceDraft | null, b: MatterSourceDraft | null) =>
  a?.url === b?.url && a?.summary === b?.summary && a?.quote === b?.quote;

/** The input a source-form save carried: attached to the change it sent, and read back with its answer. */
export interface MatterSourceSave {
  target: string;
  draft: MatterSourceDraft | null;
}
const asSourceSave = (context: unknown): MatterSourceSave | undefined =>
  context && typeof context === 'object' && 'target' in context ? (context as MatterSourceSave) : undefined;

interface OpenForm {
  /** An entryId, or 'append' for a new source. Changes only when the owner picks an entry. */
  target: string;
  key: number;
  /** The fields the owner typed into; null until they type. Kept here so rereads, failed reads and remounts keep it. */
  draft: MatterSourceDraft | null;
  /** The draft was typed for an earlier target that is no longer known to be current. */
  carried: boolean;
  /** An earlier save of this form was written while the owner kept typing: the draft is newer and not saved yet. */
  afterSave: boolean;
}

/**
 * The open "更换来源 / 添加来源" form of a matter page: which entry it changes and what the owner typed.
 * The page's loaded entries may not include the target (later pages are dropped on every reread), so an entry the
 * page cannot see is unknown, not lost, and so is a replacement it has not loaded: saving it is left to the server,
 * whose refusal names the entry that replaced it. Saving is blocked once the replacement or retirement is known, and
 * while the target has never been seen: its untouched fields are blank because they are unknown, not because the owner
 * cleared them, and a save would send that blank (a link without the entry's quotation drops the quotation).
 */
export function useMatterSourceDraft(
  entries: MatterEntryView[],
  refusal: MatterRefusal | null,
  revision: number | undefined,
) {
  const [form, setForm] = useState<OpenForm | null>(null);
  const target = form && form.target !== 'append' ? entries.find((entry) => entry.entryId === form.target) : undefined;
  const lost = target && target.status !== 'active' ? target : undefined;
  // A refusal answers the save it refused. Once the page has read a later revision, the page is the newer word.
  const refused =
    form &&
    refusal?.entryId === form.target &&
    !(revision !== undefined && refusal.expectedRevision !== undefined && revision > refusal.expectedRevision)
      ? refusal
      : undefined;
  const line = lost ? lineEnd(entries, lost) : undefined;
  // The page's own line first; where it runs past the loaded entries, the server's refusal names the entry.
  const continuation =
    line?.state === 'current'
      ? line.entryId
      : refused?.error === 'entry_superseded'
        ? refused.currentEntryId
        : undefined;
  const retired = !continuation && (line?.state === 'retired' || refused?.error === 'entry_retired');
  /** Corrected, but the page has not loaded where to: saving asks the server, whose refusal names it. */
  const unresolved = line?.state === 'unloaded' && !continuation && !retired;
  const confirmedCurrent = form?.target === 'append' || target?.status === 'active';
  // The target as last seen: a reread or a failed read drops later pages, and the fields the owner has not typed
  // keep showing (and sending) the entry's values meanwhile. Kept for the form's current target only.
  const [lastSeen, setLastSeen] = useState<MatterEntryView | undefined>();
  useEffect(() => {
    if (target) setLastSeen(target);
  }, [target]);
  const targetView = target ?? (lastSeen?.entryId === form?.target ? lastSeen : undefined);

  /** Open the form for an entry. A draft whose entry is not confirmed current goes with the owner's choice. */
  const open = (next: string) =>
    setForm((current) => {
      if (current?.target === next) return current;
      const keep = Boolean(current?.draft) && !confirmedCurrent;
      return {
        target: next,
        key: (current?.key ?? 0) + 1,
        draft: keep ? (current?.draft ?? null) : null,
        carried: keep && next !== continuation,
        afterSave: false,
      };
    });
  const awaitingTarget = Boolean(form && form.target !== 'append' && !targetView);
  return {
    form,
    target,
    /** What the form shows for fields the owner has not typed: the target, or its last-seen view. */
    targetView,
    /**
     * Nothing is sent for the target: the page or the server knows it was replaced or retired, or its own values
     * have not been seen yet (load it first).
     */
    blocked: Boolean(continuation) || retired || awaitingTarget,
    /**
     * Whether a non-retryable refusal still describes the page and the input, so its words stay on screen
     * (a write whose result is unknown keeps its retry prompt; that is the caller's):
     * - about the page's state (stale revision, replaced or retired entry): until a later revision is shown, and for an
     *   entry, while the form is still on that entry;
     * - about a source-form input (append, correct): while the form is on the same target with the same typed fields
     *   it was saved with; changing either clears it, typing the same input back shows it again;
     * - about any other change: until the next one.
     */
    refusalVisible: (shown: MatterRefusal | null): boolean => {
      if (!shown) return true;
      if (STATE_REFUSALS.has(shown.error)) {
        if (revision !== undefined && shown.expectedRevision !== undefined && revision > shown.expectedRevision)
          return false;
        return shown.error === 'stale_revision' || form?.target === shown.entryId;
      }
      if (shown.operation === 'append' || shown.operation === 'correct') {
        const saved = asSourceSave(shown.context);
        return Boolean(form && saved && form.target === saved.target && sameDraft(form.draft, saved.draft));
      }
      return true;
    },
    /** The input this save carries; attach it to the change, and its answer comes back with it. */
    saveContext: (): MatterSourceSave | undefined => (form ? { target: form.target, draft: form.draft } : undefined),
    /**
     * A change was written. A source save closes the form only when the form still holds what was saved; if the owner
     * typed on meanwhile, the newer draft stays, following the entry the owner's own correction wrote. Any other change
     * (a description edit, a retirement) leaves an open source form alone.
     */
    applied: (entryIds: readonly string[] | undefined, context: unknown) => {
      const saved = asSourceSave(context);
      if (!saved) return;
      setForm((current) => {
        if (!current || current.target !== saved.target) return current;
        if (sameDraft(current.draft, saved.draft)) return null;
        if (!current.draft) return current;
        const moved = current.target !== 'append' ? entryIds?.[0] : undefined;
        return { ...current, ...(moved ? { target: moved } : {}), carried: false, afterSave: true };
      });
    },
    continuation,
    retired,
    unresolved,
    open,
    edit: (change: MatterSourceDraft) =>
      setForm((current) => current && { ...current, draft: { ...current.draft, ...change } }),
    /** Drop a carried draft and start from the chosen entry's own values. */
    restart: () => setForm((current) => current && { ...current, key: current.key + 1, draft: null, carried: false }),
    /** The form's target has not been seen on this page yet, so fields the owner has not typed are still empty. */
    awaitingTarget,
    close: () => setForm(null),
  };
}
