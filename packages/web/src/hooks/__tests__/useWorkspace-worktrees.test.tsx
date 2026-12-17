import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { useChatStore } from '@/stores/chatStore';
import { apiFetch } from '@/utils/api-client';
import { useWorkspace } from '../useWorkspace';

vi.mock('@/components/thread-chat/hub-socket-context', () => import('@/test-utils/hub-socket-context-mock'));
vi.mock('@/utils/api-client', () => ({
  API_URL: 'http://localhost:3004',
  apiFetch: vi.fn(),
}));

function HookHost() {
  useWorkspace();
  return React.createElement('div');
}

function NavigationHost() {
  useWorkspace({ loadContent: false });
  return React.createElement('div');
}

async function flushEffects() {
  for (let i = 0; i < 5; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

describe('useWorkspace worktree refresh', () => {
  let container: HTMLDivElement;
  let root: Root;
  const apiFetchMock = vi.mocked(apiFetch);

  beforeAll(() => {
    (globalThis as { React?: typeof React }).React = React;
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  });

  afterAll(() => {
    delete (globalThis as { React?: typeof React }).React;
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    useChatStore.setState({
      currentProjectPath: '/tmp/current-project',
      workspaceWorktreeId: 'cat-cafe',
      workspaceWorktreeAliases: {},
      workspaceWorktreeAliasesProjectPath: null,
      workspaceOpenFilePath: 'docs/study.md',
      workspaceOpenFileLine: 7,
      workspaceOpenTabs: ['docs/study.md'],
      workspaceEditToken: null,
      workspaceEditTokenExpiry: null,
    });
    apiFetchMock.mockImplementation(async (url) => {
      const path = String(url);
      if (path.startsWith('/api/workspace/worktrees')) {
        return {
          ok: true,
          json: async () => ({
            worktrees: [
              {
                id: '230809_cat-cafe',
                canonicalId: 'cat-cafe',
                root: '/tmp/current-project',
                branch: 'main',
                head: 'abc1234',
              },
            ],
          }),
        } as Response;
      }
      if (path.startsWith('/api/workspace/tree')) {
        return { ok: true, json: async () => ({ tree: [] }) } as Response;
      }
      if (path.startsWith('/api/workspace/file')) {
        return {
          ok: true,
          json: async () => ({
            path: 'docs/study.md',
            content: '',
            sha256: 'sha',
            size: 0,
            mime: 'text/markdown',
            truncated: false,
          }),
        } as Response;
      }
      return { ok: false, json: async () => ({ error: 'unexpected url' }) } as Response;
    });
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    apiFetchMock.mockReset();
    useChatStore.setState({
      currentProjectPath: 'default',
      workspaceWorktreeId: null,
      workspaceWorktreeAliases: {},
      workspaceWorktreeAliasesProjectPath: null,
      workspaceOpenFilePath: null,
      workspaceOpenFileLine: null,
      workspaceOpenTabs: [],
    });
  });

  it('normalizes a canonical current worktree to the listed alias without clearing the open file', async () => {
    await act(async () => {
      root.render(React.createElement(HookHost));
    });
    await flushEffects();

    const state = useChatStore.getState();
    expect(state.workspaceWorktreeId).toBe('230809_cat-cafe');
    expect(state.workspaceOpenFilePath).toBe('docs/study.md');
    expect(state.workspaceOpenFileLine).toBe(7);
    expect(state.workspaceOpenTabs).toEqual(['docs/study.md']);

    const worktreeCalls = apiFetchMock.mock.calls.filter(([url]) => String(url).startsWith('/api/workspace/worktrees'));
    expect(worktreeCalls[0][0]).toBe('/api/workspace/worktrees?repoRoot=%2Ftmp%2Fcurrent-project');
    const treeAndFileCalls = apiFetchMock.mock.calls
      .map(([url]) => String(url))
      .filter((url) => url.startsWith('/api/workspace/tree') || url.startsWith('/api/workspace/file'));
    expect(treeAndFileCalls.some((url) => url.includes('worktreeId=230809_cat-cafe'))).toBe(true);
  });

  it('recovers the base inventory and a new connection when a remembered project directory disappears', async () => {
    let workspace!: ReturnType<typeof useWorkspace>;
    function ProjectHost() {
      workspace = useWorkspace({ loadRoots: false, loadContent: false });
      return null;
    }
    const oldProject = '/tmp/older-project';
    const previous = { id: 'older', root: oldProject, branch: 'exported', head: 'nogit', sourceKind: 'worktree' };
    const current = { id: 'cat-cafe', root: '/tmp/current-project', branch: 'main', head: 'a', sourceKind: 'worktree' };
    const linked = { id: 'linked', root: '/tmp/linked', branch: 'linked', head: 'linked', sourceKind: 'linked' };
    let oldExists = true;
    apiFetchMock.mockImplementation(async (url) => {
      const path = new URL(String(url), 'http://workspace.test').searchParams.get('repoRoot');
      if (path === oldProject) {
        return oldExists ? Response.json({ worktrees: [previous] }) : Response.json({}, { status: 400 });
      }
      return Response.json({
        worktrees: oldExists ? [current, { ...previous, sourceKind: 'project' }] : [current, linked],
      });
    });

    await act(async () => root.render(React.createElement(ProjectHost)));
    await act(async () => {
      await expect(workspace.fetchWorktrees({ projectRoot: oldProject })).resolves.toBe(true);
    });
    expect(workspace.worktreeId).toBe('older');
    oldExists = false;

    await act(async () => {
      await expect(workspace.fetchWorktrees({ id: 'linked' })).resolves.toBe(true);
    });
    expect(workspace.worktreeId).toBe('linked');
    expect(workspace.worktrees.map(({ id }) => id)).toEqual(['cat-cafe', 'linked']);
    expect(workspace.worktreesError).toBeNull();

    apiFetchMock.mockClear();
    await act(async () => {
      await expect(workspace.fetchWorktrees()).resolves.toBe(true);
    });
    expect(apiFetchMock).toHaveBeenCalledTimes(1);
    expect(String(apiFetchMock.mock.calls[0][0])).toContain('current-project');

    await act(async () => {
      await expect(workspace.fetchWorktrees({ projectRoot: oldProject })).resolves.toBe(false);
    });
    expect(workspace.worktreeId).toBe('linked');
    expect(workspace.worktreesError).toBeTruthy();
  });

  it('distinguishes a failed subtree read from a successful empty directory', async () => {
    let workspace!: ReturnType<typeof useWorkspace>;
    function SubtreeHost() {
      workspace = useWorkspace({ loadRoots: false, loadContent: false });
      return React.createElement('div');
    }
    await act(async () => root.render(React.createElement(SubtreeHost)));
    await act(async () => {
      apiFetchMock.mockResolvedValueOnce(Response.json({ tree: [{ name: 'deep', path: 'deep', type: 'directory' }] }));
      await workspace.fetchTree();
    });
    await act(async () => {
      apiFetchMock.mockResolvedValueOnce(Response.json({}, { status: 503 }));
      await expect(workspace.fetchSubtree('deep')).resolves.toBe(false);
      apiFetchMock.mockRejectedValueOnce(new Error('Timed out'));
      await expect(workspace.fetchSubtree('deep')).resolves.toBe(false);
    });
    expect(workspace.error).toBeNull();
    expect(workspace.tree[0]?.children).toBeUndefined();
    await act(async () => {
      apiFetchMock.mockResolvedValueOnce(Response.json({ tree: [] }));
      await expect(workspace.fetchSubtree('deep')).resolves.toBe(true);
    });
    expect(workspace.tree[0]?.children).toEqual([]);
  });

  it('recognizes a discovered durable owner without weakening its read coordinate', async () => {
    const rootIdentity = `f063_root_v1_${'a'.repeat(64)}`;
    useChatStore.setState({ workspaceWorktreeId: rootIdentity });
    apiFetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({
        worktrees: [
          {
            id: '230809_original',
            canonicalId: 'original',
            rootIdentity,
            root: '/tmp/current-project',
            branch: 'main',
            head: 'a',
          },
        ],
      }),
    } as Response);
    await act(async () => root.render(React.createElement(NavigationHost)));
    await flushEffects();
    expect(useChatStore.getState().workspaceWorktreeId).toBe(rootIdentity);
    expect(useChatStore.getState().workspaceOpenFilePath).toBe('docs/study.md');
    expect(useChatStore.getState().workspaceOpenTabs).toEqual(['docs/study.md']);
  });

  it('retains an absent durable owner instead of guessing another project root', async () => {
    const rootIdentity = `f063_root_v1_${'a'.repeat(64)}`;
    useChatStore.setState({ workspaceWorktreeId: rootIdentity });
    await act(async () => root.render(React.createElement(NavigationHost)));
    await flushEffects();
    expect(useChatStore.getState().workspaceWorktreeId).toBe(rootIdentity);
    expect(useChatStore.getState().workspaceOpenFilePath).toBe('docs/study.md');
    expect(useChatStore.getState().workspaceOpenTabs).toEqual(['docs/study.md']);
  });

  it('automatically selects the worktree matching the current project when there is no current selection', async () => {
    useChatStore.setState({
      workspaceWorktreeId: null,
      workspaceOpenFilePath: null,
      workspaceOpenFileLine: null,
      workspaceOpenTabs: [],
    });
    apiFetchMock.mockImplementation(async (url) => {
      const path = String(url);
      if (path.startsWith('/api/workspace/worktrees')) {
        return {
          ok: true,
          json: async () => ({
            worktrees: [
              {
                id: '230809_cat-cafe-main',
                canonicalId: 'cat-cafe-main',
                root: '/tmp/primary-project',
                branch: 'main',
                head: 'main1234',
              },
              {
                id: '230809_cat-cafe-current',
                canonicalId: 'cat-cafe-current',
                root: '/tmp/current-project',
                branch: 'feat/current',
                head: 'feat1234',
              },
            ],
          }),
        } as Response;
      }
      if (path.startsWith('/api/workspace/tree')) {
        return { ok: true, json: async () => ({ tree: [] }) } as Response;
      }
      return { ok: false, json: async () => ({ error: 'unexpected url' }) } as Response;
    });

    await act(async () => {
      root.render(React.createElement(HookHost));
    });
    await flushEffects();

    expect(useChatStore.getState().workspaceWorktreeId).toBe('230809_cat-cafe-current');
  });

  it.each([
    null,
    'stale-thread',
  ])('fails closed for the default project instead of adopting another root worktree (current id: %s)', async (currentId) => {
    useChatStore.setState({
      currentProjectPath: 'default',
      workspaceWorktreeId: currentId,
      workspaceOpenFilePath: null,
      workspaceOpenFileLine: null,
      workspaceOpenTabs: [],
    });
    apiFetchMock.mockImplementation(async (url) => {
      const path = String(url);
      if (path === '/api/workspace/worktrees') {
        return {
          ok: true,
          json: async () => ({
            worktrees: [{ id: 'other-thread', root: '/tmp/other-project', branch: 'main', head: 'abc1234' }],
          }),
        } as Response;
      }
      if (path.startsWith('/api/workspace/tree')) {
        return { ok: true, json: async () => ({ tree: [] }) } as Response;
      }
      return { ok: false, json: async () => ({ error: 'unexpected url' }) } as Response;
    });

    await act(async () => {
      root.render(React.createElement(HookHost));
    });
    await flushEffects();

    expect(useChatStore.getState().workspaceWorktreeId).toBeNull();
    const urls = apiFetchMock.mock.calls.map(([url]) => String(url));
    expect(urls.filter((url) => url === '/api/workspace/worktrees')).toHaveLength(1);
    expect(urls.some((url) => url.startsWith('/api/workspace/tree') && url.includes('worktreeId=other-thread'))).toBe(
      false,
    );
  });

  it('selects the owner-labeled default root instead of another listed worktree', async () => {
    useChatStore.setState({
      currentProjectPath: 'default',
      workspaceWorktreeId: null,
      workspaceOpenFilePath: null,
      workspaceOpenFileLine: null,
      workspaceOpenTabs: [],
    });
    const rootIdentity = `f063_root_v1_${'a'.repeat(64)}`;
    apiFetchMock.mockImplementation(async (url) => {
      const path = String(url);
      if (path === '/api/workspace/worktrees') {
        return {
          ok: true,
          json: async () => ({
            worktrees: [
              { id: 'other-thread', root: '/tmp/other-project', branch: 'main', head: 'abc1234' },
              {
                id: rootIdentity,
                root: '/tmp/default-project',
                branch: 'main',
                head: 'def5678',
                rootIdentity,
                legacyAliases: ['default'],
              },
            ],
          }),
        } as Response;
      }
      if (path.startsWith('/api/workspace/tree')) {
        return { ok: true, json: async () => ({ tree: [] }) } as Response;
      }
      return { ok: false, json: async () => ({ error: 'unexpected url' }) } as Response;
    });

    await act(async () => {
      root.render(React.createElement(HookHost));
    });
    await flushEffects();

    expect(useChatStore.getState().workspaceWorktreeId).toBe(rootIdentity);
    const urls = apiFetchMock.mock.calls.map(([url]) => String(url));
    expect(
      urls.some((url) => url.startsWith('/api/workspace/tree') && url.includes(`worktreeId=${rootIdentity}`)),
    ).toBe(true);
  });

  it('keeps a default-project worktree that the current inventory lists', async () => {
    useChatStore.setState({
      currentProjectPath: 'default',
      workspaceWorktreeId: 'listed-root',
      workspaceOpenFilePath: null,
      workspaceOpenFileLine: null,
      workspaceOpenTabs: [],
    });
    apiFetchMock.mockImplementation(async (url) => {
      const path = String(url);
      if (path === '/api/workspace/worktrees') {
        return {
          ok: true,
          json: async () => ({
            worktrees: [{ id: 'listed-root', root: '/tmp/listed-project', branch: 'main', head: 'abc1234' }],
          }),
        } as Response;
      }
      if (path.startsWith('/api/workspace/tree')) {
        return { ok: true, json: async () => ({ tree: [] }) } as Response;
      }
      return { ok: false, json: async () => ({ error: 'unexpected url' }) } as Response;
    });

    await act(async () => {
      root.render(React.createElement(HookHost));
    });
    await flushEffects();

    expect(useChatStore.getState().workspaceWorktreeId).toBe('listed-root');
    const urls = apiFetchMock.mock.calls.map(([url]) => String(url));
    expect(urls.some((url) => url.startsWith('/api/workspace/tree') && url.includes('worktreeId=listed-root'))).toBe(
      true,
    );
  });

  it('does not duplicate tree or file reads when F307 content owners are mounted', async () => {
    await act(async () => {
      root.render(React.createElement(NavigationHost));
    });
    await flushEffects();

    const urls = apiFetchMock.mock.calls.map(([url]) => String(url));
    expect(urls.filter((url) => url.startsWith('/api/workspace/worktrees'))).toHaveLength(1);
    expect(urls.some((url) => url.startsWith('/api/workspace/tree'))).toBe(false);
    expect(urls.some((url) => url.startsWith('/api/workspace/file'))).toBe(false);
  });

  it('stays on the eval repo after switching away from a foreign project before opening a file', async () => {
    useChatStore.setState({
      currentProjectPath: '/tmp/foreign-project',
      workspaceWorktreeId: 'foreign-repo',
      workspaceWorktreeAliases: {},
      workspaceWorktreeAliasesProjectPath: null,
      workspaceOpenFilePath: null,
      workspaceOpenFileLine: null,
      workspaceOpenTabs: [],
      workspaceEditToken: null,
      workspaceEditTokenExpiry: null,
    });
    apiFetchMock.mockImplementation(async (url) => {
      const path = String(url);
      if (path === '/api/workspace/worktrees?repoRoot=%2Ftmp%2Fforeign-project') {
        return {
          ok: true,
          json: async () => ({
            worktrees: [
              {
                id: '991199_foreign-repo',
                canonicalId: 'foreign-repo',
                root: '/tmp/foreign-project',
                branch: 'main',
                head: 'def5678',
              },
            ],
          }),
        } as Response;
      }
      if (path === '/api/workspace/worktrees?repoRoot=%2Ftmp%2Fcurrent-project') {
        return {
          ok: true,
          json: async () => ({
            worktrees: [
              {
                id: '230809_cat-cafe',
                canonicalId: 'cat-cafe',
                root: '/tmp/current-project',
                branch: 'main',
                head: 'abc1234',
              },
            ],
          }),
        } as Response;
      }
      if (path.startsWith('/api/workspace/tree')) {
        return { ok: true, json: async () => ({ tree: [] }) } as Response;
      }
      if (path.startsWith('/api/workspace/file')) {
        return {
          ok: true,
          json: async () => ({
            path: 'docs/study.md',
            content: '',
            sha256: 'sha',
            size: 0,
            mime: 'text/markdown',
            truncated: false,
          }),
        } as Response;
      }
      return { ok: false, json: async () => ({ error: 'unexpected url' }) } as Response;
    });

    await act(async () => {
      root.render(React.createElement(HookHost));
    });
    await flushEffects();

    await act(async () => {
      const state = useChatStore.getState();
      state.setCurrentProject('/tmp/current-project');
      state.setWorkspaceOpenFile('docs/study.md', 7, 'cat-cafe');
    });
    await flushEffects();

    const state = useChatStore.getState();
    expect(state.currentProjectPath).toBe('/tmp/current-project');
    expect(state.workspaceWorktreeId).toBe('230809_cat-cafe');
    expect(state.workspaceOpenFilePath).toBe('docs/study.md');
    expect(state.workspaceOpenFileLine).toBe(7);

    const urls = apiFetchMock.mock.calls.map(([url]) => String(url));
    expect(urls).toContain('/api/workspace/worktrees?repoRoot=%2Ftmp%2Fforeign-project');
    expect(urls).toContain('/api/workspace/worktrees?repoRoot=%2Ftmp%2Fcurrent-project');
    expect(urls.some((url) => url.startsWith('/api/workspace/file?') && url.includes('path=docs%2Fstudy.md'))).toBe(
      true,
    );
    expect(urls.some((url) => url.startsWith('/api/workspace/file?') && url.includes('worktreeId=foreign-repo'))).toBe(
      false,
    );
  });
});
