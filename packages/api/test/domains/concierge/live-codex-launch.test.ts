import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { catRegistry } from '@cat-cafe/shared';
import { captureCodexLaunchPolicy } from '../../../src/config/codex-cli.js';
import { codexCliConfig, codexConfigRecord } from '../../../src/config/codex-launch-config.js';
import { projectNativeLaunch } from '../../../src/domains/plugin/declared/agent-adapter/project-agent-native-launch.js';
import { createCodexAppServerTransport } from '../../../src/domains/plugin/declared/agent-adapter-native/codex/agent-adapter-codex-app-server-transport.js';
import {
  planCodexV2LiveProcess,
  readCodexV2LiveScope,
} from '../../../src/domains/plugin/declared/agent-adapter-native/codex/agent-adapter-codex-v2-live-launch.js';
import { signedCodexAppServerArgs } from '../../helpers/declared-codex-exec.js';
import { officialAgentArchiveFixture } from '../../helpers/official-agent-archive-fixture.js';

test('the declared Live carrier preserves the role account and session while admitting only call-owned native MCP', async (t) => {
  const sandbox = await mkdtemp(join(tmpdir(), 'registered-live-launch-'));
  const credentialHome = join(sandbox, '.codex');
  const projectRoot = join(sandbox, 'workspace');
  const policy = join(sandbox, 'policy');
  await Promise.all([mkdir(credentialHome), mkdir(projectRoot), mkdir(policy)]);
  const originalPolicy = process.env.ProgramData;
  process.env.ProgramData = policy;
  t.after(async () => {
    if (originalPolicy === undefined) delete process.env.ProgramData;
    else process.env.ProgramData = originalPolicy;
    await rm(sandbox, { recursive: true, force: true });
  });
  const configPath = join(credentialHome, 'config.toml');
  await writeFile(configPath, '[mcp_servers.fixture-ambient]\ncommand = "fixture-only"\n');
  const owner = {
    userId: 'owner',
    threadId: 'live-thread',
    catId: 'live-codex',
    invocationId: 'live-turn',
    executionId: 'execution',
  };
  t.mock.method(catRegistry, 'tryGet', () => ({
    config: {
      clientId: 'openai',
      carrier: 'app_server',
      configurationSource: 'native_tool',
      agentProvider: 'plugin:official.agent-codex/codex-app-server',
      mcpSupport: true,
    },
  }));
  const { admission, declaration } = officialAgentArchiveFixture('official.agent-codex', 'codex-app-server');
  const allowed = { ...declaration, capabilities: { ...declaration.capabilities, liveCompanion: true } };
  const transport = createCodexAppServerTransport()(admission, allowed, async () =>
    assert.fail('unexpected Worker action'),
  );
  assert.ok(transport);
  assert.equal(transport.liveCompanionFor?.(owner.catId), true);
  const capture = transport.captureInvocationOptionsFor?.(owner.catId);
  assert.ok(capture);
  const job = {
    execution: owner,
    async take() {
      assert.fail('fixture must not start the native executable');
    },
  };
  const signal = new AbortController().signal;
  const callbackEnv = {
    CAT_CAFE_USER_ID: owner.userId,
    CAT_CAFE_THREAD_ID: owner.threadId,
    CAT_CAFE_CAT_ID: owner.catId,
    CAT_CAFE_INVOCATION_ID: owner.invocationId,
    CAT_CAFE_CALLBACK_TOKEN: 'fixture-callback-secret',
  };
  let configurations = 0;
  const call = {
    finished: Promise.resolve(),
    async ready() {},
    async observe() {},
    async configure(environment: typeof callbackEnv) {
      assert.equal(environment, callbackEnv);
      configurations++;
      return {
        mcp_servers: { 'cat-cafe-memory': { enabled: true, required: true, command: 'fixture-owner-only' } },
        'features.shell_tool': false,
        'apps._default.enabled': false,
      };
    },
  };
  const accountEnv = { HOME: sandbox, CODEX_HOME: credentialHome, OPENAI_API_KEY: 'fixture-unrelated-credential' };
  async function context() {
    const captured = await capture!({
      workingDirectory: projectRoot,
      accountEnv,
      mcpSupport: true,
      liveCompanion: call,
    });
    assert.equal(captured.frozenCodexMcpInput, undefined);
    const nativeLaunch = projectNativeLaunch(owner.catId, {
      ...captured,
      invocationId: owner.invocationId,
      auditContext: owner,
      callbackEnv,
      hostSessionId: 'original-host-session',
      executionAccountProjectRoot: projectRoot,
      workingDirectory: projectRoot,
      codexLaunchPolicy: captureCodexLaunchPolicy({}),
      liveCompanion: call,
      async assertSessionBindingCurrent() {},
    });
    return {
      action: 'openSession' as const,
      invocationId: owner.invocationId,
      cwd: projectRoot,
      accountEnv,
      nativeLaunch,
    };
  }

  const launch = await context();
  await assert.rejects(
    () => readCodexV2LiveScope(launch, { ...job, execution: { ...owner, threadId: 'foreign' } }),
    /does not own/,
  );
  assert.equal(configurations, 0);
  const scope = await readCodexV2LiveScope(launch, job);
  const plan = await planCodexV2LiveProcess(scope, signal);
  assert.deepEqual(plan.liveMcpServers, ['cat-cafe-memory']);
  assert.deepEqual(plan.nativePolicy, { sandbox: 'read-only', approvalPolicy: 'never' });
  assert.equal(plan.env.CODEX_HOME.toLowerCase(), credentialHome.toLowerCase());
  const args = await signedCodexAppServerArgs(t, plan);
  assert.ok(args.includes('realtime_conversation'));
  assert.deepEqual(codexConfigRecord(codexCliConfig(args).mcp_servers)['fixture-ambient'], { enabled: false });
  assert.ok(!args.some((arg) => arg.includes(callbackEnv.CAT_CAFE_CALLBACK_TOKEN)));
  assert.ok(!Object.values(plan.env).includes(accountEnv.OPENAI_API_KEY));

  await writeFile(configPath, '[mcp_servers.cat-cafe-memory]\ncommand = "foreign-inherited-fixture"\n');
  await assert.rejects(
    async () =>
      signedCodexAppServerArgs(
        t,
        await planCodexV2LiveProcess(await readCodexV2LiveScope(await context(), job), signal),
      ),
    /cannot share an inherited MCP server name/,
  );
});
