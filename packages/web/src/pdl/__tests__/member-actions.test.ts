import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { initialState, type StrategyFormState } from '@/components/hub-cat-editor.model';
import { dshSetupRequest } from '@/components/settings/members/dsh-setup-client';
import { refreshCatsNow, saveCatOrder } from '@/hooks/useCatData';
import { primeCoCreatorConfigCache } from '@/hooks/useCoCreatorConfig';
import { apiFetch } from '@/utils/api-client';
import { apiSessionIdentity, observeApiSessionOwner } from '@/utils/api-session-identity';
import {
  createNativeMember,
  detectNativeMembers,
  type MemberSaveUpdate,
  pickMemberTemplate,
  readMemberClientSettings,
  readMemberRuntimeModels,
  readMemberSettings,
  readQuickStartRoleModels,
  removeMember,
  runMemberProviderSetup,
  saveMember,
  saveMemberClientSettings,
  saveMemberOrder,
  saveMemberStrategy,
  saveOwner,
  setMemberAvailable,
} from '../member-actions';
import { fixtureData } from './chat-fixture';

vi.mock('@/utils/api-client', () => ({ apiFetch: vi.fn(), API_URL: 'https://api.test' }));
vi.mock('@/utils/member-save-trace', () => ({
  beginMemberSave: () => ({
    phase: (_name: string, operation: () => Promise<unknown>) => operation(),
    headers: () => ({}),
    fail: vi.fn(),
    finish: vi.fn(),
  }),
}));
const codexBaseline = { sandboxMode: 'workspace-write', approvalPolicy: 'on-request', authMode: 'api_key' } as const;
vi.mock('@/hooks/useCatData', () => ({ refreshCatsNow: vi.fn(), saveCatOrder: vi.fn() }));
vi.mock('@/hooks/useCoCreatorConfig', () => ({ primeCoCreatorConfigCache: vi.fn() }));
const cats = fixtureData().cats.map((cat) => ({
  ...cat,
  name: 'Codex',
  clientId: 'openai',
  carrier: 'app_server' as const,
  roleDescription: 'code',
  personality: '',
  configurationRevision: 'rev-1',
  accountRef: 'oauth-one',
}));
const profiles = [
  {
    id: 'oauth-one',
    name: 'Codex',
    displayName: 'Codex',
    builtin: true,
    authType: 'oauth',
    kind: 'builtin',
    clientId: 'openai',
  },
  {
    id: 'api-one',
    name: 'Key',
    displayName: 'Key',
    builtin: false,
    authType: 'api_key',
    kind: 'api_key',
    clientId: 'anthropic',
  },
];
const template = {
  id: 'maine',
  name: 'Maine',
  avatar: '/avatars/template.png',
  color: { primary: '#556677', secondary: '#ddeeff' },
  roleDescription: 'code',
  personality: 'quiet',
  nickname: 'C',
};
let writes: { path: string; body: Record<string, unknown> }[], rejectWrite: boolean;
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(refreshCatsNow).mockResolvedValue({ cats, fromApi: true });
  sessionStorage.clear();
  writes = [];
  rejectWrite = false;
  vi.mocked(apiFetch).mockImplementation(async (path, init) => {
    const url = String(path);
    if (url === '/api/agent-access/v1/detect') return Response.json({ readiness: { state: 'ready' }, candidates: [] });
    if (init?.method && init.method !== 'GET') {
      const body = JSON.parse(String(init.body));
      writes.push({ path: url, body });
      if (rejectWrite)
        return new Response(JSON.stringify({ error: 'owner refused', message: 'owner refused' }), { status: 409 });
      return Response.json(
        url === '/api/config/co-creator' ? { config: { coCreator: body } } : { cat: { ...cats[0], ...body } },
      );
    }
    if (url === '/api/accounts') return Response.json({ providers: profiles, projectPath: '/test/project' });
    if (url === '/api/cats') return Response.json({ cats });
    if (url === '/api/cat-templates') return Response.json({ templates: [template] });
    if (url === '/api/config/session-strategy') return Response.json({ cats: [] });
    if (url === '/api/agent-providers') return Response.json({ libraries: [] });
    if (url === '/api/config')
      return Response.json({
        config: {
          cli: { codexSandboxMode: 'workspace-write', codexApprovalPolicy: 'on-request' },
          codexExecution: { authMode: 'api_key' },
        },
        revisions: { 'cli.codexSandboxMode': 'sandbox-1', 'cli.codexApprovalPolicy': 'approval-1' },
      });
    throw new Error('unhandled ' + url);
  });
});
afterEach(() => vi.restoreAllMocks());

it('removes a member through its actual DELETE owner and refreshes cats only after acknowledgement', async () => {
  let finish!: (response: Response) => void;
  vi.mocked(apiFetch).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const removal = removeMember('member/id', 'member-revision');
  expect(apiFetch).toHaveBeenCalledWith(
    '/api/cats/member%2Fid',
    {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedRevision: 'member-revision' }),
    },
    undefined,
  );
  expect(refreshCatsNow).not.toHaveBeenCalled();
  finish(Response.json({ deleted: true, id: 'member/id', updatedBy: 'owner' }));
  await removal;
  expect(refreshCatsNow).toHaveBeenCalledTimes(1);
  vi.mocked(apiFetch).mockResolvedValueOnce(Response.json({ error: 'Built-in cloud member' }, { status: 409 }));
  await expect(removeMember('cloud', 'cloud-revision')).rejects.toThrow('Built-in cloud member');
  expect(refreshCatsNow).toHaveBeenCalledTimes(1);
});

it('projects actual strategy capability and native launch choices without turning unknown login into configured', async () => {
  const adapter = 'plugin:official.agent-dsh/dsh';
  const base = vi.mocked(apiFetch).getMockImplementation()!;
  vi.mocked(apiFetch).mockImplementation(async (path, init) => {
    if (path === '/api/agent-providers')
      return Response.json({
        libraries: [{ clients: [{ ref: adapter, available: true, clientId: 'acp', carriers: ['acp'] }] }],
      });
    if (path === '/api/config/session-strategy')
      return Response.json({
        cats: [
          {
            catId: 'codex',
            effective: { strategy: 'hybrid', thresholds: { warn: 70, action: 90 }, hybrid: { maxCompressions: 3 } },
            source: 'runtime_override',
            revision: 'strategy-4',
            changedAt: 4,
            executionStatus: { status: 'degraded', missingCapabilities: ['observesCompression'] },
          },
        ],
      });
    if (path === '/api/agent-access/v1/detect')
      return Response.json({
        readiness: { state: 'ready' },
        candidates: [
          {
            id: adapter,
            label: 'DSH Desktop (Agent Adapter)',
            clientId: 'acp',
            installed: true,
            models: [],
            acp: { command: '/tools/dsh', startupArgs: ['--profile', 'acp'], agentProvider: adapter },
            dshDesktop: true,
          },
          {
            id: 'dsh',
            label: 'DSH',
            clientId: 'acp',
            installed: true,
            models: [],
            acp: { command: '/tools/dsh', startupArgs: ['--profile', 'work profile', 'acp'] },
            readiness: { status: 'unknown', checkedAt: 4 },
            dshDesktop: true,
          },
        ],
      });
    return base(path, init);
  });
  const value = await readMemberSettings();
  expect(value.strategies[0]).toMatchObject({
    id: 'codex',
    form: { strategy: 'hybrid', maxCompressions: '3', revision: 'strategy-4', executionStatus: { status: 'degraded' } },
  });
  expect(value.runtimes.find((runtime) => runtime.id === 'dsh')).toMatchObject({
    discoveredId: 'dsh',
    readiness: { status: 'unknown' },
    form: {
      configurationSource: 'native_tool',
      acpCommand: '/tools/dsh',
      acpStartupArgs: '--profile "work profile" acp',
    },
  });
  expect(value.runtimes.find((runtime) => runtime.id === adapter)).toMatchObject({
    discoveredId: adapter,
    form: { acpAgentProvider: adapter, acpCommand: '/tools/dsh' },
  });
});

it('starts Agent Access discovery while the library catalog is pending', async () => {
  const base = vi.mocked(apiFetch).getMockImplementation()!;
  const libraries = Promise.withResolvers<Response>();
  vi.mocked(apiFetch).mockImplementation((path, init) =>
    path === '/api/agent-providers' ? libraries.promise : base(path, init),
  );
  const settings = readMemberSettings();
  try {
    await vi.waitFor(() =>
      expect(apiFetch).toHaveBeenCalledWith('/api/agent-access/v1/detect', expect.objectContaining({ method: 'POST' })),
    );
    expect(vi.mocked(apiFetch).mock.calls.map(([path]) => path)).not.toContain('/api/cats/native-runtimes');
  } finally {
    libraries.resolve(Response.json({ libraries: [] }));
  }
  expect(await settings).toMatchObject({ accounts: profiles, templates: [template] });
});

it('falls back to native discovery for an old Host only after its aggregate route returns 404', async () => {
  const base = vi.mocked(apiFetch).getMockImplementation()!;
  vi.mocked(apiFetch).mockImplementation(async (path, init) => {
    if (path === '/api/agent-access/v1/detect') return new Response(null, { status: 404 });
    if (path === '/api/cats/native-runtimes') return Response.json({ runtimes: [] });
    return base(path, init);
  });
  expect(await readMemberSettings()).toMatchObject({ accounts: profiles, templates: [template] });
  const paths = vi.mocked(apiFetch).mock.calls.map(([path]) => path);
  const discoveryPaths = ['/api/agent-access/v1/detect', '/api/cats/native-runtimes'];
  expect(paths.filter((path) => discoveryPaths.includes(path))).toEqual(discoveryPaths);
});

it('keeps the member settings readable without borrowing a native source when Agent Access is unavailable', async () => {
  const base = vi.mocked(apiFetch).getMockImplementation()!;
  vi.mocked(apiFetch).mockImplementation(async (path, init) =>
    path === '/api/agent-access/v1/detect' ? new Response(null, { status: 503 }) : base(path, init),
  );
  expect(await readMemberSettings()).toMatchObject({ accounts: profiles, templates: [template] });
  expect(vi.mocked(apiFetch).mock.calls.some(([path]) => path === '/api/cats/native-runtimes')).toBe(false);
});

it('saves strategy intent through its owner, validates thresholds once and returns the confirmed capability', async () => {
  const form: StrategyFormState = {
    strategy: 'hybrid',
    statusStrategy: 'handoff',
    warnThreshold: '70',
    actionThreshold: '90',
    maxCompressions: '3',
    source: 'config_file',
    revision: 'old',
    overrideRevision: 'override-1',
    changedAt: 1,
    executionStatus: { status: 'active', missingCapabilities: [] },
  };
  vi.mocked(apiFetch).mockResolvedValueOnce(
    Response.json({
      catId: 'codex',
      effective: { strategy: 'hybrid', thresholds: { warn: 70, action: 90 }, hybrid: { maxCompressions: 3 } },
      source: 'runtime_override',
      revision: 'new',
      changedAt: 2,
      executionStatus: { status: 'degraded', missingCapabilities: ['observesCompression'] },
    }),
  );
  expect(await saveMemberStrategy('codex', form)).toMatchObject({
    statusStrategy: 'hybrid',
    revision: 'new',
    executionStatus: { status: 'degraded' },
  });
  expect(apiFetch).toHaveBeenLastCalledWith(
    '/api/config/session-strategy/codex',
    expect.objectContaining({
      method: 'PATCH',
      body: JSON.stringify({
        strategy: 'hybrid',
        thresholds: { warn: 70, action: 90 },
        hybrid: { maxCompressions: 3 },
        expectedRevision: 'override-1',
      }),
    }),
    undefined,
  );
  vi.mocked(apiFetch).mockClear();
  await expect(saveMemberStrategy('codex', { ...form, warnThreshold: '95' })).rejects.toThrow('Warn Threshold');
  expect(apiFetch).not.toHaveBeenCalled();
  vi.mocked(apiFetch).mockResolvedValueOnce(Response.json({ error: 'strategy owner refused' }, { status: 409 }));
  await expect(saveMemberStrategy('codex', form)).rejects.toThrow('strategy owner refused');
});

it('reads Desktop model choices through the same plugin catalog endpoint as settings', async () => {
  vi.mocked(apiFetch).mockResolvedValueOnce(
    Response.json({
      status: 'live',
      defaultModel: '["deepseek-official","flash"]',
      defaultModelLabel: 'Flash · deepseek-official',
      defaultServiceTier: 'standard',
      defaultServiceTierLabel: 'Standard',
      models: [
        {
          value: '["deepseek-official","flash"]',
          label: 'Flash · deepseek-official',
          serviceTiers: ['standard', 'fast'],
        },
      ],
    }),
  );
  const target = JSON.stringify({
    ref: 'plugin:official.agent-dsh/dsh',
    runtimeId: 'dsh:installed',
    dshDesktop: true,
  });
  expect(await readMemberRuntimeModels(target)).toMatchObject({
    status: 'live',
    defaultModel: '["deepseek-official","flash"]',
    defaultServiceTier: 'standard',
    defaultServiceTierLabel: 'Standard',
    models: [{ value: '["deepseek-official","flash"]', label: 'Flash · deepseek-official' }],
  });
  expect(apiFetch).toHaveBeenCalledExactlyOnceWith(
    '/api/agent-providers/models',
    expect.objectContaining({ method: 'POST', body: target }),
    undefined,
  );
  expect(vi.mocked(apiFetch).mock.calls.some(([path]) => String(path).includes('/dsh-setup/inspect'))).toBe(false);
});

it('joins only concurrent identical runtime model reads and reissues later', async () => {
  const pending: PromiseWithResolvers<Response>[] = [];
  const bodies: string[] = [];
  vi.mocked(apiFetch).mockImplementation(async (path, init) => {
    if (path !== '/api/agent-providers/models') throw new Error('Unexpected request ' + String(path));
    bodies.push(String(init?.body));
    const waiter = Promise.withResolvers<Response>();
    pending.push(waiter);
    return waiter.promise;
  });
  const body = JSON.stringify({
    ref: 'plugin:fixture.runner/model',
    catId: 'codex',
    accountRef: 'acct-a',
    model: 'owner-model',
    customStartup: false,
    refresh: false,
  });
  const first = readMemberRuntimeModels(body);
  const second = readMemberRuntimeModels(body);
  const reordered = JSON.stringify({
    refresh: false,
    model: 'owner-model',
    accountRef: 'acct-a',
    customStartup: false,
    catId: 'codex',
    ref: 'plugin:fixture.runner/model',
  });
  const third = readMemberRuntimeModels(reordered);
  expect(bodies).toHaveLength(1);
  pending[0].resolve(Response.json({ status: 'live', models: [{ value: 'joined', label: 'Joined' }] }));
  await expect(Promise.all([first, second, third])).resolves.toEqual([
    { status: 'live', models: [{ value: 'joined', label: 'Joined' }] },
    { status: 'live', models: [{ value: 'joined', label: 'Joined' }] },
    { status: 'live', models: [{ value: 'joined', label: 'Joined' }] },
  ]);
  // The shared read is released as soon as it settles: the next read is a fresh POST.
  const later = readMemberRuntimeModels(body);
  expect(bodies).toHaveLength(2);
  pending[1].resolve(Response.json({ status: 'live', models: [{ value: 'later', label: 'Later' }] }));
  await expect(later).resolves.toMatchObject({ models: [{ value: 'later', label: 'Later' }] });
});

it('keeps a different customStartup context apart and releases a rejected shared read', async () => {
  const pending: PromiseWithResolvers<Response>[] = [];
  vi.mocked(apiFetch).mockImplementation(async () => {
    const waiter = Promise.withResolvers<Response>();
    pending.push(waiter);
    return waiter.promise;
  });
  const body = {
    ref: 'plugin:fixture.runner/model',
    catId: 'codex',
    accountRef: 'acct-a',
    model: 'owner-model',
    customStartup: false,
    refresh: false,
  };
  const shared = readMemberRuntimeModels(JSON.stringify(body));
  const customStartup = readMemberRuntimeModels(JSON.stringify({ ...body, customStartup: true }));
  expect(apiFetch).toHaveBeenCalledTimes(2);
  pending[1].resolve(Response.json({ status: 'configured', models: [], message: 'custom_startup' }));
  await expect(customStartup).resolves.toMatchObject({ message: 'custom_startup' });
  pending[0].reject(new Error('probe failed'));
  await expect(shared).rejects.toThrow('probe failed');
  // A rejected read still releases its context: the same body is probed again instead of replaying it.
  const retried = readMemberRuntimeModels(JSON.stringify(body));
  expect(apiFetch).toHaveBeenCalledTimes(3);
  pending[2].resolve(Response.json({ status: 'live', models: [{ value: 'retried', label: 'Retried' }] }));
  await expect(retried).resolves.toMatchObject({ models: [{ value: 'retried', label: 'Retried' }] });
});

it('does not join a model read started under another observed owner session', async () => {
  const pending: PromiseWithResolvers<Response>[] = [];
  vi.mocked(apiFetch).mockImplementation(async () => {
    const waiter = Promise.withResolvers<Response>();
    pending.push(waiter);
    return waiter.promise;
  });
  const body = JSON.stringify({ ref: 'plugin:fixture.runner/model', catId: 'codex', refresh: false });
  observeApiSessionOwner('owner-one');
  try {
    const first = readMemberRuntimeModels(body);
    observeApiSessionOwner('owner-two');
    const second = readMemberRuntimeModels(body);
    expect(apiFetch).toHaveBeenCalledTimes(2);
    pending[1].resolve(Response.json({ status: 'live', models: [{ value: 'second', label: 'Second' }] }));
    pending[0].resolve(Response.json({ status: 'live', models: [{ value: 'first', label: 'First' }] }));
    await expect(second).resolves.toMatchObject({ models: [{ value: 'second', label: 'Second' }] });
    await expect(first).resolves.toMatchObject({ models: [{ value: 'first', label: 'First' }] });
  } finally {
    observeApiSessionOwner(null);
  }
});

it('keeps explicit refresh and different account, member and runtime contexts as separate POSTs', async () => {
  const bodies: string[] = [];
  vi.mocked(apiFetch).mockImplementation(async (path, init) => {
    if (path !== '/api/agent-providers/models' && path !== '/api/cats/runtime-models')
      throw new Error('Unexpected request ' + String(path));
    bodies.push(String(init?.body));
    return Response.json({ status: 'configured', models: [] });
  });
  const base = {
    ref: 'plugin:fixture.runner/model',
    catId: 'codex',
    accountRef: 'acct-a',
    model: 'owner-model',
    customStartup: false,
    refresh: false,
  };
  await Promise.all([
    readMemberRuntimeModels(JSON.stringify(base)),
    readMemberRuntimeModels(JSON.stringify({ ...base, refresh: true })),
    readMemberRuntimeModels(JSON.stringify({ ...base, accountRef: 'acct-b' })),
    readMemberRuntimeModels(JSON.stringify({ ...base, catId: 'other-member' })),
    readMemberRuntimeModels(JSON.stringify({ runtimeId: 'project-a', catId: 'codex', refresh: false })),
    readMemberRuntimeModels(JSON.stringify({ runtimeId: 'project-b', catId: 'codex', refresh: false })),
    // The no-ref route resolves the active project outside the body, so even identical bodies stay separate.
    readMemberRuntimeModels(JSON.stringify({ runtimeId: 'dsh', catId: 'codex', refresh: false })),
    readMemberRuntimeModels(JSON.stringify({ runtimeId: 'dsh', catId: 'codex', refresh: false })),
  ]);
  expect(bodies).toHaveLength(8);
  expect(bodies.filter((body) => JSON.parse(body).refresh === true)).toHaveLength(1);
});

it('keeps a model switch on the same member and account as a separate read', async () => {
  const pending: PromiseWithResolvers<Response>[] = [];
  const bodies: string[] = [];
  vi.mocked(apiFetch).mockImplementation(async (path, init) => {
    if (path !== '/api/agent-providers/models') throw new Error('Unexpected request ' + String(path));
    bodies.push(String(init?.body));
    const waiter = Promise.withResolvers<Response>();
    pending.push(waiter);
    return waiter.promise;
  });
  const base = {
    ref: 'plugin:fixture.runner/model',
    catId: 'codex',
    accountRef: 'acct-a',
    model: 'model-a',
    customStartup: false,
    refresh: false,
  };
  const first = readMemberRuntimeModels(JSON.stringify(base));
  const second = readMemberRuntimeModels(JSON.stringify({ ...base, model: 'model-b' }));
  expect(bodies).toHaveLength(2);
  expect(JSON.parse(bodies[0]!).model).toBe('model-a');
  expect(JSON.parse(bodies[1]!).model).toBe('model-b');
  pending[1]!.resolve(Response.json({ status: 'live', defaultModel: 'model-b', models: [{ value: 'model-b' }] }));
  await expect(second).resolves.toMatchObject({ defaultModel: 'model-b' });
  pending[0]!.resolve(Response.json({ status: 'live', defaultModel: 'model-a', models: [{ value: 'model-a' }] }));
  await expect(first).resolves.toMatchObject({ defaultModel: 'model-a' });
});

it('keeps DSH inspect and test explicit and quotes the prepared launch using the original argument serializer', async () => {
  const inspection = { revision: 'owner-revision', profiles: ['acp'], active: {}, source: { providers: [] } };
  vi.mocked(apiFetch).mockResolvedValueOnce(Response.json(inspection));
  expect(await runMemberProviderSetup('inspect', '{"runtimeId":"dsh","sourceProfile":"acp"}')).toEqual(inspection);
  expect(apiFetch).toHaveBeenCalledOnce();
  vi.mocked(apiFetch).mockResolvedValueOnce(
    Response.json({ status: 'live', models: [{ value: 'owner-model', label: 'Owner model' }] }),
  );
  expect(await readMemberRuntimeModels('{"runtimeId":"dsh","catId":"codex","model":"owner-model"}')).toMatchObject({
    status: 'live',
    models: [{ value: 'owner-model' }],
  });
  vi.mocked(apiFetch).mockResolvedValueOnce(
    Response.json({ id: 'owner-receipt', command: 'dsh', startupArgs: ['--profile', 'work profile', 'acp'] }),
  );
  expect(await runMemberProviderSetup('prepare', '{"revision":"owner-revision"}')).toMatchObject({
    id: 'owner-receipt',
    launch: { acpCommand: 'dsh', acpStartupArgs: '--profile "work profile" acp', defaultModel: '', cliEffort: '' },
  });
  vi.mocked(apiFetch).mockResolvedValueOnce(Response.json({ ok: true }));
  await runMemberProviderSetup('test', '{"id":"owner-receipt"}');
  expect(apiFetch).toHaveBeenLastCalledWith(
    '/api/cats/dsh-setup/test',
    expect.objectContaining({ method: 'POST', body: '{"id":"owner-receipt"}' }),
    undefined,
  );
  expect(
    vi
      .mocked(apiFetch)
      .mock.calls.filter(([path]) => ['/api/cats/dsh-setup/inspect', '/api/cats/dsh-setup/prepare'].includes(path))
      .map(([, , options]) => options),
  ).toEqual([{ mutationTimeoutMs: 90_000 }, { mutationTimeoutMs: 90_000 }]);
  vi.mocked(apiFetch).mockResolvedValueOnce(
    Response.json({ error: 'dsh_setup_profile_required', profiles: ['work'] }, { status: 409 }),
  );
  await expect(runMemberProviderSetup('inspect', '{"runtimeId":"dsh","sourceProfile":"acp"}')).rejects.toMatchObject({
    message: 'dsh_setup_profile_required',
    profiles: ['work'],
  });
});

it('waits for automatic Desktop preparation before a connection test and releases the next request on failure', async () => {
  const preparing = Promise.withResolvers<Response>();
  vi.mocked(apiFetch)
    .mockReturnValueOnce(preparing.promise)
    .mockResolvedValueOnce(Response.json({ error: 'dsh_setup_changed' }, { status: 409 }))
    .mockResolvedValueOnce(Response.json({ revision: 'next' }));
  const automatic = dshSetupRequest('prepare', { runtimeId: 'dsh', useCurrentDesktop: true });
  const testing = runMemberProviderSetup('test', '{"id":"receipt"}');
  const read = dshSetupRequest('inspect', { runtimeId: 'dsh' });
  await Promise.resolve();
  const whilePreparing = vi.mocked(apiFetch).mock.calls.length;
  preparing.resolve(Response.json({ id: 'saved' }));
  await expect(automatic).resolves.toEqual({ id: 'saved' });
  await expect(testing).rejects.toThrow('dsh_setup_changed');
  await expect(read).resolves.toEqual({ revision: 'next' });
  expect(whilePreparing).toBe(1);
  expect(vi.mocked(apiFetch).mock.calls.map(([url]) => url)).toEqual([
    '/api/cats/dsh-setup/prepare',
    '/api/cats/dsh-setup/test',
    '/api/cats/dsh-setup/inspect',
  ]);
});

it('isolates queued Desktop writes and shared inspections when the active session changes', async () => {
  const firstRead = Promise.withResolvers<Response>();
  vi.mocked(apiFetch)
    .mockReturnValueOnce(firstRead.promise)
    .mockResolvedValueOnce(Response.json({ revision: 'current' }));
  observeApiSessionOwner('first');
  try {
    const first = dshSetupRequest('inspect', { runtimeId: 'dsh' });
    await Promise.resolve();
    const queued = dshSetupRequest('prepare', { runtimeId: 'dsh', useCurrentDesktop: true });
    observeApiSessionOwner('second');
    const current = dshSetupRequest('inspect', { runtimeId: 'dsh' });
    firstRead.resolve(Response.json({ revision: 'previous' }));
    const [read, write, next] = await Promise.allSettled([first, queued, current]);
    expect(read).toMatchObject({ status: 'rejected', reason: { name: 'AbortError' } });
    expect(write).toMatchObject({ status: 'rejected', reason: { name: 'AbortError' } });
    expect(next).toEqual({ status: 'fulfilled', value: { revision: 'current' } });
    expect(vi.mocked(apiFetch).mock.calls.map(([url]) => url)).toEqual([
      '/api/cats/dsh-setup/inspect',
      '/api/cats/dsh-setup/inspect',
    ]);
    expect(vi.mocked(apiFetch).mock.calls[1][2]?.sessionIdentity).toBe(apiSessionIdentity.getSnapshot());
  } finally {
    observeApiSessionOwner(null);
  }
});

it.each(['capabilities', 'supportedCarriers'])('uses %s for a multi-mode adapter', async (source) => {
  const base = vi.mocked(apiFetch).getMockImplementation()!;
  const ref = 'plugin:local.multi/adapter';
  const client = { ref, name: 'Local', clientId: 'openai', available: true, carriers: ['app_server', 'cli'] };
  const candidate = {
    id: ref,
    label: client.name,
    clientId: client.clientId,
    installed: true,
    models: [],
    memberCarriers: client.carriers,
    defaultCarrier: 'cli',
    supportedCarriers: source === 'supportedCarriers' ? ['cli'] : client.carriers,
    ...(source === 'capabilities' && { capabilities: { carriers: ['cli'] } }),
  };
  vi.mocked(apiFetch).mockImplementation(async (path, init) => {
    if (path === '/api/agent-access/v1/detect')
      return Response.json({ readiness: { state: 'ready' }, candidates: [candidate] });
    if (path === '/api/agent-providers') return Response.json({ libraries: [{ clients: [client] }] });
    return base(path, init);
  });
  const settings = await readMemberSettings();
  expect(settings.clients.find((row) => row.id === client.clientId)?.carriers.map(([mode]) => mode)).toEqual(['cli']);
  expect(settings.runtimes.find((row) => row.id === ref)).toMatchObject({
    memberCarriers: ['cli'],
    form: { carrier: 'cli', acpAgentProvider: ref },
  });
});

it.each([
  true,
  false,
])('does not re-add an unavailable transport from the plugin library (installed=%s)', async (installed) => {
  const base = vi.mocked(apiFetch).getMockImplementation()!;
  const cli = 'plugin:local.multiple/cli';
  const service = 'plugin:local.multiple/service';
  const candidate = {
    id: cli,
    label: 'Local',
    clientId: 'openai',
    memberCarriers: ['cli', 'app_server'],
    carrierRefs: { cli, app_server: service },
    installed,
    models: [],
    ...(installed ? { capabilities: { carriers: ['cli'] } } : { readiness: { status: 'unknown', checkedAt: 1 } }),
  };
  vi.mocked(apiFetch).mockImplementation(async (path, init) => {
    if (path === '/api/agent-access/v1/detect')
      return Response.json({ readiness: { state: 'ready' }, candidates: [candidate] });
    if (path === '/api/agent-providers') {
      const clients = Object.entries(candidate.carrierRefs).map(([carrier, ref]) => ({
        ref,
        clientId: candidate.clientId,
        name: 'Local',
        available: true,
        carriers: [carrier],
      }));
      return Response.json({ libraries: [{ clients }] });
    }
    return base(path, init);
  });
  const settings = await readMemberSettings();
  const item = settings.clients.find(({ id }) => id === candidate.clientId);
  expect(item?.carriers.map(([carrier]) => carrier) ?? []).toEqual(installed ? ['cli'] : []);
  expect(settings.runtimes.some((runtime) => runtime.id === service)).toBe(false);
});

it.each([
  'starting',
  'failed',
  'skipped',
])('keeps the client directory read-only while discovery is %s', async (state) => {
  const base = vi.mocked(apiFetch).getMockImplementation()!;
  const client = {
    ref: 'plugin:example.local/server',
    name: 'Local',
    available: true,
    clientId: 'openai',
    carriers: ['app_server'],
  };
  vi.mocked(apiFetch).mockImplementation(async (path, init) => {
    if (path === '/api/agent-access/v1/detect') return Response.json({ readiness: { state }, candidates: [] });
    if (path === '/api/agent-providers')
      return Response.json({ windowsPluginOnlyRouting: true, libraries: [{ clients: [client] }] });
    return base(path, init);
  });
  const settings = await readMemberSettings({ includeRuntimeDetection: state !== 'skipped' });
  expect(settings.clients.find(({ id }) => id === client.clientId)).toMatchObject({
    carriers: [],
    historicalOnly: true,
  });
  expect(settings.libraries[0]?.clients).toEqual([client]);
});

it('intersects transports of a single library ref with the live probe without dropping its usable transport', async () => {
  const base = vi.mocked(apiFetch).getMockImplementation()!;
  const ref = 'plugin:example.local/combined';
  const client = { ref, name: 'Local', available: true, clientId: 'openai', carriers: ['app_server', 'cli'] };
  vi.mocked(apiFetch).mockImplementation(async (path, init) => {
    if (path === '/api/agent-access/v1/detect')
      return Response.json({
        readiness: { state: 'ready' },
        candidates: [
          {
            id: ref,
            clientId: client.clientId,
            label: client.name,
            installed: true,
            models: [],
            memberCarriers: client.carriers,
            supportedCarriers: ['cli'],
            carrierRefs: { cli: ref, app_server: ref },
          },
        ],
      });
    if (path === '/api/agent-providers')
      return Response.json({ windowsPluginOnlyRouting: true, libraries: [{ clients: [client] }] });
    return base(path, init);
  });
  const settings = await readMemberSettings();
  expect(settings.clients.find(({ id }) => id === client.clientId)?.carriers).toEqual([['cli', 'CLI']]);
  expect(settings.runtimes.find(({ id }) => id === ref)?.memberCarriers).toEqual(['cli']);
});

it.each([
  'missing',
  'single',
  'empty',
])('keeps saved bindings but does not promote unverified Windows carriers (%s)', async (scan) => {
  const base = vi.mocked(apiFetch).getMockImplementation()!;
  const ref = 'plugin:local.client/run';
  const client = { ref, name: 'Local', protocolVersion: 2, clientId: 'openai', available: true };
  const sibling = { ...client, ref: 'plugin:local.client/service', carriers: ['app_server'] };
  const manual = { ref: 'plugin:independent/profile', name: 'Manual', protocolVersion: 1, available: true };
  const loaded = { ...client, carriers: scan === 'single' ? ['cli'] : ['cli', 'app_server'] };
  const candidate = {
    id: ref,
    label: client.name,
    clientId: client.clientId,
    installed: scan !== 'missing',
    models: [],
    memberCarriers: loaded.carriers,
    readiness: { status: scan === 'missing' ? 'not_installed' : 'configured', checkedAt: 100 },
  };
  vi.mocked(apiFetch).mockImplementation(async (path, init) => {
    if (path === '/api/agent-access/v1/detect')
      return Response.json({ readiness: { state: 'ready' }, candidates: scan === 'empty' ? [] : [candidate] });
    if (path === '/api/agent-access/v1/clients') return Response.json({ windowsPluginOnlyRouting: true, clients: [] });
    if (path === '/api/agent-providers')
      return Response.json({
        libraries: [{ clients: scan === 'single' ? [loaded, sibling] : [loaded] }, { clients: [manual] }],
      });
    return base(path, init);
  });
  const settings = await readMemberSettings();
  const saved = settings.clients.find((row) => row.id === client.clientId);
  expect(saved?.historicalOnly).toBe(scan !== 'single');
  expect(saved?.carriers.map(([mode]) => mode)).toEqual(scan === 'single' ? ['cli'] : []);
  expect(settings.libraries[0]?.clients[0]?.ref).toBe(ref);
  expect(settings.runtimes.some((runtime) => runtime.id === manual.ref)).toBe(true);
});

it('does not promote a timed out sibling of a discovered client from the static library', async () => {
  const base = vi.mocked(apiFetch).getMockImplementation()!;
  const cli = 'plugin:local.multiple/cli';
  const service = 'plugin:local.multiple/service';
  const candidate = {
    id: cli,
    label: 'Local',
    clientId: 'openai',
    memberCarriers: ['cli'],
    installed: true,
    models: [],
  };
  vi.mocked(apiFetch).mockImplementation(async (path, init) => {
    if (path === '/api/agent-access/v1/detect')
      return Response.json({
        readiness: { state: 'ready' },
        candidates: [candidate],
        partialFailures: [{ id: service, reason: 'timeout' }],
      });
    if (path === '/api/agent-providers') {
      const clients = [cli, service].map((ref) => ({
        ref,
        clientId: candidate.clientId,
        name: 'Local',
        available: true,
        carriers: [ref === cli ? 'cli' : 'app_server'],
      }));
      return Response.json({ libraries: [{ clients }] });
    }
    return base(path, init);
  });
  const settings = await readMemberSettings();
  const item = settings.clients.find(({ id }) => id === candidate.clientId);
  expect(item?.carriers.map(([carrier]) => carrier)).toEqual(['cli']);
  expect(settings.runtimes.some((runtime) => runtime.id === service)).toBe(false);
});

it('reuses a single ready client and sends each model lookup and new member to its selected carrier', async () => {
  const carrierRefs = {
    app_server: 'plugin:official.agent-example/example',
    cli: 'plugin:official.agent-example/example-cli',
  };
  const candidate = {
    id: carrierRefs.app_server,
    label: 'Example',
    clientId: 'openai',
    memberCarriers: ['app_server', 'cli'],
    carrierRefs,
    installed: true,
    models: [],
    defaultCarrier: 'app_server',
    supportsNativeTool: true,
  };
  const refs: string[] = [];
  const created: unknown[] = [];
  vi.mocked(apiFetch).mockImplementation(async (path, init) => {
    if (path === '/api/agent-access/v1/detect')
      return Response.json({ readiness: { state: 'ready' }, candidates: [candidate] });
    if (path === '/api/accounts') return Response.json({ providers: [] });
    if (path === '/api/cat-templates') return Response.json({ templates: [template] });
    if (path === '/api/agent-providers/models') {
      refs.push(JSON.parse(String(init?.body)).ref);
      return Response.json({ status: 'configured', models: [{ value: 'local-model', label: 'Local model' }] });
    }
    if (path === '/api/agent-providers') {
      const clients = Object.entries(carrierRefs).map(([carrier, ref]) => ({
        ref,
        available: true,
        clientId: candidate.clientId,
        carriers: [carrier],
        isFirstParty: true,
      }));
      return Response.json({ libraries: [{ clients }] });
    }
    if (path === '/api/cats' && init?.method === 'POST') {
      created.push(JSON.parse(String(init.body)));
      return Response.json({ cat: cats[0] });
    }
    if (path === '/api/cats') return Response.json({ cats: [] });
    throw new Error(String(path));
  });
  const plan = await detectNativeMembers('single-client', false);
  expect(plan.singleClientReuseMode).toBe(true);
  const [runtime] = plan.detectedRuntimes;
  const slot = plan.roleSlots.find((row) => row.selected);
  expect(slot?.form.carrier).toBe('app_server');
  for (const [carrier, ref] of Object.entries(carrierRefs)) {
    const selection = await readQuickStartRoleModels(JSON.stringify({ slot, runtime, carrier, model: 'local-model' }));
    expect(selection.capabilities.modelOptions[0].value).toBe('local-model');
    expect(selection.slot.selectable).toBe(true);
    expect(refs.at(-1)).toBe(ref);
    await createNativeMember(selection.slot, 'single-client');
    expect(created.at(-1)).toMatchObject({
      clientId: 'openai',
      carrier,
      agentProvider: ref,
      configurationSource: 'native_tool',
      defaultModel: 'local-model',
      mcpSupport: true,
    });
  }
  const probeFailed = await readQuickStartRoleModels(
    JSON.stringify({ slot, runtime: { ...runtime, installed: false, nativeReady: false, selectable: false } }),
  );
  expect(probeFailed.capabilities.carrierOptions).toBeUndefined();
  expect(probeFailed.slot.selectable).toBe(false);
  for (const discovery of [
    { capabilities: { carriers: ['cli'] } },
    { capabilities: { carriers: ['app_server', 'cli'] }, supportedCarriers: ['cli'] },
    { supportedCarriers: ['app_server', 'cli'], memberCarriers: ['cli'] },
  ]) {
    const cliOnly = await readQuickStartRoleModels(
      JSON.stringify({ slot, runtime: { ...runtime, ...discovery }, carrier: 'app_server', model: 'local-model' }),
    );
    expect(cliOnly.capabilities.carrierOptions).toBeUndefined();
    expect(cliOnly.slot.form.carrier).toBe('cli');
    expect(refs.at(-1)).toBe(carrierRefs.cli);
    await createNativeMember(cliOnly.slot, 'single-client');
    expect(created.at(-1)).toMatchObject({ carrier: 'cli', agentProvider: carrierRefs.cli });
  }
});

it('shares the policy allocation between the wizard model preview and the created members', async () => {
  const agentRef = 'plugin:official.agent-example/example';
  const candidate = {
    id: agentRef,
    label: 'Example',
    clientId: 'openai' as const,
    memberCarriers: ['app_server'] as const,
    carrierRefs: { app_server: agentRef },
    installed: true,
    models: [],
    defaultCarrier: 'app_server' as const,
    supportsNativeTool: true,
  };
  const policy = {
    preferredClient: 'openai',
    uniqueModels: true,
    modelTiers: [{ endsWith: 'Example' }, { startsWith: 'Alpha-', notEndsWith: 'Example' }, { startsWith: 'Beta-' }],
    fallbackExcludeContains: ['Legacy'],
  };
  const catalog = {
    status: 'live',
    defaultModel: 'Legacy-Max(CloudA)',
    models: [
      { value: 'Legacy-Max(CloudA)', label: 'Legacy Max' },
      { value: 'Beta-5.3-Auto(CloudA)', label: 'Beta Auto' },
      { value: 'Alpha-V4-Flash(CloudB)', label: 'Alpha Cloud B' },
      { value: 'Alpha-V4-Flash-Example', label: 'Alpha Example' },
    ],
  };
  const createdBodies: Record<string, unknown>[] = [];
  vi.mocked(apiFetch).mockImplementation(async (path, init) => {
    const url = String(path);
    if (url === '/api/agent-access/v1/detect')
      return Response.json({ readiness: { state: 'ready' }, candidates: [candidate] });
    if (url === '/api/first-run/team-defaults') return Response.json({ policy });
    if (url === '/api/accounts') return Response.json({ providers: [], projectPath: '/test/project' });
    if (url === '/api/cat-templates') return Response.json({ templates: [template] });
    if (url === '/api/agent-providers/models') return Response.json(catalog);
    if (url === '/api/agent-providers')
      return Response.json({
        libraries: [
          {
            clients: [
              {
                ref: agentRef,
                available: true,
                clientId: candidate.clientId,
                carriers: ['app_server'],
                isFirstParty: true,
              },
            ],
          },
        ],
      });
    if (url === '/api/cats' && init?.method === 'POST') {
      createdBodies.push(JSON.parse(String(init.body)));
      return Response.json({ cat: cats[0] });
    }
    if (url === '/api/cats') return Response.json({ cats: [] });
    throw new Error(String(url));
  });

  const plan = await detectNativeMembers('policy-team', false);
  const selected = plan.roleSlots.filter((slot) => slot.selected);
  expect(selected).toHaveLength(3);
  expect(selected.map((slot) => slot.runtime?.id)).toEqual([agentRef, agentRef, agentRef]);
  expect(selected.map((slot) => slot.teamModelDefault?.index)).toEqual([0, 1, 2]);
  const expected = ['Alpha-V4-Flash-Example', 'Alpha-V4-Flash(CloudB)', 'Beta-5.3-Auto(CloudA)'];
  for (const [index, slot] of selected.entries()) {
    const selection = await readQuickStartRoleModels(JSON.stringify({ slot, runtime: slot.runtime }));
    expect(selection.slot.form.defaultModel).toBe(expected[index]);
    expect(selection.capabilities.modelOptions.map(({ value }) => value)).toEqual([
      'Legacy-Max(CloudA)',
      'Beta-5.3-Auto(CloudA)',
      'Alpha-V4-Flash(CloudB)',
      'Alpha-V4-Flash-Example',
    ]);
    await createNativeMember(selection.slot, 'policy-team');
    expect(createdBodies.at(-1)?.defaultModel).toBe(selection.slot.form.defaultModel);
  }
  expect(createdBodies.map((body) => body.defaultModel)).toEqual(expected);
});

it('uses native readiness and preserves the original create body and idempotency key after a lost reply', async () => {
  const runtimes = [
    {
      id: 'codex',
      label: 'Codex',
      clientId: 'openai',
      installed: true,
      models: [],
      readiness: { status: 'configured', checkedAt: 1 },
    },
    {
      id: 'claude',
      label: 'Claude',
      clientId: 'anthropic',
      installed: true,
      models: [],
      readiness: { status: 'login_required', checkedAt: 1 },
    },
  ];
  let attempts = 0;
  vi.mocked(apiFetch).mockImplementation(async (path, init) => {
    if (path === '/api/agent-access/v1/detect')
      return Response.json({
        readiness: { state: 'ready' },
        candidates: runtimes,
        partialFailures: [{ id: 'broken' }],
      });
    if (init?.method === 'POST') {
      attempts++;
      return attempts === 1
        ? Response.json({ error: 'reply uncertain' }, { status: 503 })
        : Response.json({ cat: { ...cats[0], id: 'native-codex' } });
    }
    if (path === '/api/accounts') return Response.json({ providers: profiles, projectPath: '/test/project' });
    if (path === '/api/cat-templates') return Response.json({ templates: [template] });
    if (path === '/api/cats') return Response.json({ cats: [] });
    throw new Error(String(path));
  });
  const { detectedRuntimes, roleSlots, readiness, partialFailures } = await detectNativeMembers(
    'journey-member-settings',
    true,
  );
  expect(readiness).toEqual({ state: 'ready' });
  expect(partialFailures).toEqual(['broken']);
  expect(apiFetch).toHaveBeenCalledWith(
    '/api/agent-access/v1/detect',
    expect.objectContaining({ method: 'POST', body: '{"refresh":true}' }),
  );
  expect(detectedRuntimes.find((runtime) => runtime.id === 'claude')).toMatchObject({ selectable: false });
  const partner = roleSlots.find((slot) => slot.runtime?.id === 'codex')!;
  expect(partner.selectable).toBe(true);
  expect(partner.form.accountRef).toBe('');
  partner.serviceTier = 'fast';
  await expect(createNativeMember(partner, 'journey-member-settings')).rejects.toThrow('reply uncertain');
  expect(await createNativeMember(partner, 'journey-member-settings')).toMatchObject({ id: 'native-codex' });
  const calls = vi.mocked(apiFetch).mock.calls.filter(([url, init]) => url === '/api/cats' && init?.method === 'POST');
  expect(calls[1]).toEqual(calls[0]);
  expect(calls[1][2]).toEqual({ mutationTimeoutMs: 90_000 });
  expect(calls[1][1]?.headers).toMatchObject({
    'Idempotency-Key': `onboarding:journey-member-settings:role:${partner.creationRequestKey}`,
  });
  expect(JSON.parse(String(calls[1][1]?.body))).toMatchObject({
    configurationSource: 'native_tool',
    clientId: 'openai',
    defaultModel: '',
    cli: { serviceTier: 'fast' },
  });
  expect(JSON.parse(String(calls[1][1]?.body)).accountRef).toBeUndefined();
  expect(refreshCatsNow).toHaveBeenCalledOnce();
});

it('shares only the in-flight adapter directory within one team submission and rechecks on retry', async () => {
  const create = (role: string, journeyId: string) =>
    createNativeMember(
      {
        creationRequestKey: role,
        form: {
          ...initialState(),
          name: role,
          displayName: role,
          mentionPatterns: '@' + role,
          clientId: 'acp',
          carrier: 'acp',
          acpCommand: 'plugin-agent',
          acpAgentProvider: 'plugin:fixture.runner/' + role,
        },
      },
      journeyId,
    );
  const directories = () => vi.mocked(apiFetch).mock.calls.filter(([path]) => path === '/api/agent-providers');
  await Promise.all([create('one', 'team'), create('two', 'team'), create('other', 'another-team')]);
  expect(directories()).toHaveLength(2);
  expect(writes.map(({ body }) => body.agentProvider).sort()).toEqual([
    'plugin:fixture.runner/one',
    'plugin:fixture.runner/other',
    'plugin:fixture.runner/two',
  ]);
  await create('one', 'team');
  expect(directories()).toHaveLength(3);
});

it('renders ready candidates and role slots when three other probes time out', async () => {
  const base = vi.mocked(apiFetch).getMockImplementation()!;
  const runtimes = Array.from({ length: 7 }, (_, index) => ({
    id: `ready-${index}`,
    label: `Ready ${index}`,
    clientId: 'openai',
    installed: true,
    models: [],
    readiness: { status: 'configured', checkedAt: 1 },
  }));
  const partialFailures = Array.from({ length: 3 }, (_, index) => ({
    id: `slow-${index}`,
    reason: 'timeout',
  }));
  vi.mocked(apiFetch).mockImplementation(async (path, init) => {
    if (path === '/api/agent-access/v1/detect')
      return Response.json({
        readiness: { state: 'starting', action: 'retry' },
        candidates: runtimes,
        partialFailures,
      });
    return base(path, init);
  });
  const detected = await detectNativeMembers('journey-partial-timeouts', true);
  expect(detected.readiness).toEqual({ state: 'starting', action: 'retry' });
  expect(detected.partialFailures).toEqual(['slow-0', 'slow-1', 'slow-2']);
  expect(detected.detectedRuntimes).toHaveLength(7);
  expect(detected.detectedRuntimes.every((runtime) => runtime.selectable)).toBe(true);
  expect(detected.roleSlots.length).toBeGreaterThan(0);
  expect(detected.roleSlots.some((slot) => slot.selectable)).toBe(true);
});

it('keeps answered candidates through a starting readiness and partial probe failures', async () => {
  const candidate = {
    id: 'plugin:fixture/ready',
    label: 'Fixture',
    clientId: 'openai',
    installed: true,
    models: [],
    requiresSetup: false,
  };
  vi.mocked(apiFetch).mockImplementation(async (path) => {
    if (path === '/api/agent-access/v1/detect')
      return Response.json({
        readiness: { state: 'starting', action: 'retry' },
        candidates: [candidate],
        partialFailures: [{ id: 'plugin:fixture/slow' }],
      });
    if (path === '/api/accounts') return Response.json({ providers: profiles, projectPath: '/test/project' });
    if (path === '/api/cat-templates') return Response.json({ templates: [template] });
    if (path === '/api/cats') return Response.json({ cats: [] });
    throw new Error(String(path));
  });
  const result = await detectNativeMembers('journey-starting', false);
  expect(result.readiness).toEqual({ state: 'starting', action: 'retry' });
  expect(result.partialFailures).toEqual(['plugin:fixture/slow']);
  expect(result.detectedRuntimes).toHaveLength(1);
  expect(result.roleSlots.length).toBeGreaterThan(0);
  expect(result.roleSlots.every((slot) => slot.runtime?.id === candidate.id)).toBe(true);
  expect(result.roleSlots.some((slot) => slot.selected)).toBe(true);
});

it('keeps readiness distinct from a successful empty probe and skips context IO on failure', async () => {
  vi.mocked(apiFetch)
    .mockResolvedValueOnce(Response.json({ readiness: { state: 'disabled', action: 'enable' }, candidates: [] }))
    .mockResolvedValueOnce(Response.json({ readiness: { state: 'ready' }, candidates: [{ id: 'bad' }] }))
    .mockResolvedValueOnce(Response.json({ error: 'offline' }, { status: 503 }));
  await expect(detectNativeMembers('journey', false)).resolves.toMatchObject({
    readiness: { state: 'disabled', action: 'enable' },
    roleSlots: [],
    detectedRuntimes: [],
    partialFailures: [],
  });
  await expect(detectNativeMembers('journey', true)).resolves.toMatchObject({
    readiness: { state: 'failed', action: 'retry', reason: 'Invalid Agent Access detection response' },
    roleSlots: [],
    detectedRuntimes: [],
  });
  await expect(detectNativeMembers('journey', true)).resolves.toMatchObject({
    readiness: { state: 'failed', action: 'retry', reason: 'HTTP 503' },
    roleSlots: [],
    detectedRuntimes: [],
  });
  expect(vi.mocked(apiFetch).mock.calls.map(([url]) => url)).toEqual(Array(3).fill('/api/agent-access/v1/detect'));
});

it('reads and saves only the library configuration key with the actual plugin lifecycle revision', async () => {
  const profilesValue = JSON.stringify([{ id: 'dsh', name: 'DSH', command: 'dsh', startupArgs: ['acp'] }]);
  const plugin = {
    pluginId: 'clients',
    artifact: 'installed',
    lifecycleRevision: 7,
    configFields: [{ key: 'CLIENTS', kind: 'string', currentValue: profilesValue }],
  };
  vi.mocked(apiFetch).mockImplementation(async () => Response.json({ plugin }));
  const owner = await readMemberClientSettings('clients');
  expect(await saveMemberClientSettings(owner, 'CLIENTS', profilesValue)).toEqual(plugin);
  expect(apiFetch).toHaveBeenCalledWith(
    '/api/plugin-manager/plugins/clients/contributions/configuration',
    expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ expectedRevision: 7, updates: [{ key: 'CLIENTS', value: profilesValue }] }),
    }),
    undefined,
  );
  vi.mocked(apiFetch).mockClear();
  await expect(
    saveMemberClientSettings(
      owner,
      'CLIENTS',
      JSON.stringify([{ id: 'bad id', name: 'X', command: 'dsh', startupArgs: [] }]),
    ),
  ).rejects.toThrow('客户端 ID');
  expect(apiFetch).not.toHaveBeenCalled();
  vi.mocked(apiFetch).mockResolvedValueOnce(Response.json({ error: 'plugin revision conflict' }, { status: 409 }));
  await expect(saveMemberClientSettings(owner, 'CLIENTS', profilesValue)).rejects.toThrow('plugin revision conflict');
  expect(apiFetch).toHaveBeenCalledOnce();
});

it('permutes only visible member slots and awaits the existing ordering owner', async () => {
  const order = ['a', 'hidden-a', 'b', 'hidden-b', 'c'].map((id) => ({ ...cats[0], id }));
  let done!: () => void;
  vi.mocked(saveCatOrder).mockReturnValue(
    new Promise<void>((resolve) => {
      done = resolve;
    }),
  );
  let resolved = false;
  const save = saveMemberOrder(['c', 'a', 'b'], order).then(() => {
    resolved = true;
  });
  expect(saveCatOrder).toHaveBeenCalledWith(['c', 'hidden-a', 'a', 'hidden-b', 'b']);
  expect(resolved).toBe(false);
  done();
  await save;
  expect(resolved).toBe(true);
  await expect(saveMemberOrder(['a', 'a'], order)).rejects.toThrow('members.loadError');
});

it('uses real templates without changing an uploaded avatar, including blank', async () => {
  const form = { ...initialState(), avatar: '/uploads/avatar.png' };
  const chosen = await pickMemberTemplate('maine', form, cats);
  expect(chosen).toMatchObject({
    name: 'Maine',
    clientId: 'openai',
    avatar: form.avatar,
    defaultModel: '',
    accountRef: '',
  });
  expect(await pickMemberTemplate('blank', chosen, cats)).toMatchObject({ name: '', avatar: form.avatar });
  await expect(pickMemberTemplate('missing', form, cats)).rejects.toThrow('memberNew.templatesError');
});

it('derives account options from real account families and exposes only actual carrier choices', async () => {
  const data = await readMemberSettings();
  expect(data.clients.find((client) => client.id === 'openai')?.accounts).toEqual(['oauth-one', 'api-one']);
  expect(data.clients.find((client) => client.id === 'openai')?.carriers).toContainEqual(['app_server', 'App Server']);
  expect(data.templates).toEqual([template]);
  expect(data.clients.find((client) => client.id === 'google')?.acpMaxDefault).toBe(3);
  expect(data.clients.find((client) => client.id === 'acp')?.acpMaxDefault).toBe(20);
});

it('projects loaded adapters as new choices and keeps legacy clients available for existing members only', async () => {
  const base = vi.mocked(apiFetch).getMockImplementation()!;
  const active = 'plugin:fixture.native/cli';
  const inactive = 'plugin:fixture.disabled/cli';
  vi.mocked(apiFetch).mockImplementation(async (path, init) => {
    if (path === '/api/agent-access/v1/clients')
      return Response.json({
        windowsPluginOnlyRouting: true,
        clients: [
          { id: 'openai', label: 'Saved Codex' },
          { id: 'kimi', label: 'Inactive directory client' },
        ],
      });
    if (path === '/api/agent-providers')
      return Response.json({
        libraries: [
          {
            clients: [
              { ref: active, name: 'Native fixture', available: true, clientId: 'new-native', carriers: ['cli'] },
            ],
          },
          {
            clients: [
              { ref: inactive, name: 'Retired fixture', available: false, clientId: 'kimi', carriers: ['cli'] },
            ],
          },
        ],
      });
    return base(path, init);
  });
  const result = await readMemberSettings();
  expect(
    result.clients.map(({ id, label, carriers, historicalOnly }) => ({ id, label, carriers, historicalOnly })),
  ).toEqual([
    { id: 'new-native', label: 'Native fixture', carriers: [['cli', 'CLI']], historicalOnly: false },
    { id: 'openai', label: 'Saved Codex', carriers: [], historicalOnly: true },
  ]);
});

it('uses declared transport, model and effort options and disables Fast when that model does not support it', async () => {
  const read = vi.mocked(apiFetch).getMockImplementation()!;
  const ref = 'plugin:sample.runner/example';
  vi.mocked(apiFetch).mockImplementation(async (path, init) => {
    if (path === '/api/cats' && !init?.method) return Response.json({ cats: [] });
    if (path === '/api/agent-access/v1/detect')
      return Response.json({
        readiness: { state: 'ready' },
        candidates: [{ id: ref, label: 'Sample', clientId: 'acp', installed: true, models: [] }],
      });
    if (path === '/api/agent-providers/models')
      return Response.json({
        status: 'live',
        defaultModel: 'ready',
        effortOptions: [{ value: 'high', label: 'High' }],
        models: [
          {
            value: 'ready',
            label: 'Ready',
            serviceTiers: ['standard', 'fast'],
            efforts: [{ value: 'high', label: 'High' }],
          },
          { value: 'other', label: 'Other', serviceTiers: ['standard'] },
        ],
      });
    return read(path, init);
  });
  const { roleSlots, detectedRuntimes } = await detectNativeMembers('journey', false);
  const runtime = {
    ...detectedRuntimes[0]!,
    capabilities: { carriers: ['acp' as const, 'cli' as const], serviceTiers: ['standard' as const, 'fast' as const] },
    configuredModel: 'ready',
  };
  const current = await readQuickStartRoleModels(JSON.stringify({ slot: roleSlots[0], runtime, carrier: 'cli' }));
  expect(current.slot.form).toMatchObject({ carrier: 'cli', defaultModel: '', cliEffort: '' });
  expect(current.capabilities.defaultModelLabel).toBe('ready');
  expect(current.capabilities.effortOptions).toEqual([{ value: 'high', label: 'High' }]);
  expect(current.capabilities.speed?.options.map(({ value }) => value)).toContain('fast');
  const switched = await readQuickStartRoleModels(
    JSON.stringify({
      slot: { ...current.slot, serviceTier: 'fast' },
      runtime,
      model: 'other',
    }),
  );
  expect(switched.slot.serviceTier).toBeUndefined();
  expect(switched.capabilities.speed?.fastDisabledReason).toBe(true);
  expect(switched.capabilities.effortOptions).toBeNull();
  expect(switched.slot.form.defaultModel).toBe('other');
});

it('recommends the usable native carrier and retains explicit authenticated choices', async () => {
  const runtime = {
    id: 'example',
    clientId: 'anthropic',
    label: 'Client',
    installed: true,
    nativeReady: true,
    selectable: true,
    defaultCarrier: 'sdk',
    supportedCarriers: ['sdk', 'cli'],
    supportsNativeTool: { sdk: false, cli: true },
    models: ['ready'],
    accounts: [{ id: 'gateway', label: 'Gateway', models: ['ready'], requiresModel: true }],
  };
  const slot = { id: 'maker', selected: true, selectable: true, form: initialState() };
  const readBinding = (changes = {}) => readQuickStartRoleModels(JSON.stringify({ slot, runtime, ...changes }));
  expect((await readBinding()).slot).toMatchObject({
    form: { carrier: 'cli', configurationSource: 'native_tool', accountRef: '' },
    selectable: true,
  });
  const explicitSdk = await readBinding({ carrier: 'sdk' });
  expect(explicitSdk.slot).toMatchObject({
    form: { carrier: 'sdk', configurationSource: 'native_tool', accountRef: '' },
    selectable: false,
  });
  expect(explicitSdk.capabilities.carrierOptions?.map(({ value }) => value)).toEqual(['sdk', 'cli']);
  expect((await readBinding({ carrier: 'sdk', accountRef: 'gateway', model: 'ready' })).slot).toMatchObject({
    form: { carrier: 'sdk', configurationSource: 'managed_account', accountRef: 'gateway' },
    selectable: true,
  });
  const native = await readQuickStartRoleModels(
    JSON.stringify({
      slot: { ...slot, initialModelIndex: 0 },
      runtime: { ...runtime, requiresExplicitModel: true, configuredModel: 'ready', models: ['other', 'ready'] },
    }),
  );
  expect(native.slot).toMatchObject({ form: { carrier: 'cli', defaultModel: 'ready' }, selectable: true });
  const changed = await readQuickStartRoleModels(
    JSON.stringify({
      slot: { ...native.slot, selected: false },
      runtime: {
        ...runtime,
        id: 'second',
        requiresExplicitModel: true,
        configuredModel: 'next',
        models: ['old', 'next'],
      },
    }),
  );
  expect(changed.slot).toMatchObject({ selected: false, form: { defaultModel: 'next' }, selectable: true });
  expect((await readBinding({ slot: changed.slot, runtime: changed.slot.runtime, model: '' })).slot.selectable).toBe(
    false,
  );
});

it('uses catalog service tiers for custom models and hides Fast controls for managed accounts', async () => {
  const read = vi.mocked(apiFetch).getMockImplementation()!;
  const ref = 'plugin:sample.runner/example';
  vi.mocked(apiFetch).mockImplementation(async (path, init) => {
    if (path === '/api/cats' && !init?.method) return Response.json({ cats: [] });
    if (path === '/api/agent-access/v1/detect')
      return Response.json({
        readiness: { state: 'ready' },
        candidates: [{ id: ref, label: 'Sample', clientId: 'acp', installed: true, models: [] }],
      });
    if (path === '/api/agent-providers/models')
      return Response.json({
        status: 'live',
        defaultModel: 'default',
        serviceTiers: ['standard', 'fast'],
        models: [{ value: 'default', label: 'Default', serviceTiers: ['standard'] }],
      });
    return read(path, init);
  });
  const { roleSlots, detectedRuntimes } = await detectNativeMembers('journey', false);
  const runtime = {
    ...detectedRuntimes[0]!,
    nativeReady: true,
    capabilities: { carriers: ['acp' as const, 'cli' as const], serviceTiers: ['standard' as const] },
    accounts: [{ id: 'managed', label: 'Managed', models: [], requiresModel: false }],
  };
  const custom = await readQuickStartRoleModels(
    JSON.stringify({ slot: roleSlots[0], runtime, carrier: 'cli', model: 'custom-model', customModel: true }),
  );
  expect(custom.capabilities.speed?.options.map(({ value }) => value)).toContain('fast');
  expect(custom.capabilities.speed?.fastDisabledReason).toBe(false);

  const managed = await readQuickStartRoleModels(
    JSON.stringify({
      slot: {
        ...custom.slot,
        form: { ...custom.slot.form, accountRef: 'managed' },
        serviceTier: 'fast',
      },
      runtime,
      carrier: 'cli',
      accountRef: 'managed',
    }),
  );
  expect(managed.capabilities.speed).toBeUndefined();
  expect(managed.slot.serviceTier).toBeUndefined();
});

it('prefers runtime.defaultCarrier and exposes the catalog default service tier label', async () => {
  const read = vi.mocked(apiFetch).getMockImplementation()!;
  const ref = 'plugin:sample.runner/example';
  vi.mocked(apiFetch).mockImplementation(async (path, init) => {
    if (path === '/api/cats' && !init?.method) return Response.json({ cats: [] });
    if (path === '/api/agent-access/v1/detect')
      return Response.json({
        readiness: { state: 'ready' },
        candidates: [{ id: ref, label: 'Sample', clientId: 'acp', installed: true, models: [] }],
      });
    if (path === '/api/agent-providers/models')
      return Response.json({
        status: 'live',
        defaultModel: 'ready',
        defaultServiceTier: 'fast',
        defaultServiceTierLabel: '极速',
        serviceTiers: ['standard', 'fast'],
        models: [{ value: 'ready', label: 'Ready', serviceTiers: ['standard', 'fast'] }],
      });
    return read(path, init);
  });
  const { roleSlots, detectedRuntimes } = await detectNativeMembers('journey', false);
  const runtime = {
    ...detectedRuntimes[0]!,
    defaultCarrier: 'acp' as const,
    capabilities: { carriers: ['cli' as const, 'acp' as const], serviceTiers: ['standard' as const, 'fast' as const] },
  };
  // A freshly assigned role has no prior runtime/carrier binding: the adapter default wins over
  // the array order. An existing same-runtime selection keeps what the owner chose.
  const result = await readQuickStartRoleModels(
    JSON.stringify({ slot: { ...roleSlots[0], runtime: undefined }, runtime }),
  );
  expect(result.slot.form.carrier).toBe('acp');
  expect(result.capabilities.defaultServiceTier).toBe('fast');
  expect(result.capabilities.defaultServiceTierLabel).toBe('极速');
  const catalogCall = vi.mocked(apiFetch).mock.calls.find(([path]) => path === '/api/agent-providers/models');
  expect(JSON.parse(String(catalogCall?.[1]?.body))).toMatchObject({ ref });
});

it('keeps the signed AGY plugin launcher and chosen model on a native member create and alias edit', async () => {
  const ref = 'plugin:official.agent-agy/agy';
  const read = vi.mocked(apiFetch).getMockImplementation()!;
  vi.mocked(apiFetch).mockImplementation(async (path, init) => {
    if (path === '/api/agent-providers')
      return Response.json({
        libraries: [{ clients: [{ ref, available: true, clientId: 'google', carriers: ['acp'], isFirstParty: true }] }],
      });
    return read(path, init);
  });
  const { blank } = await readMemberSettings();
  const saved = await saveMember(
    {
      ...blank,
      clientId: 'google',
      carrier: 'acp',
      acpAgentProvider: ref,
      acpCommand: 'plugin-agent',
      acpStartupArgs: '',
      defaultModel: 'gemini-4-neon-high',
      name: 'Notes',
      roleDescription: 'notes',
      mentionPatterns: '@notes',
    },
    null,
    undefined,
  );
  expect(writes.at(-1)?.body).toMatchObject({
    agentProvider: ref,
    configurationSource: 'native_tool',
    acp: { command: 'plugin-agent', startupArgs: [] },
    defaultModel: 'gemini-4-neon-high',
  });
  expect(writes.at(-1)?.body).not.toHaveProperty('agyProfile');
  expect(writes.at(-1)?.body).not.toHaveProperty('accountRef');
  const cat = { ...saved, accountRef: undefined };
  await saveMember({ ...initialState(cat), mentionPatterns: '@alias' }, cat, cat.configurationRevision);
  expect(writes.at(-1)?.body).toMatchObject({ mentionPatterns: ['@alias'] });
  for (const key of ['agyProfile', 'accountRef', 'acp', 'agentProvider', 'defaultModel'])
    expect(writes.at(-1)?.body).not.toHaveProperty(key);
});

it('requires a replacement personal OAuth before saving an AGY profile whose account was cleared', async () => {
  const ref = 'plugin:official.agent-agy/agy';
  const google = { ...profiles[0], id: 'personal', clientId: 'google', builtin: false };
  const read = vi.mocked(apiFetch).getMockImplementation()!;
  vi.mocked(apiFetch).mockImplementation(async (path, init) => {
    if (path === '/api/accounts') return Response.json({ providers: [google], projectPath: '/test/project' });
    if (path === '/api/agent-providers')
      return Response.json({
        libraries: [{ clients: [{ ref, available: true, clientId: 'google', carriers: ['acp'], isFirstParty: true }] }],
      });
    return read(path, init);
  });
  const cat = {
    ...cats[0],
    clientId: 'google',
    carrier: 'acp' as const,
    agentProvider: ref,
    configurationSource: 'managed_account' as const,
    accountRef: google.id,
    defaultModel: 'gemini-4-neon-high',
    acp: { command: 'G:/custom/agy.exe', startupArgs: ['acp'] },
    agyProfile: {
      enabled: true,
      carrier: 'acp' as const,
      profileId: 'existing',
      model: 'gemini-4-neon-high',
      trustedWorkspaces: ['G:/explicit'],
    },
  };
  const form = {
    ...initialState(cat),
    nickname: 'Edited',
    accountRef: '',
    configurationSource: 'native_tool' as const,
  };
  await expect(saveMember(form, cat, cat.configurationRevision)).rejects.toThrow(/个人 OAuth.*选择账号/);
  await expect(saveMember(form, null, undefined)).rejects.toThrow(/个人 OAuth.*选择账号/);
  expect(writes).toHaveLength(0);
  await saveMember(
    { ...form, accountRef: google.id, configurationSource: 'managed_account' },
    cat,
    cat.configurationRevision,
  );
  expect(writes.at(-1)?.body).toEqual({ nickname: 'Edited', expectedRevision: cat.configurationRevision });
  const legacy = { ...cat, accountRef: undefined, configurationSource: 'native_tool' as const };
  await saveMember({ ...initialState(legacy), nickname: 'Legacy' }, legacy, legacy.configurationRevision);
  expect(writes.at(-1)?.body).toEqual({ nickname: 'Legacy', expectedRevision: legacy.configurationRevision });
});

it('resolves the personal OAuth model and current workspace for an explicitly enabled AGY profile', async () => {
  const ref = 'plugin:official.agent-agy/agy';
  const google = { ...profiles[0], id: 'personal', clientId: 'google', builtin: false };
  const read = vi.mocked(apiFetch).getMockImplementation()!;
  vi.mocked(apiFetch).mockImplementation(async (path, init) => {
    if (path === '/api/accounts') return Response.json({ providers: [google], projectPath: '/test/project' });
    if (path === '/api/agent-providers/models') {
      expect(JSON.parse(String(init?.body))).toMatchObject({ ref, accountRef: google.id });
      return Response.json({ defaultModel: 'gemini-native-high', models: [{ value: 'gemini-native-high' }] });
    }
    return read(path, init);
  });
  const { blank } = await readMemberSettings();
  await saveMember(
    {
      ...blank,
      clientId: 'google',
      carrier: 'acp',
      acpAgentProvider: ref,
      agyAcpEnabled: true,
      acpCommand: 'agy',
      acpStartupArgs: 'acp',
      accountRef: google.id,
      configurationSource: 'managed_account',
      name: 'Project helper',
      roleDescription: 'notes',
      mentionPatterns: '@helper',
    },
    null,
    undefined,
  );
  expect(writes.at(-1)?.body).toMatchObject({
    agentProvider: ref,
    accountRef: google.id,
    acp: { command: 'agy', startupArgs: ['acp'] },
    mentionPatterns: ['@helper'],
    agyProfile: {
      carrier: 'acp',
      model: 'gemini-native-high',
      autoApprove: false,
      trustedWorkspaces: ['/test/project'],
    },
  });
});

it('creates the probed AGY member with its chosen model and effort and the current project as a restricted workspace', async () => {
  const read = vi.mocked(apiFetch).getMockImplementation()!;
  vi.mocked(apiFetch).mockImplementation(async (path, init) => {
    if (path === '/api/cats' && !init?.method) return Response.json({ cats: [] });
    if (path === '/api/agent-access/v1/detect')
      return Response.json({
        readiness: { state: 'ready' },
        candidates: [
          {
            id: 'agy-native',
            label: 'AGY Native',
            clientId: 'google',
            agyCarrier: 'native',
            installed: true,
            models: [],
            requiresSetup: false,
            requiresExplicitModel: true,
            capabilities: { effortOptions: [{ value: 'high', label: 'High' }] },
          },
        ],
      });
    return read(path, init);
  });
  const { roleSlots, detectedRuntimes } = await detectNativeMembers('journey', false);
  const { slot } = await readQuickStartRoleModels(
    JSON.stringify({ slot: roleSlots[0], runtime: detectedRuntimes[0], model: 'gemini-native' }),
  );
  expect(slot.selectable).toBe(true);
  slot.form.cliEffort = 'high';
  await createNativeMember(slot, 'journey');
  expect(writes.at(-1)?.body).toMatchObject({
    defaultModel: 'gemini-native',
    cli: { effort: 'high' },
    agyProfile: { carrier: 'native', model: 'gemini-native', autoApprove: false, trustedWorkspaces: ['/test/project'] },
  });
});

it('writes member changes with revision and account-derived service tier, without a credential setting', async () => {
  const cat = cats[0],
    form = { ...initialState(cat), nickname: 'New', codexSpeed: 'fast' as const };
  await saveMember(form, cat, 'rev-1', { sandboxMode: 'read-only', approvalPolicy: 'never', baseline: codexBaseline });
  expect(
    vi.mocked(apiFetch).mock.calls.find(([path, init]) => path === '/api/cats/codex' && init?.method === 'PATCH')?.[2],
  ).toEqual({
    mutationTimeoutMs: 90_000,
  });
  expect(writes.find((write) => write.path === '/api/cats/codex')).toMatchObject({
    path: '/api/cats/codex',
    body: { nickname: 'New', expectedRevision: 'rev-1', cli: { serviceTier: 'fast' } },
  });
  expect(writes.filter((write) => write.path === '/api/config')).toEqual([
    { path: '/api/config', body: { key: 'cli.codexSandboxMode', value: 'read-only', expectedRevision: 'sandbox-1' } },
    { path: '/api/config', body: { key: 'cli.codexApprovalPolicy', value: 'never', expectedRevision: 'approval-1' } },
  ]);
  expect(refreshCatsNow).toHaveBeenCalledOnce();
  writes = [];
  await expect(saveMember(form, cat, 'old')).rejects.toThrow('runtime.readError');
  expect(writes).toEqual([]);
});

it('separates managed Native OAuth from personal ACP OAuth and reads the saved Owner binding back', async () => {
  const ref = 'plugin:official.agent-agy/agy';
  const managed = {
    ...profiles[0],
    id: 'agy-managed',
    clientId: 'google',
    builtin: false,
    agy: { storage: 'cli_file' },
    agyLoginStatus: 'ready',
  };
  const native = { ...managed, id: 'agy-native', syntheticNative: true };
  const wrongClient = { ...managed, id: 'agy-wrong-client', clientId: 'openai' };
  const wrongAuth = { ...managed, id: 'agy-key', authType: 'api_key' };
  const google = { ...profiles[0], id: 'google-personal', clientId: 'google', builtin: false };
  const original = vi.mocked(apiFetch).getMockImplementation();
  if (!original) throw new Error('Missing Owner fixture');
  vi.mocked(apiFetch).mockImplementation((url, init) =>
    String(url) === '/api/accounts'
      ? Promise.resolve(
          Response.json({
            providers: [...profiles, managed, native, wrongClient, wrongAuth, google],
            projectPath: '/test/project',
          }),
        )
      : original(url, init),
  );
  const meta = await readMemberSettings();
  const client = meta.clients.find((row) => row.id === 'acp');
  expect(client).toHaveProperty(['accountsByAgentProvider', ref], [managed.id]);
  expect(client?.accounts).toContain(google.id);
  expect(client?.accounts).not.toContain(managed.id);
  const googleClient = meta.clients.find((row) => row.id === 'google');
  expect(googleClient?.accounts).toContain(managed.id);
  expect(googleClient).toHaveProperty(['accountsByAgentProvider', ref], [google.id]);
  const form = {
    ...initialState(cats[0]),
    catId: 'agy-fixture',
    clientId: 'acp' as const,
    carrier: 'acp' as const,
    configurationSource: 'managed_account' as const,
    acpAgentProvider: ref,
    acpCommand: 'plugin-agent',
    acpStartupArgs: '',
    accountRef: managed.id,
  };
  await expect(
    saveMember({ ...form, acpAgentProvider: `${ref}-other` }, cats[0], cats[0].configurationRevision),
  ).rejects.toThrow('runtime.readError');
  await expect(saveMember({ ...form, accountRef: google.id }, cats[0], cats[0].configurationRevision)).rejects.toThrow(
    'runtime.readError',
  );
  await expect(
    saveMember(
      { ...form, clientId: 'google', agyAcpEnabled: true, accountRef: native.id },
      cats[0],
      cats[0].configurationRevision,
    ),
  ).rejects.toThrow('runtime.readError');
  expect(writes).toHaveLength(0);
  const saved = await saveMember(form, null, undefined);
  expect(writes.at(-1)?.body).toMatchObject({
    clientId: 'acp',
    carrier: 'acp',
    configurationSource: 'managed_account',
    agentProvider: ref,
    accountRef: managed.id,
    acp: { command: 'plugin-agent', startupArgs: [] },
  });
  expect(initialState(saved)).toMatchObject({
    clientId: 'acp',
    carrier: 'acp',
    configurationSource: 'managed_account',
    acpAgentProvider: ref,
    accountRef: managed.id,
  });

  const unbound = {
    ...cats[0],
    clientId: 'acp',
    carrier: 'acp' as const,
    configurationSource: 'native_tool' as const,
    accountRef: undefined,
    defaultModel: 'gemini-native',
    cli: { command: 'agy', outputFormat: 'stream-json' as const, effort: 'high' },
    acp: { command: 'plugin-agent', startupArgs: [], transport: 'stdio' as const },
  };
  await saveMember(
    { ...initialState(unbound), configurationSource: 'managed_account', acpAgentProvider: ref, accountRef: managed.id },
    unbound,
    unbound.configurationRevision,
  );
  expect(writes.at(-1)?.body).toMatchObject({
    accountRef: managed.id,
    agentProvider: ref,
    configurationSource: 'managed_account',
  });
  expect(writes.at(-1)?.body).not.toHaveProperty('cli');
  expect(writes.at(-1)?.body).not.toHaveProperty('defaultModel');

  const savedGoogle = {
    ...unbound,
    clientId: 'google',
    agyProfile: {
      enabled: true,
      carrier: 'acp' as const,
      profileId: 'browser-fixture',
      model: unbound.defaultModel,
      trustedWorkspaces: ['/test/project'],
      autoApprove: false,
    },
    acp: { command: 'agy', startupArgs: ['acp'], transport: 'stdio' as const },
  };
  await saveMember(
    {
      ...initialState(savedGoogle),
      configurationSource: 'managed_account',
      acpAgentProvider: ref,
      accountRef: google.id,
    },
    savedGoogle,
    savedGoogle.configurationRevision,
  );
  expect(writes.at(-1)?.body).toMatchObject({ accountRef: google.id, agentProvider: ref });
  expect(writes.at(-1)?.body).not.toHaveProperty('cli');
  expect(writes.at(-1)?.body).not.toHaveProperty('acp');
  expect(writes.at(-1)?.body).not.toHaveProperty('agyProfile');
});

it.each([
  ['plugin:official.agent-claude-code/claude-sdk', 'anthropic', 'sdk', 'api-one'],
  ['plugin:official.agent-codex/codex-app-server', 'openai', 'app_server', 'oauth-one'],
  ['plugin:official.agent-opencode/opencode-run-json', 'opencode', 'cli', ''],
  ['plugin:dev.kimi/cli', 'kimi', 'cli', ''],
] as const)('binds the existing member to %s without replacing its runtime or account', async (ref, clientId, carrier, accountRef) => {
  const isFirstParty = ref !== 'plugin:dev.kimi/cli';
  const base = vi.mocked(apiFetch).getMockImplementation()!;
  vi.mocked(apiFetch).mockImplementation((path, init) =>
    path === '/api/agent-providers'
      ? Promise.resolve(
          Response.json({
            libraries: [
              {
                clients: [
                  {
                    ref,
                    name: 'Standalone client',
                    available: true,
                    clientId,
                    carriers: [carrier],
                    isFirstParty,
                    protocolVersion: 2,
                  },
                ],
              },
            ],
            implicitBindings: isFirstParty ? [{ ref, clientId, carrier }] : [],
          }),
        )
      : base(path, init),
  );
  const member = {
    ...cats[0],
    clientId,
    carrier,
    accountRef,
    configurationSource: accountRef ? ('managed_account' as const) : ('native_tool' as const),
    mcpSupport: false,
    defaultModel: 'saved-model',
  };
  const settings = await readMemberSettings();
  expect(settings.implicitBindings).toEqual(isFirstParty ? [{ ref, clientId, carrier }] : []);
  const runtime = settings.runtimes.find((row) => row.id === ref);
  expect(runtime?.form).toMatchObject({ clientId, carrier, acpAgentProvider: ref });
  expect(runtime?.acp).toBeUndefined();
  await saveMember({ ...initialState(member), acpAgentProvider: ref }, member, member.configurationRevision);
  expect(writes).toEqual([
    { path: '/api/cats/' + member.id, body: { expectedRevision: member.configurationRevision, agentProvider: ref } },
  ]);
});

it('does not advance the member revision when client settings fail, and does not rewrite the member for client-only changes', async () => {
  const cat = cats[0],
    form = initialState(cat);
  rejectWrite = true;
  await expect(
    saveMember({ ...form, nickname: 'New' }, cat, 'rev-1', {
      sandboxMode: 'read-only',
      approvalPolicy: 'never',
      baseline: codexBaseline,
    }),
  ).rejects.toThrow('owner refused');
  expect(writes.map((row) => row.path)).toEqual(['/api/cats/codex']);
  expect(refreshCatsNow).not.toHaveBeenCalled();
  rejectWrite = false;
  writes = [];
  await saveMember(form, cat, 'rev-1', { sandboxMode: 'read-only', approvalPolicy: 'never', baseline: codexBaseline });
  expect(writes.every((row) => row.path === '/api/config')).toBe(true);
  expect(refreshCatsNow).toHaveBeenCalledOnce();
});

it('retains an acknowledged member revision when an attached config write fails, then retries only that stage', async () => {
  const original = cats[0],
    form = { ...initialState(original), nickname: 'Saved member' };
  const current = { ...original, nickname: 'Saved member', configurationRevision: 'rev-2' };
  const base = vi.mocked(apiFetch).getMockImplementation()!;
  let rejectConfig = true;
  vi.mocked(apiFetch).mockImplementation(async (path, init) => {
    if (init?.method === 'PATCH' && path === '/api/cats/codex') return Response.json({ cat: current });
    if (init?.method === 'PATCH' && path === '/api/config')
      return rejectConfig ? Response.json({ error: 'settings refused' }, { status: 503 }) : Response.json({ ok: true });
    return base(path, init);
  });
  const shared = { sandboxMode: 'read-only', approvalPolicy: 'never', baseline: codexBaseline } as const;
  await expect(saveMember(form, original, 'rev-1', shared)).rejects.toThrow('settings refused');
  expect(refreshCatsNow).toHaveBeenCalledOnce();
  rejectConfig = false;
  await expect(saveMember(form, original, 'rev-2', shared)).resolves.toMatchObject({ configurationRevision: 'rev-2' });
  const memberWrites = vi
    .mocked(apiFetch)
    .mock.calls.filter(([path, init]) => path === '/api/cats/codex' && init?.method === 'PATCH');
  expect(memberWrites).toHaveLength(1);
  expect(JSON.parse(String(memberWrites[0][1]?.body))).toMatchObject({
    expectedRevision: 'rev-1',
    nickname: 'Saved member',
  });
  expect(refreshCatsNow).toHaveBeenCalledTimes(2);
});

it('checks an uncertain create before retrying and adopts its original member without creating another one', async () => {
  const form = { ...initialState(cats[0]), catId: 'created-member' },
    accepted = { ...cats[0], id: form.catId, configurationRevision: 'created-revision' },
    updates: MemberSaveUpdate[] = [],
    base = vi.mocked(apiFetch).getMockImplementation()!;
  let readable = false;
  vi.mocked(apiFetch).mockImplementation(async (path, init) => {
    if (path === '/api/cats' && init?.method === 'POST') throw new Error('reply lost');
    if (path === '/api/cats') {
      if (!readable) throw new Error('read unavailable');
      return Response.json({ cats: [accepted] });
    }
    return base(path, init);
  });
  const changed = (update: MemberSaveUpdate) => updates.push(update);
  await expect(saveMember(form, null, undefined, undefined, changed)).rejects.toThrow('reply lost');
  expect(updates.at(-1)).toMatchObject({
    state: 'idle',
    error: 'member_write_unconfirmed',
    draft: { pendingWrite: { catId: form.catId, create: true } },
  });
  updates.length = 0;
  await expect(saveMember(form, null, undefined, undefined, changed)).rejects.toThrow('read unavailable');
  expect(updates.map((update) => update.state)).toEqual(['checking', 'idle']);
  expect(updates.at(-1)?.error).toBe('member_write_unavailable');
  readable = true;
  updates.length = 0;
  await expect(saveMember(form, null, undefined, undefined, changed)).resolves.toEqual(accepted);
  expect(updates[0].state).toBe('checking');
  expect(updates.at(-1)).toMatchObject({ state: 'idle', error: '', draft: { baseline: accepted } });
  expect(updates.at(-1)?.draft.pendingWrite).toBeUndefined();
  expect(
    vi.mocked(apiFetch).mock.calls.filter(([path, init]) => path === '/api/cats' && init?.method === 'POST'),
  ).toHaveLength(1);
  expect(refreshCatsNow).toHaveBeenCalledOnce();
  expect(sessionStorage.length).toBe(0);
});

it('recovers an unconfirmed legacy draft without replaying its lost plugin reference', async () => {
  const ref = 'plugin:local.agent-codex-app-server-candidate/codex-app-server';
  const form = {
    ...initialState(cats[0]),
    catId: 'returning-member',
    acpAgentProvider: ref,
    accountBindingMode: 'follow' as const,
    mcpSupport: false,
  };
  const base = vi.mocked(apiFetch).getMockImplementation()!;
  vi.mocked(apiFetch).mockImplementation(async (path, init) => {
    if (path === '/api/cats' && init?.method === 'POST') throw new Error('reply lost');
    return base(path, init);
  });
  await expect(saveMember(form, null, undefined)).rejects.toThrow('reply lost');
  const key = sessionStorage.key(0)!;
  const draft = JSON.parse(sessionStorage.getItem(key)!);
  delete draft.pendingWrite.payload.agentProvider;
  sessionStorage.setItem(key, JSON.stringify(draft));
  await expect(saveMember(form, null, undefined)).rejects.toThrow('重新选择插件');
  const recovered = JSON.parse(sessionStorage.getItem(key)!);
  expect(recovered.form.acpAgentProvider).toBe(ref);
  expect(recovered.pendingWrite).toBeUndefined();
  expect(vi.mocked(apiFetch).mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
});

it.each([
  { fields: { roleDescription: '' }, message: '角色描述不能为空' },
  { fields: { roleDescription: ' \n ' }, message: '角色描述不能为空' },
  { fields: { name: ' ', displayName: '' }, message: '成员名称不能为空' },
  { fields: { mentionPatterns: ' , \n, ' }, message: '至少添加 1 个 @ 名字。' },
  { fields: { colorPrimary: ' ' }, message: '代表色不能为空' },
  { fields: { colorSecondary: '' }, message: '代表色不能为空' },
])('blocks empty required member fields $fields before PATCH or POST', async ({ fields, message }) => {
  const cat = cats[0];
  const form = { ...initialState(cat), ...fields };
  const updates: MemberSaveUpdate[] = [];
  await expect(
    saveMember(form, cat, cat.configurationRevision, undefined, (update) => updates.push(update)),
  ).rejects.toThrow(message);
  expect(updates.at(-1)).toMatchObject({ state: 'idle', error: message });
  expect(updates.at(-1)?.draft.pendingWrite).toBeUndefined();
  await expect(saveMember({ ...form, catId: 'new-member' }, null, undefined)).rejects.toThrow(message);
  expect(writes).toEqual([]);
  expect(refreshCatsNow).not.toHaveBeenCalled();
});

it('allows the default avatar on create but blocks an explicit empty avatar on edit', async () => {
  const cat = { ...cats[0], avatar: '/avatars/original.png' };
  const form = { ...initialState(cat), avatar: ' ', displayName: '' };
  await expect(saveMember(form, cat, cat.configurationRevision)).rejects.toThrow('头像路径不能为空');
  expect(writes).toEqual([]);
  await saveMember({ ...form, catId: 'new-member' }, null, undefined);
  expect(writes).toMatchObject([{ path: '/api/cats', body: { displayName: cat.name, avatar: '' } }]);
});

it('can clear optional profile text without resubmitting missing legacy role or handles', async () => {
  const cat = { ...cats[0], roleDescription: '', mentionPatterns: [], personality: 'quiet', nickname: 'C' };
  await saveMember({ ...initialState(cat), nickname: '', personality: '' }, cat, cat.configurationRevision);
  expect(writes).toEqual([
    {
      path: `/api/cats/${cat.id}`,
      body: { nickname: '', personality: '', expectedRevision: cat.configurationRevision },
    },
  ]);
});

it('keeps failed owner writes failed without publishing success, and creates via the real endpoint', async () => {
  const form = { ...initialState(cats[0]), catId: 'new-member' };
  rejectWrite = true;
  await expect(saveMember(form, null, undefined)).rejects.toThrow('owner refused');
  expect(refreshCatsNow).not.toHaveBeenCalled();
  rejectWrite = false;
  await saveMember(form, null, undefined);
  expect(writes.at(-1)).toMatchObject({ path: '/api/cats', body: { catId: 'new-member' } });
});

it('uses the co-creator receipt and preserves the owner secondary color without a second control', async () => {
  const owner = {
    name: 'Owner',
    aliases: ['O'],
    mentionPatterns: ['@o'],
    avatar: '/uploads/o.png',
    color: { primary: '#112233', secondary: '#aabbcc' },
  };
  await saveOwner(owner);
  expect(writes[0]).toEqual({ path: '/api/config/co-creator', body: owner });
  expect(primeCoCreatorConfigCache).toHaveBeenCalledWith(owner);
  await setMemberAvailable(cats[0], false);
  expect(writes[1]).toEqual({ path: '/api/cats/codex', body: { available: false, expectedRevision: 'rev-1' } });
});

it.each([
  ['plugin:official.agent-opencode/opencode', 'opencode'],
  ['plugin:official.agent-opencode/other', 'acp'],
  ['plugin:acme/agent', 'acp'],
])('projects and saves the exact plugin runtime %s as %s', async (ref, clientId) => {
  const base = vi.mocked(apiFetch).getMockImplementation()!;
  const declared = clientId === 'opencode' ? { clientId, carriers: ['acp'], isFirstParty: true } : {};
  vi.mocked(apiFetch).mockImplementation((path, init) =>
    path === '/api/agent-providers'
      ? Promise.resolve(
          Response.json({ libraries: [{ clients: [{ ref, name: 'Plugin client', available: true, ...declared }] }] }),
        )
      : base(path, init),
  );

  const settings = await readMemberSettings();
  const runtime = settings.runtimes.find((candidate) => candidate.id === ref);
  expect(runtime).toMatchObject({ clientId, acp: { agentProvider: ref } });
  expect(runtime?.form).toMatchObject({ clientId, carrier: 'acp', acpAgentProvider: ref });
  const saved = await saveMember(
    { ...initialState(cats[0]), ...runtime?.form, catId: 'plugin-acp-member' },
    null,
    undefined,
  );
  expect(writes.at(-1)?.body).toMatchObject({
    catId: 'plugin-acp-member',
    clientId,
    carrier: 'acp',
    agentProvider: ref,
    acp: { command: 'plugin-agent', startupArgs: [] },
  });
  expect(initialState(saved)).toMatchObject({ clientId, carrier: 'acp', acpAgentProvider: ref });
});

it.each([
  { action: 'an unrelated edit', next: {}, expected: { nickname: 'Claude Read' } },
  { action: 'explicitly allow Read', next: { executionApproval: 'auto' }, expected: { executionApproval: 'auto' } },
  {
    action: 'revoke native Read',
    saved: 'auto',
    next: { executionApproval: 'ask_user' },
    expected: { executionApproval: 'ask_user' },
  },
  { action: 'change carriers', next: { carrier: 'cli' }, expected: { carrier: 'cli', agentProvider: null } },
] as const)('saves a standalone Claude SDK role when asked to $action', async (scenario) => {
  const agentProvider = 'plugin:local.agent-claude-code-sdk-candidate/claude-sdk';
  const cat = {
    ...cats[0],
    clientId: 'anthropic' as const,
    carrier: 'sdk' as const,
    agentProvider,
    configurationSource: 'managed_account' as const,
    accountRef: 'api-one',
    accountBindingMode: 'override' as const,
    defaultModel: 'claude-sonnet-4-5',
    mcpSupport: false,
    ...('saved' in scenario ? { executionApproval: scenario.saved } : {}),
  };
  let stored: typeof cat = cat;
  const path = '/api/cats/' + cat.id;
  const base = vi.mocked(apiFetch).getMockImplementation()!;
  vi.mocked(apiFetch).mockImplementation(async (url, init) => {
    if (url === path && init?.method === 'PATCH') {
      const body = JSON.parse(String(init.body));
      writes.push({ path, body });
      stored = { ...stored, ...body, configurationRevision: 'rev-2' };
      return Response.json({ cat: stored });
    }
    return base(url, init);
  });
  vi.mocked(refreshCatsNow).mockImplementation(async () => ({ cats: [stored], fromApi: true }));
  const draft = {
    ...initialState(cat),
    ...scenario.next,
    ...(scenario.action === 'an unrelated edit' ? { nickname: 'Claude Read' } : {}),
  };
  await saveMember(draft, cat, cat.configurationRevision);
  expect(writes).toEqual([{ path, body: { ...scenario.expected, expectedRevision: cat.configurationRevision } }]);
  expect(stored.agentProvider).toBe(scenario.action === 'change carriers' ? null : agentProvider);
});

it.each([
  { saved: undefined, explicit: undefined, approval: {} },
  { saved: 'ask_user', explicit: undefined, approval: {} },
  { saved: 'auto', explicit: undefined, approval: { executionApproval: 'ask_user' } },
  { saved: 'auto', explicit: 'auto', approval: { executionApproval: 'auto' } },
] as const)('stores only authorized Claude Read on first bind ($saved, $explicit)', async (scenario) => {
  const ref = 'plugin:local.agent-claude-code-sdk-candidate/claude-sdk';
  const cat = {
    ...cats[0],
    clientId: 'anthropic' as const,
    carrier: 'sdk' as const,
    agentProvider: undefined,
    configurationSource: 'managed_account' as const,
    accountRef: 'api-one',
    accountBindingMode: 'follow' as const,
    defaultModel: 'claude-sonnet-4-5',
    mcpSupport: false,
    executionApproval: scenario.saved,
  };
  const draft = { ...initialState(cat), acpAgentProvider: ref, standaloneClaudeReadApproval: scenario.explicit };
  await saveMember(draft, cat, cat.configurationRevision);
  expect(writes).toEqual([
    {
      path: '/api/cats/' + cat.id,
      body: { agentProvider: ref, ...scenario.approval, expectedRevision: cat.configurationRevision },
    },
  ]);
});

it.each([
  ['Claude SDK', 'anthropic', 'sdk', 'plugin:local.agent-claude-code-sdk-candidate/claude-sdk'],
  ['Codex App Server', 'openai', 'app_server', 'plugin:local.agent-codex-app-server-candidate/codex-app-server'],
] as const)('preserves the native %s MCP account and approval on save and switch', async (_agent, clientId, carrier, ref) => {
  const cat = {
    ...cats[0],
    clientId,
    carrier,
    agentProvider: ref,
    accountRef: undefined,
    configurationSource: 'native_tool' as const,
    executionApproval: 'auto' as const,
    mcpSupport: true,
  };
  await saveMember({ ...initialState(cat), nickname: 'Native MCP' }, cat, cat.configurationRevision);
  expect(writes).toEqual([
    { path: '/api/cats/' + cat.id, body: { nickname: 'Native MCP', expectedRevision: cat.configurationRevision } },
  ]);

  const cli = { ...cat, carrier: 'cli' as const, agentProvider: undefined, mcpSupport: false };
  await saveMember(
    { ...initialState(cli), carrier, acpAgentProvider: ref, mcpSupport: true },
    cli,
    cli.configurationRevision,
  );
  expect(writes.at(-1)?.body).toMatchObject({ carrier, agentProvider: ref, mcpSupport: true });
  expect(writes.at(-1)?.body).not.toHaveProperty('accountRef');
  expect(writes.at(-1)?.body).not.toHaveProperty('executionApproval');
});

it.each([
  'ask_user',
  'auto',
  undefined,
] as const)('requires dedicated native approval when switching a managed Claude SDK member with saved %s', async (previousApproval) => {
  const cat = {
    ...cats[0],
    clientId: 'anthropic' as const,
    carrier: 'sdk' as const,
    agentProvider: 'plugin:local.agent-claude-code-sdk-candidate/claude-sdk',
    configurationSource: 'managed_account' as const,
    accountRef: 'api-one',
    accountBindingMode: 'override' as const,
    executionApproval: previousApproval,
    mcpSupport: false,
  };
  const draft = {
    ...initialState(cat),
    configurationSource: 'native_tool' as const,
    accountRef: '',
    accountBindingMode: undefined,
  };
  await expect(saveMember(draft, cat, cat.configurationRevision)).rejects.toThrow(/请明确选择自动审批/);
  await expect(saveMember({ ...draft, executionApproval: 'auto' }, cat, cat.configurationRevision)).rejects.toThrow(
    /请明确选择自动审批/,
  );
  expect(writes).toEqual([]);

  const confirmed = { ...draft, nativeClaudeSdkApproval: 'auto' as const };
  await saveMember(confirmed, cat, cat.configurationRevision);
  expect(writes).toEqual([
    {
      path: '/api/cats/' + cat.id,
      body: {
        accountRef: null,
        configurationSource: 'native_tool',
        executionApproval: 'auto',
        expectedRevision: cat.configurationRevision,
      },
    },
  ]);
});

it.each([
  {
    runtime: 'a mismatched old ACP draft',
    clientId: 'acp',
    carrier: 'acp',
    suffix: 'codex-app-server-candidate/codex-app-server',
    accountRef: '',
    configurationSource: 'native_tool',
    mcpSupport: false,
    error: /载体不兼容/,
  },
  {
    runtime: 'native Claude SDK with per-operation approval',
    clientId: 'anthropic',
    carrier: 'sdk',
    suffix: 'claude-code-sdk-candidate/claude-sdk',
    accountRef: '',
    configurationSource: 'native_tool',
    executionApproval: 'ask_user',
    mcpSupport: true,
    error: /本机 Claude SDK 暂不支持逐项审批/,
  },
  {
    runtime: 'Claude with MCP',
    clientId: 'anthropic',
    carrier: 'sdk',
    suffix: 'claude-code-sdk-candidate/claude-sdk',
    accountRef: 'api-one',
    configurationSource: 'managed_account',
    mcpSupport: true,
    error: /不支持已启用的 MCP/,
  },
  {
    runtime: 'OpenCode with MCP',
    clientId: 'opencode',
    carrier: 'cli',
    suffix: 'opencode-run-json-candidate/opencode-run-json',
    accountRef: '',
    configurationSource: 'native_tool',
    mcpSupport: true,
    error: /不支持已启用的 MCP/,
  },
  {
    runtime: 'OpenCode with managed configuration',
    clientId: 'opencode',
    carrier: 'cli',
    suffix: 'opencode-run-json-candidate/opencode-run-json',
    accountRef: '',
    configurationSource: 'managed_account',
    mcpSupport: false,
    error: /需要本机工具模式/,
  },
  {
    runtime: 'Codex MCP with an explicit OAuth account in native mode',
    clientId: 'openai',
    carrier: 'app_server',
    suffix: 'codex-app-server-candidate/codex-app-server',
    accountRef: 'oauth-one',
    configurationSource: 'native_tool',
    mcpSupport: true,
    error: /不支持已启用的 MCP/,
  },
  {
    runtime: 'Codex OAuth with MCP',
    clientId: 'openai',
    carrier: 'app_server',
    suffix: 'codex-app-server-candidate/codex-app-server',
    accountRef: 'oauth-one',
    configurationSource: 'managed_account',
    mcpSupport: true,
    error: /不支持已启用的 MCP/,
  },
] as const)('rejects $runtime before sending a member write', async (scenario) => {
  const draft = {
    ...initialState(cats[0]),
    catId: 'standalone-new',
    clientId: scenario.clientId,
    carrier: scenario.carrier,
    acpAgentProvider: 'plugin:local.agent-' + scenario.suffix,
    accountRef: scenario.accountRef,
    configurationSource: scenario.configurationSource,
    ...('executionApproval' in scenario ? { executionApproval: scenario.executionApproval } : {}),
    mcpSupport: scenario.mcpSupport,
  };
  await expect(saveMember(draft, null, undefined)).rejects.toThrow(scenario.error);
  expect(writes).toEqual([]);
});

it.each([
  { accountRef: 'oauth-one', mcpSupport: false },
  { accountRef: 'api-codex', mcpSupport: true },
])('keeps Codex gateway and compatible OAuth role settings for $accountRef', async ({ accountRef, mcpSupport }) => {
  const ref = 'plugin:local.agent-codex-app-server-candidate/codex-app-server';
  const cat = {
    ...cats[0],
    configurationSource: 'managed_account' as const,
    accountBindingMode: accountRef === 'oauth-one' ? ('follow' as const) : ('override' as const),
    accountRef,
    mcpSupport,
  };
  const base = vi.mocked(apiFetch).getMockImplementation()!;
  vi.mocked(apiFetch).mockImplementation(async (url, init) =>
    url === '/api/accounts'
      ? Response.json({
          projectPath: '/test/project',
          providers: [
            ...profiles,
            {
              ...profiles[1],
              id: 'api-codex',
              clientId: 'openai',
              baseUrl: 'https://gateway.example/v1',
            },
          ],
        })
      : base(url, init),
  );
  await saveMember({ ...initialState(cat), acpAgentProvider: ref }, cat, cat.configurationRevision);
  expect(writes).toEqual([
    {
      path: '/api/cats/' + cat.id,
      body: { agentProvider: ref, expectedRevision: cat.configurationRevision },
    },
  ]);
});

it.each([
  ['plugin:official.agent-opencode/opencode', 'opencode'],
  ['plugin:official.agent-opencode/other', 'acp'],
  ['plugin:acme/agent', 'acp'],
])('projects and saves the exact plugin runtime %s as %s', async (ref, clientId) => {
  const base = vi.mocked(apiFetch).getMockImplementation()!;
  vi.mocked(apiFetch).mockImplementation((path, init) =>
    path === '/api/agent-providers'
      ? Promise.resolve(
          Response.json({
            libraries: [
              {
                clients: [
                  {
                    ref,
                    name: 'Plugin client',
                    available: true,
                    ...(clientId === 'opencode'
                      ? { clientId, carriers: ['acp'], isFirstParty: true, protocolVersion: 2 }
                      : {}),
                  },
                ],
              },
            ],
          }),
        )
      : base(path, init),
  );

  const settings = await readMemberSettings();
  const runtime = settings.runtimes.find((candidate) => candidate.id === ref);
  expect(runtime).toMatchObject({ clientId, acp: { agentProvider: ref } });
  expect(runtime?.form).toMatchObject({ clientId, carrier: 'acp', acpAgentProvider: ref });
  const saved = await saveMember(
    { ...initialState(cats[0]), ...runtime?.form, catId: 'plugin-acp-member' },
    null,
    undefined,
  );
  expect(writes.at(-1)?.body).toMatchObject({
    catId: 'plugin-acp-member',
    clientId,
    carrier: 'acp',
    agentProvider: ref,
    acp: { command: 'plugin-agent', startupArgs: [] },
  });
  expect(initialState(saved)).toMatchObject({ clientId, carrier: 'acp', acpAgentProvider: ref });
});

it('distributes native and required account models and preserves a manual model selection', async () => {
  const read = vi.mocked(apiFetch).getMockImplementation()!;
  const candidate = {
    id: 'plugin:sample.runner/example',
    label: 'Sample',
    clientId: 'acp',
    installed: true,
    requiresSetup: false,
    configuredModel: 'local',
    models: [],
  };
  vi.mocked(apiFetch).mockImplementation(async (path, init) => {
    if (path === '/api/cats' && !init?.method) return Response.json({ cats: [] });
    if (path === '/api/agent-access/v1/detect')
      return Response.json({ readiness: { state: 'ready' }, candidates: [candidate] });
    if (path === '/api/agent-providers/models') {
      const { accountRef } = JSON.parse(String(init?.body));
      const values = accountRef ? [] : ['other', 'local', 'third'];
      return Response.json({ status: 'live', models: values.map((value) => ({ value, label: value })) });
    }
    return read(path, init);
  });
  const {
    roleSlots,
    detectedRuntimes: [runtime],
  } = await detectNativeMembers('journey', false);
  const chosen = await Promise.all(
    roleSlots.slice(0, 3).map((slot) => readQuickStartRoleModels(JSON.stringify({ slot, runtime }))),
  );
  expect(chosen.map(({ slot }) => slot.form.defaultModel)).toEqual(['', 'other', 'third']);
  const manual = await readQuickStartRoleModels(JSON.stringify({ slot: chosen[1].slot, runtime, model: '' }));
  expect(manual.slot.form.defaultModel).toBe('');

  const managed = {
    ...runtime,
    nativeReady: false,
    accounts: [{ id: 'gateway', label: 'Gateway', models: ['a', 'b'], requiresModel: true }],
  };
  const configured = await Promise.all(
    roleSlots
      .slice(0, 3)
      .map((slot) =>
        readQuickStartRoleModels(JSON.stringify({ slot: { ...slot, selected: false }, runtime: managed })),
      ),
  );
  expect(configured.map(({ slot }) => [slot.form.defaultModel, slot.selected, slot.selectable])).toEqual([
    ['a', true, true],
    ['b', true, true],
    ['a', true, true],
  ]);
});

it('skips slow agent runtime probing on readMemberSettings when includeRuntimeDetection is false', async () => {
  const baseFetch = vi.mocked(apiFetch).getMockImplementation()!;
  vi.mocked(apiFetch).mockImplementation(async (path, init) => {
    if (String(path) === '/api/agent-access/v1/detect') {
      throw new Error('detect must not run for members:list');
    }
    if (String(path) === '/api/agent-providers') {
      return Response.json({ libraries: [] });
    }
    return baseFetch(path, init);
  });

  const meta = await readMemberSettings({ includeRuntimeDetection: false });
  expect(meta.accounts).toEqual(profiles);
  expect(meta.templates).toEqual([template]);
  expect(meta.runtimes.some((runtime) => runtime.id.startsWith('plugin:'))).toBe(false);
  expect(vi.mocked(apiFetch)).not.toHaveBeenCalledWith('/api/agent-access/v1/detect', expect.anything());
});

it('requests lightweight membersRead on members:list and coalesces plugin operation bursts', async () => {
  const { readFileSync } = await import('node:fs');
  const { createContext, runInContext } = await import('node:vm');
  const listeners: Record<string, Array<(arg?: unknown) => void>> = {};
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const pendingReads: Array<(value: unknown) => void> = [];
  const metaStub = {
    cats: [],
    strategies: [],
    blank: initialState(),
    codex: { sandboxMode: 'workspace-write', approvalPolicy: 'on-request', authMode: 'api_key' },
    runtimes: [],
    dshMembers: [],
  };
  const ctx = createContext({
    VM: {},
    A: {},
    CHANGES: {},
    INPUTS: {},
    SET_AFTER: {},
    PAGES: {},
    ENT: {},
    FORMS: {},
    S: { route: 'members', param: null },
    CS: { voice: {} },
    document: { addEventListener() {} },
    on() {},
    formDraft() {},
    beforeRender() {},
    settleHold: <T>(p: T) => p,
    render() {},
    go() {},
    tc: (k: string) => k,
    tcOr: (k: string) => k,
    pdlClone: <T>(v: T): T => JSON.parse(JSON.stringify(v)),
    pdlView: () => null,
    chatRead: () => ({ cats: [] }),
    chatDataRender: async () => {},
    chatPort: {
      action: (name: string, args: Record<string, unknown>) => {
        calls.push({ name, args });
        if (name === 'membersRead') {
          return new Promise((resolve) => pendingReads.push(resolve));
        }
        return Promise.resolve({});
      },
    },
    api: {
      on: (ev: string, fn: (arg?: unknown) => void) => {
        listeners[ev] ??= [];
        listeners[ev].push(fn);
      },
      get: async () => ({}),
      post: async () => ({}),
    },
    memberFields: {},
  });
  runInContext(`${readFileSync('public/pdl-app/members.js', 'utf8')}\nbindMembers();`, ctx);

  for (const fn of listeners['sources:needed'] ?? []) fn({ added: ['members:list'] });
  expect(calls).toEqual([{ name: 'membersRead', args: { includeRuntimeDetection: 'false' } }]);

  // Burst of plugin-operation-changed events while first read is still pending must coalesce into one refresh.
  for (const pid of ['p1', 'p2', 'p3']) {
    for (const fn of listeners['cat-cafe:plugin-operation-changed'] ?? []) fn({ pluginId: pid });
  }
  expect(calls).toHaveLength(1);

  pendingReads.shift()!(metaStub);
  await new Promise((r) => setTimeout(r, 0));
  expect(calls).toHaveLength(2);
  expect(calls[1]).toEqual({ name: 'membersRead', args: { includeRuntimeDetection: 'false' } });

  pendingReads.shift()!(metaStub);
  await new Promise((r) => setTimeout(r, 0));
  expect(calls).toHaveLength(2);

  // Navigating to member creation requests full runtime detection.
  for (const fn of listeners['sources:needed'] ?? []) fn({ added: ['members:new'] });
  expect(calls[2]).toEqual({ name: 'membersRead', args: {} });
  pendingReads.shift()!(metaStub);
});

function memberAdapterDirectory(ref: string, clientId: string, carriers: string[]) {
  return {
    libraries: [
      {
        pluginId: 'official.agent-fixture',
        configurationKey: null,
        clients: [
          {
            id: 'canonical',
            name: 'Fixture Agent',
            ref,
            available: true,
            protocolVersion: 2,
            clientId,
            carriers,
            isFirstParty: true,
          },
        ],
      },
    ],
  };
}

function mockCanonicalAdapter(ref: string, clientId: string, carriers: string[]) {
  const base = vi.mocked(apiFetch).getMockImplementation()!;
  vi.mocked(apiFetch).mockImplementation((path, init) =>
    path === '/api/agent-providers'
      ? Promise.resolve(Response.json(memberAdapterDirectory(ref, clientId, carriers)))
      : base(path, init),
  );
}

it('stores canonical Claude SDK Read consent only when explicitly authorized on first bind', async () => {
  const ref = 'plugin:official.agent-claude-code/claude-code';
  mockCanonicalAdapter(ref, 'anthropic', ['sdk', 'cli']);
  const cat = {
    ...cats[0],
    clientId: 'anthropic' as const,
    carrier: 'sdk' as const,
    agentProvider: undefined,
    configurationSource: 'managed_account' as const,
    accountRef: 'api-one',
    accountBindingMode: 'follow' as const,
    defaultModel: 'claude-sonnet-4-5',
    mcpSupport: false,
    executionApproval: undefined,
  };
  const draft = { ...initialState(cat), acpAgentProvider: ref };
  await saveMember(draft, cat, cat.configurationRevision);
  expect(writes).toEqual([
    { path: '/api/cats/' + cat.id, body: { agentProvider: ref, expectedRevision: cat.configurationRevision } },
  ]);

  writes = [];
  await saveMember({ ...draft, standaloneClaudeReadApproval: 'auto' }, cat, cat.configurationRevision);
  expect(writes).toEqual([
    {
      path: '/api/cats/' + cat.id,
      body: { agentProvider: ref, executionApproval: 'auto', expectedRevision: cat.configurationRevision },
    },
  ]);
});

it('requires native approval and still rejects canonical Claude SDK native mode without compatible API key', async () => {
  const ref = 'plugin:official.agent-claude-code/claude-code';
  mockCanonicalAdapter(ref, 'anthropic', ['sdk', 'cli']);
  const cat = {
    ...cats[0],
    clientId: 'anthropic' as const,
    carrier: 'sdk' as const,
    agentProvider: ref,
    configurationSource: 'managed_account' as const,
    accountRef: 'api-one',
    accountBindingMode: 'override' as const,
    executionApproval: 'auto' as const,
    mcpSupport: false,
  };
  const draft = {
    ...initialState(cat),
    configurationSource: 'native_tool' as const,
    accountRef: '',
    accountBindingMode: undefined,
  };
  await expect(saveMember(draft, cat, cat.configurationRevision)).rejects.toThrow(/请明确选择自动审批/);
  await expect(
    saveMember({ ...draft, nativeClaudeSdkApproval: 'auto' }, cat, cat.configurationRevision),
  ).rejects.toThrow(/需要兼容的 API Key 账户/);
  expect(writes).toEqual([]);
});

it('keeps the declared canonical Claude CLI branch out of standalone SDK approval and preserves its provider', async () => {
  const ref = 'plugin:official.agent-claude-code/claude-code';
  mockCanonicalAdapter(ref, 'anthropic', ['sdk', 'cli']);
  const cat = {
    ...cats[0],
    clientId: 'anthropic' as const,
    carrier: 'cli' as const,
    agentProvider: ref,
    configurationSource: 'managed_account' as const,
    accountRef: 'api-one',
    accountBindingMode: 'override' as const,
    mcpSupport: false,
  };
  await saveMember({ ...initialState(cat), nickname: 'CLI Renamed' }, cat, cat.configurationRevision);
  expect(writes).toEqual([
    { path: '/api/cats/' + cat.id, body: { nickname: 'CLI Renamed', expectedRevision: cat.configurationRevision } },
  ]);
});

it('recovers an unconfirmed canonical standalone draft without replaying its lost provider', async () => {
  const ref = 'plugin:official.agent-codex/codex';
  mockCanonicalAdapter(ref, 'openai', ['app_server', 'cli']);
  const form = {
    ...initialState(cats[0]),
    catId: 'canonical-returning-member',
    acpAgentProvider: ref,
    clientId: 'openai' as const,
    carrier: 'app_server' as const,
    accountBindingMode: 'follow' as const,
    mcpSupport: false,
  };
  const base = vi.mocked(apiFetch).getMockImplementation()!;
  vi.mocked(apiFetch).mockImplementation(async (path, init) => {
    if (path === '/api/cats' && init?.method === 'POST') throw new Error('reply lost');
    return base(path, init);
  });
  await expect(saveMember(form, null, undefined)).rejects.toThrow('reply lost');
  const key = sessionStorage.key(0)!;
  const draft = JSON.parse(sessionStorage.getItem(key)!);
  delete draft.pendingWrite.payload.agentProvider;
  sessionStorage.setItem(key, JSON.stringify(draft));
  await expect(saveMember(form, null, undefined)).rejects.toThrow('重新选择插件');
  expect(JSON.parse(sessionStorage.getItem(key)!).pendingWrite).toBeUndefined();
  expect(vi.mocked(apiFetch).mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
});
