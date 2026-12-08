import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { catRegistry, createCatId } from '@cat-cafe/shared';
import { loadResolvedCatConfig, toAllCatConfigs } from '../dist/config/cat-config-loader.js';
import { memoryOperationsThreadId } from '../dist/domains/memory/MemoryOperationsThread.js';
import { createCodexAppServerTransport } from '../dist/domains/plugin/declared/agent-adapter-native/codex/agent-adapter-codex-app-server-transport.js';
import {
  planCodexV2WatcherProcess,
  readCodexV2WatcherScope,
} from '../dist/domains/plugin/declared/agent-adapter-native/codex/agent-adapter-codex-v2-watcher-launch.js';
import { signedCodexAppServerArgs } from './helpers/declared-codex-exec.js';
import { officialAgentArchiveFixture } from './helpers/official-agent-archive-fixture.js';

const pluginId = 'official.agent-codex';
const catId = createCatId('qa-native-memory-cat');
const cwd = await mkdtemp(join(tmpdir(), 'cw-luna-native-'));
const privateHome = join(cwd, 'home');
const credentialHome = join(privateHome, '.codex');
await mkdir(credentialHome, { recursive: true });
await writeFile(join(credentialHome, 'config.toml'), '[mcp_servers.example]\ncommand = "unused"\n');
const inherited = toAllCatConfigs(
  loadResolvedCatConfig(resolve(import.meta.dirname, '../../../cat-template.json'), { persistMigrations: false }),
).codex;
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
const { admission, declaration } = officialAgentArchiveFixture(pluginId, 'codex-app-server');
const transport = (adapter = declaration, install = admission) =>
  createCodexAppServerTransport()(install, adapter, () => assert.fail('rejected action reached the Worker'));
const onlyWatcher = { ...declaration, capabilities: { watcher: true, watcherPanel: true } };
const onlyCuration = { ...declaration, capabilities: { memoryCuration: true } };

test('only the independently declared memory capability offers native curation', () => {
  assert.equal(transport()?.memoryCurationFor?.(catId), true);
  assert.equal(transport()?.memoryCurationFor?.('missing-role'), undefined);
  assert.equal(transport(onlyWatcher)?.memoryCurationFor?.(catId), undefined);
  assert.equal(transport(onlyCuration)?.memoryCurationFor?.(catId), true);
  assert.equal(
    transport(declaration, { ...admission, instance: { ...admission.instance, pluginId: 'third.party' } }),
    undefined,
  );
});

test('the memory Job keeps its owner and purpose, disables local tools and keeps the selected provider', async (t) => {
  const owner = {
    userId: 'private-owner',
    catId,
    threadId: memoryOperationsThreadId('private-owner'),
    invocationId: 'private-invocation',
    executionId: 'private-job',
  };
  const accountEnv = {
    HOME: privateHome,
    USERPROFILE: privateHome,
    CODEX_HOME: credentialHome,
    CODEX_SQLITE_HOME: privateHome,
  };
  const capture = transport().captureInvocationOptionsFor(catId);
  const input = {
    workingDirectory: cwd,
    usesDefaultWorkspace: false,
    accountEnv,
    toolExecutionPolicy: { mode: 'read_only' },
    memoryCuration: 'summarize',
    mcpSupport: false,
  };
  const captured = await capture(input);
  assert.equal(captured.frozenCodexMcpInput, undefined);
  await assert.rejects(capture({ ...input, memoryCuration: undefined }));
  await assert.rejects(capture({ ...input, mcpSupport: true }));
  await assert.rejects(transport(onlyWatcher).captureInvocationOptionsFor(catId)(input));
  let active = true;
  const nativeLaunch = {
    catId,
    projectRoot: cwd,
    workingDirectory: cwd,
    durableSessionId: 'private-memory-session',
    codexOrdinary: { policy: {}, profile: captured.codexOrdinaryNativeProfile },
    memoryCuration: {
      purpose: 'summarize',
      audit: owner,
      callbackEnv: {
        CAT_CAFE_INVOCATION_ID: owner.invocationId,
        CAT_CAFE_USER_ID: owner.userId,
        CAT_CAFE_THREAD_ID: owner.threadId,
        CAT_CAFE_CAT_ID: catId,
      },
    },
    assertSessionBindingCurrent: async () => {
      assert.ok(active, 'selection revoked');
    },
  };
  const context = {
    action: 'openSession',
    cwd,
    invocationId: owner.invocationId,
    toolExecutionPolicy: input.toolExecutionPolicy,
    accountEnv,
    nativeLaunch,
  };
  const read = (ctx = context, execution = owner) => readCodexV2WatcherScope(ctx, { execution }, 'gpt-6.2-sol');
  const scope = await read();
  assert.equal(scope.mode, 'summarize');
  const plan = await planCodexV2WatcherProcess(scope, new AbortController().signal);
  assert.deepEqual(plan.nativePolicy, { sandbox: 'read-only', approvalPolicy: 'never' });
  assert.deepEqual(plan.mcpPolicy, []);
  const args = await signedCodexAppServerArgs(t, plan);
  assert.ok(args.includes('model_provider="openai"'));
  assert.ok(args.includes('mcp_servers={"example"={"enabled"=false}}'));
  for (const feature of ['apps', 'shell_tool', 'hooks', 'code_mode_host']) {
    assert.ok(
      args.some((arg, index) => arg === feature && args[index - 1] === '--disable'),
      feature,
    );
  }
  assert.ok(!args.some((arg) => arg.startsWith('model_context_window=')));
  const recall = await read({
    ...context,
    nativeLaunch: { ...nativeLaunch, memoryCuration: { ...nativeLaunch.memoryCuration, purpose: 'recall' } },
  });
  assert.notEqual(scope.key, recall.key);
  for (const ctx of [
    { ...context, toolExecutionPolicy: { mode: 'watcher' } },
    { ...context, nativeLaunch: { ...nativeLaunch, watcher: { mode: 'watcher', bounded: {} } } },
    {
      ...context,
      nativeLaunch: { ...nativeLaunch, memoryCuration: { ...nativeLaunch.memoryCuration, purpose: 'other' } },
    },
  ])
    await assert.rejects(read(ctx));
  const business = { ...owner, threadId: 'business-thread' };
  await assert.rejects(
    read(
      {
        ...context,
        nativeLaunch: {
          ...nativeLaunch,
          memoryCuration: {
            ...nativeLaunch.memoryCuration,
            audit: business,
            callbackEnv: { ...nativeLaunch.memoryCuration.callbackEnv, CAT_CAFE_THREAD_ID: business.threadId },
          },
        },
      },
      business,
    ),
  );
  active = false;
  await assert.rejects(scope.assertCurrent(), /selection revoked/);
});
