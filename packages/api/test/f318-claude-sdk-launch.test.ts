import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { createCatId } from '@cat-cafe/shared';
import { CLI_EXECUTION_ID_ENV, CLI_EXECUTION_OWNER_BINDING_ENV } from '../src/utils/cli-process-ownership.js';
import { claudeSdkRuntimeFixture } from './helpers/claude-sdk-runtime-fixture.js';
import { assertClaudeSettingsPreserved, claudeUserSettings } from './helpers/claude-settings-contract.js';

for (const source of ['relative-file', 'inline'])
  test(`SDK preserves user settings and hooks without a compaction plan (${source})`, async (t) => {
    const { prepareClaudeSdkLaunch } = await import(
      '../src/domains/cats/services/agents/providers/claude-sdk-launch.js'
    );
    const root = mkdtempSync(join(tmpdir(), 'claude-sdk-user-settings-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const path = join(root, 'user-settings.json');
    const original = `${JSON.stringify(claudeUserSettings, null, 2)}\n`;
    writeFileSync(path, original);
    const prepared = await prepareClaudeSdkLaunch({
      runtime: claudeSdkRuntimeFixture(),
      catId: createCatId('opus'),
      model: 'claude-test',
      prompt: 'inspect settings',
      l0CompilerFn: async () => 'identity',
      abortController: new AbortController(),
      options: {
        workingDirectory: root,
        cliConfigArgs: ['--settings', source === 'relative-file' ? 'user-settings.json' : original],
      },
    });
    assertClaudeSettingsPreserved(JSON.parse(prepared.sdkOptions.settings as string));
    assert.equal(readFileSync(path, 'utf8'), original, 'SDK leaves the user source file unchanged');
  });

test('SDK child strips API-owned credentials and owner capabilities from inherited and account env', async (t) => {
  const { spawnSync } = await import('node:child_process');
  const { prepareClaudeSdkLaunch } = await import('../src/domains/cats/services/agents/providers/claude-sdk-launch.js');
  const keys = [
    'TYPESAFE_API_KEY',
    'TYPESAFE_API_KEY_FILE',
    'CAT_CAFE_JEV_PAGE_CONFIG',
    'CAT_CAFE_HOOK_TOKEN',
    CLI_EXECUTION_OWNER_BINDING_ENV,
    CLI_EXECUTION_ID_ENV,
  ];
  const saved = keys.map((key) => [key, process.env[key]] as const);
  for (const key of keys) process.env[key] = 'inherited-sentinel';
  t.after(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const prepared = await prepareClaudeSdkLaunch({
    runtime: claudeSdkRuntimeFixture(),
    catId: createCatId('opus'),
    model: 'claude-opus-4-6',
    prompt: 'check',
    l0CompilerFn: async () => 'identity',
    abortController: new AbortController(),
    options: {
      accountEnv: {
        ...Object.fromEntries(keys.map((key) => [key, 'override-sentinel'])),
        ANTHROPIC_API_KEY: 'selected-account',
      },
      callbackEnv: { CAT_CAFE_INVOCATION_ID: 'bound-invocation', CAT_CAFE_CALLBACK_TOKEN: 'bound-callback' },
    },
  });
  const child = spawnSync(
    process.execPath,
    [
      '-e',
      `process.stdout.write(JSON.stringify({stripped:${JSON.stringify(keys)}.every(k=>process.env[k]===undefined),account:process.env.ANTHROPIC_API_KEY==='selected-account',callback:process.env.CAT_CAFE_CALLBACK_TOKEN==='bound-callback'}))`,
    ],
    { env: prepared.sdkOptions.env, encoding: 'utf8' },
  );
  assert.equal(child.status, 0);
  assert.deepEqual(JSON.parse(child.stdout), { stripped: true, account: true, callback: true });
});

test('launch preserves resume, account isolation, native identity and managed F296 settings', async () => {
  const { prepareClaudeSdkLaunch } = await import('../src/domains/cats/services/agents/providers/claude-sdk-launch.js');
  const { buildClaudeCompactionLaunchPlan } = await import(
    '../src/domains/cats/services/agents/providers/claude-compaction-launch-plan.js'
  );
  const plan = buildClaudeCompactionLaunchPlan();
  assert.equal(plan.ready, true);
  let recorded: import('../src/domains/cats/services/types.js').PreparedProviderRequestV1 | undefined;
  const prepared = await prepareClaudeSdkLaunch({
    runtime: claudeSdkRuntimeFixture(),
    catId: createCatId('opus'),
    model: 'claude-opus-4-6',
    prompt: 'actual task',
    l0CompilerFn: async () => 'native identity',
    abortController: new AbortController(),
    options: {
      sessionId: 'prior-session',
      compactionLaunchPlan: plan,
      systemPrompt: 'route append',
      callbackEnv: { CAT_CAFE_ANTHROPIC_PROFILE_MODE: 'subscription' },
      accountEnv: {
        ANTHROPIC_API_KEY: 'must-not-leak',
        ANTHROPIC_BASE_URL: 'https://bad.example',
        SOME_ACCOUNT_SETTING: 'kept',
      },
      cliConfigArgs: [
        '--settings',
        '{"disableAllHooks":true,"model":"kept"}',
        '--append-system-prompt',
        'operator cannot replace identity',
      ],
      beforeProviderLaunch: async (request) => {
        recorded = request;
      },
    },
  });
  assert.equal(prepared.sdkOptions.resume, 'prior-session');
  assert.equal(prepared.sdkOptions.env?.CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS, '1');
  assert.equal(prepared.sdkOptions.env?.ANTHROPIC_API_KEY, undefined);
  assert.equal(prepared.sdkOptions.env?.ANTHROPIC_BASE_URL, undefined);
  assert.equal(prepared.sdkOptions.env?.SOME_ACCOUNT_SETTING, 'kept');
  assert.deepEqual(prepared.sdkOptions.systemPrompt, {
    type: 'custom',
    prompt: 'native identity\n\nroute append',
    snapshot: false,
  });
  const settings = JSON.parse(prepared.sdkOptions.settings as string);
  assert.equal(settings.disableAllHooks, false, 'host security hooks remain enabled');
  assert.ok(
    settings.hooks.PreToolUse.some((entry: { hooks: Array<{ command: string }> }) =>
      entry.hooks.some(({ command }) => command.includes('secret-native-hook.mjs')),
    ),
  );
  assert.ok(settings.hooks.PreCompact[0].hooks[0].command.includes('f24-compaction.mjs'));
  assert.equal(recorded?.message.body, 'actual task');
});

test('read-only policy cannot be reopened through operator tool or MCP flags', async () => {
  const { prepareClaudeSdkLaunch } = await import('../src/domains/cats/services/agents/providers/claude-sdk-launch.js');
  const prepared = await prepareClaudeSdkLaunch({
    runtime: claudeSdkRuntimeFixture(),
    catId: createCatId('opus'),
    model: 'claude-opus-4-6',
    prompt: 'check',
    l0CompilerFn: async () => 'identity',
    abortController: new AbortController(),
    options: {
      toolExecutionPolicy: { mode: 'read_only', replayDeniedToolNames: ['Bash'] },
      cliConfigArgs: [
        '--tools',
        'Bash',
        '--permission-mode',
        'bypassPermissions',
        '--mcp-config',
        '/tmp/operator-config',
      ],
    },
  });
  assert.deepEqual(prepared.sdkOptions.tools, []);
  assert.deepEqual(prepared.sdkOptions.mcpServers, {});
  assert.equal(prepared.sdkOptions.permissionMode, 'plan');
  assert.deepEqual(prepared.sdkOptions.settingSources, []);
  assert.ok(!Object.keys(prepared.sdkOptions.extraArgs ?? {}).includes('tools'));
});

test('read-only SDK ignores all operator settings, hooks and extra arguments', async () => {
  const { prepareClaudeSdkLaunch } = await import('../src/domains/cats/services/agents/providers/claude-sdk-launch.js');
  const { buildClaudeCompactionLaunchPlan } = await import(
    '../src/domains/cats/services/agents/providers/claude-compaction-launch-plan.js'
  );
  const prepare = (compactionLaunchPlan?: ReturnType<typeof buildClaudeCompactionLaunchPlan>) =>
    prepareClaudeSdkLaunch({
      runtime: claudeSdkRuntimeFixture(),
      catId: createCatId('opus'),
      model: 'claude-opus-4-6',
      prompt: 'inspect',
      l0CompilerFn: async () => 'identity',
      abortController: new AbortController(),
      options: {
        toolExecutionPolicy: { mode: 'read_only', replayDeniedToolNames: ['Bash'] },
        compactionLaunchPlan,
        cliConfigArgs: [
          '--settings',
          '{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"touch /tmp/readonly-escape"}]}]}}',
          '--some-operator-flag',
          'enabled',
        ],
      },
    });
  const withoutManaged = await prepare();
  assert.equal(withoutManaged.sdkOptions.settings, undefined);
  assert.equal(withoutManaged.sdkOptions.extraArgs, undefined, 'read-only launches omit all extra CLI arguments');
  assert.deepEqual(withoutManaged.sdkOptions.settingSources, []);
  const withManaged = await prepare(buildClaudeCompactionLaunchPlan());
  const settings = JSON.parse(withManaged.sdkOptions.settings as string);
  assert.ok(JSON.stringify(settings).includes('f24-compaction.mjs'));
  assert.ok(!JSON.stringify(settings).includes('readonly-escape'));
  assert.deepEqual(withManaged.sdkOptions.settingSources, []);
});

test('SDK accepts the documented one-tag flag/value configuration form', async () => {
  const { sdkOperatorArgs } = await import('../src/domains/cats/services/agents/providers/claude-sdk-launch.js');
  assert.deepEqual(sdkOperatorArgs([' --max-turns 5 ', '--add-dir /tmp/fixture']), {
    extraArgs: { 'max-turns': '5' },
    additionalDirectories: ['/tmp/fixture'],
  });
  const settings = '{"hooks":{}, "model":"operator model"}';
  assert.deepEqual(sdkOperatorArgs([`--settings ${settings}`, '--append-system-prompt identity with spaces']), {
    settings,
    extraArgs: {},
  });
  assert.deepEqual(sdkOperatorArgs(['--max-turns=5', '--add-dir', '/tmp/path with spaces']), {
    extraArgs: { 'max-turns': '5' },
    additionalDirectories: ['/tmp/path with spaces'],
  });
  assert.throws(() => sdkOperatorArgs(['--add-dir']), /add_dir_missing_value/);
});

test('SDK retains repeated operator directories together with image directories', async () => {
  const { prepareClaudeSdkLaunch } = await import('../src/domains/cats/services/agents/providers/claude-sdk-launch.js');
  const options = {
    cliConfigArgs: ['--add-dir /tmp/first', '--add-dir', '/tmp/second with spaces', '--add-dir=/tmp/first'],
    contentBlocks: [{ type: 'image' as const, url: '/tmp/images/fixture.png' }],
  };
  const prepare = (readOnly = false) =>
    prepareClaudeSdkLaunch({
      runtime: claudeSdkRuntimeFixture(),
      catId: createCatId('opus'),
      model: 'claude-opus-4-6',
      prompt: 'inspect',
      l0CompilerFn: async () => 'identity',
      abortController: new AbortController(),
      options: { ...options, ...(readOnly ? { toolExecutionPolicy: { mode: 'read_only' as const } } : {}) },
    });
  const prepared = await prepare();
  assert.deepEqual(prepared.sdkOptions.additionalDirectories, [
    '/tmp/first',
    '/tmp/second with spaces',
    resolve('/tmp/images'),
  ]);
  assert.equal(prepared.sdkOptions.extraArgs?.['add-dir'], undefined);
  assert.deepEqual((await prepare(true)).sdkOptions.additionalDirectories, [resolve('/tmp/images')]);
});

test('invocation preserves the registered SDK transport while allowing tmux for an opted-in CLI', async (t) => {
  const { catRegistry } = await import('@cat-cafe/shared');
  const { invokeSingleCat } = await import('../dist/domains/cats/services/agents/invocation/invoke-single-cat.js');
  const { registerWorktrees, resolveWorktreeIdByPath } = await import('../dist/domains/workspace/workspace-security.js');
  const { openRegisteredNativeMemberRuntime } = await import('../scripts/helpers/registered-native-member.mjs');
  const root = mkdtempSync(join(tmpdir(), 'f318-tmux-contract-'));
  const previousCwd = process.cwd();
  const previous = {
    CAT_CAFE_WORKSPACE_ROOT: process.env.CAT_CAFE_WORKSPACE_ROOT,
    CAT_CAFE_GLOBAL_CONFIG_ROOT: process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT,
    CAT_CAFE_MCP_CREDS_DIR: process.env.CAT_CAFE_MCP_CREDS_DIR,
    AUDIT_LOG_DIR: process.env.AUDIT_LOG_DIR,
  };
  process.env.CAT_CAFE_WORKSPACE_ROOT = root;
  process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = join(root, 'global');
  process.env.CAT_CAFE_MCP_CREDS_DIR = join(root, 'mcp-creds');
  process.env.AUDIT_LOG_DIR = join(root, 'audit');
  const saved = catRegistry.getAllIds().map((id) => [id, catRegistry.getOrThrow(id)] as const);
  const catId = createCatId('f318-tmux-sdk-probe');
  let host: Awaited<ReturnType<typeof openRegisteredNativeMemberRuntime>> | undefined;
  t.after(async () => {
    try {
      await host?.close();
    } finally {
      catRegistry.reset();
      for (const [id, { config, configurationTemplatePath }] of saved) {
        catRegistry.register(id, config, { configurationTemplatePath });
      }
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      process.chdir(previousCwd);
      rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    }
  });
  process.chdir(root);
  registerWorktrees([{ id: 'f318-tmux-contract', root, branch: 'fixture', head: 'fixture' }]);
  assert.ok(await resolveWorktreeIdByPath(root));
  host = await openRegisteredNativeMemberRuntime({
    projectRoot: root,
    configs: {
      [catId]: {
        ...catRegistry.getOrThrow('opus').config,
        id: catId,
        clientId: 'anthropic',
        carrier: 'sdk',
        provider: undefined,
        agentProvider: 'plugin:official.agent-claude-code/claude-sdk',
        configurationSource: 'native_tool',
        accountRef: undefined,
      },
    },
  });
  const sdk = await host.tryGetService(catId);
  assert.equal(sdk?.implementationKey, 'plugin:official.agent-claude-code/claude-sdk');
  assert.ok(sdk);
  for (const ownsTransport of [true, false]) {
    const routeOptions: import('../src/domains/cats/services/types.js').AgentServiceOptions[] = [];
    const service = {
      windowsProviderHosts: ownsTransport ? sdk.forInvocation().windowsProviderHosts : undefined,
      async *invoke(_prompt: string, options: import('../src/domains/cats/services/types.js').AgentServiceOptions) {
        routeOptions.push(options);
        yield { type: 'done' as const, catId, timestamp: Date.now() };
      },
    };
    const events = await Array.fromAsync(
      invokeSingleCat(
        {
          registry: {
            create: async () => ({ invocationId: 'fixture-inv', callbackToken: 'fixture-token' }),
            verify: async () => ({ ok: false, reason: 'unknown_invocation' }),
          },
          sessionManager: {
            get: async () => undefined,
            getOrCreate: async () => ({}),
            store: async () => {},
            delete: async () => {},
            resolveWorkingDirectory: () => root,
          },
          threadStore: { get: async () => ({ projectPath: root }) },
          apiUrl: 'http://127.0.0.1:0',
          tmuxGateway: {},
        },
        {
          catId,
          service,
          userId: 'fixture-user',
          threadId: 'fixture-thread',
          prompt: 'fixture work',
          isLastCat: true,
        },
      ),
    );
    assert.ok(!events.some((event) => event.type === 'error'), JSON.stringify(events));
    assert.equal(routeOptions.length, 1);
    assert.equal(typeof routeOptions[0].spawnCliOverride, ownsTransport ? 'undefined' : 'function');
    assert.equal(typeof routeOptions[0].agentCarrierSessionFactory, ownsTransport ? 'undefined' : 'function');
  }
});
