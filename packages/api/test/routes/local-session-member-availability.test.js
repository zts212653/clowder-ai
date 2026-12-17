import assert from 'node:assert/strict';
import { test } from 'node:test';
import { catRegistry } from '@cat-cafe/shared';
import Fastify from 'fastify';
import { registerLocalSessionImportRoutes } from '../../dist/routes/local-session-import-routes.js';

test('local session picker reflects enabled readers, without reading a member profile', async (t) => {
  const previousOwner = process.env.DEFAULT_OWNER_USER_ID;
  const previousMembers = catRegistry.getAllConfigs();
  process.env.DEFAULT_OWNER_USER_ID = 'catalog-owner';
  const roles = [
    { id: 'saved-agy', clientId: 'google' },
    { id: 'saved-dsh', clientId: 'acp' },
    { id: 'saved-kimi', clientId: 'kimi' },
    { id: 'gpt-pro', clientId: 'openai', cli: { command: 'codex' } },
    { id: 'legacy-claude', clientId: 'anthropic', cli: { command: 'claude' } },
  ];
  const app = Fastify();
  t.after(async () => {
    catRegistry.reset();
    for (const [id, config] of Object.entries(previousMembers)) catRegistry.register(id, config);
    if (previousOwner === undefined) delete process.env.DEFAULT_OWNER_USER_ID;
    else process.env.DEFAULT_OWNER_USER_ID = previousOwner;
    await app.close();
  });
  catRegistry.reset();
  for (const role of roles) catRegistry.register(role.id, role);
  const readers = new Set(['saved-agy', 'saved-dsh', 'saved-kimi']);
  registerLocalSessionImportRoutes(app, {
    supportsLocalSessionRead: (id, operation) =>
      readers.has(id) && !(operation === 'inspectLocalSession' && id === 'saved-kimi'),
  });
  const read = (user) =>
    app.inject({ method: 'GET', url: '/api/local-sessions', headers: { 'x-cat-cafe-user': user } });
  assert.equal((await read('another-user')).statusCode, 403);
  const available = await read('catalog-owner');
  assert.equal(available.statusCode, 200);
  assert.deepEqual(available.json(), { catIds: ['saved-agy', 'saved-dsh'] });
  readers.delete('saved-dsh');
  assert.deepEqual((await read('catalog-owner')).json(), { catIds: ['saved-agy'] });
});

test('native CLI configuration alone does not grant local history access', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  registerLocalSessionImportRoutes(app, {});
  const response = await app.inject({
    url: '/api/local-sessions',
    headers: { 'x-cat-cafe-user': process.env.DEFAULT_OWNER_USER_ID || 'default-user' },
  });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), { catIds: [] });
});
