import { createCatId, type TaskItem } from '@cat-cafe/shared';
import { useState } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { FileData, useWorkspace, WorktreeEntry } from '@/hooks/useWorkspace';
import { useChatStore } from '@/stores/chatStore';
import { useTaskStore } from '@/stores/taskStore';
import { apiFetch } from '@/utils/api-client';
import { recallSourceRecords, useRecallBindings } from '../useRecallBindings';
import { useWorkbenchBindings } from '../useWorkbenchBindings';
import { fixtureData } from './chat-fixture';
import { act, cleanup, renderHook, waitFor } from './hook-host';
import { consoleValue, useOwnerProjection } from './owner-console';

vi.mock('@/utils/api-client', () => ({ apiFetch: vi.fn(), API_URL: 'https://api.test' }));
vi.mock('@/hooks/useWorkspaceFileChange', () => ({ useWorkspaceFileChange: vi.fn() }));
const response = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
let writes: { path: string; body: Record<string, unknown> }[],
  failPatch: boolean,
  noRuntime: boolean,
  gitFailure: boolean;
let task: TaskItem;
let file: FileData;
let fileAccess: { local: boolean; canOpen: boolean; canReveal: boolean };
let recallNext: string | null, recallMoreFailed: boolean;
const workspace = {
  worktreeId: 'wt',
  worktrees: [{ id: 'wt', root: '/project', branch: 'topic', head: 'abc' }],
  tree: [{ name: 'src', path: 'src', type: 'directory' }],
  loading: false,
  error: null,
  fetchTree: vi.fn(),
  fetchSubtree: vi.fn(),
} as unknown as ReturnType<typeof useWorkspace>;
beforeEach(() => {
  vi.mocked(apiFetch).mockClear();
  window.clowderChat = {} as unknown as typeof window.clowderChat;
  recallNext = null;
  recallMoreFailed = false;
  writes = [];
  failPatch = false;
  noRuntime = false;
  gitFailure = false;
  fileAccess = { local: true, canOpen: true, canReveal: false };
  file = {
    path: 'note.md',
    absolutePath: '/project/note.md',
    content: '# Owner text',
    sha256: 'a'.repeat(64),
    mime: 'text/markdown',
    truncated: false,
    binary: false,
    size: 12,
  };
  task = {
    id: 'task',
    kind: 'work',
    threadId: 'pdl-test',
    subjectKey: null,
    title: 'Real task',
    status: 'todo',
    ownerCatId: createCatId('codex'),
    createdBy: 'user',
    createdAt: 1,
    updatedAt: 1,
    why: 'Original instruction',
    ownerRevision: 8,
  };
  useTaskStore.getState().setTasks([task], 'pdl-test');
  useChatStore.setState({ workspaceWorktreeId: 'wt', workspaceEditToken: null, workspaceEditTokenExpiry: null });
  vi.mocked(apiFetch).mockImplementation(async (raw, init) => {
    const path = String(raw),
      url = new URL(path, 'https://api.test'),
      method = init?.method ?? 'GET';
    if (method !== 'GET') writes.push({ path, body: JSON.parse(String(init?.body ?? '{}')) });
    if (url.pathname === '/api/memory/recall') {
      if (url.searchParams.has('cursor') && recallMoreFailed) return response({ error: 'owner_page_failed' }, 503);
      return response({
        days: 0,
        from: 0,
        to: 1000,
        readStatus: 'ready',
        records: [],
        replies: [],
        nextCursor: url.searchParams.has('cursor') ? null : recallNext,
      });
    }
    if (url.pathname === '/api/tasks' && method === 'GET') return response({ tasks: [task] });
    if (url.pathname.endsWith('/sessions')) return response({ sessions: [] });
    if (url.pathname.endsWith('/invocations')) return response({ invocations: [] });
    if (url.pathname === '/api/external-runtime-sessions') return response({ sessions: [] });
    if (url.pathname.endsWith('/reviews/native')) return response({ reviews: [], nativeTargets: [{ catId: 'codex' }] });
    if (url.pathname.endsWith('/git-status'))
      return response({ staged: [], unstaged: [{ status: 'M', path: 'note.md' }], untracked: [] });
    if (url.pathname.endsWith('/git-log')) return response({ commits: [] });
    if (url.pathname.endsWith('/git-health')) {
      if (gitFailure) return response({ error: { code: 'workspace_not_git' } }, 500);
      return response({
        staleBranches: [],
        worktrees: [],
        runtimeDrift: noRuntime
          ? null
          : {
              available: true,
              aheadOfMain: 2,
              behindMain: 3,
              behindCommits: [{ short: '1234', subject: 'New change' }],
            },
      });
    }
    if (url.pathname === '/api/workspace/diff')
      return response({
        changedFiles: [{ path: 'note.md', status: 'M' }],
        diff: 'diff --git a/note.md b/note.md\n--- a/note.md\n+++ b/note.md\n@@ -1 +1 @@\n-old\n+new\n',
      });
    if (url.pathname === '/api/workspace/resolve-file-source')
      return response({
        kind: 'connection-required',
        root: 'G:\\Design Notes %20',
        path: 'outside.md',
        connectionProof: 'fixture-proof',
      });
    if (url.pathname === '/api/workspace/file') return response(file);
    if (url.pathname === '/api/workspace/html-preview')
      return response({ id: 'frame', assetPath: '/api/workspace/html-preview/frame/document.html' });
    if (url.pathname === '/api/workspace/html-preview/frame' && method === 'DELETE') return response({});
    if (url.pathname.endsWith('/file-info'))
      return response({ ...fileAccess, path: '/project/note.md', filename: 'note.md' });
    if (url.pathname === '/api/workspace/file/actions/open') return response({ ok: true });
    if (url.pathname === '/api/tasks/task' && method === 'PATCH') {
      if (failPatch) return response({ error: 'stale_revision' }, 409);
      task = { ...task, status: 'doing', ownerRevision: 9 };
      return response(task);
    }
    throw new Error('Unexpected workbench owner ' + path);
  });
});
afterEach(async () => {
  await cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
async function ready() {
  const hook = renderHook(() =>
    useOwnerProjection(
      'workbench',
      useWorkbenchBindings(fixtureData(), workspace, {
        git: true,
        native: true,
        execution: true,
        recall: true,
        tasks: true,
        file: true,
      }),
    ),
  );
  await waitFor(() => expect(hook.result.current.project().git.gitLoading).toBe(false));
  return hook;
}
function entry(id: string): WorktreeEntry {
  return { id, root: '/project', branch: 'main', head: 'abc' };
}
/** A workspace owner whose inventory changes only through discovery, like the real hook. */
function discoveryWorkspace({
  worktreeId = null,
  listed = [],
  fetched = null,
}: {
  worktreeId?: string | null;
  listed?: WorktreeEntry[];
  fetched?: WorktreeEntry[] | null;
} = {}) {
  const current = [...listed];
  const owner = {
    ...workspace,
    worktreeId,
    worktrees: listed,
    resolveWorktreeId: (id: string | null | undefined) =>
      id ? (current.find((candidate) => candidate.id === id)?.id ?? null) : null,
    fetchWorktrees: vi.fn(async () => {
      if (!fetched) return false;
      current.splice(0, current.length, ...fetched);
      useChatStore.getState().setWorkspaceWorktreeId(fetched[0]?.id ?? null);
      return true;
    }),
  };
  return owner as unknown as ReturnType<typeof useWorkspace> & { fetchWorktrees: typeof owner.fetchWorktrees };
}
async function openRelativeAndWait(
  owner: ReturnType<typeof discoveryWorkspace>,
  expected: string,
  args: Record<string, string> = { p: 'note.md' },
) {
  const hook = renderHook(() =>
    useWorkbenchBindings(fixtureData(), owner, {
      git: false,
      native: false,
      execution: false,
      recall: false,
      file: true,
    }),
  );
  await act(async () => {
    expect(await hook.result.current.action('fileOpen', args)).toEqual({ w: expected });
  });
  await waitFor(() => expect(hook.result.current.data.opened?.worktreeId).toBe(expected));
  return hook;
}
it('resolves a relative chat file before the first workbench visit', async () => {
  useChatStore.setState({ workspaceWorktreeId: null });
  const lazy = discoveryWorkspace({ fetched: [entry('project')] });
  const hook = renderHook(() =>
    useWorkbenchBindings(fixtureData(), lazy, {
      git: false,
      native: false,
      execution: false,
      recall: false,
      file: true,
    }),
  );
  await act(async () => {
    expect(await hook.result.current.action('fileOpen', { p: 'note.md' })).toEqual({ w: 'project' });
  });
  expect(lazy.fetchWorktrees).toHaveBeenCalledOnce();
  await waitFor(() => expect(hook.result.current.data.opened?.worktreeId).toBe('project'));
});

it('does not open a stale worktree after the conversation changes during discovery', async () => {
  const lazy = discoveryWorkspace();
  const hook = renderHook(() => useWorkbenchBindings(fixtureData(), lazy));
  await expect(hook.result.current.action('fileOpen', { p: 'note.md' })).rejects.toThrow('请先选择工作区');
  expect(lazy.fetchWorktrees).toHaveBeenCalledOnce();
  expect(hook.result.current.data.opened).toBeNull();
});

it('replaces a stale non-empty worktree id with the conversation inventory', async () => {
  useChatStore.setState({ workspaceWorktreeId: 'stale-thread' });
  const owner = discoveryWorkspace({
    worktreeId: 'stale-thread',
    listed: [entry('current')],
    fetched: [entry('current')],
  });
  await openRelativeAndWait(owner, 'current');
  expect(owner.fetchWorktrees).toHaveBeenCalledOnce();
  expect(useChatStore.getState().workspaceWorktreeId).toBe('current');
  const fileReads = vi
    .mocked(apiFetch)
    .mock.calls.map(([url]) => String(url))
    .filter((url) => url.startsWith('/api/workspace/file?'));
  expect(fileReads.length).toBeGreaterThan(0);
  expect(fileReads.every((url) => url.includes('worktreeId=current'))).toBe(true);
  expect(fileReads.some((url) => url.includes('stale-thread'))).toBe(false);
});

it('fetches the conversation inventory before trusting a non-empty id with no loaded list', async () => {
  useChatStore.setState({ workspaceWorktreeId: 'valid' });
  const owner = discoveryWorkspace({ worktreeId: 'valid', fetched: [entry('valid')] });
  await openRelativeAndWait(owner, 'valid');
  expect(owner.fetchWorktrees).toHaveBeenCalledOnce();
  expect(useChatStore.getState().workspaceWorktreeId).toBe('valid');
});

it('fails closed without a file read when the conversation inventory cannot be fetched', async () => {
  useChatStore.setState({ workspaceWorktreeId: 'stale-thread' });
  const owner = discoveryWorkspace({ worktreeId: 'stale-thread' });
  const hook = renderHook(() =>
    useWorkbenchBindings(fixtureData(), owner, {
      git: false,
      native: false,
      execution: false,
      recall: false,
      file: true,
    }),
  );
  vi.mocked(apiFetch).mockClear();
  await expect(hook.result.current.action('fileOpen', { p: 'note.md' })).rejects.toThrow('请先选择工作区');
  expect(owner.fetchWorktrees).toHaveBeenCalledOnce();
  expect(apiFetch).not.toHaveBeenCalled();
});

it('preserves an explicit owner worktree id without consulting the conversation inventory', async () => {
  useChatStore.setState({ workspaceWorktreeId: 'stale-thread' });
  const owner = discoveryWorkspace({ worktreeId: 'stale-thread', listed: [entry('current')] });
  await openRelativeAndWait(owner, 'owner-detail', { p: 'note.md', w: 'owner-detail' });
  expect(owner.fetchWorktrees).not.toHaveBeenCalled();
  expect(useChatStore.getState().workspaceWorktreeId).toBe('stale-thread');
  expect(
    vi
      .mocked(apiFetch)
      .mock.calls.map(([url]) => String(url))
      .some((url) => url.startsWith('/api/workspace/file?') && url.includes('worktreeId=owner-detail')),
  ).toBe(true);
});

it('pulls an opened file only when projected and holds its full base while a reappearance pull is pending', async () => {
  let needed: boolean | number = false,
    commit!: () => void;
  const data = fixtureData();
  const hook = renderHook(() => {
    const [, refresh] = useState(0);
    commit = () => refresh((n) => n + 1);
    return useWorkbenchBindings(data, workspace, {
      git: false,
      native: false,
      execution: false,
      recall: false,
      file: needed,
    });
  });
  await act(() => hook.result.current.action('fileOpen', { p: 'note.md', w: 'wt' }));
  expect(apiFetch).not.toHaveBeenCalled();
  needed = 1;
  await act(commit);
  await waitFor(() => expect(hook.result.current.data.opened?.file.content).toBe('# Owner text'));
  const held = hook.result.current.data.opened;
  needed = false;
  await act(commit);
  const original = vi.mocked(apiFetch).getMockImplementation()!;
  let release!: (value: Response) => void;
  vi.mocked(apiFetch).mockImplementation((path, init, options) =>
    String(path).startsWith('/api/workspace/file?')
      ? new Promise((resolve) => {
          release = resolve;
        })
      : original(path, init, options),
  );
  needed = 2;
  await act(commit);
  expect(hook.result.current.data.opened).toBe(held);
  await act(async () => release(response({ ...file, content: 'updated after reappear' })));
  expect(hook.result.current.data.opened?.file.content).toBe('updated after reappear');
});
it('projects Git patches and drift from real response fields instead of prototype status fixtures', async () => {
  const hook = await ready();
  expect(vi.mocked(apiFetch).mock.calls.some(([url]) => String(url).includes('/workspace/diff?'))).toBe(false);
  await act(() => hook.result.current.action('gitDiff', { path: 'note.md' }));
  const git = hook.result.current.project().git;
  expect(git.branch).toBe('topic');
  expect(git.drift).toMatchObject({ available: true, ahead: 2, behind: 3 });
  expect(git.groups[1].items[0].diff.hunks).toEqual([
    [
      '@@ -1 +1 @@',
      [
        ['-', 'old'],
        ['+', 'new'],
      ],
    ],
  ]);
  expect(git.behind).toEqual([{ id: '1234', title: 'New change' }]);
  expect(vi.mocked(apiFetch).mock.calls.some(([url]) => String(url).includes('/api/threads/status'))).toBe(false);
});
it('pushes project setup facts after acknowledged init, bootstrap, snooze and clone, preserving a rejected write', async () => {
  const original = vi.mocked(apiFetch).getMockImplementation()!;
  let git = false,
    status = 'missing',
    snoozed: string | null = null,
    reject = false;
  const commands: { path: string; body: unknown }[] = [];
  vi.mocked(apiFetch).mockImplementation(async (raw, init, options) => {
    const url = new URL(String(raw), 'https://api.test');
    if (url.pathname === '/api/governance/status')
      return response({ isEmptyDir: true, isGitRepo: git, gitAvailable: true });
    if (url.pathname === '/api/projects/index-state')
      return response({ status, snoozed_until: snoozed, error_message: null });
    if (['/api/projects/setup', '/api/projects/bootstrap', '/api/projects/bootstrap/snooze'].includes(url.pathname)) {
      commands.push({ path: url.pathname, body: JSON.parse(String(init!.body)) });
      if (reject) return response({ error: 'setup_refused' }, 409);
      if (url.pathname.endsWith('/setup')) git = true;
      else if (url.pathname.endsWith('/snooze')) snoozed = '2099-01-01T00:00:00Z';
      else status = 'building';
      return response({ ok: true });
    }
    return original(raw, init, options);
  });
  const { result } = await ready();
  await act(() => result.current.action('cafeProjectPrepare', { path: '/project', op: 'refresh' }));
  expect(commands).toEqual([]);
  expect(result.current.data.projectPicker.setup['/project']).toMatchObject({
    load: '',
    directory: { isGitRepo: false },
    index: { status: 'missing' },
  });
  await act(() => result.current.action('cafeProjectPrepare', { path: '/project', op: 'init' }));
  expect(result.current.data.projectPicker.setup['/project'].directory!.isGitRepo).toBe(true);
  await act(() => result.current.action('cafeProjectPrepare', { path: '/project', op: 'start' }));
  expect(result.current.data.projectPicker.setup['/project'].index!.status).toBe('building');
  await act(() => result.current.action('cafeProjectPrepare', { path: '/project', op: 'later' }));
  expect(result.current.data.projectPicker.setup['/project'].index!.snoozed_until).toBe(snoozed);
  await act(() =>
    result.current.action('cafeProjectClone', { path: '/project', gitCloneUrl: 'git@git.test:owner/repo.git' }),
  );
  expect(commands.at(-1)).toEqual({
    path: '/api/projects/setup',
    body: { projectPath: '/project', mode: 'clone', gitCloneUrl: 'git@git.test:owner/repo.git' },
  });
  const held = result.current.data.projectPicker.setup['/project'];
  reject = true;
  await act(async () => {
    await expect(result.current.action('cafeProjectPrepare', { path: '/project', op: 'init' })).rejects.toThrow(
      'setup_refused',
    );
  });
  expect(result.current.data.projectPicker.setup['/project']).toBe(held);
  expect(commands.slice(0, 3)).toEqual([
    { path: '/api/projects/setup', body: { projectPath: '/project', mode: 'init' } },
    { path: '/api/projects/bootstrap', body: { projectPath: '/project' } },
    { path: '/api/projects/bootstrap/snooze', body: { projectPath: '/project' } },
  ]);
});
it('holds raw directory and completion reads and ignores an older completion after browsing to its selection', async () => {
  const original = vi.mocked(apiFetch).getMockImplementation()!;
  let finish!: (value: Response) => void;
  vi.mocked(apiFetch).mockImplementation(async (raw, init, options) => {
    const url = new URL(String(raw), 'https://api.test');
    if (url.pathname === '/api/projects/complete')
      return new Promise<Response>((resolve) => {
        finish = resolve;
      });
    if (url.pathname === '/api/projects/browse')
      return response({
        current: url.searchParams.get('path')!,
        parent: '/project',
        entries: [{ name: 'src', path: '/project/src', isDirectory: true }],
      });
    if (url.pathname === '/api/projects/drives') return response({ drives: [{ label: 'Data', path: '/data' }] });
    if (url.pathname === '/api/projects/mkdir') return response({ createdPath: '/project/new' });
    return original(raw, init, options);
  });
  const { result } = await ready();
  const pending = result.current.action('cafePathComplete', { prefix: '/pro', cwd: '/project' });
  await act(() => result.current.action('projectBrowse', { path: '/project' }));
  await act(async () => {
    finish(response({ entries: [{ name: 'old', path: '/old', isDirectory: true }] }));
    await pending;
  });
  expect(result.current.data.projectPicker.completions.entries).toEqual([]);
  expect(result.current.data.projectPicker.browse!.current).toBe('/project');
  expect(result.current.data.projectPicker.directories['/project'].entries[0].path).toBe('/project/src');
  await act(async () => {
    expect(await result.current.action('projectMkdir', { path: '/project', name: 'new' })).toEqual({
      createdPath: '/project/new',
    });
  });
  expect(apiFetch).toHaveBeenCalledWith(
    '/api/projects/mkdir',
    expect.objectContaining({ method: 'POST', body: JSON.stringify({ parentPath: '/project', name: 'new' }) }),
    undefined,
  );
});
it('keeps the newer project index snapshot when an earlier refresh finishes late', async () => {
  const original = vi.mocked(apiFetch).getMockImplementation()!;
  const replies: ((value: Response) => void)[] = [];
  vi.mocked(apiFetch).mockImplementation(async (raw, init, options) => {
    const url = new URL(String(raw), 'https://api.test');
    if (url.pathname === '/api/governance/status')
      return response({ isEmptyDir: false, isGitRepo: true, gitAvailable: true });
    if (url.pathname === '/api/projects/index-state')
      return new Promise<Response>((resolve) => {
        replies.push(resolve);
      });
    return original(raw, init, options);
  });
  const { result } = await ready();
  const first = result.current.action('cafeProjectPrepare', { path: '/project', op: 'refresh' });
  const second = result.current.action('cafeProjectPrepare', { path: '/project', op: 'refresh' });
  await act(async () => {
    replies[1](response({ status: 'ready', snoozed_until: null, error_message: null }));
    await second;
  });
  const held = result.current.data.projectPicker.setup['/project'];
  await act(async () => {
    replies[0](response({ status: 'missing', snoozed_until: null, error_message: null }));
    await first;
  });
  expect(result.current.data.projectPicker.setup['/project']).toBe(held);
  expect(held.index!.status).toBe('ready');
});
it('keeps the Git VM usable when the owner has no runtime path and returns runtimeDrift null', async () => {
  noRuntime = true;
  const hook = await ready();
  expect(hook.result.current.project().git).toMatchObject({ load: '', drift: null, behind: [] });
});
it('keeps status readable when health fails and reports the error only on health', async () => {
  gitFailure = true;
  const hook = renderHook(() =>
    useOwnerProjection(
      'workbench',
      useWorkbenchBindings(fixtureData(), workspace, {
        git: true,
        native: true,
        execution: true,
        recall: true,
        tasks: true,
        file: true,
      }),
    ),
  );
  await waitFor(() => expect(hook.result.current.data.git.errors?.health).toBe('error'));
  expect(hook.result.current.project().git.load).toBe('');
  expect(hook.result.current.project().git.groups[1].items[0].path).toBe('note.md');
  hook.result.current.state.gitView = 'health';
  expect(hook.result.current.project().git.load).toBe('');
  expect(hook.result.current.project().git.gitError).toBe('error');
  expect(hook.result.current.project().git.behind).toEqual([]);
});
it('publishes status before a pending health read, and ignores its late result after changing worktrees', async () => {
  const original = vi.mocked(apiFetch).getMockImplementation()!;
  let release!: (response: Response) => void;
  vi.mocked(apiFetch).mockImplementation((path, init, options) => {
    const url = new URL(String(path), 'https://api.test');
    if (url.pathname.endsWith('/git-health') && url.searchParams.get('worktreeId') === 'wt')
      return new Promise((resolve) => {
        release = resolve;
      });
    return original(path, init, options);
  });
  let currentWorkspace = workspace;
  const hook = renderHook(() =>
    useOwnerProjection(
      'workbench',
      useWorkbenchBindings(fixtureData(), currentWorkspace, {
        git: true,
        native: false,
        execution: false,
        recall: false,
      }),
    ),
  );
  await waitFor(() => expect(hook.result.current.project().git.groups[1].items[0].path).toBe('note.md'));
  expect(hook.result.current.project().git.load).toBe('');
  hook.result.current.state.gitView = 'health';
  expect(hook.result.current.project().git.gitLoading).toBe(true);
  currentWorkspace = { ...workspace, worktreeId: 'next-wt', worktrees: [{ ...workspace.worktrees[0], id: 'next-wt' }] };
  await act(hook.rerender);
  await waitFor(() => expect(hook.result.current.project().git.gitLoading).toBe(false));
  await act(() => release(response({ error: 'old health failure' }, 500)));
  expect(hook.result.current.project().git.gitError).toBe('');
});
it('isolates a failed single-file patch and retries just that path, including refresh', async () => {
  const original = vi.mocked(apiFetch).getMockImplementation()!;
  const firstCall = vi.mocked(apiFetch).mock.calls.length;
  let failed = true;
  vi.mocked(apiFetch).mockImplementation((path, init, options) => {
    if (String(path).includes('/workspace/diff?') && failed) return Promise.resolve(response({ error: 'failed' }, 500));
    return original(path, init, options);
  });
  const hook = await ready();
  await act(() => hook.result.current.action('gitDiff', { path: 'note.md' }));
  await waitFor(() => expect(hook.result.current.project().git.groups[1].items[0].diff.load).toBe('error'));
  expect(hook.result.current.project().git.load).toBe('');
  failed = false;
  await act(() => hook.result.current.action('gitDiff', { path: 'note.md', op: 'retry' }));
  await waitFor(() => expect(hook.result.current.project().git.groups[1].items[0].diff.hunks).toHaveLength(1));
  await act(() => hook.result.current.action('refresh', { k: 'git' }));
  await waitFor(() => expect(hook.result.current.project().git.groups[1].items[0].diff.load).toBe(''));
  const calls = vi
    .mocked(apiFetch)
    .mock.calls.slice(firstCall)
    .map(([raw]) => new URL(String(raw), 'https://api.test'))
    .filter((url) => url.pathname.endsWith('/diff'));
  expect(calls).toHaveLength(3);
  expect(calls.every((url) => url.searchParams.get('path') === 'note.md')).toBe(true);
});
it('keeps task status unchanged on stale revisions, then applies the actual guarded receipt', async () => {
  const hook = await ready();
  failPatch = true;
  await act(async () => {
    await expect(hook.result.current.action('taskStatus', { id: 'task' })).rejects.toThrow('stale_revision');
  });
  expect(useTaskStore.getState().tasks[0].status).toBe('todo');
  expect(writes[0].body).toEqual({ status: 'doing', expectedOwnerRevision: 8 });
  failPatch = false;
  await act(() => hook.result.current.action('taskStatus', { id: 'task' }));
  expect(useTaskStore.getState().tasks[0].ownerRevision).toBe(9);
});
it('opens and downloads the same admitted file and only exposes actions granted by file-info', async () => {
  const hook = await ready();
  await act(() => hook.result.current.action('fileOpen', { p: 'note.md', w: 'wt' }));
  await waitFor(() => expect(hook.result.current.project().filePage?.actions.load).toBe(''));
  const page = hook.result.current.project().filePage;
  expect(page).toMatchObject({
    mode: 'render',
    markdown: true,
    binary: false,
    hasBody: true,
    media: null,
    fileInfo: null,
  });
  expect(page?.binary && !page.media).toBe(false);
  expect(page?.actions.source).toBe('https://api.test/api/workspace/file/download?worktreeId=wt&path=note.md');
  expect(page?.actions.canOpen).toBe(true);
  expect(page?.actions.canReveal).toBe(false);
  await act(() => hook.result.current.action('fileAction', { op: 'open', worktreeId: 'wt', path: 'note.md' }));
  expect(writes.at(-1)).toEqual({ path: '/api/workspace/file/actions/open?worktreeId=wt&path=note.md', body: {} });
  hook.result.current.state.fileMode = 'src';
  expect(hook.result.current.project().filePage).toMatchObject({ mode: 'src', markdown: true, hasBody: true });
});
it.each([
  'cancel',
  'fail',
  'switch',
] as const)('settles the PDL Windows chooser without duplicating or retargeting it (%s)', async (result) => {
  const hook = await ready();
  await act(() => hook.result.current.action('fileOpen', { p: 'note.md', w: 'wt' }));
  await waitFor(() => expect(hook.result.current.project().filePage?.actions.load).toBe(''));
  const fetch = vi.mocked(apiFetch);
  fetch.mockClear();
  let finish!: (response: Response) => void;
  fetch.mockImplementationOnce(
    () =>
      new Promise<Response>((resolve) => {
        finish = resolve;
      }),
  );
  const chooser = () =>
    hook.result.current.action('fileAction', { op: 'open-with', worktreeId: 'wt', path: 'note.md' });
  let pending!: Promise<unknown>;
  await act(async () => {
    pending = chooser();
  });
  expect(hook.result.current.project().filePage?.actions.busy).toBe(true);
  await expect(chooser()).resolves.toBe(false);
  expect(fetch.mock.calls.filter(([, init]) => init?.method === 'POST')).toEqual([
    [
      '/api/workspace/file/actions/open-with?worktreeId=wt&path=note.md',
      expect.any(Object),
      { mutationTimeoutMs: null },
    ],
  ]);

  if (result === 'switch') {
    file = { ...file, path: 'other.md', absolutePath: '/project/other.md' };
    await act(() => hook.result.current.action('fileOpen', { p: 'other.md', w: 'wt' }));
    await waitFor(() => expect(hook.result.current.project().filePage?.filePath).toBe('other.md'));
  }
  await act(async () => {
    finish(result === 'cancel' ? response({ ok: true }) : response({ error: 'file_action_failed' }, 422));
    await pending;
  });
  const page = hook.result.current.project().filePage;
  expect(page?.filePath).toBe(result === 'switch' ? 'other.md' : 'note.md');
  expect(page?.actions.busy).toBe(false);
  expect(page?.actions.error).toEqual(result === 'fail' ? { t: 'workbench.file.actionFailed' } : undefined);
});

it('renders the exact HTML document grant in the workbench and revokes it on file change', async () => {
  file = { ...file, path: 'design/My File.html', mime: 'text/html', content: '<h1>Real document</h1>' };
  const hook = await ready();
  await act(() => hook.result.current.action('fileOpen', { p: file.path, w: 'wt' }));
  await waitFor(() =>
    expect(hook.result.current.project().filePage).toMatchObject({
      documentFrame: '/api/workspace/html-preview/frame/document.html',
      htmlPreview: true,
      mode: 'render',
    }),
  );
  expect(writes.filter((entry) => entry.path === '/api/workspace/html-preview')).toEqual([
    { path: '/api/workspace/html-preview', body: { worktreeId: 'wt', path: file.path, document: true } },
  ]);
  file = { ...file, path: 'note.md', mime: 'text/markdown', content: '# next file' };
  await act(() => hook.result.current.action('fileOpen', { p: file.path, w: 'wt' }));
  await waitFor(() => expect(hook.result.current.project().filePage?.documentFrame).toBeNull());
  expect(apiFetch).toHaveBeenCalledWith('/api/workspace/html-preview/frame', { method: 'DELETE' });
});

it('keeps the requested workspace alias or durable ID in the returned file model', async () => {
  const hook = await ready();
  const durableId = 'f063_root_v1_' + 'a'.repeat(64);
  for (const worktreeId of ['wt', durableId]) {
    await act(() => hook.result.current.action('fileOpen', { p: file.path, w: worktreeId }));
    await waitFor(() => expect(hook.result.current.data.opened).toMatchObject({ worktreeId, file }));
    expect(hook.result.current.project().filePage).toMatchObject({ worktreeId, filePath: file.path });
    expect(vi.mocked(apiFetch).mock.calls.map(([path]) => path)).toContain(
      '/api/workspace/file?' + new URLSearchParams({ worktreeId, path: file.path }),
    );
  }
});

it.each(['raw', 'download'])('opens a workspace %s link using the original worktree and filename', async (kind) => {
  const hook = await ready();
  const worktreeId = 'document-owner';
  file = { ...file, path: 'docs/A B+%20&C.md' };
  const params = new URLSearchParams({ worktreeId, path: file.path });
  const url = '/api/workspace/file/' + kind + '?' + params;
  await act(async () => {
    expect(await hook.result.current.action('fileOpenPath', { p: url })).toEqual({ w: worktreeId, p: file.path });
  });
  await waitFor(() => expect(hook.result.current.data.opened).toMatchObject({ worktreeId, file }));
  await act(async () => {
    expect(await hook.result.current.action('fileOpenPath', { p: url + '&path=other' })).toEqual({ code: 'not_found' });
  });
  expect(hook.result.current.project().filePage).toMatchObject({ worktreeId, filePath: file.path });
  expect(writes).toEqual([]);
});

it('reports the exact directory from an unconnected link and keeps the authorized preview open', async () => {
  const hook = await ready();
  await act(() => hook.result.current.action('fileOpen', { p: 'note.md', w: 'wt' }));
  await waitFor(() => expect(hook.result.current.project().filePage?.filePath).toBe('note.md'));
  const before = hook.result.current.data.opened;

  const path = '/G:/Design Notes %20/outside.md';
  await act(async () => {
    expect(await hook.result.current.action('fileOpenPath', { p: path })).toEqual({
      code: 'connection_required',
      root: 'G:\\Design Notes %20',
    });
  });
  expect(writes).toEqual([{ path: '/api/workspace/resolve-file-source', body: { path } }]);
  expect(hook.result.current.data.opened).toBe(before);
});
it('passes directory inventory failure to the file prompt and keeps other errors distinct', async () => {
  const hook = await ready();
  const fetch = vi.mocked(apiFetch);
  fetch.mockClear();
  const resolve = () => hook.result.current.action('fileOpenPath', { p: '/G:/outside/notes.html' });
  const fail = (status: number, code: string) => fetch.mockResolvedValueOnce(response({ error: { code } }, status));
  fail(409, 'directory_inventory_unavailable');
  await act(async () => {
    await expect(resolve()).resolves.toEqual({ code: 'directory_inventory_unavailable' });
    for (const [status, code] of [
      [403, 'access_denied'],
      [404, 'not_found'],
      [409, 'identity_changed'],
    ] as const) {
      fail(status, code);
      await expect(resolve()).rejects.toMatchObject({ status, code });
    }
  });
  expect(fetch.mock.calls.filter(([, init]) => init?.method === 'POST').map(([path]) => path)).toEqual(
    Array(4).fill('/api/workspace/resolve-file-source'),
  );
});
it('keeps reveal in menuActions and hides denied file operations using the same file-info receipt', async () => {
  fileAccess = { local: true, canOpen: false, canReveal: true };
  const hook = await ready();
  await act(() => hook.result.current.action('fileOpen', { p: 'note.md', w: 'wt' }));
  await waitFor(() => expect(hook.result.current.project().filePage?.actions.load).toBe(''));
  const actions = hook.result.current.project().filePage!.actions;
  expect(actions.canOpen).toBe(false);
  expect(actions.canReveal).toBe(true);
});
it.each([
  ['image', 'image/png', 'assets/owner #.png'],
  ['video', 'video/mp4', 'assets/owner.mp4'],
  ['audio', 'audio/wav', 'assets/owner.wav'],
])('uses the authorized raw owner URL for a binary %s without exposing text modes', async (kind, mime, path) => {
  file = { ...file, path, absolutePath: `/project/${path}`, content: '', mime, binary: true };
  const hook = await ready();
  await act(() => hook.result.current.action('fileOpen', { p: path, w: 'wt' }));
  await waitFor(() => expect(hook.result.current.project().filePage?.actions.load).toBe(''));
  const page = hook.result.current.project().filePage;
  expect(page).toMatchObject({ binary: true, hasBody: false, markdown: false, fileInfo: null });
  expect(page?.binary && !page.media).toBe(false);
  expect(page?.media).toEqual({
    id: `file:/project/${path}`,
    kind,
    src: `https://api.test/api/workspace/file/raw?${new URLSearchParams({ worktreeId: 'wt', path })}`,
    label: path.split('/').pop(),
    marks: [],
  });
  expect(new URL(page!.actions.source).searchParams.get('path')).toBe(path);
});
it.each([
  'pages',
  'slides',
  'sheets',
  undefined,
] as const)('projects actual Office %s units with pageCount and source facts', async (pageUnit) => {
  const modifiedAt = '2026-11-03T10:00:00.000Z';
  file = {
    ...file,
    path: 'owner.pptx',
    absolutePath: '/project/owner.pptx',
    content: '',
    mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    binary: true,
    size: 2048,
    modifiedAt,
    pageCount: 3,
    pageUnit,
  };
  const hook = await ready();
  await act(() => hook.result.current.action('fileOpen', { p: file.path, w: 'wt' }));
  expect(hook.result.current.project().filePage).toMatchObject({
    binary: true,
    hasBody: false,
    markdown: false,
    media: null,
    fileInfo: { mime: file.mime, size: 2048, modifiedAt, pageCount: 3, pageUnit },
  });
  const page = hook.result.current.project().filePage;
  expect(page?.binary && !page.media).toBe(true);
});
it('omits missing binary metadata and keeps ordinary source files as text', async () => {
  file = { ...file, path: 'owner.bin', content: '', mime: 'application/octet-stream', binary: true, size: undefined };
  const hook = await ready();
  await act(() => hook.result.current.action('fileOpen', { p: file.path, w: 'wt' }));
  expect(hook.result.current.project().filePage).toMatchObject({
    binary: true,
    fileInfo: {
      mime: 'application/octet-stream',
      size: undefined,
      modifiedAt: undefined,
      pageCount: undefined,
      pageUnit: undefined,
    },
    media: null,
    hasBody: false,
  });
  const binaryPage = hook.result.current.project().filePage;
  expect(binaryPage?.binary && !binaryPage.media).toBe(true);
  file = { ...file, path: 'owner.ts', mime: 'text/plain', binary: false, content: 'const owner = true;' };
  await act(() => hook.result.current.action('fileOpen', { p: file.path, w: 'wt' }));
  expect(hook.result.current.project().filePage).toMatchObject({
    binary: false,
    hasBody: true,
    mode: 'src',
    markdown: false,
    body: file.content,
    media: null,
    fileInfo: null,
  });
});
it('starts a native review with the chosen session owner and actual target/delivery instead of a demo event', async () => {
  const hook = await ready();
  await waitFor(() => expect(hook.result.current.project().git.nativeTargets).toHaveLength(1));
  hook.result.current.state.review.target = 'base';
  hook.result.current.state.review.base = 'origin/review-base';
  hook.result.current.state.review.mode = 'thread';
  await act(() => hook.result.current.action('wcReviewStart', {}));
  expect(writes.at(-1)).toEqual({
    path: '/api/threads/pdl-test/reviews/native',
    body: { target: { kind: 'base_branch', branch: 'origin/review-base' }, delivery: 'detached', catId: 'codex' },
  });
  expect(hook.result.current.project().git.reviews).toEqual([]);
});
it('opens verified recall sources and resolves the reply by the exact cat turn instead of its parent', () => {
  const messages = [
    { ...fixtureData().messages[1], extra: { stream: { invocationId: 'parent', turnInvocationId: 'child' } } },
  ];
  const [profile, thread] = consoleValue('recallItems(events, threadId)', {
    events: recallSourceRecords(
      [
        {
          id: 'recall',
          catId: 'codex',
          invocationId: 'child',
          query: '真实来源',
          timestamp: 1,
          results: [
            {
              title: 'Owner profile',
              href: '/memory?family=profile&memoryId=primer%3Arelationship&revision=rev-owner&from=pdl-test',
            },
            { title: 'Owner message', href: '/thread/foreign-thread?message=foreign-mid' },
          ],
        },
      ],
      messages,
    ),
    threadId: 'pdl-test',
  });
  expect(profile).toMatchObject({
    act: 'memOpen',
    args: { family: 'profile', id: 'primer:relationship', revision: 'rev-owner' },
    ctx: { reply: { mid: 'reply-1', thread: 'pdl-test' } },
  });
  expect(thread).toMatchObject({ act: 'msgJump', args: { thread: 'foreign-thread', mid: 'foreign-mid' } });
});
it('groups recall by the real cat and child invocation, newest reply first, without using event time as reply identity', () => {
  const data = fixtureData();
  const messages = [
    {
      ...data.messages[1],
      id: 'old',
      timestamp: 10,
      extra: { stream: { turnInvocationId: 'child-old', invocationId: 'parent' } },
    },
    {
      ...data.messages[1],
      id: 'new',
      timestamp: 20,
      extra: { stream: { turnInvocationId: 'child-new', invocationId: 'parent' } },
    },
  ];
  const event = { id: 'old-event', query: 'old query', catId: 'codex', invocationId: 'child-old', timestamp: 100 };
  const groups = consoleValue('recallGroups(events, data)', {
    events: recallSourceRecords(
      [
        event,
        { ...event, id: 'new-event', invocationId: 'child-new', timestamp: 50 },
        { ...event, id: 'second-old' },
        { ...event, id: 'other-cat', catId: 'other' },
      ],
      messages,
    ),
    data: data,
  });
  expect(groups.map((group: { key: string; count: number }) => [group.key, group.count])).toEqual([
    ['unlocated', 0],
    ['new', 1],
    ['old', 2],
  ]);
  expect(groups[0].who.name).toContain('other');
  expect(groups[1].who.name).toContain('Codex');
  expect(groups[2].items.map((item: { ctx: { reply: { mid: string } | null } }) => item.ctx.reply?.mid)).toEqual([
    'old',
    'old',
  ]);
  expect(groups[0].items[0].ctx.reply).toBeNull();
  expect(groups[0].items[0].canLocate).toBe(false);
});
it('continues the event cursor and retries that exact page after a failed read', async () => {
  recallNext = 'owner-event-cursor';
  const hook = await ready();
  await waitFor(() => expect(hook.result.current.project().cafeWsRecall.events.next).toBe(recallNext));
  recallMoreFailed = true;
  await act(() => hook.result.current.action('recallEventsMore', { cursor: recallNext! }));
  expect(hook.result.current.project().cafeWsRecall).toMatchObject({ load: 'error', events: { next: recallNext } });
  recallMoreFailed = false;
  await act(() => hook.result.current.action('refresh', { k: 'recall' }));
  expect(hook.result.current.project().cafeWsRecall).toMatchObject({ load: '', events: { next: null } });
  expect(
    vi.mocked(apiFetch).mock.calls.filter(([path]) => String(path).includes('cursor=owner-event-cursor')),
  ).toHaveLength(2);
});
it('does not create recall source links from missing, revoked, corrected or unsupported destinations', () => {
  const results = [
    { title: 'Owner only', href: null },
    {
      title: 'Corrected',
      href: '/thread/private',
      sourceUnavailableReason: 'source_corrected' as const,
      snippet: 'Old private text',
    },
    { title: 'Unavailable', titleStatus: 'unavailable' as const, href: '/thread/private' },
    { title: 'Unread document route', href: '/memory/search?q=doc-owner' },
    { title: 'External', href: '//other.test/thread/private' },
  ];
  const rows = consoleValue('recallItems(events, threadId)', {
    events: recallSourceRecords([{ id: 'recall', query: 'Owner search', timestamp: 1, results }], []),
    threadId: 'pdl-test',
  });
  expect(
    rows.every(
      (row: { act: string; args: unknown; ctx: { source: unknown } }) =>
        row.act === '' && row.args === null && row.ctx.source === null,
    ),
  ).toBe(true);
  expect(rows[1].sub).not.toContain('Old private text');
});

it('uses the existing edit lease and keeps the draft through conflict reload and explicit overwrite', async () => {
  const original = vi.mocked(apiFetch).getMockImplementation()!;
  let conflict = true;
  vi.mocked(apiFetch).mockImplementation(async (raw, init) => {
    if (raw === '/api/workspace/edit-session') {
      writes.push({ path: String(raw), body: JSON.parse(String(init?.body)) });
      return response({ token: 'actual-edit-lease', expiresIn: 120 });
    }
    if (raw === '/api/workspace/file' && init?.method === 'PUT') {
      const body = JSON.parse(String(init.body));
      writes.push({ path: String(raw), body });
      if (conflict) return response({ error: 'file_conflict' }, 409);
      file = { ...file, content: body.content, sha256: 'c'.repeat(64) };
      return response({ path: file.path, sha256: file.sha256 });
    }
    return original(raw, init);
  });
  const hook = await ready();
  await act(() => hook.result.current.action('fileOpen', { p: 'note.md', w: 'wt' }));
  await act(() => hook.result.current.action('fileEdit', { worktreeId: 'wt', path: 'note.md' }));
  expect(writes[0]).toEqual({ path: '/api/workspace/edit-session', body: { worktreeId: 'wt' } });
  expect(hook.result.current.project().filePage).toMatchObject({
    editing: true,
    mode: 'src',
    hasBody: true,
    name: 'note.md',
  });
  await act(() => hook.result.current.action('fileDraft', { id: '/project/note.md', content: 'My draft' }));
  await act(() => hook.result.current.action('fileSave', { id: '/project/note.md', baseSha256: 'a'.repeat(64) }));
  expect(writes.at(-1)?.body).toEqual({
    worktreeId: 'wt',
    path: 'note.md',
    content: 'My draft',
    baseSha256: 'a'.repeat(64),
    editSessionToken: 'actual-edit-lease',
  });
  expect(hook.result.current.project().filePage?.edit).toMatchObject({
    content: 'My draft',
    conflict: expect.stringContaining('冲突'),
  });
  expect(hook.result.current.project().fileDraftDirty).toBe(true);
  file = { ...file, content: 'Server changed', sha256: 'b'.repeat(64) };
  await act(() => hook.result.current.action('fileConflict', { id: '/project/note.md', op: 'reload' }));
  expect(hook.result.current.project().filePage?.edit).toMatchObject({
    content: 'Server changed',
    baseSha256: 'b'.repeat(64),
    conflict: '',
  });
  expect(hook.result.current.project().fileDraftDirty).toBe(false);
  await act(() => hook.result.current.action('fileDraft', { id: '/project/note.md', content: 'Explicit overwrite' }));
  conflict = false;
  await act(() => hook.result.current.action('fileConflict', { id: '/project/note.md', op: 'overwrite' }));
  expect(writes.at(-1)?.body).toMatchObject({ content: 'Explicit overwrite', baseSha256: 'b'.repeat(64) });
  expect(hook.result.current.project().filePage).toMatchObject({
    editing: false,
    body: 'Explicit overwrite',
    edit: null,
  });
  expect(hook.result.current.project().fileDraftDirty).toBe(false);
  await act(() => hook.result.current.action('fileEdit', { worktreeId: 'wt', path: 'note.md' }));
  await act(() => hook.result.current.action('fileDraft', { id: '/project/note.md', content: 'Cancelled draft' }));
  await act(() => hook.result.current.action('fileCancel', { id: '/project/note.md' }));
  expect(hook.result.current.project().filePage).toMatchObject({ editing: false, body: 'Explicit overwrite' });
  expect(hook.result.current.project().fileDraftDirty).toBe(false);
});

it('loads the selected reply through event cursors without discarding other reply groups or inventing coordinates', async () => {
  vi.mocked(apiFetch).mockClear();
  const data = fixtureData();
  const reply = {
    ...data.messages[1],
    id: 'focus-reply',
    catId: 'codex',
    timestamp: 10,
    extra: { stream: { turnInvocationId: 'child-focus' } },
  };
  data.messages = [reply];
  const state = { recallFor: 'focus-reply', recallExpected: 2 };
  vi.mocked(apiFetch).mockImplementation(async (path) => {
    const url = new URL(String(path), 'https://api.test');
    expect(url.searchParams.get('threadId')).toBe(data.threadId);
    expect(url.searchParams.get('days')).toBe('0');
    const older = url.searchParams.has('cursor');
    return response({
      days: 0,
      from: 0,
      to: 100,
      readStatus: 'ready',
      records: (older
        ? [
            { id: 'focus-2', invocationId: 'child-focus', query: 'Earlier focus event', catId: 'codex', timestamp: 3 },
            { id: 'orphan', query: 'Without reply', catId: 'codex', timestamp: 2 },
          ]
        : [
            { id: 'focus-1', invocationId: 'child-focus', query: 'Latest focus event', catId: 'codex', timestamp: 8 },
            { id: 'other', messageId: 'other-reply', query: 'Other reply event', catId: 'codex', timestamp: 7 },
          ]
      ).map((event) => ({ threadId: data.threadId, threadTitle: 'Thread', event })),
      replies: [{ threadId: data.threadId, messageId: 'other-reply', catId: 'codex', timestamp: 6 }],
      nextCursor: older ? null : 'actual-event-cursor',
    });
  });
  const hook = renderHook(() =>
    useOwnerProjection('recall', useRecallBindings(data, state, true), { data, ws: state }),
  );
  await waitFor(() => expect(hook.result.current.project().cafeWsRecall.events.next).toBeNull());
  await waitFor(() =>
    expect(
      hook.result.current.project().cafeWsRecall.groups.find((g: { key: string }) => g.key === 'focus-reply')?.count,
    ).toBe(2),
  );
  const model = hook.result.current.project().cafeWsRecall;
  expect(model).toMatchObject({ filtered: true, filterFor: 'focus-reply' });
  expect(model.groups.find((g: { key: string }) => g.key === 'other-reply')?.count).toBe(1);
  expect(model.groups.find((g: { key: string }) => g.key === 'unlocated')?.items[0]).toMatchObject({
    canLocate: false,
    mid: undefined,
  });
  state.recallFor = '';
  await act(() => hook.result.current.action('recallBrowse', {}));
  expect(hook.result.current.project().cafeWsRecall.filtered).toBe(false);
  expect(apiFetch).toHaveBeenCalledTimes(2);
});

it("reads a matter the member read on purpose from that invocation's cues", async () => {
  vi.mocked(apiFetch).mockClear();
  const data = fixtureData();
  const state = { recallFor: '', recallExpected: 0 };
  vi.mocked(apiFetch).mockImplementation(async (path) => {
    const url = new URL(String(path), 'https://api.test');
    if (url.pathname.endsWith('/memory-cues')) {
      expect(JSON.parse(url.searchParams.get('invocationIds')!)).toEqual(['inv-matter']);
      return response({
        invocations: [
          {
            invocationId: 'inv-matter',
            status: 200,
            cues: [
              {
                cueId: 'cue-1',
                matterRead: { status: 'current', matterId: 'm1', title: '发布约定', messageCount: 1, summaryCount: 2 },
              },
            ],
          },
        ],
      });
    }
    return response({
      days: 0,
      from: 0,
      to: 100,
      readStatus: 'ready',
      records: [
        {
          threadId: data.threadId,
          threadTitle: 'Thread',
          event: {
            id: 'matter-cue',
            invocationId: 'inv-matter',
            cueId: 'cue-1',
            resolverFamily: 'matter',
            source: 'pull',
            cueStatus: 'drilled',
            query: '',
            catId: 'codex',
            timestamp: 5,
            results: [{ title: '', anchor: 'm1', sourceType: 'matter' }],
          },
        },
      ],
      replies: [],
      nextCursor: null,
    });
  });
  const hook = renderHook(() =>
    useOwnerProjection('recall', useRecallBindings(data, state, true), { data, ws: state }),
  );
  await waitFor(() =>
    expect(hook.result.current.project().cafeWsRecall.groups[0]?.items[0].matter).toEqual({
      kind: 'both',
      title: '发布约定',
      summaries: 2,
      excerpts: 1,
      id: 'm1',
    }),
  );
});

it.each([
  'error',
  'timeout',
  'cancelled',
  'parser_miss',
  'result_unmerged',
  'no_results',
])('keeps recall %s and the empty reason in the owner projection', (status) => {
  const event = {
    id: 'outcome',
    query: 'query',
    timestamp: 1,
    source: 'pull',
    resultStatus: status,
    resultCount: status === 'no_results' ? 0 : undefined,
    results: [],
  };
  const groups = consoleValue('recallGroups(events, data)', { events: [event], data: fixtureData() });
  expect(groups[0].items[0]).toMatchObject({ emptyReason: status, empty: true, results: [] });
  expect(groups[0].items[0].resultStatus).toBe(status === 'result_unmerged' ? 'unrecorded' : status);
});
it('projects the recorded recall count and consumed count together', () => {
  const groups = consoleValue('recallGroups(events, data)', {
    events: [
      {
        id: 'outcome',
        query: 'query',
        timestamp: 1,
        resultStatus: 'counted',
        resultCount: 9,
        consumedCount: 2,
        results: [{ title: 'One preview' }],
      },
    ],
    data: fixtureData(),
  });
  expect(groups[0].items[0]).toMatchObject({ resultStatus: 'hits', resultCount: 9, readCount: 2, empty: false });
});

it('keeps bare-repository commits while status and health require a worktree, and classifies damaged repositories', async () => {
  const original = vi.mocked(apiFetch).getMockImplementation()!;
  let damaged = false;
  vi.mocked(apiFetch).mockImplementation(async (path, init, options) => {
    const endpoint = new URL(String(path), 'https://api.test').pathname;
    if (damaged && /git-|\/diff$/.test(endpoint))
      return response({ code: 'git_unavailable', error: 'unavailable' }, 503);
    if (['/api/workspace/git-status', '/api/workspace/git-health', '/api/workspace/diff'].includes(endpoint))
      return response({ code: 'git_worktree_required', error: 'bare' }, 409);
    if (endpoint === '/api/workspace/git-log')
      return response({ commits: [{ hash: 'commit', short: 'commit', subject: 'Bare history', author: 'owner' }] });
    if (endpoint === '/api/workspace/git-show') return response({ files: [] });
    return original(path, init, options);
  });
  const hook = await ready();
  expect(hook.result.current.project().git.gitError).toBe('git_worktree_required');
  expect(hook.result.current.project().git.commits[0].subject).toBe('Bare history');
  damaged = true;
  await act(() => hook.result.current.action('refresh', { k: 'git' }));
  await waitFor(() => expect(hook.result.current.project().git.gitError).toBe('git_unavailable'));
});

it('uses a connected file location matching the active conversation and resolves the showcase output through F063', async () => {
  const original = vi.mocked(apiFetch).getMockImplementation()!;
  const locations = [{ root: '/project', status: 'available', connection: 'required' }];
  const project = '/project/nested';
  let generated = false;
  const data = fixtureData();
  data.threads = [{ ...data.threads[0]!, id: data.threadId, projectPath: project }];
  vi.mocked(apiFetch).mockImplementation((path, input) => {
    if (path === '/api/workspace/file-locations') return Promise.resolve(response({ locations }));
    if (path === '/api/workspace/resolve-file-source')
      return Promise.resolve(
        response(
          generated
            ? { kind: 'file', worktreeId: 'durable', path: 'nested/clowder-first-show-deadbeef.html' }
            : { kind: 'missing' },
        ),
      );
    return original(path, input);
  });
  const { result } = renderHook(() => useWorkbenchBindings(data, workspace));
  await expect(result.current.action('qsWorkspace', {})).resolves.toEqual({ project: '', recommended: project });
  locations[0]!.connection = 'connected';
  await expect(result.current.action('qsWorkspace', {})).resolves.toEqual({ project, recommended: project });
  await result.current.action('qsFileSource', { project: '/project/other', path: 'clowder-first-show-deadbeef.html' });
  await result.current.action('qsFileSource', { project, path: '../clowder-first-show-deadbeef.html' });
  await expect(
    result.current.action('qsFileSource', { project, path: 'clowder-first-show-deadbeef.html' }),
  ).resolves.toBe(false);
  generated = true;
  await expect(
    result.current.action('qsFileSource', { project, path: 'clowder-first-show-deadbeef.html' }),
  ).resolves.toMatchObject({
    worktreeId: 'durable',
    path: 'nested/clowder-first-show-deadbeef.html',
  });
  const sources = vi.mocked(apiFetch).mock.calls.filter(([path]) => path === '/api/workspace/resolve-file-source');
  expect(sources).toHaveLength(2);
  expect(JSON.parse(String(sources[0]?.[1]?.body))).toEqual({
    selectedRoot: project,
    probe: true,
    path: 'clowder-first-show-deadbeef.html',
  });
});

it('checks the recommendation against the authorized catalog for a default conversation', async () => {
  const original = vi.mocked(apiFetch).getMockImplementation()!;
  const project = 'G:\\Isolated Project';
  const data = fixtureData();
  data.threads = [{ ...data.threads[0]!, id: data.threadId, projectPath: 'default' }];
  vi.mocked(apiFetch).mockImplementation((path, input) => {
    if (path === '/api/projects/cwd') return Promise.resolve(response({ path: project }));
    if (path === '/api/workspace/file-locations')
      return Promise.resolve(
        response({ locations: [{ root: 'g:/isolated project', status: 'available', connection: 'connected' }] }),
      );
    return original(path, input);
  });
  const { result } = renderHook(() => useWorkbenchBindings(data, workspace));
  await expect(result.current.action('qsWorkspace', {})).resolves.toEqual({ project, recommended: project });
  expect(vi.mocked(apiFetch).mock.calls.some(([path]) => path === '/api/projects/pick-directory')).toBe(false);
});
