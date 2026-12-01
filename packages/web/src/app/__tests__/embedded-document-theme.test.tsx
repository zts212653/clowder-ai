import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/components/SessionBootstrap', () => ({ SessionBootstrap: () => null }));
vi.mock('@/components/workbench/content-editor/WorkspaceOfficeSurface', () => ({
  WorkspaceOfficeSurface: () => null,
}));
vi.mock('@/components/workbench/WorkspacePluginFilePreview', () => ({ WorkspacePluginFilePreview: () => null }));
vi.mock('@/components/workbench/WorkspaceHtmlPreview', () => ({ WorkspaceHtmlPreview: () => null }));

const searchParams = (path: string) => Promise.resolve({ worktreeId: 'w', path });
const TOKENS = /<link rel="stylesheet" href="\/vendor\/app\/theme-tokens\.[0-9a-f]+\.css"\/>/;

// Outside the classic shell nothing else links the theme tokens, so without this the primary
// "open" action on a failed preview renders as plain text.
describe('embedded document pages link the theme tokens', () => {
  it('on the plugin and document preview page', async () => {
    const { default: Page } = await import('../workspace-document/page');
    expect(renderToStaticMarkup(await Page({ searchParams: searchParams('a.pdf') }))).toMatch(TOKENS);
  });

  it('on the HTML preview page', async () => {
    const { default: Page } = await import('../workspace-html/page');
    expect(renderToStaticMarkup(await Page({ searchParams: searchParams('a.html') }))).toMatch(TOKENS);
  });
});
