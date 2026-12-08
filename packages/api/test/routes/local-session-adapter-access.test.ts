import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agentAdapterSessionIdPatternSchema } from '@clowder-ai/agent-contract';
import Fastify from 'fastify';
import { SessionChainStore } from '../../src/domains/cats/services/stores/ports/SessionChainStore.js';
import { ThreadStore } from '../../src/domains/cats/services/stores/ports/ThreadStore.js';
import { registerLocalSessionImportRoutes } from '../../src/routes/local-session-import-routes.js';

test('local history uses the active adapter operations and native session ID grammar', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  const headers = { 'x-cat-cafe-user': process.env.DEFAULT_OWNER_USER_ID || 'default-user' };
  const pattern = agentAdapterSessionIdPatternSchema.parse('^native_[A-Za-z0-9]{1,20}$');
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
  enabled = false;
  assert.deepEqual((await eligible()).json(), { catIds: [] });
  assert.equal((await listing()).statusCode, 400);
  assert.equal((await inspect(session.sessionId)).statusCode, 400);
  assert.equal(nativeReads, 1);
});
