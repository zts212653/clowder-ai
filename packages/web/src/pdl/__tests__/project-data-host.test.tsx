import { useState } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { freshIntent } from '@/components/new-conversation/new-conversation-hydration';
import { loadNewConversationIntent } from '@/components/new-conversation/new-conversation-intent-store';
import type { NewConversationAdmission } from '@/components/new-conversation/useNewConversationAdmission';
import { getThreadDraft } from '@/components/thread-drafts';
import type { useWorkspace } from '@/hooks/useWorkspace';
import { useChatStore } from '@/stores/chatStore';
import { apiFetch } from '@/utils/api-client';
import { observeApiSessionOwner } from '@/utils/api-session-identity';
import { invalidateSidebarProjection } from '@/utils/sidebar-thread-snapshot';
import { request } from '../owner-api';
import {
  ComposerInputBinding,
  clearSentDraftState,
  draftSignatureOf,
  FirstMessageBinding,
  fitRestoredComposerAttachments,
  useThreadDraftMarker,
} from '../PdlAppHost';
import { type ProjectBindings, ProjectDataBinding } from '../ProjectDataBinding';
import type { useServerComposerDraft } from '../useServerComposerDraft';
import { fixtureData, fixtureUi } from './chat-fixture';
import { act, cleanup, renderHook, waitFor } from './hook-host';
import {
  createOwnerConsole,
  fixtureWorkbenchSource,
  fixtureWorkspace,
  ownerConsole,
  projectOwner,
} from './owner-console';

const owners = vi.hoisted(() => {
  const names = [
    'workbench',
    'terminal',
    'home',
    'recentWorks',
    'desktop',
    'sidebar',
    'general',
    'board',
    'schedule',
    'signals',
    'team',
    'ops',
    'preview',
    'replay',
    'voice',
    'reviews',
    'memory',
    'trash',
    'film',
    'canon',
    'document',
  ];
  return Object.fromEntries(
    names.map((name) => [
      name,
      {
        models: vi.fn<() => Record<string, unknown>>(),
        action: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
        state: {},
        data: undefined as unknown,
        opened: null,
        reviewId: null,
      },
    ]),
  );
});
vi.mock('@/utils/api-client', () => ({ apiFetch: vi.fn() }));
vi.mock('@/components/new-conversation/new-conversation-intent-store', () => ({
  loadNewConversationIntent: vi.fn(async () => null),
  saveNewConversationIntent: vi.fn(async () => {}),
  clearNewConversationIntent: vi.fn(async () => {}),
  getNewConversationIntentSaveState: vi.fn(() => 'idle'),
  subscribeNewConversationIntentSaveState: vi.fn(() => () => {}),
  canCancelNewConversationIntentSave: vi.fn(() => false),
  cancelNewConversationIntentSave: vi.fn(),
  retryNewConversationIntentSave: vi.fn(async () => {}),
}));
vi.mock('../useWorkbenchBindings', () => ({ useWorkbenchBindings: () => owners.workbench }));
vi.mock('../useTerminalBindings', () => ({ useTerminalBindings: () => owners.terminal }));
vi.mock('../useHomeBindings', () => ({ useHomeBindings: () => owners.home }));
vi.mock('../useRecentWorks', () => ({ useRecentWorks: () => owners.recentWorks }));
vi.mock('../useDesktopUpdateBindings', () => ({ useDesktopUpdateBindings: () => owners.desktop }));
vi.mock('../useSidebarBindings', () => ({ useSidebarBindings: () => owners.sidebar }));
vi.mock('../useGeneralBindings', () => ({ useGeneralBindings: () => owners.general }));
vi.mock('../useBoardBindings', () => ({ useBoardBindings: () => owners.board }));
vi.mock('../useScheduleBindings', () => ({ useScheduleBindings: () => owners.schedule }));
vi.mock('../useSignalBindings', () => ({ useSignalBindings: () => owners.signals }));
vi.mock('../useTeamBindings', () => ({ useTeamBindings: () => owners.team }));
vi.mock('../useOpsBindings', () => ({ useOpsBindings: () => owners.ops }));
vi.mock('../usePreviewBindings', () => ({ usePreviewBindings: () => owners.preview }));
vi.mock('../useReplayBindings', () => ({ useReplayBindings: () => owners.replay }));
vi.mock('../useVoiceBindings', () => ({ useVoiceBindings: () => owners.voice }));
vi.mock('../useReviewBindings', () => ({ useReviewBindings: () => owners.reviews, ReviewOwnerBinding: () => null }));
vi.mock('../useMemoryBindings', () => ({ useMemoryBindings: () => owners.memory }));
vi.mock('../useTrashBindings', () => ({ useTrashBindings: () => owners.trash }));
vi.mock('@/utils/sidebar-thread-snapshot', () => ({
  invalidateSidebarProjection: vi.fn(async () => true),
  scheduleSidebarBackgroundInvalidation: vi.fn(),
}));
vi.mock('../useFilmBindings', () => ({ useFilmBindings: () => owners.film }));
vi.mock('../useCanonBindings', () => ({ useCanonBindings: () => owners.canon }));
vi.mock('../useDocumentBindings', () => ({
  useDocumentBindings: () => owners.document,
  DocumentOwnerBinding: () => null,
}));
let binding: ProjectBindings;
beforeEach(() => {
  for (const owner of Object.values(owners)) {
    owner.models.mockReset().mockImplementation(() => {
      throw new Error('Owner models must never be read');
    });
    owner.action.mockReset().mockResolvedValue(false);
  }
  Object.assign(owners.reviews, { data: { global: { artifacts: [], loading: false, error: null } } });
  Object.assign(owners.sidebar, {
    data: { owner: null, classification: { phase: 'idle', error: '', newLabels: [], suggestions: [] }, attention: [] },
    error: null,
  });
  const source = fixtureWorkbenchSource();
  const workbench = { ...source, workspace: { ...source.workspace, worktreeId: 'owner' } };
  Object.assign(owners.workbench, { data: workbench, state: fixtureWorkspace() });
  Object.assign(owners.home, {
    data: {
      waits: {
        projection: { items: [{ taskId: 'healthy', taskTitle: 'Healthy owner data' }], candidate: null },
        hydration: 'ready',
      },
      hydration: 'ready',
      unavailable: [],
      selected: null,
      detail: { id: '', load: 'loading' },
    },
  });
  vi.mocked(apiFetch).mockReset();
  Object.defineProperty(window, 'clowderChat', { configurable: true, value: {} });
  const data = fixtureData(),
    ui = fixtureUi();
  renderHook(
    () => null,
    () => (
      <ProjectDataBinding
        data={data}
        workspace={{ worktreeId: null } as ReturnType<typeof useWorkspace>}
        fields={{}}
        target={() => 'codex'}
        ui={ui}
        changed={(value) => {
          binding = value;
        }}
      />
    ),
  );
});
afterEach(cleanup);

it.each([
  ['document', 'documentQuoteResolve'],
  ['reviews', 'workSelectionPrepare'],
  ['reviews', 'workReviewDiscuss'],
])('returns the %s %s command receipt without reading any binding model', async (owner, name) => {
  const receipt = { source: { threadId: 'owner-thread', messageId: 'source' }, revision: 'owner-revision' };
  owners[owner].action.mockImplementation(async (command) => (command === name ? receipt : false));
  expect(await binding.action(name, {})).toBe(receipt);
  for (const value of Object.values(owners)) expect(value.models).not.toHaveBeenCalled();
});

it('refreshes the empty first-message preview after onboarding creates a member without editing the draft', async () => {
  observeApiSessionOwner('synthetic-owner');
  let roster = '';
  vi.mocked(apiFetch).mockImplementation(async (path) => {
    if (path === '/api/session') return Response.json({ userId: 'synthetic-owner' });
    if (path === '/api/routing/preview')
      return Response.json({ targetCats: roster ? [roster] : [], reason: { kind: 'default_cat' } });
    throw new Error('Unexpected request: ' + path);
  });
  const changed = vi.fn();
  const hook = renderHook(
    () => roster,
    (key) => <FirstMessageBinding content="" onChange={changed} refreshKey={key} />,
  );
  await waitFor(() => expect(changed.mock.lastCall?.[1]).toMatchObject({ status: 'ready', targetCats: [] }));
  roster = 'codex';
  await act(hook.rerender);
  await waitFor(() => expect(changed.mock.lastCall?.[1]).toMatchObject({ status: 'ready', targetCats: ['codex'] }));
  expect(vi.mocked(apiFetch).mock.calls.filter(([path]) => path === '/api/session')).toHaveLength(1);
});

it('hydrates the first-message admission once across 30 parent commits', async () => {
  observeApiSessionOwner('synthetic-owner');
  vi.mocked(apiFetch).mockImplementation(async (path) => {
    if (path === '/api/session') return Response.json({ userId: 'synthetic-owner' });
    if (path === '/api/routing/preview') return Response.json({ targetCats: [], reason: { kind: 'default_cat' } });
    throw new Error('Unexpected request: ' + path);
  });
  let advance!: () => void;
  const changed = vi.fn();
  renderHook(
    () => {
      const [commit, setCommit] = useState(0);
      advance = () => setCommit((n) => n + 1);
      return commit;
    },
    () => <FirstMessageBinding content="" onChange={changed} />,
  );
  await waitFor(() => expect(changed.mock.lastCall?.[1].status).toBe('ready'));
  const notifications = changed.mock.calls.length;
  for (let i = 0; i < 30; i++) await act(advance);
  expect(changed).toHaveBeenCalledTimes(notifications);
  expect(vi.mocked(apiFetch).mock.calls.filter(([path]) => path === '/api/session')).toHaveLength(1);
  expect(changed.mock.lastCall?.[0].intent.projectPath).toBeUndefined();
});

it.each([409, 503])('restores the first attachment and only retries on submit after HTTP %i', async (status) => {
  const ownerUserId = `draft-owner-${status}`;
  observeApiSessionOwner(ownerUserId);
  const intent = { ...freshIntent(), creationStarted: true, createdThreadId: 'created-before-refresh' };
  const attachment = new File(['first draft'], 'sample.txt', { type: 'text/plain' });
  vi.mocked(loadNewConversationIntent).mockResolvedValueOnce({
    ownerUserId,
    intent,
    files: [attachment],
    contextAttachments: [],
    updatedAt: Date.now(),
  });
  const attempts: FormData[] = [];
  vi.mocked(apiFetch).mockImplementation(async (path, init) => {
    if (path === '/api/session') return Response.json({ userId: ownerUserId });
    if (path === '/api/routing/preview') return Response.json({ targetCats: [], reason: { kind: 'default_cat' } });
    if (path === '/api/messages' && init?.body instanceof FormData) {
      attempts.push(init.body);
      return Response.json({ error: 'send rejected' }, { status });
    }
    throw new Error(`Unexpected request: ${path}`);
  });
  const restoreFiles = vi.fn<(files: File[]) => void>();
  let admission!: NewConversationAdmission;
  renderHook(
    () => null,
    () => (
      <FirstMessageBinding content="draft text" onChange={(value) => (admission = value)} restoreFiles={restoreFiles} />
    ),
  );
  await waitFor(() => expect(admission.ready).toBe(true));
  expect(restoreFiles).toHaveBeenCalledExactlyOnceWith([attachment]);
  expect(attempts).toHaveLength(0);
  await act(() => admission.send({ content: 'draft text', images: restoreFiles.mock.calls[0][0] }));
  expect(admission.phase).toBe('send_failed');
  expect(attempts).toHaveLength(1);
  expect(attempts[0].get('threadId')).toBe(intent.createdThreadId);
  expect(attempts[0].get('idempotencyKey')).toBe(intent.messageIdempotencyKey);
  expect(attempts[0].get('content')).toBe('draft text');
  expect(attempts[0].getAll('images')).toHaveLength(1);
  expect(attempts[0].get('images')).toBe(attachment);
  expect(vi.mocked(apiFetch).mock.calls.some(([path]) => path === '/api/threads')).toBe(false);
  await act(() => observeApiSessionOwner('another-owner'));
  expect(restoreFiles).toHaveBeenCalledOnce();
  expect(attempts).toHaveLength(1);
});

it('keeps draft typing in its leaf, persists it, and publishes only a changed routing result', async () => {
  observeApiSessionOwner('composer-leaf-owner');
  const ui = { current: fixtureUi() };
  ui.current.draft!['chat-input'] = 'a';
  const inputChanged: { current: (() => void) | undefined } = { current: undefined };
  const serverDraft: { current: ReturnType<typeof useServerComposerDraft> | undefined } = { current: undefined };
  const changed = vi.fn(),
    projectChanged = vi.fn();
  let parentRenders = 0;
  vi.mocked(apiFetch).mockImplementation(async (path, init) => {
    if (path === '/api/routing/preview') {
      const text = JSON.parse(String(init?.body)).content;
      return Response.json({ targetCats: text.startsWith('@') ? ['codex'] : [], reason: { kind: 'default_cat' } });
    }
    if (init?.method === 'PUT') return Response.json({ draft: { revision: 2 } });
    return Response.json({ draft: { text: 'a' }, revision: 1 });
  });
  renderHook(
    () => {
      parentRenders++;
    },
    () => (
      <>
        <ProjectDataBinding
          data={fixtureData()}
          workspace={{ worktreeId: null } as ReturnType<typeof useWorkspace>}
          fields={{}}
          target={() => ''}
          ui={ui.current}
          changed={projectChanged}
        />
        <ComposerInputBinding
          threadId="input-boundary"
          enabled
          ui={ui}
          inputChanged={inputChanged}
          serverDraft={serverDraft}
          images={[]}
          contexts={[]}
          reply={null}
          restore={(saved) => {
            ui.current.draft!['chat-input'] = saved.text;
            inputChanged.current?.();
          }}
          refreshKey=""
          changed={changed}
          firstMessage={false}
          firstMessageChanged={vi.fn()}
        />
      </>
    ),
  );
  await waitFor(() => expect(changed.mock.lastCall?.[0].status).toBe('ready'));
  const parents = parentRenders,
    projects = projectChanged.mock.calls.length,
    previews = changed.mock.calls.length;
  for (const text of ['ab', 'abc', 'abcd', 'abcd ']) {
    await act(() => {
      ui.current.draft!['chat-input'] = text;
      inputChanged.current?.();
    });
  }
  await act(() => new Promise((resolve) => setTimeout(resolve, 750)));
  expect(parentRenders).toBe(parents);
  expect(projectChanged).toHaveBeenCalledTimes(projects);
  expect(changed).toHaveBeenCalledTimes(previews);
  expect(getThreadDraft('input-boundary')).toBe('abcd ');
  expect(
    vi
      .mocked(apiFetch)
      .mock.calls.some(([, init]) => init?.method === 'PUT' && JSON.parse(String(init.body)).text === 'abcd '),
  ).toBe(true);
  await act(() => {
    ui.current.draft!['chat-input'] = '@codex hello';
    inputChanged.current?.();
  });
  await waitFor(() => expect(changed.mock.lastCall?.[0].targetCats).toEqual(['codex']));
  expect(parentRenders).toBe(parents);
  expect(projectChanged).toHaveBeenCalledTimes(projects);
});

const trashed = {
  ...fixtureData().threads[0],
  id: 'trash/id',
  title: 'Deleted owner thread',
  deletedAt: 1793664000000,
};
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

it('restores the exact deleted owner only after its receipt, then rereads trash and the canonical sidebar', async () => {
  const { useTrashBindings } = await vi.importActual<typeof import('../useTrashBindings')>('../useTrashBindings');
  let restored = false;
  let acknowledge!: (value: Response) => void;
  vi.mocked(invalidateSidebarProjection).mockClear();
  vi.mocked(apiFetch).mockImplementation(async (path, init) => {
    if (path === '/api/threads?deleted=true') return response({ threads: restored ? [] : [trashed] });
    expect(path).toBe('/api/threads/trash%2Fid/restore');
    expect(init?.method).toBe('POST');
    return new Promise<Response>((resolve) => {
      acknowledge = resolve;
    });
  });
  const hook = renderHook(() => useTrashBindings(true));
  await waitFor(() =>
    expect(projectOwner('trash', hook.result.current, {}, undefined, undefined).cafeTrash.items).toHaveLength(1),
  );
  expect(projectOwner('trash', hook.result.current, {}, undefined, undefined).cafeTrash.items[0]).toMatchObject({
    id: trashed.id,
    title: trashed.title,
    ctx: { id: trashed.id },
  });
  let pending!: Promise<boolean>;
  await act(() => {
    pending = hook.result.current.action('trashRestore', { id: trashed.id });
  });
  expect(projectOwner('trash', hook.result.current, {}, undefined, undefined).cafeTrash.items).toHaveLength(1);
  expect(invalidateSidebarProjection).not.toHaveBeenCalled();
  await act(async () => {
    restored = true;
    acknowledge(response({ ...trashed, deletedAt: null }));
    await pending;
  });
  expect(projectOwner('trash', hook.result.current, {}, undefined, undefined).cafeTrash.items).toEqual([]);
  expect(invalidateSidebarProjection).toHaveBeenCalledOnce();
  expect(vi.mocked(apiFetch).mock.calls.filter(([path]) => path === '/api/threads?deleted=true')).toHaveLength(2);
});

it('retains the deleted owner when restore is rejected and rereads placement without a purge or clear request', async () => {
  const { useTrashBindings } = await vi.importActual<typeof import('../useTrashBindings')>('../useTrashBindings');
  vi.mocked(invalidateSidebarProjection).mockClear();
  vi.mocked(apiFetch).mockImplementation(async (_path, init) =>
    init?.method === 'POST' ? response({ error: 'Thread is not deleted' }, 400) : response({ threads: [trashed] }),
  );
  const hook = renderHook(() => useTrashBindings(true));
  await waitFor(() =>
    expect(projectOwner('trash', hook.result.current, {}, undefined, undefined).cafeTrash.items).toHaveLength(1),
  );
  await act(async () => {
    await expect(hook.result.current.action('trashRestore', { id: trashed.id })).rejects.toThrow(
      'Thread is not deleted',
    );
  });
  expect(projectOwner('trash', hook.result.current, {}, undefined, undefined).cafeTrash.items[0].id).toBe(trashed.id);
  expect(invalidateSidebarProjection).toHaveBeenCalledOnce();
  expect(vi.mocked(apiFetch).mock.calls.map(([path]) => path)).toEqual([
    '/api/threads?deleted=true',
    '/api/threads/trash%2Fid/restore',
    '/api/threads?deleted=true',
  ]);
});

it('passes trash read errors and recovery through the existing per-binding data boundary', async () => {
  const { useTrashBindings } = await vi.importActual<typeof import('../useTrashBindings')>('../useTrashBindings');
  vi.mocked(apiFetch).mockResolvedValue(response({ error: 'Trash owner unavailable' }));
  const hook = renderHook(() => useTrashBindings(true));
  await waitFor(() => expect(hook.result.current.data.error).toMatchObject({ message: 'Trash owner unavailable' }));
  const console = ownerConsole();
  const read = () => {
    console.receiveProjectData({ trash: hook.result.current.data });
    return console.projectTrash();
  };
  read();
  vi.mocked(apiFetch).mockResolvedValue(response({ threads: [] }));
  await act(() => hook.result.current.action('refresh', { k: 'trash' }));
  expect(read()).toHaveProperty('cafeTrash.items', []);
});

it('attributes an API action failure to its raw owner and delegates notification to the held receiver', async () => {
  const console = createOwnerConsole();
  const receive = () => console.push(binding.data);
  receive();
  owners.workbench.models.mockImplementation(() => {
    throw new Error('Workbench VM must read held source');
  });
  owners.home.models.mockImplementation(() => {
    throw new Error('Home VM must read held source');
  });
  owners.workbench.action.mockImplementation(async (name) => {
    if (name !== 'fileOpen' && name !== 'refresh') return false;
    await request('/api/owner');
    return true;
  });
  vi.mocked(apiFetch).mockImplementation(async () => new Response(JSON.stringify({ error: 'Owner unavailable' })));
  const fail = () =>
    act(async () => {
      await expect(binding.action('fileOpen', {})).rejects.toMatchObject({ name: 'PdlReadError' });
    });
  await fail();
  expect(binding.data.readFailures).toHaveProperty('workbench', expect.objectContaining({ name: 'PdlReadError' }));
  expect(binding.data).toHaveProperty('home.waits.projection.items.0.taskTitle', 'Healthy owner data');
  receive();
  await fail();
  expect(receive()).toEqual(
    Object.fromEntries(
      Object.keys(binding.data).map((name) => [
        name,
        {
          added: [],
          changed: [],
          removed: [],
          orderChanged: false,
          fields: name === 'readFailures' ? ['readFailures.workbench'] : [],
        },
      ]),
    ),
  );
  vi.mocked(apiFetch).mockImplementation(async () => new Response('{}'));
  await act(() => binding.action('refresh', {}));
  expect(binding.data.readFailures).not.toHaveProperty('workbench');
  expect(binding.data).toHaveProperty('workbench.workspace.worktreeId', 'owner');
  receive();
  vi.mocked(apiFetch).mockImplementation(async () => new Response(JSON.stringify({ error: 'Owner unavailable' })));
  await fail();
  receive();
  expect(owners.workbench.models).not.toHaveBeenCalled();
  expect(owners.home.models).not.toHaveBeenCalled();
});

it('keeps an existing error/retry component on refresh failure and detects its later background recovery', async () => {
  const console = createOwnerConsole();
  const read = () => {
    console.push(binding.data);
    return console.read("projectData('ops').read");
  };
  Object.assign(owners.ops, { data: { read: { load: '' } } });
  read();
  owners.ops.action.mockImplementation(async (name) => {
    if (name !== 'refresh') return false;
    try {
      await request('/api/owner');
      Object.assign(owners.ops, { data: { read: { load: '', title: 'Recovered owner' } } });
    } catch (error) {
      Object.assign(owners.ops, { data: { read: { load: 'error' } } });
      throw error;
    }
    return true;
  });
  vi.mocked(apiFetch).mockImplementation(async () => new Response(JSON.stringify({ error: 'Owner unavailable' })));
  await act(async () => {
    await expect(binding.action('refresh', {})).rejects.toThrow('Owner unavailable');
  });
  expect(read()).toHaveProperty('load', 'error');
  expect(owners.ops.models).not.toHaveBeenCalled();
  Object.assign(owners.ops, { data: { read: { load: 'loading' } } });
  expect(read()).toHaveProperty('load', 'loading');
  Object.assign(owners.ops, { data: { read: { load: '', title: 'Recovered owner' } } });
  expect(read()).toHaveProperty('title', 'Recovered owner');
  expect(owners.ops.models).not.toHaveBeenCalled();
});

it('marks the departing conversation using its own draft when switching A to B to A to C', async () => {
  const original = useChatStore.getState().setThreadHasDraft;
  const mark = vi.fn();
  useChatStore.setState({ setThreadHasDraft: mark });
  try {
    let threadId = 'A';
    let hasDraft = true;
    const hook = renderHook(() => {
      const draft = useThreadDraftMarker(threadId);
      draft.current = hasDraft;
    });
    for (const [destination, draft] of [
      ['B', false],
      ['A', true],
      ['C', false],
    ] as const) {
      threadId = destination;
      hasDraft = draft;
      await act(hook.rerender);
    }
    expect(mark.mock.calls).toEqual([
      ['A', true],
      ['B', false],
      ['A', true],
    ]);
  } finally {
    useChatStore.setState({ setThreadHasDraft: original });
  }
});

it('clears the sent marker after a delayed receipt and keeps a newer draft or attachment', async () => {
  const original = useChatStore.getState().setThreadHasDraft;
  const mark = vi.fn();
  useChatStore.setState({ setThreadHasDraft: mark });
  try {
    let threadId = 'A';
    let hasDraft = true;
    const hook = renderHook(() => {
      const draft = useThreadDraftMarker(threadId);
      draft.current = hasDraft;
      draft.hasCommittedText = hasDraft;
    });
    threadId = 'B';
    hasDraft = false;
    await act(hook.rerender);
    expect(mark).toHaveBeenLastCalledWith('A', true);

    const sent = draftSignatureOf('sent text', [], [], null);
    const empty = draftSignatureOf('', [], [], null);
    const clearStored = vi.fn();
    await act(() =>
      clearSentDraftState({
        sent: 'A',
        currentThreadId: 'B',
        sentSignature: sent,
        currentSignature: empty,
        storedSignature: sent,
        clearCurrent: vi.fn(),
        clearStored,
        setHasDraft: mark,
      }),
    );
    expect(clearStored).toHaveBeenCalledTimes(1);
    expect(mark).toHaveBeenLastCalledWith('A', false);

    const newer = draftSignatureOf('new text', [], [], null);
    await act(() =>
      clearSentDraftState({
        sent: 'A',
        currentThreadId: 'B',
        sentSignature: sent,
        currentSignature: empty,
        storedSignature: newer,
        clearCurrent: vi.fn(),
        clearStored,
        setHasDraft: mark,
      }),
    );
    expect(clearStored).toHaveBeenCalledTimes(1);
    expect(mark).toHaveBeenLastCalledWith('A', true);

    const currentNewer = vi.fn();
    await act(() =>
      clearSentDraftState({
        sent: 'A',
        currentThreadId: 'A',
        sentSignature: sent,
        currentSignature: newer,
        storedSignature: empty,
        clearCurrent: currentNewer,
        clearStored,
        setHasDraft: mark,
      }),
    );
    expect(currentNewer).not.toHaveBeenCalled();
    expect(mark).toHaveBeenLastCalledWith('A', true);

    const attachment = new File(['new'], 'new.png', { type: 'image/png' });
    const withAttachment = draftSignatureOf('new text', [attachment], [], null);
    const currentAttachment = vi.fn();
    await act(() =>
      clearSentDraftState({
        sent: 'A',
        currentThreadId: 'A',
        sentSignature: sent,
        currentSignature: withAttachment,
        storedSignature: empty,
        clearCurrent: currentAttachment,
        clearStored,
        setHasDraft: mark,
      }),
    );
    expect(currentAttachment).not.toHaveBeenCalled();
    expect(mark).toHaveBeenLastCalledWith('A', true);
  } finally {
    await act(() => useChatStore.setState({ setThreadHasDraft: original }));
  }
});

it('keeps all five saved attachments and explains why a new local file did not fit', () => {
  const restored = Array.from({ length: 5 }, (_, index) => new File(['old'], `restored-${index}.png`));
  const picked = new File(['new'], 'new-picked.png');
  const result = fitRestoredComposerAttachments(restored, [picked]);
  expect(result.files.map((file) => file.name)).toEqual(restored.map((file) => file.name));
  expect(result.omitted).toBe(1);
  expect(fitRestoredComposerAttachments(restored.slice(0, 4), [picked]).files.at(-1)).toBe(picked);
});
