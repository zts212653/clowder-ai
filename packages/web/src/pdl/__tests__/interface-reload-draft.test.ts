// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { hasUnsavedFileDraft, interfaceReloadBlocker, prepareInterfaceReload } from '../interface-reload-guard';
import type { ComposerDraft } from '../useServerComposerDraft';

afterEach(() => document.body.replaceChildren());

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
