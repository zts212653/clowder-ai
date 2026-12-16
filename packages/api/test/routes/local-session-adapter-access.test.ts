import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { catRegistry, createCatId } from '@cat-cafe/shared';
import { type AgentAdapterSessionIdPattern, agentAdapterSessionIdPatternSchema } from '@clowder-ai/agent-contract';
import Fastify from 'fastify';
import { SessionChainStore } from '../../src/domains/cats/services/stores/ports/SessionChainStore.js';
import { ThreadStore } from '../../src/domains/cats/services/stores/ports/ThreadStore.js';
import { registerLocalSessionImportRoutes } from '../../src/routes/local-session-import-routes.js';

test('local history uses the active adapter operations and native session ID grammar', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  const headers = { 'x-cat-cafe-user': process.env.DEFAULT_OWNER_USER_ID || 'default-user' };
  let pattern: AgentAdapterSessionIdPattern | null =
    agentAdapterSessionIdPatternSchema.parse('^native_[A-Za-z0-9]{1,20}$');
  const session = {
    sessionId: 'native_receipt',
    clientId: 'openai' as const,
    projectPath: process.cwd(),
    firstPrompt: 'First message',
    lastActivityAt: 1,
    turnCount: 1,
  };
  let enabled = true;
  let nativeReads = 0;
  registerLocalSessionImportRoutes(app, {
    threadStore: new ThreadStore(),
    sessionChainStore: new SessionChainStore(),
    supportsLocalSessionRead: (catId) => enabled && catId === 'codex',
    localSessionIdPattern: async () => pattern,
    listLocalSessions: async () => ({
      limited: false,
      sessions: [session, { ...session, sessionId: '019aaaaa-1111-7111-8111-111111111111' }],
    }),
    inspectLocalSession: async () => {
      nativeReads++;
      return session;
    },
  });

  const eligible = () => app.inject({ url: '/api/local-sessions', headers });
  const listing = () => app.inject({ url: '/api/local-sessions/codex', headers });
  const inspect = (id: string) => app.inject({ url: `/api/local-sessions/codex/${id}`, headers });
  assert.deepEqual((await eligible()).json(), { catIds: ['codex'] });
  assert.deepEqual(
    (await listing()).json().sessions.map(({ sessionId }: { sessionId: string }) => sessionId),
    [session.sessionId],
  );
  assert.equal((await inspect('019aaaaa-1111-7111-8111-111111111111')).statusCode, 400);
  assert.equal((await inspect(session.sessionId)).statusCode, 200);
  pattern = null;
  assert.equal((await listing()).statusCode, 400);
  assert.equal((await inspect(session.sessionId)).statusCode, 400);
  enabled = false;
  assert.deepEqual((await eligible()).json(), { catIds: [] });
  assert.equal((await listing()).statusCode, 400);
  assert.equal((await inspect(session.sessionId)).statusCode, 400);
  assert.equal(nativeReads, 1);
});

test('native session lookup reports an unauthorized project before selecting it for import', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  const original = process.env;
  process.env = {
    ...original,
    PROJECT_ALLOWED_ROOTS: join(process.cwd(), 'test'),
    PROJECT_ALLOWED_ROOTS_APPEND: 'false',
  };
  t.after(() => {
    process.env = original;
  });
  const headers = { 'x-cat-cafe-user': process.env.DEFAULT_OWNER_USER_ID || 'default-user' };
  registerLocalSessionImportRoutes(app, {
    threadStore: new ThreadStore(),
    sessionChainStore: new SessionChainStore(),
    supportsLocalSessionRead: () => true,
    inspectLocalSession: async (_catId, sessionId) => ({
      sessionId,
      clientId: 'openai',
      projectPath: process.cwd(),
      firstPrompt: 'Private history',
      lastActivityAt: 1,
      turnCount: 1,
    }),
  });
  const inspect = () => app.inject({ url: '/api/local-sessions/codex/native_receipt', headers });
  const rejected = await inspect();
  assert.equal(rejected.statusCode, 403);
  assert.equal(rejected.json().code, 'SESSION_PROJECT_DENIED');
  assert.equal(rejected.json().session, undefined);
  process.env.PROJECT_ALLOWED_ROOTS = process.cwd();
  assert.equal((await inspect()).statusCode, 200);
});

test('an active ACP adapter without a grammar keeps bounded opaque IDs', async (t) => {
  const original = catRegistry.getAllConfigs();
  const catId = createCatId('opaque-history-fixture');
  const base = catRegistry.tryGet('codex')!.config;
  catRegistry.register(catId, { ...base, id: catId, clientId: 'acp', cli: undefined });
  const app = Fastify();
  t.after(async () => {
    await app.close();
    catRegistry.reset();
    for (const [id, config] of Object.entries(original)) catRegistry.register(id, config);
  });
  const headers = { 'x-cat-cafe-user': process.env.DEFAULT_OWNER_USER_ID || 'default-user' };
  const validId = 'A' + '_x'.repeat(49) + 'Z';
  const longestId = 'A' + '_x'.repeat(99) + 'Z';
  const tooLongId = 'a'.repeat(201);
  const invalidIds = ['_leading', 'ends\n', 'bad/slash', 'bad\\slash', 'x.y', 'a☃'];
  const session = {
    sessionId: validId,
    clientId: 'acp' as const,
    projectPath: process.cwd(),
    firstPrompt: 'Opaque history',
    lastActivityAt: 1,
    turnCount: 1,
  };
  let nativeReads = 0;
  registerLocalSessionImportRoutes(app, {
    threadStore: new ThreadStore(),
    sessionChainStore: new SessionChainStore(),
    supportsLocalSessionRead: (id) => id === catId,
    localSessionIdPattern: async () => undefined,
    listLocalSessions: async () => ({
      limited: false,
      sessions: [session, ...[longestId, tooLongId, ...invalidIds].map((sessionId) => ({ ...session, sessionId }))],
    }),
    inspectLocalSession: async () => {
      nativeReads++;
      return session;
    },
  });

  const list = await app.inject({ url: `/api/local-sessions/${catId}`, headers });
  assert.equal(list.statusCode, 200);
  assert.deepEqual(
    list.json().sessions.map(({ sessionId }: { sessionId: string }) => sessionId),
    [validId, longestId],
  );
  const inspect = (id: string) =>
    app.inject({ url: `/api/local-sessions/${catId}/${encodeURIComponent(id)}`, headers });
  assert.equal((await inspect(validId)).statusCode, 200);
  assert.equal((await inspect(tooLongId)).statusCode, 404);
  for (const id of invalidIds) {
    assert.equal((await inspect(id)).statusCode, 400);
  }
  assert.equal(nativeReads, 1);
});
