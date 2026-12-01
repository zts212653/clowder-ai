import { hasOpenWorkspaceDocumentEditor } from './interface-reload-editor';
import type { ComposerDraft } from './useServerComposerDraft';

/**
 * A file-text draft the workbench keeps per opened file. The PDL page compares each draft with its
 * original (`fileDraftDirty` in `public/pdl-app/workbench-data.js`); switching to another file keeps
 * the entry, so a dirty draft behind the current page still counts.
 */
export interface FileDraftRecord {
  content: string;
  original: string;
}

export interface WorkbenchFileDraftSource {
  data?: { fileEdits?: Record<string, FileDraftRecord | undefined> | null } | null;
}

/** Same rule as the page's `fileDraftDirty`: any draft differing from its original blocks leaving. */
export function hasUnsavedFileDraft(workbench?: WorkbenchFileDraftSource | null): boolean {
  const edits = workbench?.data?.fileEdits;
  if (!edits) return false;
  return Object.values(edits).some((draft) => !!draft && draft.content !== draft.original);
}

/**
 * What stops a tray reload right now. The collaborative document comes first because its frame can
 * hide an in-progress edit; the file draft is read from the live workbench binding, not inferred
 * from the DOM.
 */
export function interfaceReloadBlocker(
  document: Document,
  workbench?: WorkbenchFileDraftSource | null,
): 'document' | 'file' | null {
  if (hasOpenWorkspaceDocumentEditor(document)) return 'document';
  if (hasUnsavedFileDraft(workbench)) return 'file';
  return null;
}

export interface InterfaceReloadPreparation {
  document: Document;
  /** Read on both sides of the draft persist so a file opened meanwhile is not missed. */
  workbench: () => WorkbenchFileDraftSource | null | undefined;
  composing: () => Element | null;
  busy: () => boolean;
  locallyHeldFile: () => boolean;
  readThreadId: () => string;
  readDraft: () => ComposerDraft;
  persist: (draft: ComposerDraft) => Promise<boolean>;
  /** True once the desktop gave up on this request, which can happen while the draft is still being written. */
  released?: () => boolean;
}

/** The old page stays alive until the reloaded one commits, so input stops before `ready` is answered. */
function stopPageInput(document: Document) {
  (document.activeElement as HTMLElement | null)?.blur?.();
  document.documentElement.setAttribute('inert', '');
}

function restorePageInput(document: Document) {
  document.documentElement.removeAttribute('inert');
}

/**
 * The renderer half of the tray reload handshake. It answers `ready` only after the composer draft
 * is safe and nothing else is unsaved; a file-text draft stops it before any draft is touched.
 */
export async function prepareInterfaceReload(
  input: InterfaceReloadPreparation,
): Promise<'ready' | 'attachment' | 'draft' | 'busy' | 'document' | 'file'> {
  const blocked = () => interfaceReloadBlocker(input.document, input.workbench());
  const first = blocked();
  if (first) return first;
  if (input.composing()?.isConnected || input.busy()) return 'busy';
  if (input.locallyHeldFile()) return 'attachment';

  const threadId = input.readThreadId();
  const draft = input.readDraft();
  let saved = false;
  try {
    saved = await input.persist(draft);
  } catch {
    return 'draft';
  }
  if (!saved) return 'draft';

  const settled = () => {
    const after = blocked();
    if (after) return after;
    if (input.locallyHeldFile()) return 'attachment';
    if (
      input.composing()?.isConnected ||
      input.busy() ||
      input.readThreadId() !== threadId ||
      JSON.stringify(input.readDraft()) !== JSON.stringify(draft)
    )
      return 'busy';
    return 'ready';
  };

  const before = settled();
  if (before !== 'ready') return before;
  if (input.released?.()) return 'busy';
  // What is typed between `ready` and the new page would be lost without a word. Stop input first, then
  // check again for anything that stopping it wrote (a blur handler).
  stopPageInput(input.document);
  const stopped = settled();
  if (stopped !== 'ready') restorePageInput(input.document);
  return stopped;
}

/**
 * One per page. Pairs each tray request with its release, so a request the desktop gave up on, or one
 * overtaken by a newer request, never leaves input stopped.
 */
export function createInterfaceReloadSession(input: Omit<InterfaceReloadPreparation, 'released'>) {
  let latest = 0;
  let givenUp = 0;
  return {
    prepare: () => {
      const request = ++latest;
      return prepareInterfaceReload({ ...input, released: () => request !== latest || request <= givenUp });
    },
    release: () => {
      givenUp = latest;
      restorePageInput(input.document);
    },
  };
}
