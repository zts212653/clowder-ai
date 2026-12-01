import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkspaceFileViewer } from '@/components/workspace/WorkspaceFileViewer';
import { createFakeHubSocket, withHubSocket } from '@/test-utils/fake-hub-socket';
import { writeShellPresentation } from '../../shell/shell-presentation';
import { F307FileOwnerSurface } from '../F307FileOwnerSurface';
import { createFileSurface } from '../real-surface-adapters';
import { WorkspaceSurfaceVisibilityProvider } from '../WorkspaceSurfaceVisibility';

const mocks = vi.hoisted(() => ({ apiFetch: vi.fn(), previewStatus: 200, realFileCard: false }));
vi.mock('@/utils/api-client', () => ({
  API_URL: 'http://localhost:3102',
  apiFetch: (...args: unknown[]) => mocks.apiFetch(...args),
}));
vi.mock('@/components/content-review/FileActions', async () => {
  const actual = await vi.importActual<typeof import('@/components/content-review/FileActions')>(
    '@/components/content-review/FileActions',
  );
  return {
    FileActions: (props: ComponentProps<typeof actual.FileActions>) =>
      mocks.realFileCard ? <actual.FileActions {...props} /> : null,
  };
});
vi.mock('@/components/workspace/WorkspaceFileViewer', async () => {
  const actual = await vi.importActual<typeof import('@/components/workspace/WorkspaceFileViewer')>(
    '@/components/workspace/WorkspaceFileViewer',
  );
  return {
    WorkspaceFileViewer: (props: ComponentProps<typeof WorkspaceFileViewer>) =>
      mocks.realFileCard ? (
        <actual.WorkspaceFileViewer {...props} />
      ) : (
        <div data-testid="original-file-card">
          <button type="button" onClick={'onOpenCollaboration' in props ? props.onOpenCollaboration : undefined}>
            协作编辑
          </button>
        </div>
      ),
  };
});
vi.mock('../content-editor/ContentEditorOwnerSurface', () => ({
  ContentEditorOwnerSurface: ({ target }: { target: { contentRef: string; sessionRef: string } }) => (
    <div data-testid="collaborative-owner" data-content-ref={target.contentRef} data-session-ref={target.sessionRef} />
  ),
}));

describe('classic DOCX opens an original snapshot before explicit collaborative editing', () => {
  let container: HTMLDivElement;
  let root: Root;
  const target = { worktreeId: 'authorized-documents', path: 'reports/Review & 中文.DOCX' };
  const origin = { kind: 'file-tree' as const, worktreeId: 'listed-root-alias', repoRoot: '/authorized/documents' };
  const onReturn = vi.fn();

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    mocks.previewStatus = 200;
    mocks.realFileCard = false;
    onReturn.mockReset();
    mocks.apiFetch.mockReset().mockImplementation(async (raw: string) => {
      const url = new URL(raw, 'http://localhost:3102');
      if (url.pathname === '/api/workspace/content-preview')
        return mocks.previewStatus === 200
          ? new Response(
              JSON.stringify({
                rendererOrigin: `http://editor-${'0'.repeat(32)}.localhost:56123`,
                entrypointPath: '/packages/1a2b/assets/preview/index.html',
                bridgeVersion: '1.0.0',
                fileName: 'Review & 中文.DOCX',
                mediaType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
                bytesBase64: 'ZG9jeA==',
              }),
            )
          : new Response(
              mocks.previewStatus === 204 ? null : JSON.stringify({ error: { code: 'document_unavailable' } }),
              { status: mocks.previewStatus },
            );
      if (url.pathname === '/api/workspace/content-editor')
        return new Response(
          JSON.stringify({ contentRef: 'same-collaborative-copy', sessionRef: 'session', ownerRevision: 7 }),
        );
      if (url.pathname.endsWith('/file-info')) return Response.json({ local: false });
      const filePath = url.searchParams.get('path') ?? target.path;
      return new Response(
        JSON.stringify({
          path: filePath,
          content: '',
          binary: true,
          sha256: 'original',
          size: 4,
          mime: /\.pdf$/i.test(filePath)
            ? 'application/pdf'
            : /\.pptx$/i.test(filePath)
              ? 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
              : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        }),
      );
    });
    writeShellPresentation('classic');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = withHubSocket(createRoot(container), createFakeHubSocket().hub);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    act(() => writeShellPresentation('classic'));
    vi.unstubAllGlobals();
  });

  async function render(visible = true, path = target.path) {
    await act(async () => {
      root.render(
        <WorkspaceSurfaceVisibilityProvider visible={visible}>
          <F307FileOwnerSurface
            surface={createFileSurface({ ...target, path, navigationOrigin: origin })}
            onRequestDetach={() => undefined}
            onReturnToNavigationOrigin={onReturn}
          />
        </WorkspaceSurfaceVisibilityProvider>,
      );
    });
    await vi.dynamicImportSettled();
  }

  function button(label: string) {
    const found = [...container.querySelectorAll('button')].find((node) => node.textContent === label);
    expect(found, `the existing ${label} action is reachable`).toBeDefined();
    return found as HTMLButtonElement;
  }

  function editorRequests() {
    return mocks.apiFetch.mock.calls.filter(([url]) => String(url).includes('/content-editor'));
  }

  it('reads the original DOCX through preview without opening or importing an editor', async () => {
    await render();
    expect(container.querySelector('iframe')?.title).toBe('Review & 中文.DOCX');
    expect(container.textContent).toContain('原文件快照');
    expect(container.querySelector('[data-testid="workspace-office-surface"]')).toBeNull();
    expect(editorRequests()).toHaveLength(0);
    const preview = mocks.apiFetch.mock.calls.find(([url]) => url === '/api/workspace/content-preview');
    expect(JSON.parse(preview?.[1].body)).toEqual(target);
    act(() => button('返回').click());
    expect(onReturn).toHaveBeenCalledExactlyOnceWith(origin);
  });

  it('enters the existing owner only after explicit edit and returns to the named original snapshot', async () => {
    await render();
    expect(editorRequests()).toHaveLength(0);
    await act(async () => button('协作编辑').click());
    expect(editorRequests()).toHaveLength(1);
    expect(JSON.parse(editorRequests()[0]?.[1].body)).toEqual(target);
    expect(container.querySelector('[data-content-ref="same-collaborative-copy"]')).not.toBeNull();
    expect(container.textContent).toContain('第 7 版');
    const back = [...container.querySelectorAll('button')].find((node) => node.textContent?.includes('文档'));
    expect(back).toBeDefined();
    await act(async () => back?.click());
    expect(container.querySelector('iframe')?.title).toBe('Review & 中文.DOCX');
    expect(container.textContent).toContain('原文件快照');
    expect(editorRequests()).toHaveLength(1);
    expect(onReturn).not.toHaveBeenCalled();
  });

  it('preserves the original file card and explicit editor when preview capability is absent or disabled', async () => {
    mocks.previewStatus = 204;
    await render();
    expect(container.querySelector('[data-testid="original-file-card"]')).not.toBeNull();
    expect(container.querySelector('iframe')).toBeNull();
    expect(editorRequests()).toHaveLength(0);
    await act(async () => button('协作编辑').click());
    expect(editorRequests()).toHaveLength(1);
    expect(container.querySelector('[data-content-ref="same-collaborative-copy"]')).not.toBeNull();
  });

  it('does not start a preview or an editor for an inactive DOCX owner', async () => {
    await render(false);
    expect(mocks.apiFetch).not.toHaveBeenCalled();
    expect(container.querySelector('iframe')).toBeNull();
  });

  it.each([
    'reports/Review & 中文.DOCX',
    'reports/slides.pptx',
    'reports/spec.pdf',
  ])('gives the real file card sole ownership of the unavailable preview controls for %s', async (path) => {
    mocks.previewStatus = 204;
    mocks.realFileCard = true;
    writeShellPresentation('v2');
    await render(true, path);
    expect(container.querySelectorAll('[data-testid="workspace-file-viewer"]')).toHaveLength(1);
    expect(container.querySelector('iframe')).toBeNull();
    expect(editorRequests()).toHaveLength(0);
    const menus = container.querySelectorAll<HTMLButtonElement>('button[aria-label="作品更多操作"]');
    expect(menus).toHaveLength(1);
    const back = [...container.querySelectorAll('button')].filter(
      (node) => node.textContent?.trim() === '返回' || node.textContent?.trim().startsWith('‹'),
    );
    expect(back).toHaveLength(1);
    await act(async () => menus[0]?.click());
    const menu = document.body.querySelector('[role="menu"]');
    if (!menu) throw new Error('The retained file menu must open');
    if (/\.docx$/i.test(path)) {
      const edit = [...menu.querySelectorAll<HTMLButtonElement>('button')].find(
        (node) => node.textContent?.trim() === '协作编辑',
      );
      expect(edit).toBeDefined();
      await act(async () => edit?.click());
      expect(editorRequests()).toHaveLength(1);
      expect(JSON.parse(editorRequests()[0]?.[1].body)).toEqual({ worktreeId: target.worktreeId, path });
      expect(container.querySelector('[data-content-ref="same-collaborative-copy"]')).not.toBeNull();
    } else {
      expect(menu?.textContent).not.toContain('协作编辑');
      await act(async () => back[0]?.click());
      expect(onReturn).toHaveBeenCalledExactlyOnceWith(origin);
    }
  });

  it.each([
    403, 404,
  ])('removes the edit entry when a retained DOCX is shown again with preview status %s', async (status) => {
    await render();
    expect(button('协作编辑')).toBeDefined();
    await render(false);
    mocks.previewStatus = status;
    await render();
    expect(container.querySelector('iframe')).toBeNull();
    expect([...container.querySelectorAll('button')].find((node) => node.textContent === '协作编辑')).toBeUndefined();
    expect(editorRequests()).toHaveLength(0);
    act(() => button('返回').click());
    expect(onReturn).toHaveBeenCalledExactlyOnceWith(origin);
  });

  it('offers editing only after the preview request has successfully resolved', async () => {
    const implementation = mocks.apiFetch.getMockImplementation();
    if (!implementation) throw new Error('Missing preview fixture');
    const response = await implementation('/api/workspace/content-preview');
    let complete: (() => void) | undefined;
    mocks.apiFetch.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          complete = () => resolve(response);
        }),
    );
    await render();
    expect(container.textContent).toContain('正在打开预览');
    expect([...container.querySelectorAll('button')].find((node) => node.textContent === '协作编辑')).toBeUndefined();
    expect(editorRequests()).toHaveLength(0);
    await act(async () => complete?.());
    expect(button('协作编辑')).toBeDefined();
    expect(editorRequests()).toHaveLength(0);
  });
});
