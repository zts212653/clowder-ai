import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeHubSocket, withHubSocket } from '@/test-utils/fake-hub-socket';
import { writeShellPresentation } from '../../shell/shell-presentation';
import { F307FileOwnerSurface } from '../F307FileOwnerSurface';
import { createFileSurface } from '../real-surface-adapters';
import type { WorkspacePluginFilePreview } from '../WorkspacePluginFilePreview';
import { WorkspaceSurfaceVisibilityProvider } from '../WorkspaceSurfaceVisibility';

const mocks = vi.hoisted(() => ({ apiFetch: vi.fn(), realPreview: false }));
vi.mock('@/utils/api-client', () => ({
  API_URL: 'http://localhost:3102',
  apiFetch: (...args: unknown[]) => mocks.apiFetch(...args),
}));
vi.mock('@/components/workspace/WorkspaceFileViewer', () => ({
  WorkspaceFileViewer: () => <div data-testid="metadata-only-file" />,
}));
vi.mock('@/components/content-review/FileActions', () => ({ FileActions: () => null }));
vi.mock('../WorkspacePluginFilePreview', async () => {
  const actual = await vi.importActual<typeof import('../WorkspacePluginFilePreview')>('../WorkspacePluginFilePreview');
  return {
    WorkspacePluginFilePreview: (props: ComponentProps<typeof WorkspacePluginFilePreview>) => {
      if (mocks.realPreview) return <actual.WorkspacePluginFilePreview {...props} />;
      const { target, onBack, showPluginSettings, fallback } = props;
      return (
        <div
          data-testid="owner-plugin-preview"
          data-worktree={target.worktreeId}
          data-path={target.path}
          data-plugin-settings={String(showPluginSettings)}
          data-has-fallback={String(fallback !== undefined)}
        >
          <button type="button" onClick={onBack}>
            返回文件来源
          </button>
        </div>
      );
    },
  };
});

describe('the React file-tree owner opens the declared plugin preview', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    mocks.realPreview = false;
    mocks.apiFetch.mockReset().mockImplementation(async (raw: string) => {
      const path = new URL(raw, 'http://localhost:3102').searchParams.get('path');
      return new Response(
        JSON.stringify({
          path,
          content: '',
          binary: true,
          sha256: 'original-snapshot',
          size: 120,
          mime: 'application/pdf',
        }),
        { status: 200 },
      );
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = withHubSocket(createRoot(container), createFakeHubSocket().hub);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    act(() => writeShellPresentation('classic'));
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  it('does not start the plugin preview for an inactive retained file owner', async () => {
    await act(async () => {
      root.render(
        <WorkspaceSurfaceVisibilityProvider visible={false}>
          <F307FileOwnerSurface
            surface={createFileSurface({ worktreeId: 'original-owner', path: 'slides.pptx' })}
            onRequestDetach={() => undefined}
          />
        </WorkspaceSurfaceVisibilityProvider>,
      );
    });
    expect(container.querySelector('[data-testid="owner-plugin-preview"]')).toBeNull();
    expect(mocks.apiFetch).not.toHaveBeenCalled();
  });

  it.each([
    'reports/deck.pptx',
    'reports/spec.pdf',
  ])('keeps the original file owner when the real preview returns 204 for %s', async (path) => {
    mocks.realPreview = true;
    mocks.apiFetch.mockImplementation(async (raw: string) => {
      const url = new URL(raw, 'http://localhost:3102');
      if (url.pathname === '/api/workspace/content-preview') return new Response(null, { status: 204 });
      return new Response(
        JSON.stringify({
          path,
          content: '',
          binary: true,
          sha256: 'source-snapshot',
          size: 120,
          mime: path.endsWith('.pdf')
            ? 'application/pdf'
            : 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
        }),
        { status: 200 },
      );
    });
    await act(async () => {
      root.render(
        <WorkspaceSurfaceVisibilityProvider visible>
          <F307FileOwnerSurface
            surface={createFileSurface({ worktreeId: 'original-owner', path })}
            onRequestDetach={() => undefined}
          />
        </WorkspaceSurfaceVisibilityProvider>,
      );
    });
    await vi.dynamicImportSettled();
    const owner = container.querySelector<HTMLElement>('[data-owner-worktree][data-owner-path]');
    expect(owner, 'an unavailable plugin must retain the existing file reader and its actions').not.toBeNull();
    expect(owner?.dataset.ownerWorktree).toBe('original-owner');
    expect(owner?.dataset.ownerPath).toBe(path);
    expect(owner?.querySelector('[data-testid="metadata-only-file"]')).not.toBeNull();
    expect(container.querySelector('iframe')).toBeNull();
  });

  for (const presentation of ['classic', 'v2'] as const) {
    it.each([
      'reports/Deck & 中文.PPTX',
      'reports/spec.PDF',
    ])(`opens %s and returns to its original tree (${presentation})`, async (path) => {
      writeShellPresentation(presentation);
      const worktreeId = `f063_root_v1_${'a'.repeat(64)}`;
      const origin = { kind: 'file-tree' as const, worktreeId: 'listed-tree-alias', repoRoot: '/fixture/repo' };
      const onReturn = vi.fn();
      const onDetach = vi.fn();
      await act(async () => {
        root.render(
          <WorkspaceSurfaceVisibilityProvider visible>
            <F307FileOwnerSurface
              surface={createFileSurface({ worktreeId, path, navigationOrigin: origin })}
              onRequestDetach={onDetach}
              onReturnToNavigationOrigin={onReturn}
            />
          </WorkspaceSurfaceVisibilityProvider>,
        );
        await Promise.resolve();
      });
      await vi.dynamicImportSettled();
      const preview = container.querySelector<HTMLElement>('[data-testid="owner-plugin-preview"]');
      expect(preview, 'the file-tree entry must reach the existing read-only preview port').not.toBeNull();
      expect(preview?.dataset.worktree).toBe(worktreeId);
      expect(preview?.dataset.path).toBe(path);
      expect(preview?.dataset.pluginSettings).toBe('false');
      expect(preview?.dataset.hasFallback).toBe('true');
      act(() => preview?.querySelector<HTMLButtonElement>('button')?.click());
      expect(onReturn).toHaveBeenCalledExactlyOnceWith(origin);
      expect(onDetach).not.toHaveBeenCalled();
    });
  }
});
