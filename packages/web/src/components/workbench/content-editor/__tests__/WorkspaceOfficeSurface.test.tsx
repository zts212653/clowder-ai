import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { writeShellLanguage } from '@/components/shell/shell-language';
import { ShellPresentationContext } from '@/components/shell/shell-presentation';
import { apiFetch } from '@/utils/api-client';
import { WorkspaceOfficeSurface } from '../WorkspaceOfficeSurface';

vi.mock('@/utils/api-client', () => ({ apiFetch: vi.fn() }));
vi.mock('../ContentEditorOwnerSurface', () => ({
  ContentEditorOwnerSurface: ({ target }: { target: { sessionRef: string } }) => (
    <textarea data-testid="local-editor" defaultValue={target.sessionRef} />
  ),
}));

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  vi.mocked(apiFetch)
    .mockReset()
    .mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            contentRef: 'doc',
            sessionRef: `session-${vi.mocked(apiFetch).mock.calls.length}`,
            ownerRevision: 7,
          }),
        ),
    );
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  writeShellLanguage('zh');
  delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
});

it.each([
  ['v2', 'Reopen', 'About this copy'],
  ['classic', '重新打开', '副本说明'],
] as const)('uses the existing %s language boundary for the compact copy controls', async (presentation, reopen, info) => {
  await act(async () => {
    writeShellLanguage('en');
    root.render(
      <ShellPresentationContext.Provider value={presentation}>
        <WorkspaceOfficeSurface worktreeId="wt" path="sample.docx" embedded />
      </ShellPresentationContext.Provider>,
    );
  });
  expect(button(reopen)).toBeDefined();
  expect(container.querySelector('summary')?.textContent).toBe(info);
});

function button(label: string): HTMLButtonElement {
  const found = [...container.querySelectorAll('button')].find((node) => node.textContent === label);
  if (!found) throw new Error(`Missing action: ${label}`);
  return found;
}

it.each([false, true])('preserves edits and explicit saved-version reopening, embedded=%s', async (embedded) => {
  await act(async () => root.render(<WorkspaceOfficeSurface worktreeId="wt" path="sample.docx" embedded={embedded} />));
  expect(container.textContent).toContain('第 7 版');
  if (embedded) {
    expect(container.textContent).not.toContain('sample.docx');
    const explanation = container.querySelector('details');
    expect(explanation).not.toBeNull();
    expect(explanation?.open).toBe(false);
    expect(explanation?.textContent).toContain('原文件不会自动改变');
    expect(container.textContent).toContain('协作副本');
  } else {
    expect(container.textContent).toContain('sample.docx');
  }
  const editor = container.querySelector('textarea');
  expect(editor).not.toBeNull();
  if (!editor) throw new Error('editor missing');
  editor.value = 'unsaved local draft';
  await act(async () => button('重新打开').click());
  expect(apiFetch).toHaveBeenCalledTimes(1);
  expect(container.textContent).toContain('未保存的修改会被丢弃');
  expect(container.querySelector('textarea')).toBe(editor);
  await act(async () => button('保留当前编辑').click());
  expect(editor.value).toBe('unsaved local draft');
  expect(apiFetch).toHaveBeenCalledTimes(1);
  await act(async () => button('重新打开').click());
  await act(async () => button('丢弃修改并重新打开').click());
  expect(apiFetch).toHaveBeenCalledTimes(2);
  expect(container.querySelector('textarea')).not.toBe(editor);
  expect(container.querySelector('textarea')?.value).toBe('session-2');
});
