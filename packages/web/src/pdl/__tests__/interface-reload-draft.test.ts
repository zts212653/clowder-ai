// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import * as guard from '../interface-reload-guard';
import { hasUnsavedFileDraft, interfaceReloadBlocker, prepareInterfaceReload } from '../interface-reload-guard';
import type { ComposerDraft } from '../useServerComposerDraft';

afterEach(() => {
  document.body.replaceChildren();
  document.documentElement.removeAttribute('inert');
});

const inputStopped = () => document.documentElement.hasAttribute('inert');
function focusedField() {
  const field = document.body.appendChild(document.createElement('textarea'));
  field.focus();
  return field;
}

const workbench = (fileEdits: Record<string, { content: string; original: string }>) => ({ data: { fileEdits } });
const draft: ComposerDraft = { text: '', images: [], contexts: [] };

it('blocks the reload while a file draft differs from its original, including a draft kept after switching files', () => {
  const edits = {
    '["wt","note.md"]': { content: 'My draft', original: '# Owner text' },
    '["wt","other.md"]': { content: 'same', original: 'same' },
  };

  expect(hasUnsavedFileDraft(workbench(edits))).toBe(true);
  expect(interfaceReloadBlocker(document, workbench(edits))).toBe('file');
});

it('allows the reload after the draft is saved or dropped', () => {
  expect(hasUnsavedFileDraft(workbench({}))).toBe(false);
  expect(hasUnsavedFileDraft(workbench({ '["wt","note.md"]': { content: 'same', original: 'same' } }))).toBe(false);
  expect(hasUnsavedFileDraft(undefined)).toBe(false);
  expect(hasUnsavedFileDraft({ data: { fileEdits: null } })).toBe(false);
  expect(interfaceReloadBlocker(document, workbench({}))).toBeNull();
  expect(interfaceReloadBlocker(document, undefined)).toBeNull();
});

it('keeps an open collaborative document ahead of the file draft', () => {
  const frame = document.createElement('iframe');
  frame.src = '/workspace-document?worktreeId=one&path=folder%2Foffice.docx';
  document.body.append(frame);

  expect(interfaceReloadBlocker(document, workbench({ a: { content: 'x', original: 'y' } }))).toBe('document');
});

function preparation(
  workbenchValue: ReturnType<typeof workbench> | undefined,
  overrides: Record<string, unknown> = {},
) {
  const persist = vi.fn(async () => true);
  return {
    persist,
    values: {
      document,
      workbench: () => workbenchValue,
      composing: () => null,
      busy: () => false,
      locallyHeldFile: () => false,
      readThreadId: () => 'thread-one',
      readDraft: () => draft,
      persist,
      ...overrides,
    },
  };
}

it('never answers ready while a file draft is unsaved, and does not touch the composer draft', async () => {
  const { values, persist } = preparation(
    workbench({ '["wt","note.md"]': { content: 'My draft', original: '# Owner' } }),
  );

  await expect(prepareInterfaceReload(values)).resolves.toBe('file');
  expect(persist).not.toHaveBeenCalled();
});

it('answers ready only after the composer draft is persisted and the file draft is clean', async () => {
  const { values, persist } = preparation(workbench({}));

  await expect(prepareInterfaceReload(values)).resolves.toBe('ready');
  expect(persist).toHaveBeenCalledWith(draft);
});

// The window between the last check and the new page: the old page stays alive and interactive until
// the reload commits, and nothing typed there would be in what was just saved.
it('answers ready only with input stopped, so nothing typed during the reload can be lost', async () => {
  const field = focusedField();
  const { values } = preparation(workbench({}));

  await expect(prepareInterfaceReload(values)).resolves.toBe('ready');
  expect(inputStopped()).toBe(true);
  expect(document.activeElement).not.toBe(field);
});

it('does not answer ready when stopping input itself wrote something new', async () => {
  let current = draft;
  focusedField().addEventListener('blur', () => {
    current = { ...draft, text: '失焦时补写' };
  });
  const { values } = preparation(workbench({}), { readDraft: () => current });

  await expect(prepareInterfaceReload(values)).resolves.toBe('busy');
  expect(inputStopped()).toBe(false);
});

it('gives input back when the desktop gives up, including while the draft is still being written', async () => {
  let finishSaving: (saved: boolean) => void = () => {};
  const persist = vi.fn(
    () =>
      new Promise<boolean>((resolve) => {
        finishSaving = resolve;
      }),
  );
  const session = guard.createInterfaceReloadSession(preparation(workbench({}), { persist }).values);

  const givenUp = session.prepare();
  session.release();
  finishSaving(true);
  await expect(givenUp).resolves.toBe('busy');
  expect(inputStopped()).toBe(false);

  const next = session.prepare();
  finishSaving(true);
  await expect(next).resolves.toBe('ready');
  expect(inputStopped()).toBe(true);
  session.release();
  expect(inputStopped()).toBe(false);
});
