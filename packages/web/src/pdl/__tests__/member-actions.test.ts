import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { initialState, type StrategyFormState } from '@/components/hub-cat-editor.model';
import { refreshCatsNow, saveCatOrder } from '@/hooks/useCatData';
import { primeCoCreatorConfigCache } from '@/hooks/useCoCreatorConfig';
import { apiFetch } from '@/utils/api-client';
import {
  createNativeMember,
  detectNativeMembers,
  type MemberSaveUpdate,
  pickMemberTemplate,
  readMemberClientSettings,
  readMemberRuntimeModels,
  readMemberSettings,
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
    if (url === '/api/agent-access/v1/clients')
      return Response.json({
        clients: [
          { id: 'openai', label: 'Codex' },
          { id: 'google', label: 'Google / AGY Native' },
          { id: 'acp', label: 'ACP Client' },
        ],
      });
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
  const base = vi.mocked(apiFetch).getMockImplementation()!;
  vi.mocked(apiFetch).mockImplementation(async (path, init) => {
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
            id: 'dsh-desktop',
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
    discoveredId: 'dsh-desktop',
    readiness: { status: 'unknown' },
    form: {
      configurationSource: 'native_tool',
      acpCommand: '/tools/dsh',
      acpStartupArgs: '--profile "work profile" acp',
    },
  });
});

it('reads the current member catalog when opening settings, including externally added DSH members', async () => {
  vi.mocked(refreshCatsNow).mockResolvedValueOnce({
    fromApi: true,
    cats: [
      ...cats,
      {
        ...cats[0],
        id: 'new-dsh',
        clientId: 'acp',
        carrier: 'acp',
        acp: {
          command: 'G:\\DeepSeek Harness\\resources\\runtime\\cli\\bin\\dsh.cmd',
          startupArgs: ['--profile', 'acp'],
        },
      },
    ],
  });
  const settings = await readMemberSettings();
  expect(refreshCatsNow).toHaveBeenCalledOnce();
  expect(settings.dshMembers).toEqual(['new-dsh']);
});

it.each([
  { provider: 'plugin:other/tool', command: 'C:/DSH/resources/runtime/cli/bin/dsh.cmd', canSave: true },
  { provider: 'plugin:official.agent-dsh/dsh', command: '/custom/desktop/dsh.cmd', canSave: false },
])('edits and reopens the saved model using its own provider ($provider)', async ({ provider, command, canSave }) => {
  const cat = {
    ...cats[0],
    clientId: 'acp',
    carrier: 'acp' as const,
    configurationSource: 'native_tool' as const,
    accountRef: '',
    agentProvider: provider,
    acp: { command, startupArgs: ['--profile', 'acp'] },
    defaultModel: 'old-model',
  };
  const newModel = 'new-model';
  const native = {
    id: 'dsh',
    label: 'DSH Desktop',
    clientId: 'acp',
    installed: true,
    dshDesktop: true,
    models: [],
    acp: { command, startupArgs: cat.acp.startupArgs },
  };
  let stored = cat;
  const base = vi.mocked(apiFetch).getMockImplementation()!;
  vi.mocked(apiFetch).mockImplementation(async (path, init) => {
    if (path === '/api/agent-access/v1/detect')
      return Response.json({ readiness: { state: 'ready' }, candidates: [native] });
    if (path === '/api/cats/' + cat.id && init?.method === 'PATCH') {
      const body = JSON.parse(String(init.body));
      writes.push({ path, body });
      stored = { ...stored, ...body, configurationRevision: 'rev-2' };
      return Response.json({ cat: stored });
    }
    return base(path, init);
  });
  vi.mocked(refreshCatsNow).mockImplementation(async () => ({ cats: [stored], fromApi: true }));
  const submit = saveMember({ ...initialState(cat), defaultModel: newModel }, cat, cat.configurationRevision);
  if (canSave) {
    await expect(submit).resolves.toMatchObject({ agentProvider: provider, defaultModel: newModel });
    expect(writes.map(({ body }) => body)).toEqual([
      { defaultModel: newModel, expectedRevision: cat.configurationRevision },
    ]);
    expect(vi.mocked(apiFetch).mock.calls.some(([path]) => path.endsWith('/detect'))).toBe(false);
  } else {
    await expect(submit).rejects.toThrow('未找到可用的 DSH Desktop');
    expect(writes).toEqual([]);
    expect(vi.mocked(apiFetch).mock.calls.filter(([path]) => path.endsWith('/detect'))).toHaveLength(1);
  }
  expect(vi.mocked(apiFetch).mock.calls.some(([path]) => path.includes('/dsh-setup/'))).toBe(false);
  const reopened = await readMemberSettings();
  expect(reopened.dshMembers).toEqual(canSave ? [] : [cat.id]);
  expect(initialState((await refreshCatsNow()).cats[0])).toMatchObject({
    defaultModel: canSave ? newModel : cat.defaultModel,
    acpAgentProvider: provider,
    acpCommand: command,
  });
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

it('uses the active adapter display labels while preserving the saved ACP route', async () => {
  const savedModel = ' ["previous", "retired"] ';
  const catalog = {
    status: 'configured',
    models: [],
    selectedModel: savedModel,
    selectedModelLabel: 'retired · previous',
  };
  vi.mocked(apiFetch).mockResolvedValueOnce(Response.json({ providers: [], modelCatalog: catalog }));
  const input = { runtimeId: 'plugin:official.agent-dsh/dsh', dshDesktop: true, savedModel };
  expect(await readMemberRuntimeModels(JSON.stringify(input))).toEqual(catalog);
  expect(vi.mocked(apiFetch).mock.calls.at(-1)?.[1]?.body).toBe(
    JSON.stringify({ runtimeId: input.runtimeId, savedModel }),
  );
});

it('reads Desktop model choices without opening an ACP session', async () => {
  vi.mocked(apiFetch).mockResolvedValueOnce(
    Response.json({
      provider: 'deepseek-official',
      model: 'flash',
      providers: [
        { id: 'deepseek-official', credential: 'native_auth', models: [{ id: 'flash', label: 'Flash' }] },
        { id: 'missing', credential: 'missing', models: [{ id: 'unavailable', label: 'Unavailable' }] },
      ],
    }),
  );
  const target = JSON.stringify({ runtimeId: 'dsh:installed', dshDesktop: true });
  expect(await readMemberRuntimeModels(target)).toMatchObject({
    status: 'configured',
    defaultModel: '["deepseek-official","flash"]',
    models: [{ value: '["deepseek-official","flash"]', label: 'Flash · deepseek-official' }],
  });
  expect(apiFetch).toHaveBeenCalledExactlyOnceWith(
    '/api/cats/dsh-setup/inspect',
    expect.objectContaining({ method: 'POST', body: '{"runtimeId":"dsh:installed"}' }),
    { mutationTimeoutMs: 90_000 },
  );
  vi.mocked(apiFetch).mockResolvedValueOnce(
    Response.json({ error: 'dsh_setup_auth_refresh_required' }, { status: 422 }),
  );
  expect(await readMemberRuntimeModels(target)).toEqual({
    status: 'unavailable',
    models: [],
    message: 'dsh_setup_auth_refresh_required',
  });
});

it('keeps DSH inspect and test explicit and quotes the prepared launch using the original argument serializer', async () => {
  const inspection = { revision: 'owner-revision', profiles: ['acp'], active: {}, source: { providers: [] } };
  vi.mocked(apiFetch).mockResolvedValueOnce(Response.json(inspection));
  expect(await runMemberProviderSetup('inspect', '{"runtimeId":"dsh","sourceProfile":"acp"}')).toEqual(inspection);
  expect(apiFetch).toHaveBeenCalledOnce();
  vi.mocked(apiFetch).mockResolvedValueOnce(
    Response.json({ status: 'live', models: [{ value: 'owner-model', label: 'Owner model' }] }),
  );
  expect(await readMemberRuntimeModels('{"runtimeId":"codex","catId":"codex","model":"owner-model"}')).toMatchObject({
    status: 'live',
    models: [{ value: 'owner-model' }],
  });
  expect(apiFetch).toHaveBeenLastCalledWith(
    '/api/cats/runtime-models',
    expect.objectContaining({ method: 'POST' }),
    undefined,
  );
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
  vi.mocked(apiFetch).mockResolvedValueOnce(
    Response.json({ error: 'dsh_setup_profile_required', profiles: ['work'] }, { status: 409 }),
  );
  await expect(runMemberProviderSetup('inspect', '{"runtimeId":"dsh","sourceProfile":"acp"}')).rejects.toMatchObject({
    message: 'dsh_setup_profile_required',
    profiles: ['work'],
  });
});

it.each([
  ['inspect', '{"runtimeId":"dsh","sourceProfile":"work"}', { revision: 'owner-revision' }],
  ['prepare', '{"revision":"owner-revision"}', { id: 'owner-receipt', command: 'dsh', startupArgs: [] }],
] as const)('can retry a manual DSH %s after the waiting request aborts', async (op, body, receipt) => {
  vi.mocked(apiFetch)
    .mockRejectedValueOnce(new DOMException('Aborted', 'AbortError'))
    .mockResolvedValueOnce(Response.json(receipt));

  await expect(runMemberProviderSetup(op, body)).rejects.toMatchObject({ name: 'AbortError' });
  await expect(runMemberProviderSetup(op, body)).resolves.toMatchObject(receipt);
  const request = [
    `/api/cats/dsh-setup/${op}`,
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body },
    { mutationTimeoutMs: 90_000 },
  ];
  expect(vi.mocked(apiFetch).mock.calls).toEqual([request, request]);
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
      return Response.json({ readiness: { state: 'ready' }, candidates: runtimes });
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
  const partners = (await detectNativeMembers('journey-member-settings', true)).candidates;
  expect(partners.find((partner) => partner.runtime.id === 'claude')).toMatchObject({
    selected: false,
    selectable: false,
  });
  const partner = partners.find((candidate) => candidate.runtime.id === 'codex')!;
  expect(partner.selectable).toBe(true);
  expect(partner.form.accountRef).toBe('');
  await expect(createNativeMember(partner, 'journey-member-settings')).rejects.toThrow('reply uncertain');
  expect(await createNativeMember(partner, 'journey-member-settings')).toMatchObject({ id: 'native-codex' });
  const calls = vi
    .mocked(apiFetch)
    .mock.calls.filter(([path, init]) => path === '/api/cats' && init?.method === 'POST');
  expect(calls[1]).toEqual(calls[0]);
  expect(calls[1][2]).toEqual({ mutationTimeoutMs: 90_000 });
  expect(calls[1][1]?.headers).toMatchObject({
    'Idempotency-Key': `onboarding:journey-member-settings:cat:${partner.creationRequestKey}`,
  });
  expect(JSON.parse(String(calls[1][1]?.body))).toMatchObject({
    configurationSource: 'native_tool',
    clientId: 'openai',
    defaultModel: '',
  });
  expect(JSON.parse(String(calls[1][1]?.body)).accountRef).toBeUndefined();
  expect(refreshCatsNow).toHaveBeenCalledOnce();
});

it('reads agent-access readiness and reports an unavailable detection route', async () => {
  const readiness = { state: 'disabled' as const, action: 'enable' as const };
  vi.mocked(apiFetch).mockImplementation(async (path, init) => {
    if (path === '/api/agent-access/v1/detect' && init?.method === 'POST')
      return Response.json({ readiness, candidates: [] });
    throw new Error(String(path));
  });
  expect(await detectNativeMembers('journey', true)).toEqual({ readiness, candidates: [], partialFailures: [] });
  expect(vi.mocked(apiFetch).mock.calls[0][0]).toBe('/api/agent-access/v1/detect');
  expect(JSON.parse(String(vi.mocked(apiFetch).mock.calls[0][1]?.body))).toEqual({ refresh: true });

  vi.mocked(apiFetch).mockImplementation(async (path) => {
    if (path === '/api/agent-access/v1/detect') return Response.json({ error: 'missing' }, { status: 404 });
    throw new Error(String(path));
  });
  expect(await detectNativeMembers('journey', false)).toEqual({
    readiness: { state: 'failed', action: 'retry', reason: 'HTTP 404' },
    candidates: [],
    partialFailures: [],
  });

  vi.mocked(apiFetch).mockImplementation(async (path) => {
    if (path === '/api/agent-access/v1/detect') return Response.json({ error: 'boom' }, { status: 500 });
    throw new Error(String(path));
  });
  expect(await detectNativeMembers('journey', true)).toMatchObject({
    readiness: { state: 'failed' },
    candidates: [],
  });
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

it('creates the probed AGY member with its chosen model and effort and the current project as a restricted workspace', async () => {
  const read = vi.mocked(apiFetch).getMockImplementation()!;
  vi.mocked(apiFetch).mockImplementation(async (path, init) =>
    path === '/api/agent-access/v1/detect'
      ? Response.json({
          readiness: { state: 'ready' },
          candidates: [
            {
              id: 'agy-native',
              label: 'AGY Native',
              clientId: 'google',
              agyCarrier: 'native',
              installed: true,
              models: [],
              readiness: { status: 'unknown' },
            },
          ],
        })
      : path === '/api/cats' && !init?.method
        ? Response.json({ cats: [] })
        : read(path, init),
  );
  const partners = (await detectNativeMembers('journey', false)).candidates,
    partner = partners[0];
  expect(partner.selectable).toBe(true);
  expect(partner.form.defaultModel).toBe('');
  partner.form.defaultModel = 'gemini-native';
  partner.form.cliEffort = 'high';
  await createNativeMember(partner, 'journey');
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

it('selects only managed Google AGY OAuth for the exact adapter and reads the saved Owner binding back', async () => {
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
  const google = { ...profiles[0], id: 'google-native', clientId: 'google' };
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
  expect(meta.clients.find((row) => row.id === 'google')?.accounts).toContain(managed.id);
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
    saveMember({ ...form, acpAgentProvider: ref + '-other' }, cats[0], cats[0].configurationRevision),
  ).rejects.toThrow('runtime.readError');
  await expect(saveMember({ ...form, accountRef: google.id }, cats[0], cats[0].configurationRevision)).rejects.toThrow(
    'runtime.readError',
  );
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
});

it('preserves a declared ACP agentProvider in the member write payload', async () => {
  const form = {
    ...initialState(cats[0]),
    catId: 'plugin-acp-member',
    clientId: 'acp' as const,
    carrier: 'acp' as const,
    configurationSource: 'native_tool' as const,
    acpAgentProvider: 'plugin:acme/agent',
    acpCommand: 'plugin-agent',
    acpStartupArgs: '',
  };
  await saveMember(form, null, undefined);
  expect(writes.at(-1)?.body).toMatchObject({
    catId: 'plugin-acp-member',
    clientId: 'acp',
    carrier: 'acp',
    agentProvider: 'plugin:acme/agent',
    acp: { command: 'plugin-agent', startupArgs: [] },
  });
});

it('reads an old declared ACP binding and rebinds it to a new agentProvider', async () => {
  const cat = {
    ...cats[0],
    clientId: 'acp' as const,
    carrier: 'acp' as const,
    agentProvider: 'plugin:old/agent',
    acp: { agentProvider: 'plugin:old/agent', command: 'plugin-agent', startupArgs: [] },
    configurationRevision: 'rev-old',
  };
  const form = initialState(cat);
  expect(form.acpAgentProvider).toBe('plugin:old/agent');
  form.acpAgentProvider = 'plugin:new/agent';
  await saveMember(form, cat, 'rev-old');
  expect(writes.at(-1)?.body).toMatchObject({
    agentProvider: 'plugin:new/agent',
    expectedRevision: 'rev-old',
  });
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
