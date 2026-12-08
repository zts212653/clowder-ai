import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { catRegistry } from '@cat-cafe/shared';

const keys = [
  'HOME',
  'USERPROFILE',
  'CAT_CAFE_GLOBAL_CONFIG_ROOT',
  'AUDIT_LOG_DIR',
  'CAT_CAFE_WORKSPACE_ROOT',
  'CAT_CAFE_RUNTIME_ROOT',
  'CAT_CAFE_DISABLE_SHARED_STATE_PREFLIGHT',
];
const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
let root,
  workspace,
  runtime,
  invokeSingleCat,
  prepareInvocationExecutionBinding,
  ThreadStore,
  resolveInvocationCapacitySnapshot;
const providers = ['opencode', 'google'];
const fixtureCatId = (provider) => `${provider}-default-workspace-fixture`;

before(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'oc-default-workspace-')));
  workspace = await realpath(await mkdtemp(join(root, 'project-')));
  runtime = await realpath(await mkdtemp(join(root, 'runtime-')));
  Object.assign(process.env, {
    HOME: root,
    USERPROFILE: root,
    CAT_CAFE_GLOBAL_CONFIG_ROOT: root,
    AUDIT_LOG_DIR: root,
    CAT_CAFE_WORKSPACE_ROOT: workspace,
    CAT_CAFE_RUNTIME_ROOT: runtime,
    CAT_CAFE_DISABLE_SHARED_STATE_PREFLIGHT: '1',
  });
  ({ invokeSingleCat, prepareInvocationExecutionBinding } = await import(
    '../dist/domains/cats/services/agents/invocation/invoke-single-cat.js'
  ));
  const { _resetOpenCodeKnownModels } = await import(
    '../dist/domains/cats/services/agents/invocation/invoke-single-cat.js'
  );
  _resetOpenCodeKnownModels(new Set()); // No real CLI discovery in this invocation fixture.
  ({ ThreadStore } = await import('../dist/domains/cats/services/stores/ports/ThreadStore.js'));
  ({ resolveInvocationCapacitySnapshot } = await import(
    '../dist/domains/cats/services/agents/invocation/invocation-capacity-snapshot.js'
  ));
  for (const provider of providers)
    catRegistry.register(fixtureCatId(provider), {
      id: fixtureCatId(provider),
      name: provider,
      displayName: provider,
      clientId: provider,
      provider,
      configurationSource: 'native_tool',
      defaultModel: provider === 'opencode' ? 'opencode/fixture' : 'gemini-3.8-flash-high',
      avatar: '/avatars/opencode.png',
      color: { primary: '#000', secondary: '#fff' },
      mentionPatterns: ['@opencode'],
      mcpSupport: false,
      roleDescription: 'fixture',
      relationshipKey: 'oc-default-workspace-fixture',
      personality: 'fixture',
    });
});
after(async () => {
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  if (root) await rm(root, { recursive: true, force: true });
});

async function dispatchProvider(provider, threadStore, threadId = 'default', userId = 'user-1', options = {}) {
  const { afterAdmission, messageStore, triggerMessageId } = options;
  const catId = fixtureCatId(provider);
  const optionsSeen = [],
    messages = [];
  const service = {
    l0CompilerFn: async () => '# Test identity',
    ...(provider === 'google' ? { freshnessCarrierCapability: () => ({ provider, carrier: 'agy_stream_json' }) } : {}),
    contextCapability: () => ({
      provider,
      carrier: 'test',
      reportsRuntimeWindow: false,
      authoritativeUsage: true,
      nativeWindowControl: false,
      nativeCompressionControl: false,
      observesCompression: false,
      reason: 'controlled provider',
    }),
    async *invoke(_prompt, options) {
      optionsSeen.push(options);
      yield { type: 'text', catId, content: 'controlled reply', timestamp: Date.now() };
      yield { type: 'done', catId, timestamp: Date.now() };
    },
  };
  const capacitySnapshot = await resolveInvocationCapacitySnapshot({ catId, threadId, service });
  const deps = {
    registry: {
      create: () => ({ invocationId: 'oc-default-inv', callbackToken: 'fixture' }),
      verify: async () => ({ ok: false, reason: 'unknown_invocation' }),
    },
    sessionManager: {
      get: async () => undefined,
      getOrCreate: async () => ({}),
      store: async () => {},
      delete: async () => {},
    },
    threadStore,
    messageStore,
    apiUrl: 'http://127.0.0.1:1',
  };
  const params = {
    catId,
    service,
    capacitySnapshot,
    prompt: 'hi',
    userId,
    threadId,
    isLastCat: true,
    ...(triggerMessageId ? { executionCausal: { triggerMessageId } } : {}),
  };
  if (afterAdmission) {
    params.executionBinding = await prepareInvocationExecutionBinding(deps, params);
    await afterAdmission();
  }
  for await (const message of invokeSingleCat(deps, params)) messages.push(message);

  return { optionsSeen, messages };
}

test('a default workspace has one live notice per input and directory and leaves no history row', async () => {
  const { MessageStore } = await import('../dist/domains/cats/services/stores/ports/MessageStore.js');
  const threadStore = new ThreadStore();
  const messageStore = new MessageStore();
  const userId = 'user-1';
  const { id: threadId } = threadStore.create(userId);
  const from = { kind: 'user', userId };
  const appendSource = (content) =>
    messageStore.append({ from, userId, threadId, content, mentions: [], timestamp: 1 });
  const [first, second] = ['@all first', '@all second'].map(appendSource);
  const dispatch = (provider, source) =>
    dispatchProvider(provider, threadStore, threadId, userId, { messageStore, triggerMessageId: source.id });
  const notice = (run) => {
    const event = run.messages.find(
      (event) => event.type === 'system_info' && event.content?.includes('本次使用默认工作区'),
    );
    return JSON.parse(event.content).notice;
  };
  const sameWorkspace = await Promise.all(providers.map((provider) => dispatch(provider, first)));
  const [firstNotice, replay] = sameWorkspace.map(notice);
  assert.equal(firstNotice.id, replay.id);
  assert.equal(firstNotice.content, `本次使用默认工作区：${workspace}`);
  const anotherWorkspace = await realpath(await mkdtemp(join(root, 'another-project-')));
  process.env.CAT_CAFE_WORKSPACE_ROOT = anotherWorkspace;
  try {
    const otherPath = notice(await dispatch('google', first));
    const otherSource = notice(await dispatch('opencode', second));
    assert.equal(otherPath.content, `本次使用默认工作区：${anotherWorkspace}`);
    assert.equal(new Set([firstNotice.id, otherPath.id, otherSource.id]).size, 3);
    for (const reader of [userId, 'other-owner']) {
      const history = messageStore.getByThread(threadId, 100, reader);
      assert.equal(
        history.some((message) => message.from?.kind === 'system'),
        false,
      );
    }
  } finally {
    process.env.CAT_CAFE_WORKSPACE_ROOT = workspace;
  }
});

for (const provider of providers)
  describe(`${provider} default workspace admission`, () => {
    const catId = fixtureCatId(provider);
    const dispatch = (...args) => dispatchProvider(provider, ...args);

    test('literal default lobby uses the existing persistent default workspace without rebinding', async () => {
      const store = new ThreadStore();
      const before = structuredClone(store.get('default'));
      const result = await dispatch(store);
      assert.equal(
        result.optionsSeen.length,
        1,
        JSON.stringify(result.messages.filter((message) => message.type === 'error')),
      );
      assert.equal(result.optionsSeen[0].workingDirectory, workspace);
      assert.equal(store.get('default').projectPath, before.projectPath);
      assert.ok(
        result.messages.some((message) => message.type === 'system_info' && message.content === '本次使用默认工作区。'),
      );
    });

    test('real messages route admits the literal default target and dispatch uses its canonical workspace', async () => {
      const { default: Fastify } = await import('fastify');
      const { messagesRoutes } = await import('../dist/routes/messages.js');
      const { MessageStore } = await import('../dist/domains/cats/services/stores/ports/MessageStore.js');
      const { InvocationQueue } = await import('../dist/domains/cats/services/agents/invocation/InvocationQueue.js');
      const store = new ThreadStore(),
        queue = new InvocationQueue(),
        app = Fastify();
      await app.register(messagesRoutes, {
        threadStore: store,
        messageStore: new MessageStore(),
        invocationQueue: queue,
        uploadDir: join(root, 'uploads'),
        socketManager: { emitToUser() {} },
        router: {
          previewTargets: async () => ({ targetCats: [], reason: { kind: 'default_cat' } }),
          resolveExplicitTargets: async (ids) => ids,
        },
      });
      try {
        const response = await app.inject({
          method: 'POST',
          url: '/api/messages',
          headers: { 'x-cat-cafe-user': 'user-1' },
          payload: { content: '@opencode hi', threadId: 'default', mentions: [catId] },
        });
        assert.equal(response.statusCode, 202, response.body);
        const admitted = queue.peekNextQueued('default', 'user-1');
        assert.equal(admitted.threadId, 'default');
        assert.deepEqual(admitted.targets, [catId]);
        // The consumer is controlled; admission/store/invocation workspace resolution are real.
        const result = await dispatch(store, admitted.threadId, admitted.userId);
        assert.equal(
          result.optionsSeen.length,
          1,
          JSON.stringify(result.messages.filter((message) => message.type === 'error')),
        );
        assert.equal(result.optionsSeen[0].workingDirectory, workspace);
        assert.equal(store.get('default').projectPath, 'default');
      } finally {
        await app.close();
      }
    });

    test('owned new conversation with no selected project uses the same default workspace', async () => {
      const store = new ThreadStore();
      const thread = store.create('user-1');
      const result = await dispatch(store, thread.id);
      assert.equal(
        result.optionsSeen.length,
        1,
        JSON.stringify(result.messages.filter((message) => message.type === 'error')),
      );
      assert.equal(result.optionsSeen[0].workingDirectory, workspace);
      assert.equal(store.get(thread.id).projectPath, 'default');
    });

    test('provider consumes the admitted default cwd after the thread selects another project', async () => {
      const selected = await realpath(await mkdtemp(join(root, 'later-project-')));
      const store = new ThreadStore();
      const thread = store.create('user-1');
      const result = await dispatch(store, thread.id, 'user-1', {
        afterAdmission: () => store.updateProjectPath(thread.id, selected),
      });
      assert.equal(
        result.optionsSeen.length,
        1,
        JSON.stringify(result.messages.filter((message) => message.type === 'error')),
      );
      assert.equal(result.optionsSeen[0].workingDirectory, workspace);
      assert.equal(store.get(thread.id).projectPath, selected);
    });

    test('an explicitly selected project remains authoritative', async () => {
      const selected = await realpath(await mkdtemp(join(root, 'selected-')));
      const store = new ThreadStore();
      const thread = store.create('user-1', null, selected);
      const result = await dispatch(store, thread.id);
      assert.equal(
        result.optionsSeen.length,
        1,
        JSON.stringify(result.messages.filter((message) => message.type === 'error')),
      );
      assert.equal(result.optionsSeen[0].workingDirectory, selected);
      assert.equal(store.get(thread.id).projectPath, selected);
    });

    for (const mode of [
      'missing-runtime-workspace',
      'invalid-default',
      'runtime-is-default',
      'denied-default',
      'foreign-owner',
      'system-thread',
      'deleted-thread',
      'missing-thread',
      'lookup-failed',
      'invalid-selected',
      'virtual-game',
    ]) {
      test(`default workspace never bypasses ${mode}`, async () => {
        const store = new ThreadStore();
        const thread = store.create(mode === 'foreign-owner' ? 'other-user' : 'user-1');
        if (mode === 'system-thread') thread.systemKind = 'connector_hub';
        if (mode === 'deleted-thread') store.softDelete(thread.id);
        if (mode === 'invalid-selected') store.updateProjectPath(thread.id, join(root, 'missing-selected'));
        if (mode === 'virtual-game') store.updateProjectPath(thread.id, 'games/werewolf');
        const saved = process.env.CAT_CAFE_WORKSPACE_ROOT;
        const savedRoots = process.env.PROJECT_ALLOWED_ROOTS;
        if (mode === 'missing-runtime-workspace') delete process.env.CAT_CAFE_WORKSPACE_ROOT;
        if (mode === 'invalid-default') process.env.CAT_CAFE_WORKSPACE_ROOT = join(root, 'missing-workspace');
        if (mode === 'runtime-is-default') process.env.CAT_CAFE_WORKSPACE_ROOT = runtime;
        if (mode === 'denied-default') process.env.PROJECT_ALLOWED_ROOTS = runtime;
        const target =
          mode === 'lookup-failed'
            ? {
                ...store,
                get: async () => {
                  throw new Error('controlled store failure');
                },
              }
            : store;
        try {
          const result = await dispatch(target, mode === 'missing-thread' ? 'does-not-exist' : thread.id);
          assert.equal(result.optionsSeen.length, 0, 'unsafe defaults must not reach the provider');
          assert.ok(result.messages.some((message) => message.type === 'error'));
        } finally {
          process.env.CAT_CAFE_WORKSPACE_ROOT = saved;
          if (savedRoots === undefined) delete process.env.PROJECT_ALLOWED_ROOTS;
          else process.env.PROJECT_ALLOWED_ROOTS = savedRoots;
        }
      });
    }
  });

test('ordinary plugin App Server freezes the owned default project before capturing native options', async () => {
  const store = new ThreadStore();
  const owner = 'user-1';
  const thread = store.create(owner, 'default');
  const catId = 'plugin-codex-default-fixture';
  const ref = 'plugin:local.agent-codex-app-server-candidate/codex-app-server';
  catRegistry.register(catId, {
    ...catRegistry.tryGet(fixtureCatId('opencode')).config,
    id: catId,
    clientId: 'openai',
    provider: 'openai',
    carrier: 'app_server',
    agentProvider: ref,
    defaultModel: 'gpt-6.2-sol',
  });
  const capture = (userId, key = ref) =>
    prepareInvocationExecutionBinding(
      { threadStore: store, apiUrl: 'http://127.0.0.1:1' },
      {
        userId,
        threadId: thread.id,
        catId,
        service: {
          implementationSnapshot: () => ({ key, generation: 'fixture' }),
          captureInvocationOptions: ({ workingDirectory, usesDefaultWorkspace }) => ({
            capturedDirectory: workingDirectory,
            usesDefaultWorkspace,
          }),
        },
      },
    );
  const binding = await capture(owner);
  assert.equal(binding.workspace.workingDirectory, workspace);
  assert.equal(binding.providerOptions.capturedDirectory, workspace);
  assert.equal(binding.providerOptions.usesDefaultWorkspace, true);
  assert.equal(binding.workspace.usesDefaultWorkspace, true);
  assert.equal(store.get(thread.id).projectPath, 'default');
  await assert.rejects(() => capture('other-owner'), /workspace|projectPath/i);
  assert.equal((await capture(owner, 'builtin:openai/app_server')).workspace.workingDirectory, undefined);
});

test('first-party plugin adapters resolve the default workspace on uncategorized default threads', async (t) => {
  const store = new ThreadStore();
  const owner = 'user-1';
  const thread = store.create(owner, 'default');
  const savedAgyTemplate = join(root, 'cat-template.json');
  const base = JSON.parse(await readFile(process.env.CAT_TEMPLATE_PATH, 'utf8'));
  const codex = base.breeds.find((breed) => breed.catId === 'codex');
  assert.ok(codex);
  const originalConfigRoot = process.env.CAT_CAFE_CONFIG_ROOT;
  process.env.CAT_CAFE_CONFIG_ROOT = root;
  t.after(() => {
    if (originalConfigRoot === undefined) delete process.env.CAT_CAFE_CONFIG_ROOT;
    else process.env.CAT_CAFE_CONFIG_ROOT = originalConfigRoot;
  });
  const { getRegisteredAcpConfig } = await import('../dist/config/cat-config-loader.js');
  const { resolveByAccountRef } = await import('../dist/config/account-resolver.js');
  await mkdir(join(root, '.cat-cafe'), { recursive: true });
  await writeFile(
    join(root, '.cat-cafe/accounts.json'),
    JSON.stringify({
      gemini: { clientId: 'google', authType: 'oauth' },
    }),
  );
  await writeFile(
    savedAgyTemplate,
    JSON.stringify({
      ...base,
      breeds: [
        ...base.breeds,
        {
          ...codex,
          id: 'fixture-agy',
          catId: 'plugin-default-google-acp',
          mentionPatterns: ['@fixture-agy'],
          defaultVariantId: 'saved',
          variants: [
            {
              id: 'saved',
              clientId: 'google',
              carrier: 'acp',
              defaultModel: 'model-fixture',
              agentProvider: 'plugin:official.agent-agy/agy',
              acp: { command: 'agy', startupArgs: ['acp'], transport: 'stdio' },
              mcpSupport: false,
            },
          ],
        },
      ],
    }),
  );
  const cases = [
    ['anthropic', 'sdk', 'plugin:local.agent-claude-code-sdk-candidate/claude-sdk'],
    ['anthropic', 'cli', 'plugin:official.agent-claude-code/claude-code'],
    ['openai', 'cli', 'plugin:official.agent-codex/codex'],
    ['openai', 'app_server', 'plugin:local.agent-codex-app-server-candidate/codex-app-server'],
    ['kimi', 'cli', 'plugin:official.agent-kimi/kimi'],
    ['kimi', 'acp', 'plugin:official.agent-kimi/kimi'],
    ['google', 'cli', 'plugin:official.agent-agy/agy'],
    ['google', 'acp', 'plugin:official.agent-agy/agy'],
    ['opencode', 'cli', 'plugin:local.agent-opencode-run-json-candidate/opencode-run-json'],
    ['opencode', 'acp', 'plugin:official.agent-opencode/opencode'],
    ['acp', 'acp', 'plugin:official.agent-dsh/dsh'],
  ];
  for (const [clientId, carrier, ref] of cases) {
    const catId = `plugin-default-${clientId}-${carrier}`;
    const savedAgy = clientId === 'google' && carrier === 'acp';
    catRegistry.register(catId, {
      ...catRegistry.tryGet(fixtureCatId('opencode')).config,
      id: catId,
      clientId,
      provider: clientId,
      carrier,
      agentProvider: ref,
      defaultModel: 'model-fixture',
      ...(savedAgy
        ? {
            configurationSource: 'managed_account',
            configurationTemplatePath: savedAgyTemplate,
            accountBindingMode: 'override',
            accountRef: 'gemini',
            agyProfile: { enabled: true, carrier: 'acp', model: 'model-fixture', profileId: 'personal' },
          }
        : {}),
    });
    if (savedAgy) {
      assert.equal(getRegisteredAcpConfig(catId, root, { persistMigrations: false })?.command, 'agy');
      assert.equal(resolveByAccountRef(root, 'gemini')?.syntheticNative, undefined);
    }
    const binding = await prepareInvocationExecutionBinding(
      { threadStore: store, apiUrl: 'http://127.0.0.1:1' },
      {
        userId: owner,
        threadId: thread.id,
        catId,
        service: {
          implementationSnapshot: () => ({ key: ref, generation: 'fixture' }),
        },
      },
    );
    assert.equal(binding.workspace.workingDirectory, workspace, `${clientId}/${carrier} missing default workspace`);
    assert.equal(binding.workspace.usesDefaultWorkspace, true);
    if (savedAgy) {
      assert.equal(binding.registeredAcpLaunch.agyProfile.profileId, 'personal');
      assert.ok(binding.frozenL0Input && Object.isFrozen(binding.frozenL0Input));
    }
  }
});
