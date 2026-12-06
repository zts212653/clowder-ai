import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { catRegistry } from '@cat-cafe/shared';
import { createCodexAppServerTransport } from '../dist/domains/plugin/declared/agent-adapter-native/codex/agent-adapter-codex-app-server-transport.js';
import { officialAgentArchiveFixture } from './helpers/official-agent-archive-fixture.js';
import { routeSerial } from '../dist/domains/cats/services/agents/routing/route-serial.js';
import { ContextEpochOwner } from '../dist/domains/cats/services/session/context/ContextEpochOwner.js';
import { InMemoryContextEpochStore } from '../dist/domains/cats/services/stores/ports/ContextEpochStore.js';
import { ThreadStore } from '../dist/domains/cats/services/stores/ports/ThreadStore.js';

for (const followup of [false, true]) {
  test(`serial Live admission skips ordinary MCP only for the Live member; followup=${followup}`, async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'codex-live-admission-'));
    mkdirSync(join(root, '.codex'));
    mkdirSync(join(root, 'policy'));
    mkdirSync(join(root, '.cat-cafe'));
    copyFileSync(process.env.CAT_TEMPLATE_PATH, join(root, 'cat-template.json'));
    const isolated = {
      CAT_CAFE_CONFIG_ROOT: root,
      CAT_CAFE_GLOBAL_CONFIG_ROOT: root,
      CODEX_HOME: join(root, '.codex'),
      ProgramData: join(root, 'policy'),
      PROJECT_ALLOWED_ROOTS: root,
    };
    const previous = Object.keys(isolated).map((key) => [key, process.env[key]]);
    Object.assign(process.env, isolated);
    const all = catRegistry.getAllConfigs();
    const nextId = 'codex-live-followup';
    catRegistry.reset();
    Object.entries(all).forEach(([id, config]) =>
      catRegistry.register(id, {
        ...config,
        ...(id === 'codex'
          ? {
              mcpSupport: false,
              clientId: 'openai',
              carrier: 'app_server',
              configurationSource: 'native_tool',
              agentProvider: undefined,
              accountRef: undefined,
              accountBindingMode: 'inherit',
            }
          : {}),
      }),
    );
    catRegistry.register(nextId, { ...catRegistry.getOrThrow('codex').config, id: nextId, mcpSupport: true });
    t.after(() => {
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      catRegistry.reset();
      Object.entries(all).forEach(([id, config]) => catRegistry.register(id, config));
      rmSync(root, { recursive: true, force: true });
    });
    const live = {
      finished: Promise.resolve(),
      ready: async () => {},
      observe: async () => {},
      configure: async () => ({ mcp_servers: {} }),
    };
    const { admission, declaration } = officialAgentArchiveFixture('official.agent-codex', 'codex-app-server');
    const adapter = { ...declaration, capabilities: { ...declaration.capabilities, liveCompanion: true } };
    const transport = createCodexAppServerTransport()(admission, adapter, () => assert.fail('no provider process'));
    assert.ok(transport);
    const invoked = [];
    const services = Object.fromEntries(
      [
        ['codex', 'codex'],
        [nextId, nextId],
      ].map(([id]) => [
        id,
        {
          captureInvocationOptions: transport.captureInvocationOptionsFor(id),
          async *invoke(_prompt, options) {
            invoked.push(options.liveCompanion);
            yield { type: 'done', catId: id, timestamp: Date.now() };
          },
        },
      ]),
    );
    const threadStore = new ThreadStore();
    const thread = threadStore.create('owner', 'isolated Live admission');
    threadStore.updateProjectPath(thread.id, root);
    const deps = {
      services,
      invocationDeps: {
        threadStore,
        apiUrl: 'http://127.0.0.1:13004',
        contextEpochOwner: new ContextEpochOwner(new InMemoryContextEpochStore()),
        registry: {
          create: () => ({ invocationId: 'fixture-live', callbackToken: 'fixture-only' }),
          verify: async () => ({ ok: false }),
        },
        sessionManager: {
          get: async () => null,
          getOrCreate: async () => ({}),
          store: async () => {},
          delete: async () => {},
          resolveWorkingDirectory: () => root,
        },
      },
      messageStore: {
        append: async (message) => ({ id: 'fixture-message', ...message }),
        getRecent: () => [],
        getMentionsFor: () => [],
        getRecentMentionsFor: () => [],
        getBefore: () => [],
        getByThread: () => [],
        getByThreadAfter: () => [],
        getByThreadBefore: () => [],
      },
      socketManager: { broadcastToRoom() {} },
    };
    const messages = await Array.fromAsync(
      routeSerial(deps, followup ? ['codex', nextId] : ['codex'], 'isolated Live task', 'owner', thread.id, {
        thinkingMode: 'play',
        liveCompanion: live,
      }),
    );
    const errors = messages.filter((message) => message.type === 'error');
    if (followup) {
      assert.equal(errors.length, 1, 'the ordinary member must still validate its MCP source');
      assert.equal(errors[0].catId, nextId);
      assert.equal(errors[0].errorCode, 'execution_binding_unavailable');
      assert.match(errors[0].error, /capabilities source is missing or unreadable/);
    } else assert.deepEqual(errors, []);
    assert.deepEqual(invoked, [live], 'only the first member receives the Live channel');
  });
}
