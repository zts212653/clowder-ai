import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { bindInvocationPluginMcpView } from '../dist/config/capabilities/invocation-plugin-mcp-view.js';
import {
  codexConfigObjectFromArgs,
  codexNativeMcpThreadConfig,
  withoutCodexMcpAssignments,
} from '../dist/domains/cats/services/agents/providers/codex-config-overrides.js';
import { codexLoopbackProxyEnvironment } from '../dist/domains/cats/services/agents/providers/codex-loopback-proxy-env.js';
import { buildCodexMcpLaunch } from '../dist/domains/cats/services/agents/providers/codex-mcp-launch.js';
import { prepareCodexEnvironment } from '../dist/utils/codex-network-environment.js';
import './helpers/setup-cat-registry.js';

const contributions = [
  ['fixture.github', 'tracking'],
  ['fixture.collective', 'normal'],
  ['fixture.collective', 'owner'],
  ['fixture.collective', 'work'],
  ['fixture.music', 'native'],
];

function configuredCapability(entry, mode) {
  const cap = { ...entry.installationPolicy, mcpServer: entry.server };
  switch (mode) {
    case 'disabled':
      return { ...cap, enabled: false, globalEnabled: false };
    case 'blocked':
      return { ...cap, blockedCats: ['codex'] };
    case 'custom-command':
      return { ...cap, mcpServerOverride: { ...entry.server, command: 'fixture-custom-command' } };
    case 'custom-args':
      return { ...cap, mcpServerOverride: { ...entry.server, args: [...entry.server.args, '--custom'] } };
    case 'custom-token':
      return { ...cap, mcpServerOverride: { ...entry.server, env: { CLOWDER_PLUGIN_ACTION_TOKEN: 'custom-action' } } };
    default:
      return cap;
  }
}

function fixture(t, mode = 'shared') {
  const root = mkdtempSync(join(tmpdir(), 'codex-plugin-http-'));
  for (const name of ['.cat-cafe', 'credentials', 'data', 'tmp', 'program-data']) mkdirSync(join(root, name));
  const env = {
    CAT_CAFE_CONFIG_ROOT: root,
    CAT_CAFE_GLOBAL_CONFIG_ROOT: root,
    CAT_CAFE_WORKSPACE_ROOT: root,
    CAT_CAFE_RUNTIME_ROOT: resolve('../..'),
    CAT_CAFE_DATA_DIR: join(root, 'data'),
    CAT_CAFE_MCP_CREDS_DIR: join(root, 'credentials'),
    ProgramData: join(root, 'program-data'),
    TMPDIR: join(root, 'tmp'),
    TMP: join(root, 'tmp'),
    TEMP: join(root, 'tmp'),
  };
  const saved = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });
  const entries = contributions.map(([pluginId, contributionId], index) => {
    const capabilityId = `plugin:${pluginId}:${contributionId}`;
    const child = join(root, `never-started-${index}.mjs`);
    writeFileSync(child, 'throw new Error("No diagnostic forwarder may run");\n');
    return {
      capabilityId,
      pluginId,
      installationPolicy: {
        id: capabilityId,
        type: 'mcp',
        source: 'plugin',
        pluginId,
        enabled: true,
        globalEnabled: true,
      },
      policySourceRef: `plugin-activation:${pluginId}:1`,
      sharedHttpPath: `/api/plugin-mcp/instance-${index}/${contributionId}?shared=1&activation=fixture-${index}`,
      server: {
        command: process.execPath,
        args: [child],
        env: { CLOWDER_PLUGIN_ACTION_TOKEN: `action-secret-${index}` },
        transport: 'stdio',
        workingDir: root,
      },
      isCurrent: () => mode !== 'stale',
    };
  });
  if (mode === 'nonshared') for (const entry of entries) delete entry.sharedHttpPath;
  const capabilities = entries.map((entry) => configuredCapability(entry, mode));
  writeFileSync(join(root, '.cat-cafe/capabilities.json'), JSON.stringify({ version: 2, capabilities }));
  const credentialFile = join(root, 'credentials/turn.json');
  writeFileSync(
    credentialFile,
    JSON.stringify({ invocationId: 'plugin-invocation', callbackToken: 'callback-secret' }),
    { mode: 0o600 },
  );
  const callback = {
    CAT_CAFE_CAT_ID: 'codex',
    CAT_CAFE_INVOCATION_ID: 'plugin-invocation',
    CAT_CAFE_THREAD_ID: 'host-thread',
    CAT_CAFE_CALLBACK_TOKEN: 'callback-secret',
    CAT_CAFE_CREDENTIAL_FILE: credentialFile,
    CAT_CAFE_MCP_TRANSPORT: mode === 'stdio' ? 'stdio' : 'shared',
    CAT_CAFE_API_URL: 'http://127.0.0.1:5712',
    CAT_CAFE_DATA_DIR: join(root, 'data'),
  };
  const view = { localCapabilityRoot: root, entries: mode === 'missing' ? [] : entries };
  const scope = { kind: 'member', projectRoot: root, memberCatId: 'codex' };
  return {
    root,
    entries,
    callback,
    async run(accountEnv) {
      const iterator = bindInvocationPluginMcpView(
        async function* () {
          const chosen = await buildCodexMcpLaunch(callback, root);
          const shared = callback.CAT_CAFE_MCP_TRANSPORT === 'shared';
          const config = shared
            ? await codexNativeMcpThreadConfig(chosen.args, callback, chosen.privateServers)
            : codexConfigObjectFromArgs(chosen.args);
          const overrides = { ...callback, ...accountEnv };
          const env = await prepareCodexEnvironment(
            {
              ...overrides,
              ...(shared ? codexLoopbackProxyEnvironment(overrides) : {}),
            },
            { workingDirectory: root },
          );
          yield {
            servers: config.mcp_servers,
            launch: { env, args: shared ? withoutCodexMcpAssignments(chosen.args) : chosen.args },
            wrappers: readdirSync(join(root, 'tmp')).filter((name) => name.startsWith('cat-cafe-codex-mcp-')),
          };
        },
        view,
        scope,
      );
      const result = await iterator.next();
      assert.equal(result.done, false);
      await iterator.return();
      return result.value;
    },
  };
}

test('the shared Host projection nominates five current plugin contributions as private HTTP', async (t) => {
  const f = fixture(t);
  const { servers, launch, wrappers } = await f.run();
  const second = await f.run();
  for (const entry of f.entries) {
    const server = servers[entry.capabilityId.replaceAll(':', '__')];
    assert.ok(server?.url, `${entry.capabilityId} must use HTTP after the real builder`);
    assert.equal(server.url, new URL(entry.sharedHttpPath, f.callback.CAT_CAFE_API_URL).href);
    assert.equal(server.http_headers['x-invocation-id'], 'plugin-invocation');
    assert.equal(server.http_headers['x-callback-token'], 'callback-secret');
    assert.ok(server.http_headers['x-mcp-connection-id']);
    assert.notEqual(
      second.servers[entry.capabilityId.replaceAll(':', '__')].http_headers['x-mcp-connection-id'],
      server.http_headers['x-mcp-connection-id'],
    );
    for (const key of ['command', 'args', 'env', 'cwd']) assert.equal(server[key], undefined);
  }
  assert.deepEqual(wrappers, [], 'HTTP contributions must never create even an unused env-wrapper');
  assert.equal(JSON.stringify(servers).includes('action-secret-'), false);
  assert.doesNotMatch(JSON.stringify(launch.args), /action-secret-|callback-secret|mcp-env-wrapper/);
});

test('shared HTTP bypasses loopback after current account environment overrides', async (t) => {
  const f = fixture(t);
  f.callback.NO_PROXY = 'callback-only.example';
  const accountEnv = {
    NO_PROXY: 'account.example,LOCALHOST',
    no_proxy: 'lower.example,10.0.0.0/8',
    HTTP_PROXY: 'http://outbound.example:8080',
    https_proxy: 'http://secure-outbound.example:8081',
    ALL_PROXY: 'socks5://outbound.example:8082',
  };
  const { launch } = await f.run(accountEnv);
  for (const key of process.platform === 'win32' ? ['NO_PROXY'] : ['NO_PROXY', 'no_proxy']) {
    const excluded = (launch.env[key] ?? '')
      .toLowerCase()
      .split(',')
      .map((host) => host.trim());
    for (const host of ['127.0.0.1', '::1', 'localhost', 'account.example', 'lower.example', '10.0.0.0/8'])
      assert.ok(excluded.includes(host), `${key} must preserve ${host} in the actual provider launch`);
    assert.equal(excluded.includes('callback-only.example'), false, 'final account precedence remains intact');
    assert.equal(excluded.includes('*'), false, 'loopback bypass must not disable outbound proxies');
  }
  for (const key of ['HTTP_PROXY', 'https_proxy', 'ALL_PROXY']) assert.equal(launch.env[key], accountEnv[key]);
  assert.doesNotMatch(JSON.stringify(launch.args), /outbound\.example|account\.example|lower\.example/);
});

test('explicit stdio preserves outbound proxies while receiving the final loopback projection', async (t) => {
  const f = fixture(t, 'stdio');
  const accountEnv = {
    NO_PROXY: 'stdio.example',
    no_proxy: 'lower.stdio.example',
    HTTP_PROXY: 'http://proxy.example:8080',
  };
  const { launch } = await f.run(accountEnv);
  assert.equal(launch.env.HTTP_PROXY, accountEnv.HTTP_PROXY);
  assert.deepEqual(
    new Set(launch.env.NO_PROXY.split(',')),
    new Set(['stdio.example', 'lower.stdio.example', 'localhost', '127.0.0.1', '::1']),
  );
  assert.equal(launch.env.no_proxy, process.platform === 'win32' ? undefined : launch.env.NO_PROXY);
});

for (const platform of ['darwin', 'win32'])
  test(`shared HTTP keeps deterministic loopback after deleted proxy aliases on ${platform}`, async (t) => {
    const f = fixture(t);
    const descriptor = Object.getOwnPropertyDescriptor(process, 'platform');
    const previous = { NO_PROXY: process.env.NO_PROXY, no_proxy: process.env.no_proxy };
    Object.assign(process.env, { NO_PROXY: 'deleted-upper.example', no_proxy: 'deleted-lower.example' });
    Object.defineProperty(process, 'platform', { ...descriptor, value: platform });
    t.after(() => {
      Object.defineProperty(process, 'platform', descriptor);
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });
    const { launch } = await f.run({ NO_PROXY: null, no_proxy: '', HTTP_PROXY: 'http://proxy.example:8080' });
    assert.deepEqual(new Set(launch.env.NO_PROXY.split(',')), new Set(['localhost', '127.0.0.1', '::1']));
    assert.equal(launch.env.HTTP_PROXY, 'http://proxy.example:8080');
  });

for (const mode of ['stdio', 'nonshared', 'custom-command', 'custom-args', 'custom-token'])
  test(`the Host nomination preserves ${mode} plugin stdio without granting shared HTTP`, async (t) => {
    const f = fixture(t, mode);
    const { servers, launch } = await f.run();
    for (const entry of f.entries) {
      const server = servers[entry.capabilityId.replaceAll(':', '__')];
      assert.equal(server.url, undefined);
      assert.ok(server.command);
      if (mode.startsWith('custom')) {
        assert.equal(server.command, mode === 'custom-command' ? 'fixture-custom-command' : entry.server.command);
        assert.deepEqual(server.args, [...entry.server.args, ...(mode === 'custom-args' ? ['--custom'] : [])]);
        assert.equal(
          server.env.CLOWDER_PLUGIN_ACTION_TOKEN,
          mode === 'custom-token' ? 'custom-action' : entry.server.env.CLOWDER_PLUGIN_ACTION_TOKEN,
        );
      }
    }
    assert.doesNotMatch(JSON.stringify(launch.args), /action-secret-|callback-secret|custom-action/);
  });

for (const mode of ['disabled', 'blocked', 'missing', 'stale'])
  test(`the Host nomination cannot revive a ${mode} plugin activation`, async (t) => {
    const f = fixture(t, mode);
    const { servers, wrappers } = await f.run();
    for (const entry of f.entries) {
      const server = servers[entry.capabilityId.replaceAll(':', '__')];
      assert.ok(!server || server.enabled === false);
      assert.equal(server?.url, undefined);
    }
    assert.deepEqual(wrappers, []);
  });

test('private HTTP preparation rejects mismatched credentials rather than falling back to plugin stdio', async (t) => {
  const f = fixture(t);
  f.callback.CAT_CAFE_CALLBACK_TOKEN = 'wrong-callback';
  await assert.rejects(f.run(), /shared_mcp_launch_credentials_mismatch/);
});
