import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { catRegistry } from '@cat-cafe/shared';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { resolveCodexAccountLaunch } from '../dist/config/codex-account-launch.js';
import { areWin32DirectoriesAclPrivate, hardenWin32PrivateDirectoryAcl } from '../dist/config/win32-fs-security.js';
import { codexConfigObjectFromArgs } from '../dist/domains/cats/services/agents/providers/codex-config-overrides.js';
import { prepareCodexNativeLaunch } from '../dist/domains/cats/services/agents/providers/codex-plugin-native-launch.js';
import { captureInvocationL0Input } from '../dist/domains/cats/services/agents/providers/l0-input-capture.js';
import { writeMcpProbe } from './helpers/mcp-probe.js';

const model = 'gpt-5.3-codex';

async function fixture(t) {
  const root = realpathSync(await mkdtemp(join(tmpdir(), 'codex-native-launch-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, 'workspace');
  const packageRoot = join(root, 'package');
  await Promise.all([mkdir(workspace, { mode: 0o700 }), mkdir(packageRoot)]);
  hardenWin32PrivateDirectoryAcl(workspace);
  const server = {
    name: 'plugin__dev.clowder.fixture__approved',
    transport: 'stdio',
    command: process.execPath,
    args: [join(packageRoot, 'probe.mjs'), '--bound'],
    workingDirectory: packageRoot,
    env: { CLOWDER_PLUGIN_ACTION_TOKEN: 'activation-fixture', CAT_CAFE_CALLBACK_TOKEN: 'stale-fixture' },
  };
  const port = { server, sandbox: { kind: 'scoped-member', workspaceRoot: workspace }, async assertCurrent() {} };
  const options = {
    signal: t.signal,
    workingDirectory: workspace,
    toolExecutionPolicy: {
      mode: 'plugin_native',
      pluginInstanceId: 'instance-a',
      contributionId: 'native',
      memberSession: { sessionId: 'fixture-member', generation: 1, executionId: 'fixture-execution' },
    },
    pluginNativeLaunch: port,
    callbackEnv: {
      CODEX_AUTH_MODE: 'api_key',
      CAT_CAFE_INVOCATION_ID: 'invocation-fixture',
      CAT_CAFE_CALLBACK_TOKEN: 'current-fixture',
    },
    accountEnv: {
      OPENAI_API_KEY: 'api-fixture',
      HOME: 'unapproved-home',
      CODEX_HOME: 'unapproved-codex-home',
      PATH: 'unapproved-path',
      NODE_OPTIONS: '--require unapproved.cjs',
      GITHUB_TOKEN: 'unapproved-token',
    },
    cliConfigArgs: ['--config', 'mcp_servers.unapproved.command="unapproved"', '--add-dir', root],
  };
  return { root, workspace, packageRoot, options, port, server };
}

test('scoped Codex preparation freezes a dotted MCP descriptor and keeps its credentials out of argv', async (t) => {
  const { options, port, server, packageRoot, workspace } = await fixture(t);
  const frozenL0Input = captureInvocationL0Input({
    catId: 'codex',
    catConfig: { ...catRegistry.getOrThrow('codex').config, roleDescription: 'fixture frozen role' },
    model,
    projection: 'scoped-member',
  });
  writeMcpProbe(
    server.args[0],
    'return { token: process.env.CLOWDER_PLUGIN_ACTION_TOKEN, ' +
      'authentication: JSON.parse(readFileSync(process.env.CAT_CAFE_CREDENTIAL_FILE, "utf8")), ' +
      'callback: process.env.CAT_CAFE_CALLBACK_TOKEN, apiKey: process.env.OPENAI_API_KEY };',
  );
  let calls = 0;
  let revoked = false;
  port.assertCurrent = async () => {
    if (revoked) throw new Error('fixture revoked');
    if (++calls !== 1) return;
    await Promise.resolve();
    server.command = 'mutated-command';
    server.args.push('mutated-argument');
    server.env.CLOWDER_PLUGIN_ACTION_TOKEN = 'mutated-token';
  };
  const launch = await prepareCodexNativeLaunch({ ...options, frozenL0Input }, 'exec_json', true, 'codex', model);
  t.after(() => launch.dispose());
  assert.equal(launch.options.frozenL0Input, frozenL0Input);
  assert.equal(frozenL0Input.projection, 'scoped-member');
  assert.match(
    frozenL0Input.variables.MEMBER_IDENTITY,
    /fixture frozen role.*model=gpt-5.3-codex|model=gpt-5.3-codex.*fixture frozen role/s,
  );
  assert.equal(launch.options.workingDirectory, workspace);
  assert.equal(launch.env.NODE_OPTIONS, undefined);
  assert.equal(launch.env.GITHUB_TOKEN, undefined);
  assert.equal(launch.env.CAT_CAFE_CALLBACK_TOKEN, undefined);
  assert.doesNotMatch(JSON.stringify(launch.env), /unapproved/);
  assert.doesNotMatch(
    JSON.stringify(launch.args),
    /fixture-callback|current-fixture|activation-fixture|stale-fixture|mutated-|unapproved/,
  );
  for (const flag of ['--ignore-user-config', '--ignore-rules', '--strict-config', '--ephemeral'])
    assert.ok(launch.args.includes(flag), flag);

  const config = codexConfigObjectFromArgs(launch.args);
  assert.deepEqual(Object.keys(config.mcp_servers), [server.name]);
  assert.equal(config.features.hooks, false);
  assert.equal(config.features.shell_tool, false);
  assert.equal(config.features.code_mode_host, true);
  assert.equal(config.agents.enabled, false);
  assert.deepEqual(config.features.multi_agent_v2, { enabled: false, disable_native_tools: true });
  const approved = config.mcp_servers[server.name];
  assert.equal(approved.command, process.execPath);
  assert.deepEqual(approved.args, [join(packageRoot, 'probe.mjs'), '--bound']);
  assert.equal(approved.cwd, packageRoot);
  assert.equal(approved.enabled, true);
  assert.equal(approved.default_tools_approval_mode, 'approve');

  const credential = launch.env.CAT_CAFE_CREDENTIAL_FILE;
  assert.ok(credential);
  assert.ok(
    process.platform === 'win32'
      ? areWin32DirectoriesAclPrivate([dirname(credential)])
      : (statSync(credential).mode & 0o777) === 0o600,
  );
  const env = Object.fromEntries(approved.env_vars.map((name) => [name, launch.env[name]]));
  const client = new Client({ name: 'scoped-codex-mcp-probe', version: '1' });
  try {
    await client.connect(
      new StdioClientTransport({
        command: approved.command,
        args: approved.args,
        cwd: approved.cwd,
        env: { ...env, ...approved.env },
      }),
    );
    const result = await client.callTool({ name: 'probe', arguments: {} });
    assert.equal(result.isError, undefined);
    assert.deepEqual(JSON.parse(result.content[0].text), {
      token: 'activation-fixture',
      authentication: { callbackToken: 'current-fixture', invocationId: 'invocation-fixture' },
    });
  } finally {
    await client.close();
  }
  revoked = true;
  await assert.rejects(launch.assertLaunchCurrent(), /fixture revoked/);
  assert.equal(launch.options.signal.aborted, true);
  launch.dispose();
  assert.equal(existsSync(credential), false);
});

test('scoped Codex preparation refuses absent authority, alternate carriers and owner-only launch inputs', async (t) => {
  const { options, port, root, server } = await fixture(t);
  const unavailable = /plugin_native_launch_unavailable/;
  const overrides = [
    { pluginNativeLaunch: undefined },
    { pluginNativeLaunch: { ...port, assertCurrent: undefined } },
    { toolExecutionPolicy: undefined },
    { signal: undefined },
    { sessionId: 'old-session' },
    { requiredTools: ['shell'] },
    { systemPrompt: 'unapproved private instructions' },
    { spawnCliOverride: () => assert.fail('alternate spawn must not run') },
    { pluginNativeLaunch: { ...port, sandbox: { ...port.sandbox, kind: 'entrusted_work' } } },
  ];
  for (const override of overrides)
    await assert.rejects(
      prepareCodexNativeLaunch({ ...options, ...override }, 'exec_json', true, 'codex'),
      unavailable,
    );
  await assert.rejects(prepareCodexNativeLaunch(options, 'app_server', true, 'codex'), unavailable);
  await assert.rejects(
    prepareCodexNativeLaunch({ ...options, workingDirectory: root }, 'exec_json', true, 'codex'),
    /workspace_mismatch/,
  );
  await assert.rejects(
    prepareCodexNativeLaunch(
      { ...options, pluginNativeLaunch: { ...port, server: { ...server, env: {} } } },
      'exec_json',
      true,
      'codex',
    ),
    /descriptor_invalid/,
  );
  const abort = new AbortController();
  port.assertCurrent = async () => abort.abort(new Error('fixture source revoked'));
  await assert.rejects(
    prepareCodexNativeLaunch({ ...options, signal: abort.signal }, 'exec_json', true, 'codex', model),
    /fixture source revoked/,
  );
});

test('scoped OAuth uses the selected auth file in a private home', async (t) => {
  const { options, workspace, root } = await fixture(t);
  const accountRoot = join(root, 'selected-codex');
  await mkdir(accountRoot);
  const auth = join(accountRoot, 'auth.json');
  await writeFile(auth, '{}', { mode: 0o600 });
  await writeFile(join(accountRoot, 'config.toml'), 'fixture=true');
  const codexAccountLaunch = resolveCodexAccountLaunch(
    { id: 'selected-oauth', authType: 'oauth', envVars: { CODEX_HOME: accountRoot } },
    { cwd: workspace },
  );
  const launch = await prepareCodexNativeLaunch(
    { ...options, codexAccountLaunch },
    'exec_json',
    true,
    'codex',
    model,
  ).catch((error) => {
    if (error.code === 'PLUGIN_NATIVE_AUTH_LINK_UNAVAILABLE') {
      t.skip('Windows runner cannot create the auth-file link');
      return;
    }
    throw error;
  });
  if (!launch) return;
  t.after(() => launch.dispose());
  assert.equal(realpathSync(join(launch.env.CODEX_HOME, 'auth.json')), realpathSync(auth));
  assert.equal(launch.env.OPENAI_API_KEY, undefined);
  assert.equal(existsSync(join(launch.env.CODEX_HOME, 'config.toml')), false);
  launch.dispose();
  assert.equal(existsSync(launch.env.HOME), false);
  assert.equal(readFileSync(auth, 'utf8'), '{}');
});
