import '../helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { catRegistry } from '@cat-cafe/shared';
import { resolveByAccountRef } from '../../dist/config/account-resolver.js';
import { writeCatalogAccount } from '../../dist/config/catalog-accounts.js';
import { CLAUDE_TOKEN_AUTH_KEYS, claudeExecutionAccountSnapshot } from '../../dist/config/claude-token-account.js';
import { claudeSettingSources } from '../../dist/config/claude-token-settings.js';
import { writeCredential } from '../../dist/config/credentials.js';
import { RegisteredSessionAgentService } from '../../dist/domains/cats/services/agents/session-contract/registered-session-agent-service.js';
import { createAgentLaunchHome } from '../../dist/domains/plugin/declared/agent-adapter/launch/agent-launch-gatekeeper.js';
import { invalidateCliCommand, resolveCliCommand } from '../../dist/utils/cli-resolve.js';
import { isolateAccountAuthEnvironment } from '../helpers/account-auth-environment.js';
import { setupBundledOfficialAgentRuntime } from '../helpers/bundled-official-agent-runtime.js';

const policy = {
  mode: 'read_only',
  replayDeniedToolNames: ['mcp__cat-cafe-collab__cat_cafe_post_message'],
};
const resumeId = '11111111-1111-4111-8111-111111111111';
const claude = { pluginId: 'official.agent-claude-code', contributionId: 'claude-code' };
const codex = { pluginId: 'official.agent-codex', contributionId: 'codex' };
const callbackEnv = {
  CAT_CAFE_API_URL: 'http://127.0.0.1:1',
  CAT_CAFE_INVOCATION_ID: 'inv-read-only',
  CAT_CAFE_CALLBACK_TOKEN: 'tok-read-only',
  CAT_CAFE_CREDENTIAL_FILE: 'fixture-credential-file',
  CAT_CAFE_NATIVE_TURN_CREDENTIAL_FILE: 'fixture-native-turn-file',
  CAT_CAFE_NATIVE_CONNECTION_ID: 'fixture-connection',
};

function fixtureWorkspace(t, cli) {
  t.after(isolateAccountAuthEnvironment());
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'f254-read-only-')));
  const windows = process.platform === 'win32';
  const command = join(root, windows ? cli + '.cmd' : cli);
  const fixture = join(root, windows ? 'fixture-provider.js' : cli);
  if (windows) writeFileSync(command, '@node "%~dp0\\fixture-provider.js" %*\r\n');
  writeFileSync(
    fixture,
    [
      '#!/usr/bin/env node',
      'const { appendFileSync, readFileSync } = await import("node:fs");',
      'const args = process.argv.slice(2);',
      'const settingIndex = args.indexOf("--settings");',
      'const settings = settingIndex < 0 ? undefined : JSON.parse(readFileSync(args[settingIndex + 1], "utf8"));',
      `appendFileSync(${JSON.stringify(join(root, 'launches.jsonl'))}, JSON.stringify({ args, cwd: process.cwd(), env: process.env, settings }) + "\\n", { mode: 0o600 });`,
      'const send = (frame) => console.log(JSON.stringify(frame));',
      'process.stdin.resume();',
      'await new Promise((resolve) => process.stdin.once("end", resolve));',
      ...(cli === 'claude'
        ? [
            'send({ type: "system", subtype: "init", session_id: args[args.indexOf("--session-id") + 1] });',
            'send({ type: "assistant", message: { id: "msg", content: [{ type: "text", text: "fixture reply" }] } });',
            'send({ type: "result", subtype: "success", result: "fixture reply" });',
          ]
        : [
            `send({ type: "thread.started", thread_id: ${JSON.stringify(resumeId)} });`,
            'send({ type: "item.completed", item: { id: "msg", type: "agent_message", text: "fixture reply" } });',
            'send({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } });',
          ]),
    ].join('\n'),
    { mode: 0o700 },
  );
  const saved = {
    PATH: process.env.PATH,
    CAT_CAFE_DATA_DIR: process.env.CAT_CAFE_DATA_DIR,
    CAT_CAFE_GLOBAL_CONFIG_ROOT: process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT,
    CAT_CAFE_F254_AMBIENT_SECRET: process.env.CAT_CAFE_F254_AMBIENT_SECRET,
  };
  process.env.PATH = root + delimiter + (saved.PATH ?? '');
  process.env.CAT_CAFE_DATA_DIR = join(root, 'state');
  process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = root;
  process.env.CAT_CAFE_F254_AMBIENT_SECRET = 'fixture-ambient-secret';
  invalidateCliCommand(cli);
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    invalidateCliCommand(cli);
    rmSync(root, { recursive: true, force: true });
  });
  const resolved = realpathSync(resolveCliCommand(cli));
  const expected = realpathSync(command);
  assert.equal(windows ? resolved.toLowerCase() : resolved, windows ? expected.toLowerCase() : expected);
  return root;
}

async function runCli(
  t,
  root,
  { ref, clientId, model, cliConfigArgs, rejectConfig, nativeSessionId, executionAccount, toolPolicy = policy },
) {
  const { registry } = await setupBundledOfficialAgentRuntime(t, [ref.pluginId]);
  assert.ok(registry.has(ref));
  const catId = 'fixture-f254';
  const original = catRegistry.getAllConfigs();
  catRegistry.register(catId, {
    ...(clientId === 'anthropic' ? original.opus : original.codex),
    id: catId,
    clientId,
    carrier: 'cli',
    agentProvider: `plugin:${ref.pluginId}/${ref.contributionId}`,
  });
  t.after(() => {
    catRegistry.reset();
    for (const [id, config] of Object.entries(original)) catRegistry.register(id, config);
  });
  const service = new RegisteredSessionAgentService({
    catId,
    ref,
    registry,
    metadata: { provider: clientId, model },
    resolveInstructions: async () => 'fixture instructions',
  });
  t.after(() => service.releaseAll('fixture-close'));
  const account = executionAccount && resolveByAccountRef(root, executionAccount.accountRef);
  const options = {
    signal: t.signal,
    hostSessionId: 'f254-read-only',
    invocationId: 'fixture-invocation',
    sessionId: nativeSessionId,
    workingDirectory: root,
    executionAccountProjectRoot: root,
    executionAccount,
    nativeAccountHome: {
      path: await createAgentLaunchHome(root),
      ...(account && {
        prepareEnvironment: () => ({ env: account.envVars ?? {} }),
      }),
    },
    executionPreferences: { clientId, carrier: 'cli', model, nativeAuthentication: !executionAccount },
    async beforeProviderLaunch({ message }) {
      assert.match(message.body, /supplement check/);
    },
    cliConfigArgs,
    toolExecutionPolicy: toolPolicy ?? undefined,
    callbackEnv: toolPolicy ? { ...callbackEnv, CAT_CAFE_READONLY: 'true' } : undefined,
    accountEnv: {
      ...account?.envVars,
      CAT_CAFE_READONLY: 'false',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'claude-sonnet-4-6',
      ...(toolPolicy ? { cat_cafe_callback_token: 'fixture-account-callback' } : {}),
    },
  };
  const launchPath = join(root, 'launches.jsonl');
  if (rejectConfig) {
    const rejected = await Array.fromAsync(service.invoke('supplement check', options));
    assert.match(rejected.find(({ type }) => type === 'error')?.error ?? '', /未获准/);
    assert.equal(existsSync(launchPath), false, 'member-supplied startup flags cannot reach the child');
    options.cliConfigArgs = undefined;
  }
  const messages = await Array.fromAsync(service.invoke('supplement check', options));
  assert.deepEqual(
    messages.filter(({ type }) => type === 'error').map(({ errorCode, error }) => ({ errorCode, error })),
    [],
  );
  assert.ok(messages.some(({ type, content }) => type === 'text' && content === 'fixture reply'));
  assert.equal(messages.at(-1)?.type, 'done');
  assert.equal(service.supportsToolExecutionPolicy?.(policy), true);
  assert.notEqual(
    service.supportsToolExecutionPolicy?.({ mode: 'callback_allowlist', allowedCallbackRoutes: [] }),
    true,
  );
  const launches = readFileSync(launchPath, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(launches.length, 1);
  const [launch] = launches;
  assert.equal(realpathSync(launch.cwd), root);
  assert.equal(launch.env.CAT_CAFE_F254_AMBIENT_SECRET, undefined);
  if (toolPolicy) {
    const callbackKeys = Object.keys(callbackEnv);
    assert.deepEqual(
      Object.keys(launch.env).filter((key) => callbackKeys.includes(key.toUpperCase())),
      [],
    );
  }
  return launch;
}

test('Claude read-only disables tools and rejects member-provided permissions and MCP flags', async (t) => {
  const root = fixtureWorkspace(t, 'claude');
  const model = 'claude-sonnet-4-6';
  const { args, env, settings } = await runCli(t, root, {
    ref: claude,
    clientId: 'anthropic',
    model,
    rejectConfig: true,
    cliConfigArgs: [
      '--permission-mode',
      'bypassPermissions',
      '--tools',
      'default',
      '--mcp-config',
      'unsafe.json',
      '--chrome',
      '--settings',
      'fixture-operator-settings',
      '--setting-sources',
      'user,project,local',
    ],
  });
  assert.equal(args[args.indexOf('--permission-mode') + 1], 'plan');
  assert.equal(args[args.indexOf('--tools') + 1], '');
  assert.ok(args.includes('--strict-mcp-config'));
  assert.deepEqual(claudeSettingSources(args), []);
  assert.deepEqual(settings, { disableAllHooks: true });
  assert.ok(!args.includes('fixture-operator-settings'));
  for (const denied of ['--chrome', 'bypassPermissions', 'default', '--mcp-config', 'unsafe.json'])
    assert.ok(!args.includes(denied), denied);
  assert.equal(env.CAT_CAFE_READONLY, 'true');
  assert.equal(args[args.indexOf('--model') + 1], model);
});

test('Claude read-only managed OAuth ignores workspace settings and keeps the selected credentials', async (t) => {
  assert.equal(process.env.CAT_CAFE_TEST_SANDBOX, '1');
  const root = fixtureWorkspace(t, 'claude');
  const accountRef = 'fixture-f254-subscription';
  const token = 'sk-ant-oat01-f254-fixture-token';
  writeCatalogAccount(root, accountRef, {
    clientId: 'anthropic',
    authType: 'oauth',
    claude: { kind: 'long_lived_token' },
  });
  writeCredential(accountRef, { accessToken: token }, root);
  const account = resolveByAccountRef(root, accountRef);
  assert.ok(account);
  mkdirSync(join(root, '.claude'));
  writeFileSync(
    join(root, '.claude/settings.json'),
    JSON.stringify({ disableAllHooks: false, env: { CLAUDE_CODE_OAUTH_TOKEN: 'different-fixture-token' } }),
  );

  const { args, env, settings } = await runCli(t, root, {
    ref: claude,
    clientId: 'anthropic',
    model: 'claude-sonnet-4-6',
    executionAccount: claudeExecutionAccountSnapshot(account),
  });
  assert.deepEqual(claudeSettingSources(args), []);
  assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, token);
  assert.deepEqual(settings, {
    disableAllHooks: true,
    apiKeyHelper: '',
    env: Object.fromEntries(CLAUDE_TOKEN_AUTH_KEYS.map((key) => [key, ''])),
  });
});

test('Claude ordinary CLI keeps the account environment and normal permission mode', async (t) => {
  const root = fixtureWorkspace(t, 'claude');
  const model = 'claude-sonnet-4-6';
  const { args, env } = await runCli(t, root, { ref: claude, clientId: 'anthropic', model, toolPolicy: null });
  assert.equal(args[args.indexOf('--permission-mode') + 1], 'bypassPermissions');
  assert.deepEqual(claudeSettingSources(args), ['project', 'local', 'user']);
  assert.equal(args[args.indexOf('--model') + 1], model);
  assert.equal(env.CAT_CAFE_READONLY, undefined);
});

for (const inGitRepository of [false, true]) {
  for (const nativeSessionId of [undefined, resumeId]) {
    test(`Codex read-only ${nativeSessionId ? 'resume' : 'exec'} in a ${inGitRepository ? 'Git' : 'non-Git'} workspace`, async (t) => {
      const root = fixtureWorkspace(t, 'codex');
      if (inGitRepository) execFileSync('git', ['init', '--quiet', root], { stdio: 'ignore' });
      const model = 'gpt-6.1-sol';
      const prefix = nativeSessionId ? ['exec', 'resume', nativeSessionId] : ['exec'];
      const { args, env } = await runCli(t, root, {
        ref: codex,
        clientId: 'openai',
        model,
        nativeSessionId,
        cliConfigArgs: [
          '--sandbox',
          'danger-full-access',
          '--config',
          'approval_policy="on-request"',
          '--add-dir',
          'outside',
        ],
      });
      assert.deepEqual(args.slice(0, prefix.length), prefix);
      assert.ok(args.includes('--skip-git-repo-check'));
      for (const required of [
        'sandbox_mode="read-only"',
        'approval_policy="never"',
        '--ignore-user-config',
        'mcp_servers={}',
      ])
        assert.ok(args.includes(required), required);
      assert.ok(args.some((argument, index) => argument === '--disable' && args[index + 1] === 'apps'));
      for (const denied of ['--add-dir', 'danger-full-access', 'approval_policy="on-request"'])
        assert.ok(!args.includes(denied), denied);
      assert.ok(!args.some((argument) => argument.startsWith('mcp_servers.cat-cafe')));
      assert.equal(env.CAT_CAFE_CALLBACK_TOKEN, undefined);
      assert.notEqual(env.CAT_CAFE_READONLY, 'false');
    });
  }
}
