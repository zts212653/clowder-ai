import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import Fastify from 'fastify';
import { InvocationRegistry } from '../dist/domains/cats/services/agents/invocation/InvocationRegistry.js';
import { codexConfigObjectFromArgs } from '../dist/domains/cats/services/agents/providers/codex-config-overrides.js';
import {
  bindSessionCredentialFile,
  prepareSessionCredentialFile,
  releaseInvocationCredentialFile,
} from '../dist/domains/cats/services/agents/providers/session-credential-file.js';
import { NativePluginActions } from '../dist/domains/plugin/declared/native-plugin-actions.js';
import { pluginNativeActionRoutes } from '../dist/routes/plugin-native-action-routes.js';
import { getCliExecutionExit, isCliExecutionRunning } from '../dist/utils/CliExecutionObservation.js';
import { createHarness, sessionOptions } from './helpers/codex-host-pool-harness.js';
import { callMcpProbe, writeMcpProbe } from './helpers/mcp-probe.js';

test('pooled Codex materializes ordered MCP overlays without duplicate TOML tables', () => {
  const config = codexConfigObjectFromArgs([
    '--config',
    'mcp_servers.cat-cafe.command="echo"',
    '--config',
    'mcp_servers.cat-cafe.args=["legacy-shim"]',
    '--config',
    'mcp_servers.cat-cafe.enabled=false',
    '--config',
    'mcp_servers.cat-cafe.command="node"',
    '--config',
    'mcp_servers.cat-cafe.args=["legacy.js"]',
    '--config',
    'mcp_servers.cat-cafe.enabled=true',
    '-c',
    'mcp_servers.cat-cafe.default_tools_approval_mode="approve"',
    '--config',
    'mcp_servers.cat-cafe.env.CAT_CAFE_CREDENTIAL_FILE="/tmp/session.json"',
  ]);

  assert.deepEqual(config, {
    mcp_servers: {
      'cat-cafe': {
        command: 'node',
        args: ['legacy.js'],
        enabled: true,
        default_tools_approval_mode: 'approve',
        env: { CAT_CAFE_CREDENTIAL_FILE: '/tmp/session.json' },
      },
    },
  });
});

test('a pooled abort closes only its provider host without claiming an invocation-level process exit', async (t) => {
  const { pool, hosts } = createHarness({ abortGraceMs: 0 });
  t.after(() => pool.closeAll());
  const controller = new AbortController();
  const owner = {
    invocationId: 'invocation-signal',
    executionId: 'outer-signal',
    userId: 'fixture-user',
    threadId: 'fixture-thread',
    catId: 'codex-sol',
  };
  const first = await pool.createSession(
    sessionOptions({ invocationId: owner.invocationId, sessionId: 'same-native', signal: controller.signal }),
  );
  const other = await pool.createSession(
    sessionOptions({ invocationId: 'other-invocation', sessionId: 'other-native' }),
  );
  controller.abort();
  await first.close();
  assert.equal(hosts[0].closeCalls, 1);
  assert.equal(hosts[1].closeCalls, 0);
  assert.equal(pool.getMetrics().activeLeaseCount, 1);
  assert.equal(getCliExecutionExit(owner), undefined);
  assert.equal(isCliExecutionRunning(owner), false);
  await other.close();
});

test('a real plugin child sees a fresh credential after resume, and a replacement host keeps its own file', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'codex-pooled-credentials-'));
  const previous = process.env.CAT_CAFE_MCP_CREDS_DIR;
  process.env.CAT_CAFE_MCP_CREDS_DIR = root;
  t.after(async () => {
    if (previous === undefined) delete process.env.CAT_CAFE_MCP_CREDS_DIR;
    else process.env.CAT_CAFE_MCP_CREDS_DIR = previous;
    await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
  });
  const childPath = join(root, 'native-action-child.mjs');
  writeMcpProbe(
    childPath,
    `
    const credential = JSON.parse(readFileSync(process.env.CAT_CAFE_CREDENTIAL_FILE, 'utf8'));
    const response = await fetch(process.env.CAT_CAFE_API_URL + '/api/plugin-runtime/action', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-invocation-id': credential.invocationId,
        'x-callback-token': credential.callbackToken,
        'x-clowder-plugin-action-token': process.env.CLOWDER_PLUGIN_ACTION_TOKEN },
      body: JSON.stringify({ method: 'fixture.run', input: {} }),
    });
    return { status: response.status };
  `,
  );
  const registry = new InvocationRegistry();
  const authority = {
    instance: {
      pluginInstanceId: 'wrapper-fixture',
      pluginId: 'fixture',
      activationState: 'enabled',
      lifecycleState: 'installed',
      configReadiness: 'ready',
      packageDigest: 'fixture-digest',
    },
    packageRecord: {
      pluginId: 'fixture',
      manifest: {
        features: [{ capabilities: [], contributions: [{ type: 'mcp', id: 'native' }] }],
        contributions: [{ type: 'mcp', id: 'native' }],
      },
    },
  };
  let actionCalls = 0;
  const actions = new NativePluginActions(async () => authority);
  actions.activate(authority, 0, async () => {
    actionCalls++;
    return { ok: true };
  });
  const activation = actions.environment('wrapper-fixture', 'native');
  const app = Fastify();
  t.after(() => app.close());
  await app.register(pluginNativeActionRoutes, {
    actions,
    registry,
    sources: { invocationTracker: { getActiveSlots: () => [] }, messageStore: { getById: async () => null } },
  });
  const apiUrl = await app.listen({ host: '127.0.0.1', port: 0 });

  const scope = 'fixture-codex-carrier';
  const original = 'fixture-native-id';
  async function issue(namespace, nativeId) {
    const auth = await registry.create('user-1', 'codex-sol', 'fixture-thread');
    const credential = await prepareSessionCredentialFile(
      namespace,
      {
        CAT_CAFE_THREAD_ID: 'fixture-thread',
        CAT_CAFE_CAT_ID: 'codex-sol',
        CAT_CAFE_INVOCATION_ID: auth.invocationId,
        CAT_CAFE_CALLBACK_TOKEN: auth.callbackToken,
      },
      nativeId,
    );
    assert.ok(credential);
    return { auth, path: credential.path };
  }
  const probe = (path) =>
    callMcpProbe({
      command: process.execPath,
      args: [childPath],
      env: { ...activation, CAT_CAFE_API_URL: apiUrl, CAT_CAFE_CREDENTIAL_FILE: path },
    });
  const started = await issue(scope);
  bindSessionCredentialFile(scope, original, started.path);
  assert.deepEqual(await probe(started.path), { status: 200 });
  const resumed = await issue(scope, original);
  assert.equal(resumed.path, started.path);
  assert.notEqual(resumed.auth.invocationId, started.auth.invocationId);
  assert.deepEqual(await probe(resumed.path), { status: 200 });
  const replacement = await issue('another-host', original);
  assert.notEqual(replacement.path, resumed.path);
  assert.equal(JSON.parse(await readFile(resumed.path, 'utf8')).invocationId, resumed.auth.invocationId);
  assert.equal(JSON.parse(await readFile(replacement.path, 'utf8')).invocationId, replacement.auth.invocationId);
  assert.deepEqual(await probe(replacement.path), { status: 200 });
  actions.deactivate('wrapper-fixture');
  assert.deepEqual(await probe(replacement.path), { status: 401 });
  assert.equal(actionCalls, 3);
  releaseInvocationCredentialFile(started.path);
  releaseInvocationCredentialFile(replacement.path);
});
