import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { projectNodeReplMcp } from '../src/domains/plugin/declared/agent-adapter-native/codex/codex-v2-ordinary-approved-inventory.js';
import { projectLegacyCodexNodeRepl } from '../src/domains/plugin/declared/agent-adapter-native/codex/codex-v2-ordinary-legacy-node-repl.js';
import { projectCodexV2OrdinaryHttpMcp } from '../src/domains/plugin/declared/agent-adapter-native/codex/codex-v2-ordinary-mcp.js';

test('recognized ambient names stay suppressed, with only the four separately approved Node REPL tools', () => {
  const node = { name: 'node_repl', commandAndArgsOnly: false, verifiedDesktopNodeRepl: true };
  const memory = { name: 'magpie-memory', commandAndArgsOnly: true };
  const disabled = ['codex_app', 'codex_apps', 'cua_repl', 'magpie-artifacts', 'node_repl', 'magpie-memory'];
  const definitions = [node, memory];
  assert.deepEqual(projectNodeReplMcp(false, definitions), { inventory: [], disabled });
  assert.deepEqual(projectNodeReplMcp(true, definitions), {
    inventory: [{ name: 'node_repl', toolNames: ['js', 'js_add_node_module_dir', 'js_reset', 'turn_ended'] }],
    disabled: disabled.filter((name) => name !== 'node_repl'),
  });
  for (const invalid of [
    [{ ...node, verifiedDesktopNodeRepl: false }],
    [{ ...node, name: 'codex/node_repl' }],
    [...definitions, { name: 'other-mcp', commandAndArgsOnly: true }],
    [node, { ...memory, commandAndArgsOnly: false }],
  ]) {
    assert.equal(projectNodeReplMcp(true, invalid), undefined);
  }
});

test('shared HTTP credentials reach only native MCP and remain outside native config and shell env', () => {
  const credential = 'fixture-private-host-token';
  const launch = projectCodexV2OrdinaryHttpMcp(
    {
      'cat-cafe-collab': {
        url: 'http://127.0.0.1:8080/mcp/collab',
        enabled: true,
        http_headers: { 'x-invocation-id': 'fixture-invocation', 'x-callback-token': credential },
        default_tools_approval_mode: 'approve',
      },
      'cat-cafe': { command: 'echo', args: ['disabled'], enabled: false },
    },
    ['EXISTING_EXCLUSION'],
  );
  assert.ok(!JSON.stringify(launch.config).includes(credential));
  assert.deepEqual(launch.config.mcp_servers['cat-cafe-collab'], {
    url: 'http://127.0.0.1:8080/mcp/collab',
    enabled: true,
    env_http_headers: {
      'x-invocation-id': 'CLOWDER_CODEX_V2_MCP_HEADER_0',
      'x-callback-token': 'CLOWDER_CODEX_V2_MCP_HEADER_1',
    },
    default_tools_approval_mode: 'approve',
  });
  assert.deepEqual(launch.env, {
    CLOWDER_CODEX_V2_MCP_HEADER_0: 'fixture-invocation',
    CLOWDER_CODEX_V2_MCP_HEADER_1: credential,
  });
  assert.deepEqual(launch.config.shell_environment_policy.exclude, [
    'EXISTING_EXCLUSION',
    'CLOWDER_CODEX_V2_MCP_HEADER_0',
    'CLOWDER_CODEX_V2_MCP_HEADER_1',
  ]);
});

test('allows official WindowsApps Codex Desktop node_repl across rotated pipe GUIDs while rejecting spoofed commands', async () => {
  const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { readCodexLaunchProjection } = await import('../src/config/codex-launch-config.js');
  const root = mkdtempSync(join(tmpdir(), 'codex-node-repl-'));
  try {
    const home = join(root, 'home');
    const codexDir = join(home, '.codex');
    mkdirSync(codexDir, { recursive: true });
    const desktopConfig = [
      '[mcp_servers.node_repl]',
      'args = []',
      String.raw`command = 'C:\Program Files\WindowsApps\OpenAI.Codex_26.1201.5006.0_x64__2p2nqsd0c76g0\app\resources\cua_node\bin\node_repl.exe'`,
      'env_vars = ["CODEX_WINDOWS_REGISTERED_CORE"]',
      'startup_timeout_sec = 120',
      '[mcp_servers.node_repl.env]',
      String.raw`SKY_CUA_NATIVE_PIPE_DIRECTORY = '\\.\pipe\codex-computer-use-PIPE_ID'`,
      '',
      '[mcp_servers.magpie-artifacts]',
      String.raw`command = "E:\\magpie\\magpie.exe"`,
      'args = ["mcp", "artifacts"]',
    ].join('\n');
    for (const pipeId of ['840c51a8-2ebb-4b10-947e-6481771da786', '174a4696-4213-42e1-9f4a-62c026173a2d']) {
      writeFileSync(join(codexDir, 'config.toml'), desktopConfig.replace('PIPE_ID', pipeId), 'utf8');
      const projection = readCodexLaunchProjection(codexDir, root, [], { nativeHome: home });
      const result = projectNodeReplMcp(false, projection.nativeMcpDefinitions);
      assert.deepEqual(result, {
        inventory: [],
        disabled: ['codex_app', 'codex_apps', 'cua_repl', 'magpie-artifacts', 'node_repl', 'magpie-memory'],
      });
    }

    writeFileSync(
      join(codexDir, 'config.toml'),
      ['[mcp_servers.node_repl]', 'args = ["--malicious"]', "command = 'C:\\temp\\spoof-node-repl.exe'"].join('\n'),
      'utf8',
    );
    const spoofed = readCodexLaunchProjection(codexDir, root, [], { nativeHome: home });
    assert.equal(projectNodeReplMcp(false, spoofed.nativeMcpDefinitions), undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('refuses a materialization that needs to hand a private stdio environment or unowned env to the package', () => {
  assert.throws(() =>
    projectCodexV2OrdinaryHttpMcp({ external: { command: 'external-child', env: { SECRET: 'private' } } }, []),
  );
  assert.throws(() =>
    projectCodexV2OrdinaryHttpMcp(
      { external: { url: 'https://example.invalid', env_http_headers: { authorization: 'OPENAI_API_KEY' } } },
      [],
    ),
  );
});

test(
  'an ordinary Node REPL needs a verified executable source even with the exact legacy environment names',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'node-repl-source-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const command = join(root, 'node_repl.exe');
    await writeFile(command, 'synthetic binary identity');
    const env = Object.fromEntries(
      [
        'BROWSER_USE_AVAILABLE_BACKENDS',
        'BROWSER_USE_CODEX_APP_BUILD_FLAVOR',
        'BROWSER_USE_CODEX_APP_VERSION',
        'BROWSER_USE_TINYSKY_ENABLED',
        'CODEX_CLI_PATH',
        'CODEX_HOME',
        'NODE_REPL_INSTRUCTIONS_USE_CASE_BROWSER',
        'NODE_REPL_INSTRUCTIONS_USE_CASE_CHROME',
        'NODE_REPL_INSTRUCTIONS_USE_CASE_COMPUTER_USE',
        'NODE_REPL_NATIVE_PIPE_CONNECT_TIMEOUT_MS',
        'NODE_REPL_NODE_MODULE_DIRS',
        'NODE_REPL_NODE_PATH',
        'NODE_REPL_TRUSTED_CODE_PATHS',
        'NODE_REPL_TRUSTED_SERVICES',
        'NODE_REPL_UNTRUSTED_ENV_ALLOWLIST',
        'SKY_CUA_NATIVE_PIPE',
        'SKY_CUA_NATIVE_PIPE_DIRECTORY',
      ].map((name) => [name, 'fixture']),
    );
    await assert.rejects(
      projectLegacyCodexNodeRepl(
        {
          name: 'node_repl',
          capabilityId: 'node_repl',
          source: 'external',
          enabled: true,
          legacyCodexDiscovery: true,
          command,
          args: [],
          env,
        },
        root,
      ),
      /executable is outside its approved source/,
    );
  },
);

async function ordinaryPluginFixture(t, fault = '') {
  const { randomUUID } = await import('node:crypto');
  const { mkdir } = await import('node:fs/promises');
  const { createServer } = await import('node:http');
  const { dirname, resolve } = await import('node:path');
  const { captureCodexOrdinaryNativeProfile } = await import(
    '../src/config/native-accounts/codex-ordinary-native-profile.js'
  );
  const { resolveManagedMcpEntrypoint } = await import('../src/config/capabilities/managed-mcp-config.js');
  const { planOrdinaryCodexProcess } = await import(
    '../src/domains/plugin/declared/agent-adapter-native/codex/agent-adapter-codex-v2-ordinary.js'
  );
  const { invocationPluginMcpIssues, withInvocationPluginMcpView } = await import(
    '../src/config/capabilities/invocation-plugin-mcp-view.js'
  );
  const verifyRoot = resolve('../../.tmp-verify');
  await mkdir(verifyRoot, { recursive: true });
  const root = await mkdtemp(join(verifyRoot, 'ordinary-plugin-mcp-'));
  assert.equal(dirname(root), verifyRoot);
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, '.codex');
  await mkdir(home);
  const invocationId = randomUUID();
  const callbackToken = randomUUID();
  const credentialFile = join(root, 'invocation.json');
  await writeFile(credentialFile, JSON.stringify({ invocationId, callbackToken }));
  const pluginId = randomUUID();
  const capabilityId = `plugin:${pluginId}:tools`;
  const name = capabilityId.replaceAll(':', '__');
  const sharedHttpPath = `/api/plugin-mcp/${randomUUID()}/tools?shared=1&activation=${randomUUID()}`;
  const launch = {
    command: process.execPath,
    args: ['fixture-bridge.mjs'],
    env: { CLOWDER_PLUGIN_ACTION_TOKEN: randomUUID() },
    transport: 'stdio' as const,
    workingDir: root,
  };
  const calls: { path: string; method: string }[] = [];
  const server = createServer(async (req, res) => {
    assert.equal(req.headers['x-invocation-id'], invocationId);
    assert.equal(req.headers['x-callback-token'], callbackToken);
    if (req.method !== 'POST') return res.writeHead(405).end();
    const body = JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString('utf8'));
    const path = req.url ?? '';
    calls.push({ path, method: body.method });
    if (body.id === undefined) return res.writeHead(202).end();
    const optional = path === sharedHttpPath;
    if (body.method === 'tools/list' && optional) {
      if (fault === '401' || fault === '500') return res.writeHead(Number(fault)).end();
      if (fault === 'timeout') return;
      if (fault === 'unreachable') return req.socket.destroy();
    }
    if (body.method === 'tools/list' && !optional && fault === 'member') return res.writeHead(500).end();
    const tool = { name: optional ? 'fixture_tool' : 'member_tool', inputSchema: { type: 'object' } };
    const result =
      body.method === 'initialize'
        ? {
            protocolVersion: body.params.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: 'fixture', version: '1' },
          }
        : body.method === 'tools/call'
          ? { content: [{ type: 'text', text: JSON.stringify(body.params.arguments) }] }
          : optional && fault === 'empty'
            ? { tools: [] }
            : optional && fault === 'schema'
              ? {
                  tools: [{ ...tool, inputSchema: { type: 'object', properties: { value: { type: 'unsupported' } } } }],
                }
              : optional && fault === 'output-schema'
                ? {
                    tools: [
                      { ...tool, outputSchema: { type: 'object', properties: { value: { type: 'unsupported' } } } },
                    ],
                  }
                : { tools: [tool], ...(optional && fault === 'pagination' ? { nextCursor: 'another-page' } : {}) };
    res
      .writeHead(200, { 'Content-Type': 'application/json' })
      .end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  const inherited = { HOME: root, CODEX_HOME: home };
  const scope = {
    key: 'fixture-key',
    cwd: root,
    projectRoot: root,
    inherited,
    profile: captureCodexOrdinaryNativeProfile(root, inherited),
    role: { mcpSupport: true },
    execution: { userId: 'fixture-owner', threadId: 'fixture-thread', catId: 'fixture-role', invocationId },
    ordinary: {
      policy: { sandboxMode: 'danger-full-access', approvalPolicy: 'on-request' },
      callbackEnv: {
        CAT_CAFE_API_URL: origin,
        CAT_CAFE_MCP_TRANSPORT: 'shared',
        CAT_CAFE_INVOCATION_ID: invocationId,
        CAT_CAFE_CREDENTIAL_FILE: credentialFile,
      },
      mcp: {
        available: true,
        resolved: true,
        allowedWorkspaceDirs: root,
        servers: [
          {
            source: 'cat-cafe',
            name: 'cat-cafe-collab',
            catCafe: true,
            plugin: false,
            enabled: true,
            command: process.execPath,
            args: [resolveManagedMcpEntrypoint('collab.js')],
            workingDir: root,
          },
          { source: 'plugin', name, catCafe: false, plugin: true, enabled: true, ...launch },
        ],
      },
    },
  };
  const entry = { capabilityId, pluginId, sharedHttpPath, server: launch, isCurrent: () => true };
  const plan = (signal = new AbortController().signal) =>
    withInvocationPluginMcpView(
      async () => ({
        launch: await planOrdinaryCodexProcess(scope, signal),
        issues: invocationPluginMcpIssues(),
      }),
      { entries: [entry] },
    );
  return {
    plan,
    scope,
    entry,
    calls,
    origin,
    callbackToken,
    credentialFile,
    capabilityId,
    pluginId,
    name,
    sharedHttpPath,
  };
}

test('ordinary Codex admits invocation-approved plugin HTTP tools once and keeps callback headers outside argv and shell', async (t) => {
  const fixture = await ordinaryPluginFixture(t);
  const { codexConfigObjectFromArgs } = await import(
    '../src/domains/cats/services/agents/providers/codex-config-overrides.js'
  );
  const { launch, issues } = await fixture.plan();
  assert.deepEqual(issues, []);
  assert.deepEqual(launch.mcpPolicy, [
    { name: 'cat-cafe-collab', approvalMode: 'approve', toolNames: ['member_tool'] },
    { name: fixture.name, approvalMode: 'approve', toolNames: ['fixture_tool'] },
  ]);
  assert.equal(
    fixture.calls.filter(({ path, method }) => path === fixture.sharedHttpPath && method === 'tools/list').length,
    1,
  );
  const config = codexConfigObjectFromArgs(launch.args);
  const server = config.mcp_servers[fixture.name];
  assert.equal(server.url, fixture.origin + fixture.sharedHttpPath);
  const credentialEnv = server.env_http_headers['x-callback-token'];
  assert.equal(launch.env[credentialEnv], fixture.callbackToken);
  assert.ok(config.shell_environment_policy.exclude.includes(credentialEnv));
  assert.ok(!JSON.stringify(launch.args).includes(fixture.callbackToken));
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
  const client = new Client({ name: 'fixture-call', version: '1' });
  t.after(() => client.close());
  await client.connect(
    new StreamableHTTPClientTransport(new URL(server.url), {
      requestInit: {
        headers: Object.fromEntries(
          Object.entries(server.env_http_headers).map(([header, env]) => [header, launch.env[env]]),
        ),
      },
    }),
  );
  assert.deepEqual(await client.callTool({ name: 'fixture_tool', arguments: { value: 'roundtrip' } }), {
    content: [{ type: 'text', text: '{"value":"roundtrip"}' }],
  });
});

test('optional plugin inventory failures disable only that plugin while the member gateway starts', async (t) => {
  for (const fault of ['401', '500', 'unreachable', 'empty', 'schema', 'output-schema', 'pagination', 'timeout']) {
    await t.test(fault, async (t) => {
      const fixture = await ordinaryPluginFixture(t, fault);
      const { codexConfigObjectFromArgs } = await import(
        '../src/domains/cats/services/agents/providers/codex-config-overrides.js'
      );
      const { launch, issues } = await fixture.plan();
      assert.deepEqual(launch.mcpPolicy, [
        { name: 'cat-cafe-collab', approvalMode: 'approve', toolNames: ['member_tool'] },
      ]);
      assert.deepEqual(codexConfigObjectFromArgs(launch.args).mcp_servers[fixture.name], {
        command: 'echo',
        args: ['disabled-shim'],
        enabled: false,
      });
      assert.deepEqual(issues, [
        {
          pluginId: fixture.pluginId,
          capabilityId: fixture.capabilityId,
          reasonCode:
            fault === 'schema' || fault === 'output-schema' ? 'tool_schema_invalid' : 'plugin_activation_unavailable',
        },
      ]);
      assert.equal(
        fixture.calls.filter(({ path, method }) => path === fixture.sharedHttpPath && method === 'tools/list').length,
        1,
      );
    });
  }
});

test('the core member gateway remains fail-closed when its inventory fails', async (t) => {
  const fixture = await ordinaryPluginFixture(t, 'member');
  await assert.rejects(fixture.plan());
});

test('unregistered plugin HTTP paths and external URLs never reach inventory discovery', async (t) => {
  for (const path of [
    '/api/plugin-mcp/forged/mcp?shared=1&activation=forged',
    '/api/plugin-mcp/forged/mcp?shared=1',
    'https://external.example.invalid/mcp',
  ]) {
    await t.test(path, async (t) => {
      const fixture = await ordinaryPluginFixture(t);
      fixture.scope.ordinary.mcp.servers[1] = {
        source: 'external',
        name: fixture.name,
        catCafe: false,
        plugin: false,
        enabled: true,
        transport: 'streamableHttp',
        url: new URL(path, fixture.origin).href,
      };
      await assert.rejects(fixture.plan(), /outside the admitted Host gateway|shared_mcp_launch_credentials/);
      assert.equal(fixture.calls.filter(({ path }) => path.startsWith('/api/plugin-mcp/')).length, 0);
    });
  }
});

test('a plugin HTTP path bound to a different invocation is rejected before discovery', async (t) => {
  const fixture = await ordinaryPluginFixture(t);
  fixture.scope.ordinary.callbackEnv.CAT_CAFE_INVOCATION_ID = 'another-invocation';
  await assert.rejects(fixture.plan(), /shared_mcp_launch_credentials_mismatch/);
  assert.equal(fixture.calls.length, 0);
});
test('missing callback credentials reject ordinary MCP launch before discovery', async (t) => {
  const fixture = await ordinaryPluginFixture(t);
  await writeFile(fixture.credentialFile, JSON.stringify({ invocationId: fixture.scope.execution.invocationId }));
  await assert.rejects(fixture.plan(), /shared_mcp_launch_credentials/);
  assert.equal(fixture.calls.length, 0);
});
