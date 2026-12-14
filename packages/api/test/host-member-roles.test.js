import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import Fastify from 'fastify';
import './helpers/setup-cat-registry.js';
import { bootstrapCatCatalog } from '../dist/config/cat-catalog-store.js';
import { createAgentRoleRead, createAgentRoleWrite } from '../dist/routes/agent-adapters/member-role-routes.js';
import { catsRoutes } from '../dist/routes/cats.js';

test('Host member operations use the project catalog without an Agent Access installation', async (t) => {
  const projectRoot = mkdtempSync(join(tmpdir(), 'host-member-roles-'));
  const template = join(projectRoot, 'cat-template.json');
  copyFileSync(process.env.CAT_TEMPLATE_PATH, template);
  const catalog = bootstrapCatCatalog(projectRoot, template);
  const originalOwner = process.env.DEFAULT_OWNER_USER_ID;
  process.env.DEFAULT_OWNER_USER_ID = 'owner';

  const app = Fastify();
  t.after(async () => {
    await app.close();
    if (originalOwner === undefined) delete process.env.DEFAULT_OWNER_USER_ID;
    else process.env.DEFAULT_OWNER_USER_ID = originalOwner;
    rmSync(projectRoot, { recursive: true, force: true });
  });
  const inventory = {
    readCurrentAuthority: async (id) =>
      ['official.agent-kimi', 'official.agent-a2a'].includes(id)
        ? { instance: { lifecycleState: 'installed', activationState: 'enabled', runtimeState: 'healthy' } }
        : undefined,
  };
  const options = { projectRoot: () => projectRoot };
  const readRole = createAgentRoleRead(options);
  const writeRole = createAgentRoleWrite(inventory, options);
  app.post('/member', (request, reply) => writeRole(request, reply, request.headers['x-cat-cafe-user'], request.body));
  app.get('/member', async (request, reply) => {
    const roles = await readRole(request, reply, request.headers['x-cat-cafe-user']);
    return { role: roles?.get(request.query.catId ?? 'host-role-test') ?? null };
  });
  const apply = (payload, user = 'owner') =>
    app.inject({ method: 'POST', url: '/member', headers: { 'x-cat-cafe-user': user }, payload });
  const read = (user = 'owner', catId) =>
    app.inject({ url: '/member', query: catId ? { catId } : {}, headers: { 'x-cat-cafe-user': user } });
  const create = {
    kind: 'create',
    input: {
      catId: 'host-role-test',
      name: 'Host Role Test',
      displayName: 'Host Role Test',
      avatar: '/avatars/default.png',
      color: { primary: '#101010', secondary: '#eeeeee' },
      mentionPatterns: ['@host-role-test'],
      roleDescription: 'Host role fixture',
      configurationSource: 'native_tool',
      mcpSupport: false,
      cli: { command: 'kimi', outputFormat: 'json' },
      clientId: 'kimi',
      carrier: 'cli',
      defaultModel: 'kimi-k2',
    },
  };
  await app.register(catsRoutes, { agentRoleRead: readRole, agentRoleWrite: writeRole });
  for (const [method, url] of [
    ['POST', '/api/cats'],
    ['PATCH', '/api/cats/host-role-test'],
    ['DELETE', '/api/cats/host-role-test'],
  ]) {
    const denied = await app.inject({ method, url, headers: { 'x-cat-cafe-user': 'other-user' }, payload: {} });
    assert.equal(denied.statusCode, 403, denied.body);
  }
  assert.equal((await apply(create, 'other-user')).statusCode, 403);
  assert.equal(JSON.parse(readFileSync(catalog, 'utf8')).breeds.length, 0);
  const wrongProvider = await apply({
    ...create,
    input: { ...create.input, agentProvider: 'plugin:official.agent-codex/codex' },
  });
  assert.match(wrongProvider.json().message, /选择的插件客户端已不可用/);
  if (process.platform === 'win32') {
    const missing = await apply({
      ...create,
      input: { ...create.input, clientId: 'anthropic', defaultModel: 'sonnet' },
    });
    assert.match(missing.json().message, /选择的插件客户端已不可用/);
  }
  const created = await apply(create);
  assert.equal(created.statusCode, 200, created.body);
  assert.equal(created.json().catId, 'host-role-test');
  assert.equal((await read('other-user')).json().role, null);

  const role = (await read()).json().role;
  const stored = JSON.parse(readFileSync(catalog, 'utf8')).breeds[0].variants[0];
  assert.equal(stored.agentProvider, 'plugin:official.agent-kimi/kimi');
  assert.equal(stored.defaultModel, 'kimi-k2');
  assert.equal(role.client.type, 'plugin');
  assert.equal(role.effectiveProfile, true);

  const update = {
    kind: 'update',
    catId: role.id,
    expectedRevision: role.configurationRevision,
    patch: { displayName: 'Renamed' },
  };
  const updated = await apply(update);
  assert.equal(updated.statusCode, 200, updated.body);
  assert.equal((await apply(update)).statusCode, 409);
  const changed = (await read()).json().role;
  assert.equal(changed.displayName, 'Renamed');

  const deleted = await apply({ kind: 'delete', catId: changed.id, expectedRevision: changed.configurationRevision });
  assert.equal(deleted.statusCode, 200, deleted.body);
  assert.equal((await read()).json().role, null);
  assert.equal(JSON.parse(readFileSync(catalog, 'utf8')).breeds.length, 0);

  const acpInput = {
    ...create.input,
    catId: 'generic-acp-test',
    clientId: 'acp',
    carrier: 'acp',
    mentionPatterns: ['@generic-acp-test'],
    cli: undefined,
    acp: { command: 'fixture-acp', startupArgs: [] },
  };
  const generic = await apply({ kind: 'create', input: acpInput });
  assert.equal(generic.statusCode, 200, generic.body);
  assert.deepEqual((await read('owner', acpInput.catId)).json().role.client, {
    id: 'acp',
    label: 'ACP Client',
    type: 'legacy',
  });
  const dshId = 'explicit-dsh-test';
  const dsh = await apply({
    kind: 'create',
    input: {
      ...acpInput,
      catId: dshId,
      mentionPatterns: ['@explicit-dsh-test'],
      acp: { ...acpInput.acp, agentProvider: 'plugin:official.agent-dsh/dsh' },
    },
  });
  assert.equal(dsh.statusCode, 200, dsh.body);
  assert.deepEqual((await read('owner', dshId)).json().role.client, {
    id: 'acp',
    label: 'DeepSeek Harness',
    type: 'plugin',
  });

  const oldCatalog = JSON.parse(readFileSync(catalog, 'utf8'));
  const genericVariant = oldCatalog.breeds.find(({ catId }) => catId === acpInput.catId).variants[0];
  genericVariant.acp.agentProvider = 'plugin:local.agent-codex-app-server-candidate/codex-app-server';
  writeFileSync(catalog, JSON.stringify(oldCatalog), 'utf8');
  assert.equal((await read('owner', acpInput.catId)).json().role.client.label, 'ACP Client');
  const previousConfigRoot = process.env.CAT_CAFE_CONFIG_ROOT;
  process.env.CAT_CAFE_CONFIG_ROOT = projectRoot;
  t.after(() => {
    if (previousConfigRoot === undefined) delete process.env.CAT_CAFE_CONFIG_ROOT;
    else process.env.CAT_CAFE_CONFIG_ROOT = previousConfigRoot;
  });
  const a2aId = 'official-a2a-role-fixture';
  const headers = { 'x-cat-cafe-user': 'owner' };
  const a2aInput = {
    ...create.input,
    catId: a2aId,
    name: 'Remote agent',
    displayName: 'Remote agent',
    clientId: 'a2a',
    defaultModel: '',
    mentionPatterns: ['@official-a2a-role-fixture'],
    configurationSource: undefined,
    cli: undefined,
  };
  const remote = await app.inject({ method: 'POST', url: '/api/cats', headers, payload: a2aInput });
  assert.equal(remote.statusCode, 201, remote.body);
  const createdRemote = (await read('owner', a2aId)).json().role;
  assert.equal(createdRemote.client.type, 'plugin');
  assert.equal(createdRemote.client.id, 'a2a');
  const updatedRemote = await app.inject({
    method: 'PATCH',
    url: '/api/cats/' + a2aId,
    headers,
    payload: {
      clientId: 'a2a',
      carrier: 'cli',
      displayName: 'Remote agent updated',
      expectedRevision: createdRemote.configurationRevision,
    },
  });
  assert.equal(updatedRemote.statusCode, 200, updatedRemote.body);
  assert.equal((await read('owner', a2aId)).json().role.displayName, 'Remote agent updated');
  const savedRemote = JSON.parse(readFileSync(catalog, 'utf8')).breeds.find(({ catId }) => catId === a2aId).variants[0];
  assert.equal(savedRemote.agentProvider, 'plugin:official.agent-a2a/a2a');
  assert.equal(savedRemote.accountRef, undefined);
});
