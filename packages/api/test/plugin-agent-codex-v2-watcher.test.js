import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { catRegistry, createCatId } from '@cat-cafe/shared';
import { loadResolvedCatConfig, toAllCatConfigs } from '../dist/config/cat-config-loader.js';
import { createCodexAppServerTransport } from '../dist/domains/plugin/declared/agent-adapter-native/codex/agent-adapter-codex-app-server-transport.js';
import { hasCodexAppServerBinding } from '../dist/domains/plugin/declared/agent-adapter-native/codex/agent-adapter-codex-v2-oauth.js';
import {
  watcherOpenPort,
  watcherPanelOpenPort,
  watcherPanelTurnPort,
  watcherTurnPort,
} from '../dist/domains/plugin/declared/agent-adapter-native/codex/agent-adapter-codex-v2-watcher-port.js';
import { officialAgentArchiveFixture } from './helpers/official-agent-archive-fixture.js';

test('App Server consumes the same implicit role binding and rejects null or different carriers', () => {
  const role = { clientId: 'openai', carrier: 'app_server' };
  const official = 'plugin:official.agent-codex/codex-app-server';
  assert.equal(hasCodexAppServerBinding(role), true);
  assert.equal(hasCodexAppServerBinding({ ...role, agentProvider: official }), true);
  assert.equal(hasCodexAppServerBinding({ ...role, agentProvider: null }), false);
  assert.equal(hasCodexAppServerBinding({ ...role, carrier: 'cli', agentProvider: official }), false);
  assert.equal(hasCodexAppServerBinding({ ...role, clientId: 'anthropic', agentProvider: official }), false);
});

test(
  'only the selected Codex archive carries the declared watcher capabilities',
  { skip: process.platform !== 'win32' },
  async () => {
    const select = createCodexAppServerTransport();
    const pluginId = 'official.agent-codex';
    const { admission, declaration } = officialAgentArchiveFixture(pluginId, 'codex-app-server');
    const inherited = toAllCatConfigs(
      loadResolvedCatConfig(resolve(import.meta.dirname, '../../../cat-template.json'), { persistMigrations: false }),
    ).codex;
    const catId = createCatId('qa-codex-watcher');
    catRegistry.register(catId, {
      ...inherited,
      id: catId,
      agentProvider: undefined,
      configurationSource: 'native_tool',
      accountBindingMode: 'inherit',
      clientId: 'openai',
      carrier: 'app_server',
      accountRef: undefined,
    });

    const { instance, packageRecord } = admission;
    for (const [candidate, adapter, expected] of [
      [admission, { ...declaration, capabilities: { ...declaration.capabilities, watcher: false } }, undefined],
      [admission, declaration, { bounded: true }],
      [{ instance, packageRecord: { ...packageRecord, packageDigest: 'unverified' } }, declaration, undefined],
      [
        { instance, packageRecord: { ...packageRecord, provenance: { kind: 'local-archive' } } },
        declaration,
        undefined,
      ],
    ]) {
      const transport = select(candidate, adapter, () => assert.fail('denied action reached the Worker'));
      assert.deepEqual(transport?.codexWatcherModesFor?.(catId), expected);
      assert.equal(transport?.codexWatcherModesFor?.('missing-member'), undefined);
      assert.equal(transport?.watcherPanelFor?.(catId), candidate === admission ? true : undefined);
      assert.equal(transport?.watcherPanelFor?.('missing-member'), undefined);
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

test('the panel port binds tools and completion to its admitted native turn', async () => {
  const tools = [{ name: 'cat_cafe_offer_suggestion', inputSchema: { type: 'object' } }];
  const calls = [];
  const signal = new AbortController().signal;
  const panel = {
    tools,
    callTool: async (...args) => {
      calls.push(args);
      return { success: true };
    },
  };
  const prepare = watcherPanelOpenPort(panel, 'Watch the selected thread', () => true, { ambient: { enabled: false } });
  const plan = await prepare.prepare();
  assert.equal(plan.mode, 'panel');
  assert.equal(plan.tools, tools);
  assert.deepEqual(plan.config, { model_provider: 'openai', mcp_servers: { ambient: { enabled: false } } });
  await assert.rejects(prepare.prepare(), /unavailable/);
  const checks = [];
  const port = watcherPanelTurnPort(
    panel,
    'native-one',
    signal,
    () => true,
    async () => {
      checks.push('admitted');
    },
  );
  const identity = { threadId: 'native-one', turnId: 'turn-one' };
  const request = { ...identity, tool: tools[0].name, callId: 'call-one', arguments: {} };
  await assert.rejects(port.callTool(request), /outside the authorized turn/);
  assert.equal(
    await port.beforeTurn({ threadId: 'native-one', history: { read: assert.fail, revert: assert.fail } }),
    true,
  );
  await port.accepted(identity);
  await assert.rejects(port.callTool({ ...request, tool: 'cat_cafe_post_message' }), /outside the authorized turn/);
  await assert.rejects(port.callTool({ ...request, turnId: 'another' }), /outside the authorized turn/);
  assert.deepEqual(await port.callTool(request), { success: true });
  assert.deepEqual(calls, [[request.tool, {}, request.callId, signal]]);
  assert.deepEqual(checks, ['admitted']);
  await port.completed(identity);
  await assert.rejects(port.callTool(request), /native thread is unavailable/);
});
