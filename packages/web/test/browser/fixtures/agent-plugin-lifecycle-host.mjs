import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RegisteredSessionAgentService } from '../../../../api/dist/domains/cats/services/agents/session-contract/registered-session-agent-service.js';
import { SessionChainStore } from '../../../../api/dist/domains/cats/services/stores/ports/SessionChainStore.js';
import { ThreadStore } from '../../../../api/dist/domains/cats/services/stores/ports/ThreadStore.js';
import { kimiNativeMemberPreparation } from '../../../../api/dist/domains/plugin/declared/agent-adapter-native/agent-adapter-kimi-native-grant.js';
import { registerAgentClientLibraryRoutes } from '../../../../api/dist/routes/agent-client-library-routes.js';
import { registerLocalSessionImportRoutes } from '../../../../api/dist/routes/local-session-import-routes.js';
import { registerPluginManagerRoutes } from '../../../../api/dist/routes/plugin-manager-routes.js';
import { openBundledAgentRuntime } from '../../../../api/scripts/helpers/registered-native-member.mjs';
import { catRegistry } from '../../../../shared/dist/index.js';

const require = createRequire(new URL('../../../../api/package.json', import.meta.url));
const Fastify = require('fastify');

export const pluginId = 'official.agent-kimi';
export const ref = `plugin:${pluginId}/kimi`;
export const nativeSessionId = 'session_60027e6e-69d2-4732-a5a5-000000000001';
export const history = 'Fixture imported session preview';

export async function openAgentPluginLifecycleHost(t, catId) {
  const app = Fastify();
  const before = catRegistry.getAllConfigs();
  const projectRoot = await realpath(await mkdtemp(join(tmpdir(), 'agent-browser-host-')));
  const home = join(projectRoot, 'native-home');
  const owner = 'isolated-plugin-owner';
  const env = { DEFAULT_OWNER_USER_ID: owner, KIMI_CODE_HOME: home, API_SERVER_HOST: '127.0.0.1' };
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  let opened;
  t.after(async () => {
    try {
      await app.close();
      await opened?.close();
    } finally {
      catRegistry.reset();
      for (const [id, member] of Object.entries(before)) catRegistry.register(id, member);
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await rm(projectRoot, { recursive: true, force: true, maxRetries: 3 });
    }
  });
  Object.assign(process.env, env);
  catRegistry.reset();
  catRegistry.register(catId, { id: catId, clientId: 'kimi', carrier: 'cli', agentProvider: ref });

  const sessionDir = join(home, 'sessions', nativeSessionId);
  const wireDir = join(sessionDir, 'agents', 'main');
  await mkdir(wireDir, { recursive: true });
  await Promise.all([
    writeFile(
      join(home, 'session_index.jsonl'),
      JSON.stringify({ sessionId: nativeSessionId, sessionDir, workDir: projectRoot }),
    ),
    writeFile(
      join(sessionDir, 'state.json'),
      JSON.stringify({ id: nativeSessionId, cwd: projectRoot, updatedAt: 1, archived: false }),
    ),
    writeFile(
      join(wireDir, 'wire.jsonl'),
      JSON.stringify({ type: 'turn.prompt', input: [{ type: 'text', text: history }] }),
    ),
  ]);

  const changes = [];
  opened = await openBundledAgentRuntime({
    projectRoot,
    pluginIds: [pluginId],
    signal: t.signal,
    pluginOperationChanged: (id) => changes.push(id),
  });
  const { manager, registry, runtime } = opened;
  const adapter = { pluginId, contributionId: 'kimi' };
  const service = new RegisteredSessionAgentService({
    catId,
    ref: adapter,
    registry,
    ...kimiNativeMemberPreparation(catId),
  });
  const scope = { cwd: projectRoot, invocationId: 'browser-history', timeoutMs: 4_000 };
  app.addHook('preHandler', async (request) => {
    request.sessionUserId = owner;
  });
  registerAgentClientLibraryRoutes(app, {
    inventory: runtime.inventoryStore,
    packages: runtime.packages,
    configuration: runtime.configuration,
    agentAdaptersV2: runtime.agentAdaptersV2,
    registry,
  });
  registerLocalSessionImportRoutes(app, {
    threadStore: new ThreadStore(),
    sessionChainStore: new SessionChainStore(),
    supportsLocalSessionRead: (id, operation) => id === catId && typeof service[operation] === 'function',
    localSessionIdPattern: () => runtime.agentAdaptersV2.sessionIdPattern(adapter),
    listLocalSessions: (_id, limit) => service.listLocalSessions({ ...scope, limit }),
    inspectLocalSession: (_id, sessionId) => service.inspectLocalSession({ ...scope, sessionId }),
  });
  registerPluginManagerRoutes(app, { manager, auditLog: { append: async () => undefined } });

  const inject = ({ url, method = 'GET', payload }) =>
    app.inject({
      method,
      url,
      payload,
      remoteAddress: '127.0.0.1',
      headers: { host: 'localhost:4312', origin: 'http://localhost:4312', 'x-cat-cafe-user': owner },
    });
  const change = async (state) => {
    const { plugin } = await manager.get(pluginId);
    const disable = state === 'disabled';
    changes.length = 0;
    const response = await inject({
      method: 'POST',
      url: `/api/plugin-manager/plugins/${pluginId}/${disable ? 'set-enabled' : 'uninstall'}`,
      payload: { expectedRevision: plugin.lifecycleRevision, ...(disable ? { enabled: false } : {}) },
    });
    assert.equal(response.statusCode, 200, response.body);
    assert.ok(changes.includes(pluginId), 'Host emitted a plugin operation event for the mutation');
    assert.equal(registry.has(adapter), false, 'the plugin adapter has retired');
    assert.deepEqual((await inject({ url: '/api/local-sessions' })).json(), { catIds: [] });
    return { pluginId };
  };
  return { inject, change };
}
