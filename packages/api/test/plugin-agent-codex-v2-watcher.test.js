import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { catRegistry, createCatId } from '@cat-cafe/shared';
import { loadResolvedCatConfig, toAllCatConfigs } from '../dist/config/cat-config-loader.js';
import {
  codexV2ImportArchiveDigest,
  codexV2OAuthArchiveDigest,
  codexV2OrdinaryArchiveDigest,
  codexV2SupportsHistoryImport,
  codexV2WatcherArchiveDigest,
  createCodexV2CanaryTransport,
} from '../dist/domains/plugin/declared/agent-adapter-native/codex/agent-adapter-codex-v2-canary.js';
import {
  watcherOpenPort,
  watcherTurnPort,
} from '../dist/domains/plugin/declared/agent-adapter-native/codex/agent-adapter-codex-v2-watcher-port.js';

test('all verified history-capable Codex archives retain their existing import path', () => {
  for (const digest of [
    codexV2ImportArchiveDigest,
    codexV2OAuthArchiveDigest,
    codexV2OrdinaryArchiveDigest,
    codexV2WatcherArchiveDigest,
  ])
    assert.equal(codexV2SupportsHistoryImport(digest), true);
  assert.equal(codexV2SupportsHistoryImport('unverified'), false);
  assert.equal(codexV2SupportsHistoryImport(undefined), false);
});

test(
  'only the selected Codex archive carries the bounded watcher capability',
  { skip: process.platform !== 'win32' },
  async () => {
    const select = createCodexV2CanaryTransport();
    const pluginId = 'local.agent-codex-app-server-candidate';
    const declaration = { id: 'codex-app-server', protocolVersion: 2 };
    const inherited = toAllCatConfigs(
      loadResolvedCatConfig(resolve(import.meta.dirname, '../../../cat-template.json'), { persistMigrations: false }),
    ).codex;
    const catId = createCatId('qa-codex-watcher');
    catRegistry.register(catId, {
      ...inherited,
      id: catId,
      agentProvider: 'plugin:' + pluginId + '/codex-app-server',
      configurationSource: 'native_tool',
      accountBindingMode: 'inherit',
      clientId: 'openai',
      carrier: 'app_server',
      accountRef: undefined,
    });

    for (const [installed, authority, expected] of [
      [codexV2OrdinaryArchiveDigest, codexV2OrdinaryArchiveDigest, undefined],
      [codexV2WatcherArchiveDigest, codexV2WatcherArchiveDigest, { bounded: true }],
      [codexV2WatcherArchiveDigest, codexV2OrdinaryArchiveDigest, undefined],
      ['other', 'other', undefined],
    ]) {
      const transport = select(
        {
          instance: { pluginId, packageDigest: installed },
          packageRecord: { pluginId, packageDigest: authority, provenance: { kind: 'local-archive' } },
        },
        declaration,
        () => assert.fail('denied action reached the Worker'),
      );
      assert.deepEqual(transport?.codexWatcherModesFor?.(catId), expected);
      assert.equal(transport?.codexWatcherModesFor?.('missing-member'), undefined);
      if (!transport) continue;
      for (const watcher of [{ mode: 'watcher_panel' }, { mode: 'watcher' }])
        await assert.rejects(
          transport('openSession', {}, AbortSignal.timeout(1000), { nativeLaunch: { watcher } }),
          /Host grant/,
        );
    }
  },
);

test('opening a watcher waits for native account authorization and keeps the Host budget and tool surface', async () => {
  let authorized = false;
  let configurations = 0;
  const frozen = { config: {}, account: { type: 'chatgpt' }, transportEnv: {} };
  const owner = {
    instructions: 'Observe this selected thread',
    tools: [],
    outputSchema: {},
    config: { model_context_window: 30000, mcp_servers: {}, features: { hooks: false } },
    async configureProvider(input) {
      configurations++;
      assert.equal(input, frozen);
      return { features: { enable_request_compression: false } };
    },
  };
  const port = watcherOpenPort(owner, frozen, () => authorized);
  await assert.rejects(port.prepare(), /unavailable/);
  authorized = true;
  const actual = await port.prepare();
  assert.equal(actual.config.model_context_window, 30000);
  assert.deepEqual(actual.config.features, { hooks: false, enable_request_compression: false });
  assert.deepEqual(actual.config.mcp_servers, {});
  await assert.rejects(port.prepare(), /unavailable/);
  assert.equal(configurations, 1);
});

test('checkpoint operations and tools stay with the durable thread, accepted turn and current activation', async () => {
  let active = true;
  const trace = [];
  const threadId = 'native-one';
  const turnId = 'turn-one';
  const history = {
    async read() {
      trace.push('read');
    },
    async revert(id) {
      trace.push('revert ' + id);
    },
  };
  const owner = {
    async bindNative(id) {
      assert.equal(id, threadId);
      trace.push('bound');
    },
    async beforeTurn({ client }) {
      assert.throws(
        () => client.request('thread/read', { threadId: 'other', includeTurns: true }),
        /bound native history/,
      );
      assert.throws(() => client.request('thread/fork', { threadId }), /bound native history/);
      await client.request('thread/read', { threadId, includeTurns: true });
      return true;
    },
    async accepted() {
      trace.push('accepted');
    },
    async callTool() {
      trace.push('tool');
      return { ok: true };
    },
    async completed({ client }) {
      await client.request('thread/revert', { threadId, beforeTurnId: turnId });
    },
  };
  const port = watcherTurnPort(
    owner,
    threadId,
    () => active,
    async () => {
      trace.push('prepared');
    },
  );
  await assert.rejects(port.callTool({ threadId, turnId }), /no longer active/);
  assert.equal(await port.beforeTurn({ threadId, history }), true);
  await port.accepted({ threadId, turnId });
  await assert.rejects(port.callTool({ threadId, turnId: 'other' }), /another turn/);
  await port.callTool({ threadId, turnId });
  active = false;
  await assert.rejects(port.callTool({ threadId, turnId }), /no longer active/);
  active = true;
  await port.completed({ threadId, turnId, history });
  await assert.rejects(port.completed({ threadId, turnId, history }), /no longer active/);
  assert.deepEqual(trace, ['bound', 'read', 'prepared', 'accepted', 'tool', 'revert turn-one']);
});

test('an idle recovery probe reads the saved thread without preparing a model request', async () => {
  const trace = [];
  const port = watcherTurnPort(
    {
      async bindNative() {
        trace.push('bound');
      },
      async beforeTurn({ threadId, client }) {
        await client.request('thread/read', { threadId, includeTurns: true });
        return false;
      },
    },
    'original',
    () => true,
    () => assert.fail('control probe prepared a model request'),
  );
  assert.equal(
    await port.beforeTurn({
      threadId: 'original',
      history: {
        async read() {
          trace.push('read');
        },
      },
    }),
    false,
  );
  await assert.rejects(port.accepted({ threadId: 'original', turnId: 'unopened' }), /no longer active/);
  assert.deepEqual(trace, ['bound', 'read']);
});

test('opening a watcher preserves disabled ambient native MCP servers in thread config', async () => {
  const port = watcherOpenPort(
    {
      instructions: 'Observe this selected thread',
      tools: [],
      outputSchema: {},
      config: { model_context_window: 30000, mcp_servers: {}, features: { hooks: false } },
      async configureProvider() {
        return { features: { enable_request_compression: false } };
      },
    },
    { config: {}, account: { type: 'chatgpt' }, transportEnv: {} },
    () => true,
    { 'magpie-memory': { enabled: false }, node_repl: { enabled: false } },
  );
  const actual = await port.prepare();
  assert.deepEqual(actual.config.mcp_servers, {
    'magpie-memory': { enabled: false },
    node_repl: { enabled: false },
  });
});
