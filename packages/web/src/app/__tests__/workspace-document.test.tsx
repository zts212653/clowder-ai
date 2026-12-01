import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import WorkspaceDocumentPage from '../workspace-document/page';

vi.mock('../ThemeTokenStylesheet', () => ({ ThemeTokenStylesheet: () => null }));
vi.mock('@/components/SessionBootstrap', () => ({ SessionBootstrap: () => null }));
vi.mock('@/components/workbench/WorkspacePluginFilePreview', () => ({
  WorkspacePluginFilePreview: ({ embedded }: { embedded?: boolean }) => (
    <div data-renderer="preview" data-embedded={String(embedded === true)} />
  ),
}));
vi.mock('@/components/workbench/content-editor/WorkspaceOfficeSurface', () => ({
  WorkspaceOfficeSurface: ({ embedded }: { embedded?: boolean }) => (
    <div data-renderer="editor" data-embedded={String(embedded === true)} />
  ),
}));

it.each([
  ['chart.pptx', undefined, 'preview'],
  ['draft.docx', undefined, 'preview'],
  ['draft.docx', 'edit', 'editor'],
  ['chart.pptx', 'edit', 'preview'],
])('passes the explicit host embedding choice to %s and preserves standalone defaults', async (path, mode, renderer) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    for (const embedded of [undefined, '1', '0']) {
      const page = await WorkspaceDocumentPage({
        searchParams: Promise.resolve({ worktreeId: 'wt', path, embedded, mode }),
      });
      await act(async () => root.render(page));
      expect(container.querySelector(`[data-renderer="${renderer}"]`)?.getAttribute('data-embedded')).toBe(
        String(embedded === '1'),
      );
    }
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
