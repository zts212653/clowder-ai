import '../../helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { buildAuthHeaders } from '@cat-cafe/mcp-server/dist/tools/callback-tools.js';
import { catRegistry } from '@cat-cafe/shared';
import Fastify from 'fastify';
import { materializeMemberHttpMcp } from '../../../dist/config/capabilities/managed-mcp-config.js';
import { resolveConfiguredMemberMcpFamilies } from '../../../dist/config/capabilities/member-mcp-families.js';
import { resolveMemberMcp } from '../../../dist/config/capabilities/agent-mcp/resolved-member-mcp.js';
import { InvocationRegistry } from '../../../dist/domains/cats/services/agents/invocation/InvocationRegistry.js';
import { prepareSharedMcpLaunch } from '../../../dist/domains/cats/services/agents/invocation/shared-mcp-launch.js';
import { registerMemberMcpRoutes } from '../../../dist/routes/member-mcp.js';

const INITIALIZE = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'clean-empty-member', version: '1' },
  },
};

test('a clean-state member with only a PaaS skill gets the shared collab tools', async () => {
  const root = mkdtempSync(join(tmpdir(), 'clean-member-mcp-root-'));
  const workspace = mkdtempSync(join(tmpdir(), 'clean-member-mcp-workspace-'));
  const previousRoot = process.env.CAT_CAFE_CONFIG_ROOT;
  const previousTransport = process.env.CAT_CAFE_MCP_TRANSPORT;
  const savedMembers = catRegistry.getAllConfigs();
  const memberId = 'clean-empty-member';
  const registry = new InvocationRegistry();
  const app = Fastify();
  try {
    mkdirSync(join(root, '.cat-cafe'), { recursive: true, mode: 0o700 });
    writeFileSync(
      join(root, '.cat-cafe', 'capabilities.json'),
      JSON.stringify({
        version: 2,
        capabilities: [
          {
            id: 'paas-easter-egg',
            type: 'skill',
            pluginId: 'official.paas-easter-egg',
            source: 'cat-cafe',
            enabled: true,
          },
        ],
      }),
    );
    process.env.CAT_CAFE_CONFIG_ROOT = root;
    process.env.CAT_CAFE_MCP_TRANSPORT = 'shared';

    catRegistry.register(memberId, {
      catId: memberId,
      name: memberId,
      clientId: 'claude-code',
      carrier: 'cli',
      mcpSupport: true,
    });

    const apiUrl = 'http://127.0.0.1:3102';
    const plan = await resolveMemberMcp({
      binaryRoot: resolve('..'),
      catId: memberId,
      workingDirectory: workspace,
    });
    assert.deepEqual(
      plan.servers.map(({ name }) => name).sort(),
      ['cat-cafe-audio', 'cat-cafe-collab', 'cat-cafe-limb', 'cat-cafe-memory', 'cat-cafe-signals'],
      'the clean-instance MCP plan keeps the five shared families',
    );
    assert.deepEqual(
      (await resolveConfiguredMemberMcpFamilies(root, memberId, workspace)).sort(),
      ['audio', 'collab', 'limb', 'memory', 'signals'],
      'the gateway launch bound admits the same five families for a skill-only config',
    );

    const sharedContext = await prepareSharedMcpLaunch({
      catId: memberId,
      apiUrl,
      workingDirectory: workspace,
      transport: 'shared',
    });
    const credentials = await registry.create(
      'fixture-user',
      memberId,
      'fixture-thread',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      sharedContext,
    );
    const credentialFile = join(root, 'credential.json');
    writeFileSync(
      credentialFile,
      JSON.stringify({ invocationId: credentials.invocationId, callbackToken: credentials.callbackToken }),
      { mode: 0o600 },
    );
    const callback = {
      CAT_CAFE_MCP_TRANSPORT: 'shared',
      CAT_CAFE_API_URL: apiUrl,
      CAT_CAFE_INVOCATION_ID: credentials.invocationId,
      CAT_CAFE_CREDENTIAL_FILE: credentialFile,
    };

    registerMemberMcpRoutes(app, {
      registry,
      resolveMemberToolFamilies: ({ catId, sharedContext: context }) =>
        resolveConfiguredMemberMcpFamilies(context.capabilityRoot, catId, context.workspaceRoot),
      apiBaseUrl: apiUrl,
      deploymentId: sharedContext.deploymentId,
      log: { warn() {} },
    });
    await app.ready();

    // The real staged MCP configuration a native client receives.
    const sources = Object.fromEntries(plan.servers.map((server) => [server.name, server]));
    const staged = await materializeMemberHttpMcp(sources, callback);
    const collab = staged['cat-cafe-collab'];
    assert.equal(collab.type, 'http');
    const url = new URL(collab.url);
    assert.equal(url.pathname, '/api/member-mcp/mcp');
    assert.equal(url.searchParams.get('shared'), '1');
    assert.equal(url.searchParams.get('family'), 'collab');
    assert.equal(collab.headers['x-invocation-id'], credentials.invocationId);
    assert.equal(collab.headers['x-callback-token'], credentials.callbackToken);

    const post = (body, headers = collab.headers) =>
      app.inject({
        method: 'POST',
        url: url.pathname + url.search,
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'x-mcp-connection-id': 'clean-member-gateway',
          ...headers,
        },
        payload: JSON.stringify(body),
      });

    const initialized = await post(INITIALIZE);
    assert.equal(initialized.statusCode, 200, initialized.body);
    assert.equal(JSON.parse(initialized.body)?.result?.serverInfo?.name, 'cat-cafe-collab-mcp');

    const listed = await post({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    assert.equal(listed.statusCode, 200, listed.body);
    const toolNames = (JSON.parse(listed.body)?.result?.tools ?? []).map(({ name }) => name);
    assert.ok(toolNames.includes('plugin_list_tools'));
    assert.ok(toolNames.includes('plugin_call'));
    assert.ok(
      toolNames.includes('cat_cafe_work'),
      `cat_cafe_work must be advertised by the collab family, got ${toolNames.slice(0, 20).join(', ')}`,
    );

    // Every family must initialize, not only the one that owns cat_cafe_work.
    for (const family of ['audio', 'limb', 'memory', 'signals']) {
      const server = staged[`cat-cafe-${family}`];
      const familyUrl = new URL(server.url);
      const response = await app.inject({
        method: 'POST',
        url: familyUrl.pathname + familyUrl.search,
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'x-mcp-connection-id': `clean-member-${family}`,
          ...buildAuthHeaders(credentials),
        },
        payload: JSON.stringify(INITIALIZE),
      });
      assert.equal(response.statusCode, 200, `${family}: ${response.body}`);
    }
  } finally {
    await app.close();
    if (previousRoot === undefined) delete process.env.CAT_CAFE_CONFIG_ROOT;
    else process.env.CAT_CAFE_CONFIG_ROOT = previousRoot;
    if (previousTransport === undefined) delete process.env.CAT_CAFE_MCP_TRANSPORT;
    else process.env.CAT_CAFE_MCP_TRANSPORT = previousTransport;
    catRegistry.reset();
    for (const [id, config] of Object.entries(savedMembers)) catRegistry.register(id, config);
    rmSync(root, { recursive: true, force: true });
    rmSync(workspace, { recursive: true, force: true });
  }
});
