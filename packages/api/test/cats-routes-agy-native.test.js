import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { catRegistry } from '@cat-cafe/shared';
import Fastify from 'fastify';
import './helpers/setup-cat-registry.js';
import { selectFakeCodexHome } from './helpers/fake-codex-home.js';
import { readMemberRequestRevision } from './helpers/member-request-revision.js';

const { catsRoutes } = await import('../dist/routes/cats.js');
const { invalidateCliCommand } = await import('../dist/utils/cli-resolve.js');
const { _resetCachedConfig, loadCatConfig, toAllCatConfigs } = await import('../dist/config/cat-config-loader.js');
const profile = {
  enabled: true,
  carrier: 'native',
  profileId: 'gemini38',
  homeRoot: '/isolated/profiles',
  model: 'gemini-3.8-flash-high',
  autoApprove: false,
  trustedWorkspaces: ['/approved/workspace'],
};
const headers = { 'x-cat-cafe-user': 'default-user' };
const officialAgyProvider = 'plugin:official.agent-agy/agy';

async function fixture(initialProfile, variant = {}, options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'f325-cats-native-'));
  const bin = join(root, 'bin');
  const agyCommand = join(bin, process.platform === 'win32' ? 'agy.exe' : 'agy');
  mkdirSync(bin);
  writeFileSync(agyCommand, 'AGY launcher fixture; this file must never be executed.', { mode: 0o700 });
  const keys = [
    'PATH',
    'CAT_TEMPLATE_PATH',
    'CAT_CAFE_GLOBAL_CONFIG_ROOT',
    'CAT_CAFE_CONFIG_ROOT',
    'CODEX_HOME',
    'CODEX_SQLITE_HOME',
  ];
  const saved = keys.map((key) => process.env[key]);
  process.env.PATH = [bin, process.env.PATH].filter(Boolean).join(delimiter);
  invalidateCliCommand('agy');
  process.env.CAT_TEMPLATE_PATH = join(root, 'cat-template.json');
  process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = root;
  process.env.CAT_CAFE_CONFIG_ROOT = root;
  selectFakeCodexHome(root);
  const template = {
    version: 2,
    breeds: [
      {
        id: 'siamese',
        catId: 'gemini38',
        name: 'Gemini',
        displayName: '烁烁',
        avatar: '/avatars/default.png',
        color: { primary: '#123456', secondary: '#abcdef' },
        mentionPatterns: ['@gemini38'],
        roleDescription: 'test',
        defaultVariantId: 'gemini38-default',
        variants: [
          {
            id: 'gemini38-default',
            clientId: 'google',
            accountRef: 'gemini',
            defaultModel: initialProfile ? profile.model : 'Gemini 3.8 Flash (High)',
            mcpSupport: true,
            cli: { command: 'agy', outputFormat: 'plainText' },
            ...(initialProfile ? { agyProfile: initialProfile } : {}),
            ...variant,
          },
        ],
      },
    ],
    roster: { gemini38: { family: 'siamese', roles: ['assistant'], lead: false, available: true, evaluation: 'test' } },
    reviewPolicy: {
      requireDifferentFamily: true,
      preferActiveInThread: true,
      preferLead: true,
      excludeUnavailable: true,
    },
    coCreator: { name: 'Owner', aliases: ['Owner'], mentionPatterns: ['@owner'] },
  };
  mkdirSync(join(root, '.cat-cafe'));
  writeFileSync(process.env.CAT_TEMPLATE_PATH, JSON.stringify(template));
  writeFileSync(join(root, '.cat-cafe/cat-catalog.json'), JSON.stringify(template));
  _resetCachedConfig();
  catRegistry.reset();
  for (const [id, config] of Object.entries(toAllCatConfigs(loadCatConfig(process.env.CAT_TEMPLATE_PATH))))
    catRegistry.register(id, config);
  const app = Fastify();
  await app.register(catsRoutes, {
    isAgentProviderRegistered: (ref) => ref === officialAgyProvider || ref === 'plugin:official.agent-codex/codex',
    ...options,
  });
  const storedCatalog = () => readFileSync(join(root, '.cat-cafe/cat-catalog.json'));
  return {
    app,
    root,
    agyCommand,
    storedCatalog,
    persisted: () => JSON.parse(storedCatalog().toString('utf8')).breeds[0].variants[0],
    patch: async (body) =>
      app.inject({
        method: 'PATCH',
        url: '/api/cats/gemini38',
        headers,
        payload: { expectedRevision: await readMemberRequestRevision(app, '/api/cats/gemini38', headers), ...body },
      }),
    close: async () => {
      await app.close();
      keys.forEach((key, i) => {
        if (saved[i] === undefined) delete process.env[key];
        else process.env[key] = saved[i];
      });
      invalidateCliCommand('agy');
      _resetCachedConfig();
      catRegistry.reset();
      for (const [id, config] of Object.entries(toAllCatConfigs(loadCatConfig()))) catRegistry.register(id, config);
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test('member PATCH persists, exposes and reconciles an explicit AGY Native profile', async () => {
  const f = await fixture();
  try {
    const response = await f.patch({ defaultModel: profile.model, agyProfile: profile });
    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual(response.json().cat.agyProfile, profile);
    assert.equal(response.json().cat.agyProfile.carrier, 'native');
    assert.deepEqual(f.persisted().agyProfile, profile);
    assert.deepEqual(catRegistry.tryGet('gemini38').config.agyProfile, profile);
    const read = await f.app.inject({ method: 'GET', url: '/api/cats' });
    assert.deepEqual(read.json().cats.find((cat) => cat.id === 'gemini38').agyProfile, profile);
    const reverted = await f.patch({ agyProfile: null });
    assert.equal(reverted.statusCode, 200, reverted.body);
    assert.equal(reverted.json().cat.agyProfile, undefined);
    assert.equal(catRegistry.tryGet('gemini38').config.agyProfile, undefined);
  } finally {
    await f.close();
  }
});

test('member PATCH accepts the same registered, read-only native AGY binding as POST', async () => {
  const acp = { command: 'plugin-agent', startupArgs: [] };
  const binding = {
    clientId: 'google',
    carrier: 'acp',
    configurationSource: 'native_tool',
    agentProvider: officialAgyProvider,
    defaultModel: '',
    acp,
  };
  let registered = true;
  let ready = true;
  const f = await fixture(
    undefined,
    {
      clientId: 'openai',
      carrier: 'app_server',
      configurationSource: 'native_tool',
      accountRef: undefined,
      defaultModel: 'gpt-5',
      cli: { command: 'codex', outputFormat: 'stream-json' },
    },
    {
      isAgentProviderRegistered: (ref) => registered && ref === officialAgyProvider,
      readAgentAdapterCapability: async () => ({
        clientId: 'google',
        status: ready ? 'ready' : 'login-required',
        supportsNativeTool: { acp: true },
      }),
    },
  );
  try {
    const created = await f.app.inject({
      method: 'POST',
      url: '/api/cats',
      headers,
      payload: {
        catId: 'new-agy',
        name: 'New AGY',
        displayName: 'New AGY',
        color: { primary: '#123456', secondary: '#abcdef' },
        mentionPatterns: ['@new-agy'],
        roleDescription: 'test',
        ...binding,
      },
    });
    assert.equal(created.statusCode, 201, created.body);
    const updated = await f.patch(binding);
    assert.equal(updated.statusCode, 200, updated.body);
    for (const cat of [created.json().cat, updated.json().cat, f.persisted()]) {
      assert.equal(cat.agentProvider, officialAgyProvider);
      assert.deepEqual(cat.acp, acp);
      assert.equal(cat.configurationSource, 'native_tool');
      assert.equal(cat.accountRef ?? null, null);
      assert.equal(cat.agyProfile, undefined);
    }
    const pool = await f.patch({ acp: { ...acp, pool: { maxLiveProcesses: 2 } } });
    assert.equal(pool.statusCode, 200, pool.body);
    const before = f.storedCatalog();
    for (const patch of [
      { acp: { ...acp, command: 'agy' } },
      { acp: { ...acp, startupArgs: ['acp'] } },
      { acp: { ...acp, protocolAdapter: 'icode' } },
      { agentProvider: officialAgyProvider, acp: { ...acp, agentProvider: 'plugin:example.agent/other' } },
      { acp, env: { OTHER: 'override' } },
      { acp, cliConfigArgs: ['--custom'] },
      { acp, cli: { command: 'other' } },
      { acp, accountRef: 'gemini' },
    ]) {
      const rejected = await f.patch(patch);
      assert.ok(rejected.statusCode >= 400, JSON.stringify(patch));
      assert.deepEqual(f.storedCatalog(), before);
    }
    registered = false;
    assert.equal((await f.patch({ acp })).statusCode, 409);
    registered = true;
    ready = false;
    assert.ok((await f.patch({ acp })).statusCode >= 400);
    assert.deepEqual(f.storedCatalog(), before);
  } finally {
    await f.close();
  }
});

test('member PATCH never adopts a saved account, profile or launch override as plugin-owned AGY', async () => {
  for (const current of [
    { accountRef: 'gemini' },
    { agyProfile: { ...profile, carrier: 'acp' }, carrier: 'acp', acp: { command: 'agy', startupArgs: ['acp'] } },
    { cli: { command: 'custom', outputFormat: 'plainText' } },
    { cli: { command: 'agy', outputFormat: 'plainText', defaultArgs: ['--custom'] } },
    { env: { OTHER: 'previous' } },
    { carrier: 'acp', acp: { command: 'custom', startupArgs: [] } },
  ]) {
    const f = await fixture(
      current.agyProfile,
      { accountRef: undefined, ...current },
      { readAgentAdapterCapability: async () => ({ status: 'ready', supportsNativeTool: { acp: true } }) },
    );
    try {
      const before = f.storedCatalog();
      const response = await f.patch({
        agentProvider: officialAgyProvider,
        carrier: 'acp',
        configurationSource: 'native_tool',
        accountRef: null,
        env: null,
        agyProfile: null,
        acp: { command: 'plugin-agent', startupArgs: [] },
      });
      assert.equal(response.statusCode, 409, response.body);
      assert.equal(response.json().code, 'agy_acp_launch_unsupported');
      assert.deepEqual(f.storedCatalog(), before);
    } finally {
      await f.close();
    }
  }
});

test('member PATCH persists official ACP, returns it after refresh and preserves identity on explicit Native return', async () => {
  const f = await fixture(profile);
  const acpProfile = { ...profile, carrier: 'acp' };
  const binding = {
    carrier: 'acp',
    agentProvider: officialAgyProvider,
    defaultModel: profile.model,
    agyProfile: acpProfile,
  };
  const acp = { command: f.agyCommand, startupArgs: ['acp'] };
  try {
    const before = f.storedCatalog();
    const unsupported = await f.patch({
      ...binding,
      acp: { command: join(f.root, 'agy_acp_server.par'), startupArgs: [] },
    });
    assert.equal(unsupported.statusCode, 409, unsupported.body);
    assert.equal(unsupported.json().code, 'agy_acp_launch_unsupported');
    assert.deepEqual(f.storedCatalog(), before);

    const response = await f.patch({ ...binding, acp });
    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual(f.persisted().agyProfile, acpProfile);
    assert.equal(f.persisted().agentProvider, officialAgyProvider);
    assert.equal(f.persisted().accountRef, 'gemini');
    const refreshed = await f.app.inject({ method: 'GET', url: '/api/cats' });
    const cat = refreshed.json().cats.find((cat) => cat.id === 'gemini38');
    assert.equal(cat.carrier, 'acp');
    assert.deepEqual(cat.agyProfile, acpProfile);
    assert.equal(cat.id, 'gemini38');
    const returned = await f.patch({ carrier: 'cli', acp: null, defaultModel: profile.model, agyProfile: profile });
    assert.equal(returned.statusCode, 200, returned.body);
    assert.deepEqual(returned.json().cat.agyProfile, profile);
    assert.equal(returned.json().cat.id, cat.id);
    assert.equal(f.persisted().accountRef, 'gemini');
  } finally {
    await f.close();
  }
});

for (const { clientId, agentProvider, preservesEffort, rejectsBinding } of [
  { clientId: 'acp', agentProvider: officialAgyProvider, rejectsBinding: true },
  { clientId: 'google', agentProvider: officialAgyProvider, preservesEffort: true },
  { clientId: 'acp', agentProvider: 'plugin:example.agent/acp', preservesEffort: false },
]) {
  const label = rejectsBinding ? 'reject an incompatible binding' : 'resolve configured effort';
  test(`member writes ${label} for ${clientId} and ${agentProvider}`, async () => {
    const agyProfile = clientId === 'google' ? { ...profile, carrier: 'acp' } : undefined;
    const acp =
      clientId === 'google' ? { command: 'agy', startupArgs: ['acp'] } : { command: 'plugin-agent', startupArgs: [] };
    const f = await fixture(agyProfile, {
      clientId,
      carrier: 'acp',
      configurationSource: 'native_tool',
      defaultModel: profile.model,
      cli: { command: 'agy', outputFormat: 'stream-json', effort: 'high' },
      acp,
    });
    try {
      const before = f.storedCatalog();
      const body = { agentProvider, accountRef: 'gemini', configurationSource: 'managed_account' };
      const patch = await f.patch(body);
      const expectedEffort = preservesEffort ? 'high' : undefined;
      if (rejectsBinding) {
        assert.equal(patch.statusCode, 409, patch.body);
        assert.equal(patch.json().code, 'agent_provider_unavailable');
        assert.deepEqual(f.storedCatalog(), before);
      } else {
        assert.equal(patch.statusCode, 200, patch.body);
        assert.equal(patch.json().cat.cli.effort, expectedEffort);
        assert.equal(patch.json().cat.accountRef, 'gemini');
        assert.equal(f.persisted().cli.effort, expectedEffort);
        const reread = await f.app.inject({ method: 'GET', url: '/api/cats' });
        assert.equal(reread.json().cats.find((cat) => cat.id === 'gemini38').cli.effort, expectedEffort);
        assert.deepEqual(f.persisted().acp, acp);
        assert.deepEqual(f.persisted().agyProfile, agyProfile);
        if (preservesEffort) {
          const changed = await f.patch({ cli: { effort: 'medium' } });
          assert.equal(changed.statusCode, 200, changed.body);
          assert.equal(f.persisted().cli.effort, 'medium');
          const cleared = await f.patch({ cli: { effort: null } });
          assert.equal(cleared.statusCode, 200, cleared.body);
          assert.equal(f.persisted().cli.effort, undefined);
        }
      }

      const created = await f.app.inject({
        method: 'POST',
        url: '/api/cats',
        headers,
        payload: {
          catId: 'new-agy',
          name: 'New AGY',
          displayName: 'New AGY',
          color: { primary: '#123456', secondary: '#abcdef' },
          mentionPatterns: ['@new-agy'],
          roleDescription: 'test',
          clientId,
          carrier: 'acp',
          configurationSource: 'managed_account',
          agentProvider,
          accountRef: 'gemini',
          defaultModel: profile.model,
          acp,
          ...(agyProfile ? { agyProfile: { ...agyProfile, profileId: 'new-agy' } } : {}),
          cli: { effort: 'high' },
        },
      });
      if (rejectsBinding) {
        assert.equal(created.statusCode, 409, created.body);
        assert.equal(created.json().code, 'member_creation_conflict');
        assert.deepEqual(f.storedCatalog(), before);
      } else {
        assert.equal(created.statusCode, 201, created.body);
        assert.equal(created.json().cat.cli.effort, expectedEffort);
      }
    } finally {
      await f.close();
    }
  });
}

test('Native profile mutation rejects unsafe or conflicting settings before persistence', async () => {
  const f = await fixture();
  try {
    const before = JSON.stringify(f.persisted());
    for (const body of [
      { agyProfile: { ...profile, nativeCodingGrant: { taskId: 'arbitrary' } } },
      { agyProfile: { ...profile, model: 'Human Model Label' } },
      { agyProfile: { ...profile, trustedWorkspaces: ['relative'] } },
      { agyProfile: { ...profile, model: 'another-model' } },
      { agyProfile: profile, cliConfigArgs: ['--unsafe'] },
      { agyProfile: profile, acp: { command: 'gemini', startupArgs: ['--acp'] } },
      { agyProfile: profile, clientId: 'openai', accountRef: 'codex' },
    ]) {
      const response = await f.patch({ defaultModel: profile.model, ...body });
      assert.equal(response.statusCode, 400, JSON.stringify(body));
      assert.equal(JSON.stringify(f.persisted()), before);
    }
  } finally {
    await f.close();
  }
});

test('retired native coding grants are stripped when member settings are saved', async () => {
  const grant = {
    threadId: 'thread-1',
    taskId: 'task-1',
    workUnitRef: 'file:docs/plans/f325-coding.md#sum',
    acceptedRevision: 'a'.repeat(40),
    workspaceRoot: '/approved/workspace',
    writableFiles: ['src/sum.ts'],
    testFile: 'test/sum.test.ts',
  };
  const f = await fixture({ ...profile, nativeCodingGrant: grant });
  try {
    const response = await f.patch({ nickname: 'Spark', agyProfile: profile });
    assert.equal(response.statusCode, 200, response.body);
    assert.ok(response.json().cat.agyProfile);
    assert.equal(response.json().cat.agyProfile.nativeCodingGrant, undefined);
    assert.equal(f.persisted().agyProfile.nativeCodingGrant, undefined);
    const changed = await f.patch({ agyProfile: { ...profile, profileId: 'another' } });
    assert.equal(changed.statusCode, 200, changed.body);
    assert.equal(f.persisted().agyProfile.nativeCodingGrant, undefined);
  } finally {
    await f.close();
  }
});

test('creation supports Native and client/ACP transitions mask template Native settings', async () => {
  const f = await fixture(profile);
  try {
    const response = await f.app.inject({
      method: 'POST',
      url: '/api/cats',
      headers,
      payload: {
        catId: 'new-gemini',
        name: 'New Gemini',
        displayName: 'New Gemini',
        color: { primary: '#123456', secondary: '#abcdef' },
        mentionPatterns: ['@new-gemini'],
        roleDescription: 'test',
        clientId: 'google',
        accountRef: 'gemini',
        defaultModel: profile.model,
        agyProfile: { ...profile, profileId: 'new-gemini' },
      },
    });
    assert.equal(response.statusCode, 201, response.body);
    assert.equal(response.json().cat.agyProfile.profileId, 'new-gemini');
    const acp = await f.patch({ acp: { command: 'gemini', startupArgs: ['--acp'] } });
    assert.equal(acp.statusCode, 200, acp.body);
    assert.deepEqual(acp.json().cat.acp, { command: 'gemini', startupArgs: ['--acp'] });
    assert.equal(f.persisted().agyProfile, null);
    assert.equal(catRegistry.tryGet('gemini38').config.agyProfile, undefined);
    const native = await f.patch({ acp: null, agyProfile: profile });
    assert.equal(native.statusCode, 200, native.body);
    const switched = await f.patch({ clientId: 'openai', accountRef: 'codex', defaultModel: 'gpt-5.6-sol' });
    assert.equal(switched.statusCode, 200, switched.body);
    assert.equal(switched.json().cat.agyProfile, undefined);
    assert.equal(f.persisted().agyProfile, null);
  } finally {
    await f.close();
  }
});

test('member PATCH explicitly opts into AGY automatic approval and reads the choice back', async () => {
  const f = await fixture();
  try {
    const automatic = { ...profile, autoApprove: true, trustedWorkspaces: [] };
    const response = await f.patch({ defaultModel: profile.model, agyProfile: automatic });
    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual(f.persisted().agyProfile, automatic);
    const read = await f.app.inject({ method: 'GET', url: '/api/cats' });
    assert.deepEqual(read.json().cats.find((cat) => cat.id === 'gemini38').agyProfile, automatic);
    const restricted = await f.patch({ agyProfile: profile });
    assert.equal(restricted.statusCode, 200, restricted.body);
    assert.equal(f.persisted().agyProfile.autoApprove, false);
  } finally {
    await f.close();
  }
});
