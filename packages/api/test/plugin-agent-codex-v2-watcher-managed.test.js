import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { catRegistry, createCatId } from '@cat-cafe/shared';
import Fastify from 'fastify';
import { loadResolvedCatConfig, toAllCatConfigs } from '../dist/config/cat-config-loader.js';
import { InMemoryTurnExecutionStore } from '../dist/domains/cats/services/stores/memory/InMemoryTurnExecutionStore.js';
import { ThreadStore } from '../dist/domains/cats/services/stores/ports/ThreadStore.js';
import { MemoryConciergeConfigStore } from '../dist/domains/concierge/ConciergeConfigStore.js';
import { watcherRoutes } from '../dist/routes/watcher.js';
import { bindWindowsProviderHostScope } from '../dist/utils/windows-provider-host.js';
import { officialAgentArchiveFixture } from './helpers/official-agent-archive-fixture.js';

const pluginId = 'official.agent-codex';
const contributionId = 'codex-app-server';
const ref = 'plugin:' + pluginId + '/' + contributionId;
const identity = { userId: 'watched-user', workspaceId: 'watched-workspace' };
const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fixture = Symbol.for('clowder.test.watcher-managed-oauth');
const windows = { skip: process.platform !== 'win32' };
const canaryUrl = new URL(
  '../dist/domains/plugin/declared/agent-adapter-native/codex/agent-adapter-codex-app-server-transport.js',
  import.meta.url,
);

function resolveTransport(canary, invoke) {
  const { admission, declaration } = officialAgentArchiveFixture(pluginId, contributionId);
  const launchPlan = [
    {
      id: 'codex-app-server',
      action: 'openSession',
      carrier: 'app_server',
      executable: {
        source: 'packageNode',
        command: 'src/app-server/launch-helper.mjs',
        nativeInput: { command: 'codex' },
      },
      args: [],
      cwd: 'workspace',
      transport: 'stdio',
    },
  ];
  const transport = canary.createCodexAppServerTransport()(
    admission,
    { ...declaration, launchPlan },
    invoke,
    process.cwd(),
  );
  assert.ok(transport);
  return transport;
}

// The product transport receives an isolated fake process and account/workspace inputs.
// Its callback and the Worker-facing prepare gate stay real; it starts no process and opens no socket.
async function withSyntheticProcess(run) {
  const receipts = [];
  globalThis[fixture] = receipts;
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      const resolved = nextResolve(specifier, context);
      if (!context.parentURL?.endsWith('?managed-watcher-proof')) return resolved;
      const real = JSON.stringify(resolved.url);
      const remote = 'import * as original from ' + real + '; export * from ' + real + ';';
      const port = resolved.url.split('/').at(-1);
      switch (port) {
        case 'agent-opening-process.js':
          return portSource(remote + 'export const openDeclaredAgentConnection = async () => ({});');
        case 'codex-app-server-history-owner.js':
          return portSource(
            remote +
              'export const codexV2OAuthBindings = { record: async (key,id,account) => { globalThis[Symbol.for("clowder.test.watcher-managed-oauth")].push({key,id,account}); return true; } };',
          );
        case 'agent-adapter-codex-v2-watcher-launch.js':
          return portSource(
            remote +
              [
                'export const readCodexV2WatcherScope = async context => ({',
                ' cwd:context.cwd, key:"durable-watcher-scope", account:{mode:context.nativeLaunch.descriptor?"managed":"native"},',
                ' assertCurrent:async()=>{} });',
                'export const planCodexV2WatcherProcess = async scope => ({',
                ' cwd:scope.cwd, args:[], env:{}, nativePolicy:{sandbox:"read-only",approvalPolicy:"never"},',
                ' mcpPolicy:[], transportEnv:{} });',
              ].join(''),
          );
        default:
          return resolved;
      }
    },
  });
  try {
    const transport = await import(canaryUrl.href + '?managed-watcher-proof');
    return await run(transport, receipts);
  } finally {
    hook.deregister();
    delete globalThis[fixture];
  }
}

function portSource(code) {
  return { url: 'data:text/javascript,' + encodeURIComponent(code), shortCircuit: true };
}

test('managed first open accepts only the frozen account and workspace proof', windows, async () => {
  await withSyntheticProcess(async (canary, receipts) => {
    for (const [userId, workspaceId, managed, expected] of [
      [identity.userId, identity.workspaceId, true, true],
      ['different-user', identity.workspaceId, true, false],
      [identity.userId, 'different-workspace', true, false],
      ['platform-native-user', 'platform-native-workspace', false, true],
    ]) {
      let preparations = 0;
      const owner = {
        executionId: 'parent',
        invocationId: 'first-open',
        threadId: 'thread',
        catId: 'cat',
        userId: 'owner',
      };
      const nativeId = '00000000-0000-4000-8000-000000000175';
      const cwd = process.cwd();
      const signal = new AbortController().signal;
      const proof = digest([userId, workspaceId]);
      const transport = resolveTransport(canary, async (action, params, _signal, port) => {
        assert.equal(action, 'openSession');
        assert.equal(params.resume, undefined, 'the account verdict must also gate a fresh binding');
        await port.openProcess({ hostSessionId: owner.invocationId, args: ['app-server'] }, signal);
        const admitted = await port.authorizeAccount(proof, signal);
        if (!admitted) {
          await assert.rejects(port.watcher.prepare(), /preparation unavailable/);
          return { ok: false, code: 'failed', reason: 'fixture login rejected' };
        }
        await port.watcher.prepare({ config: {}, account: { type: 'chatgpt' } });
        return { ok: true, binding: { state: 'bound', nativeSessionId: nativeId } };
      });
      const before = receipts.length;
      const context = {
        action: 'openSession',
        invocationId: owner.invocationId,
        cwd,
        nativeLaunch: {
          ...(managed ? { descriptor: { identity } } : {}),
          watcher: {
            mode: 'watcher',
            bounded: {
              instructions: 'fixture instructions',
              tools: [],
              outputSchema: {},
              config: {},
              async configureProvider() {
                preparations++;
                return {};
              },
            },
          },
        },
      };
      const iteration = bindWindowsProviderHostScope(
        () =>
          (async function* () {
            yield await transport(
              'openSession',
              { sessionId: owner.invocationId, instructions: 'fixture instructions' },
              signal,
              context,
            );
          })(),
        { execution: owner, take: async () => ({}) },
      );
      const result = (await iteration.next()).value;
      assert.equal(result.ok, expected, 'only a matching managed proof can prepare a first turn');
      assert.equal(preparations, expected ? 1 : 0);
      assert.equal(receipts.length - before, expected ? 1 : 0);
      if (expected) assert.equal(result.binding.nativeSessionId, nativeId);
    }
  });
});

test('one torn managed account leaves settings readable and the native member available', windows, async () => {
  const canary = await import(canaryUrl.href);
  const transport = resolveTransport(canary, () => assert.fail('watcher settings tried to contact a Worker'));
  const root = await mkdtemp(join(tmpdir(), 'cw-manage-'));
  const previous = process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT;
  const app = Fastify();
  try {
    process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = root;
    await mkdir(join(root, '.cat-cafe'));
    const accountRef = 'codex-00000000-0000-0000-0000-000000000175';
    await writeFile(
      join(root, '.cat-cafe', 'credentials.json'),
      JSON.stringify({
        [accountRef]: { apiKey: 'synthetic-orphaned-credential' },
      }),
    );
    const inherited = toAllCatConfigs(
      loadResolvedCatConfig(resolve(import.meta.dirname, '../../../cat-template.json'), { persistMigrations: false }),
    ).codex;
    const native = createCatId('qa-watcher-sound-native');
    const broken = createCatId('qa-watcher-torn-managed');
    const common = { ...inherited, agentProvider: ref, clientId: 'openai', carrier: 'app_server' };
    catRegistry.register(native, { ...common, id: native, configurationSource: 'native_tool', accountRef: undefined });
    catRegistry.register(broken, {
      ...common,
      id: broken,
      configurationSource: 'managed_account',
      accountBindingMode: 'override',
      accountRef,
      mcpSupport: false,
    });
    app.addHook('onRequest', async (request) => {
      request.sessionUserId = process.env.DEFAULT_OWNER_USER_ID ?? 'default-user';
    });
    await app.register(watcherRoutes, {
      configStore: new MemoryConciergeConfigStore(),
      threadStore: new ThreadStore(),
      labelStore: { list: async () => [] },
      turnExecutionStore: new InMemoryTurnExecutionStore(),
      capability: (catId) =>
        transport.codexWatcherModesFor(catId)?.bounded
          ? { supported: true, mechanism: 'native_revert', maxWorkingContextTokens: 30000, toolPolicy: 'watcher' }
          : { supported: false, reason: 'unavailable in test' },
    });
    const response = await app.inject({
      url: '/api/watcher/config',
      headers: { host: 'localhost', origin: 'http://localhost:3171' },
    });
    assert.equal(response.statusCode, 200);
    const members = response.json().members;
    assert.equal(members.find((member) => member.catId === broken).capability.supported, false);
    assert.equal(members.find((member) => member.catId === native).capability.supported, true);
  } finally {
    await app.close();
    if (previous === undefined) delete process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT;
    else process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = previous;
    await rm(root, { recursive: true, force: true });
  }
});
