import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { catRegistry } from '@cat-cafe/shared';
import { OFFICIAL_AGENT_ACCESS_OPERATIONS } from '@clowder-ai/agent-contract';
import { validateManifest } from '@clowder-ai/plugin-contract';
import Fastify from 'fastify';
import { AcpClient } from '../../dist/domains/cats/services/agents/providers/acp/AcpClient.js';
import { SessionImplementationRegistry } from '../../dist/domains/cats/services/agents/session-contract/implementation-registry.js';
import { MessageStore } from '../../dist/domains/cats/services/stores/ports/MessageStore.js';
import {
  createDormantPluginRuntimeComposition,
  createPluginManagerRuntimeComposition,
} from '../../dist/domains/plugin/index.js';
import { registerAgentAccessRoutes } from '../../dist/routes/agent-adapters/agent-access-routes.js';
import { createAgentRoleRead, createAgentRoleWrite } from '../../dist/routes/agent-adapters/member-role-routes.js';
import { catsRoutes } from '../../dist/routes/cats.js';
import { tarArchive } from '../../scripts/bundled-plugin-artifacts.mjs';
import { canonicalGzip } from '../../scripts/canonical-gzip.mjs';
import { declaration } from './agent-adapter-archive.js';

export async function setupRetiredAgentAccessManager(t) {
  const pluginId = 'official.agent-access';
  const projectRoot = await mkdtemp(join(tmpdir(), 'agent-access-manager-'));
  const app = Fastify();
  const previousCats = catRegistry.getAllConfigs();
  catRegistry.reset();
  const previousRoot = process.env.CAT_CAFE_CONFIG_ROOT;
  const previousTemplate = process.env.CAT_TEMPLATE_PATH;
  const template = join(projectRoot, 'cat-template.json');
  const sessionImplementations = new SessionImplementationRegistry();
  await writeFile(template, JSON.stringify({ version: 1, breeds: [], roleTemplates: [] }));
  process.env.CAT_CAFE_CONFIG_ROOT = projectRoot;
  process.env.CAT_TEMPLATE_PATH = template;
  const runtime = createDormantPluginRuntimeComposition({
    projectRoot,
    messageStore: new MessageStore(),
    contract: { manifestContractRange: '0.4.0-candidate.0', validateManifest },
    agentSessionImplementations: sessionImplementations,
  });
  t.after(async () => {
    catRegistry.reset();
    for (const [id, config] of Object.entries(previousCats)) catRegistry.register(id, config);
    if (previousRoot === undefined) delete process.env.CAT_CAFE_CONFIG_ROOT;
    else process.env.CAT_CAFE_CONFIG_ROOT = previousRoot;
    if (previousTemplate === undefined) delete process.env.CAT_TEMPLATE_PATH;
    else process.env.CAT_TEMPLATE_PATH = previousTemplate;
    await app.close();
    await runtime.shutdown();
    await rm(projectRoot, { recursive: true, force: true });
  });

  const manager = createPluginManagerRuntimeComposition({
    runtime,
    catalogManifests: [],
    catalogProvider: { snapshot: async () => ({ entries: [], status: 'fresh', checkedAt: 0 }) },
  }).manager;
  const owner = process.env.DEFAULT_OWNER_USER_ID ?? 'owner-user';
  app.addHook('preHandler', async (request) => {
    request.sessionUserId = owner;
  });
  const { readLegacyNativeRuntimes: nativeRuntimeDiscovery, readDetection: agentAccessDetection } =
    registerAgentAccessRoutes(app, {
      inventory: runtime.inventoryStore,
      agentAdaptersV2: runtime.agentAdaptersV2,
    });
  const readRole = createAgentRoleRead({ projectRoot: () => projectRoot });
  const writeRole = createAgentRoleWrite(runtime.inventoryStore, {
    projectRoot: () => projectRoot,
    isDeclaredAgentProviderAvailable: (ref) => sessionImplementations.has(ref),
  });
  app.post('/fixture/member-role', (request, reply) => writeRole(request, reply, owner, request.body));
  await app.register(catsRoutes, {
    nativeRuntimeDiscovery,
    agentAccessDetection,
    agentRoleRead: readRole,
    agentRoleWrite: writeRole,
  });
  const catalogPath = join(projectRoot, '.cat-cafe', 'cat-catalog.json');
  const coldMembers = await app.inject({
    method: 'GET',
    url: '/api/cats',
    headers: { host: 'localhost:3004', 'X-Cat-Cafe-User': owner },
    remoteAddress: '127.0.0.1',
  });
  assert.equal(coldMembers.statusCode, 200, coldMembers.payload);
  assert.deepEqual(coldMembers.json().cats, []);
  await assert.rejects(readFile(catalogPath), { code: 'ENOENT' });
  const scan = async () => {
    const result = await app.inject({
      method: 'POST',
      url: '/api/agent-access/v1/detect',
      headers: { host: 'localhost:3004' },
      remoteAddress: '127.0.0.1',
      payload: { refresh: true },
    });
    assert.equal(result.statusCode, 200, result.payload);
    return result.json();
  };

  async function archive(version, protocolVersion = 1, operations = OFFICIAL_AGENT_ACCESS_OPERATIONS) {
    const manifest = {
      pluginId,
      version,
      contractVersion: '0.4.0-candidate.0',
      name: 'Historical Agent Access',
      features: [{ id: 'discovery', name: 'Client discovery', capabilities: [], resources: [] }],
      runtime: { transport: 'builtin', entrypoint: 'entrypoint.mjs' },
    };
    assert.deepEqual(validateManifest(manifest).errors ?? [], []);
    const output = join(projectRoot, `agent-access-${version}.tgz`);
    await writeFile(
      output,
      canonicalGzip(
        tarArchive([
          { name: 'package/manifest.json', bytes: Buffer.from(JSON.stringify(manifest)) },
          {
            name: 'package/agent-access.json',
            bytes: Buffer.from(JSON.stringify({ protocolVersion, operations, transports: ['a2a'] })),
          },
          {
            name: 'package/entrypoint.mjs',
            bytes: Buffer.from('export default { create() { throw Error("historical Worker must not execute") } };'),
          },
          {
            name: 'package/package.json',
            bytes: Buffer.from(JSON.stringify({ name: '@clowder-ai/agent-access', version, type: 'module' })),
          },
        ]),
      ),
    );
    return output;
  }
  const install = (path) => manager.install({ source: { kind: 'local-archive', path } });

  async function installAdapter(adapterId, version, label) {
    const candidate = join(projectRoot, `declared-role-adapter-${version}.tgz`);
    const fixture = {
      'manifest.json': JSON.stringify({
        pluginId: adapterId,
        version,
        contractVersion: '0.4.0-candidate.0',
        name: 'Member session fixture',
        features: [{ id: 'member', name: 'Member session', capabilities: [], resources: [] }],
        runtime: { transport: 'builtin', entrypoint: 'entrypoint.mjs' },
      }),
      'agent-adapter.json': JSON.stringify(declaration('kimi')),
      'package.json': JSON.stringify({ name: adapterId, version, type: 'module' }),
      'entrypoint.mjs': `export default { create: () => ({ start: () => ({
      actions: {
        describe() { return {}; },
        detect() { return { candidates: [] }; },
        openSession({ resume }) {
          return { ok: true, binding: { state: 'bound', nativeSessionId: resume?.nativeSessionId ?? 'fixture-new' } };
        },
        async *startTurn({ prompt }) {
          yield { type: 'output', text: ${JSON.stringify(label + ': ')} + prompt };
          yield { type: 'done', outcome: 'completed' };
        },
        cancel() { return { ok: true }; },
        release() { return { ok: true }; },
      },
      stop() {},
    }) }) };`,
    };
    await writeFile(
      candidate,
      canonicalGzip(
        tarArchive(
          Object.entries(fixture).map(([name, value]) => ({ name: `package/${name}`, bytes: Buffer.from(value) })),
        ),
      ),
    );
    return install(candidate);
  }
  return {
    pluginId,
    app,
    manager,
    runtime,
    owner,
    template,
    catalogPath,
    sessionImplementations,
    scan,
    archive,
    install,
    installAdapter,
  };
}

export async function verifyScopedAcpApproval(t) {
  const projectRoot = await mkdtemp(join(tmpdir(), 'host-acp-permission-'));
  const fixture = `
    const lines = require('node:readline').createInterface({ input: process.stdin });
    const send = (message) => console.log(JSON.stringify({ jsonrpc: '2.0', ...message }));
    let prompt;
    lines.on('line', (line) => {
      const { method, id, params, result } = JSON.parse(line);
      if (method === 'initialize') send({ id, result: { protocolVersion: 1 } });
      if (method === 'session/new') send({ id, result: { sessionId: 'fixture-native' } });
      if (method === 'session/prompt' && params.prompt[0].text === 'fixture prompt') {
        prompt = id;
        send({
          id: 0, method: 'session/request_permission',
          params: {
            sessionId: params.sessionId,
            toolCall: { toolCallId: 'fixture-tool' },
            options: [{ kind: 'allow_once', name: 'Allow once', optionId: 'fixture-approved' }],
          },
        });
      }
      if (id === 0 && prompt !== undefined) {
        if (result?.outcome?.optionId !== 'fixture-approved') process.exit(2);
        send({ method: 'session/update', params: { sessionId: 'fixture-native', update: {
          sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'approved response' },
        } } });
        send({ id: prompt, result: { stopReason: 'end_turn' } });
      }
    });
  `;
  const client = new AcpClient({ command: process.execPath, args: ['-e', fixture], cwd: projectRoot });
  t.after(async () => {
    await client.close();
    await rm(projectRoot, { recursive: true, force: true });
  });
  await client.initialize();
  const { sessionId } = await client.newSession(projectRoot, []);
  client.setSessionPermissionHandler(sessionId, (request, respond) => {
    assert.equal(request.id, 0);
    respond({ optionId: 'fixture-approved' });
  });
  const result = await client.promptCollect(sessionId, 'fixture prompt');
  assert.equal(result.stopReason, 'end_turn');
  assert.ok(result.events.some(({ update }) => update.content?.text === 'approved response'));
  assert.equal(client.hasPromptFinalResponse(sessionId), true);
}
