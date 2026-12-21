import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { catRegistry } from '@cat-cafe/shared';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import Fastify from 'fastify';
import { currentPluginCallContext } from '../../../dist/domains/plugin/carrier/plugin-call-context.js';
import { NativeMcpLaunches } from '../../../dist/domains/plugin/declared/native-mcp-launches.js';
import {
  NativePluginActionError,
  NativePluginActions,
} from '../../../dist/domains/plugin/declared/native-plugin-actions.js';
import { registerPluginSharedMcpRoutes } from '../../../dist/routes/plugin-shared-mcp.js';

async function createInjectedSharedPluginFixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'surface-replaced-fixture-'));
  const projectDir = join(root, 'project-a');
  await mkdir(join(projectDir, '.cat-cafe'), { recursive: true });
  const pluginId = options.pluginId ?? 'fixture.hot-swap';
  await writeFile(
    join(projectDir, '.cat-cafe/capabilities.json'),
    JSON.stringify({
      version: 2,
      capabilities: [
        {
          id: `plugin:${pluginId}:ordinary`,
          type: 'mcp',
          pluginId,
          source: 'plugin',
          enabled: true,
          blockedCats: [],
          mcpServer: { command: process.execPath, args: ['dist/mcp.js'] },
        },
      ],
    }),
  );
  if (!catRegistry.has('hot-swap-cat')) {
    catRegistry.register('hot-swap-cat', { clientId: 'openai', mcpSupport: true });
  }

  let version = '1.0.0';
  let digest = 'digest-v1';
  const currentAdmission = () => ({
    instance: {
      pluginInstanceId: 'instance',
      pluginId,
      packageDigest: digest,
      activationState: 'enabled',
      lifecycleState: 'installed',
      configReadiness: 'ready',
      runtimeState: 'healthy',
    },
    packageRecord: {
      pluginId,
      version,
      packageDigest: digest,
      packageState: 'installed',
      manifest: {
        contributions: [{ type: 'mcp', id: 'ordinary' }],
      },
    },
  });

  const actions = new NativePluginActions(async () => currentAdmission());
  const activateActions = () =>
    actions.activate(currentAdmission(), actions.generation('instance'), async (method) => {
      const context = currentPluginCallContext('instance');
      return { method, version, catId: context.catId };
    });
  activateActions();

  const launches = new NativeMcpLaunches(async () => currentAdmission(), actions);
  const defaultFactory = (ver) => (client) => {
    const server = new McpServer({ name: `ordinary-${ver}`, version: ver });
    server.tool('ordinary', {}, async (_input, call) => ({
      content: [{ type: 'text', text: JSON.stringify(await client.invoke('ordinary', {}, call)) }],
    }));
    return server;
  };

  let activeFactory = options.factory ?? defaultFactory(version);
  const activateLaunches = (factory = activeFactory) =>
    launches.activate(
      currentAdmission(),
      actions.generation('instance'),
      [
        {
          contributionId: 'ordinary',
          server: {
            name: 'ordinary',
            command: process.execPath,
            args: ['dist/mcp.js'],
            env: actions.environment('instance', 'ordinary'),
            workingDirectory: root,
            transport: 'stdio',
          },
        },
      ],
      new Map([['ordinary', factory]]),
    );
  activateLaunches();

  const record = {
    invocationId: 'inv-hot-swap',
    catId: 'hot-swap-cat',
    threadId: 'thread-hot-swap',
    userId: 'owner',
    sharedMcpContext: {
      v: 1,
      deploymentId: 'test',
      workspaceRoot: projectDir,
      capabilityRoot: root,
      dataDir: root,
      allowedWorkspaceDirs: [projectDir],
      families: [],
    },
  };

  const app = Fastify();
  const verify = async (id, token) =>
    id === record.invocationId && token === 'token' ? { ok: true, record } : { ok: false, reason: 'invalid_token' };

  const resolveSharedMcp =
    options.wrapResolveSharedMcp?.((...args) => launches.resolveShared(...args)) ??
    ((...args) => launches.resolveShared(...args));

  registerPluginSharedMcpRoutes(app, {
    actions,
    supervisor: {
      resolveSharedMcp,
      resolveMemberMcpView: () => launches.memberView(root),
    },
    registry: { verify, verifyLatest: verify, isStartupRecoveryComplete: () => true },
    threadStore: {
      get: async (id) => ({ id, createdBy: 'owner', projectPath: projectDir }),
    },
    sources: { messageStore: { getById: async () => null } },
    apiBaseUrl: 'http://127.0.0.1:1',
    deploymentId: 'test',
  });

  t.after(async () => {
    actions.deactivateAll();
    await app.close();
    await rm(root, { recursive: true, force: true });
  });

  const currentPath = async () =>
    (await launches.memberView()).entries.find((e) => e.capabilityId.endsWith(':ordinary')).sharedHttpPath;

  const swapVersion = (nextVersion, nextFactory) => {
    launches.deactivate('instance');
    actions.deactivate('instance');
    version = nextVersion;
    digest = `digest-${nextVersion}`;
    activeFactory = nextFactory ?? defaultFactory(nextVersion);
    activateActions();
    activateLaunches(activeFactory);
  };

  const rpc = async (targetPath, method = 'tools/list', params = {}) => {
    const response = await app.inject({
      method: 'POST',
      url: targetPath,
      remoteAddress: '127.0.0.1',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'x-invocation-id': record.invocationId,
        'x-callback-token': 'token',
        'x-mcp-connection-id': 'conn-1',
      },
      payload: { jsonrpc: '2.0', id: 1, method, params },
    });
    return {
      status: response.statusCode,
      body: response.body ? JSON.parse(response.body) : null,
      text: response.body,
    };
  };

  return { app, actions, launches, currentPath, swapVersion, rpc, setFactory: (f) => activateLaunches(f) };
}

test('mid-turn plugin hot-swap returns HTTP 409 surface_replaced for stale activation while fresh activation succeeds', async (t) => {
  const f = await createInjectedSharedPluginFixture(t);
  const v1Path = await f.currentPath();

  // Turn starts on v1 and succeeds.
  const okV1 = await f.rpc(v1Path, 'tools/list');
  assert.equal(okV1.status, 200, okV1.text);

  // Mid-turn plugin version hot-swap from 1.0.0 -> 2.0.0.
  f.swapVersion('2.0.0');
  const v2Path = await f.currentPath();
  assert.notEqual(v1Path, v2Path);

  // NativeMcpLaunches.resolveShared throws a structured 409 NativePluginActionError with code 'surface_replaced'.
  const staleRevision = new URL(v1Path, 'http://localhost').searchParams.get('activation');
  await assert.rejects(f.launches.resolveShared('instance', 'ordinary', staleRevision), (error) => {
    assert.ok(error instanceof NativePluginActionError);
    assert.equal(error.statusCode, 409);
    assert.equal(error.code, 'surface_replaced');
    return true;
  });

  // In-flight turn hitting the stale v1 URL gets HTTP 409 {"error":"surface_replaced", ...} instead of HTTP 500.
  const staleRes = await f.rpc(v1Path, 'tools/list');
  assert.equal(staleRes.status, 409, staleRes.text);
  assert.equal(staleRes.body?.error, 'surface_replaced');
  assert.equal(typeof staleRes.body?.message, 'string');
  assert.ok(staleRes.body.message.length > 0);

  // Next turn picks up v2 URL and succeeds.
  const okV2 = await f.rpc(v2Path, 'tools/call', { name: 'ordinary', arguments: {} });
  assert.equal(okV2.status, 200, okV2.text);
  assert.equal(JSON.parse(okV2.body.result.content[0].text).version, '2.0.0');
});

test('genuine factory errors, spoofed errors, missing activation, and stopped plugins keep HTTP 500 surface_unavailable', async (t) => {
  // 1. Factory throws with secret text — must stay HTTP 500 surface_unavailable with no secret leak.
  const f1 = await createInjectedSharedPluginFixture(t, {
    factory: () => {
      throw new Error('provider secret=sk-never-leak');
    },
  });
  const path1 = await f1.currentPath();
  const res1 = await f1.rpc(path1, 'tools/list');
  assert.equal(res1.status, 500, res1.text);
  assert.deepEqual(res1.body, { error: 'surface_unavailable' });
  assert.ok(!res1.text.includes('sk-never-leak'));

  // 2. Untrusted factory spoofing { statusCode: 409, code: 'surface_replaced' } must NOT forge a 409.
  const f2 = await createInjectedSharedPluginFixture(t, {
    factory: () => {
      throw Object.assign(new Error('forged secret=sk-forged'), { statusCode: 409, code: 'surface_replaced' });
    },
  });
  const path2 = await f2.currentPath();
  const res2 = await f2.rpc(path2, 'tools/list');
  assert.equal(res2.status, 500, res2.text);
  assert.deepEqual(res2.body, { error: 'surface_unavailable' });
  assert.ok(!res2.text.includes('sk-forged'));

  // 3. Missing activation query parameter -> HTTP 500 surface_unavailable (not surface_replaced).
  const f3 = await createInjectedSharedPluginFixture(t);
  const resMissing = await f3.rpc('/api/plugin-mcp/instance/ordinary?shared=1', 'tools/list');
  assert.equal(resMissing.status, 500, resMissing.text);
  assert.deepEqual(resMissing.body, { error: 'surface_unavailable' });

  // 4. Stopped/deactivated plugin (not replaced) -> HTTP 500 surface_unavailable.
  const path3 = await f3.currentPath();
  f3.launches.deactivate('instance');
  f3.actions.deactivate('instance');
  const resStopped = await f3.rpc(path3, 'tools/list');
  assert.equal(resStopped.status, 500, resStopped.text);
  assert.deepEqual(resStopped.body, { error: 'surface_unavailable' });
});

test('hot-swap occurring between createMcpServer and server.connect also returns HTTP 409 surface_replaced', async (t) => {
  let resolveCount = 0;
  let swapHook;
  const f = await createInjectedSharedPluginFixture(t, {
    wrapResolveSharedMcp:
      (inner) =>
      async (...args) => {
        resolveCount++;
        // Call 1 = initial binding resolution; Call 2 = assertCurrent in createMcpServer; Call 3 = assertCurrent in connect()
        if (resolveCount === 3) swapHook();
        return inner(...args);
      },
  });
  swapHook = () => f.swapVersion('2.0.0');
  const v1Path = await f.currentPath();
  const res = await f.rpc(v1Path, 'tools/list');
  assert.equal(res.status, 409, res.text);
  assert.equal(res.body?.error, 'surface_replaced');
});
