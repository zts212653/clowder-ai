import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import cookie from '@fastify/cookie';
import Fastify from 'fastify';
import { AchievementStore } from '../../dist/domains/leaderboard/achievement-store.js';
import { GameStore } from '../../dist/domains/leaderboard/game-store.js';
import { sessionAuthPlugin, sessionRoute } from '../../dist/infrastructure/session-auth.js';
import { leaderboardRoutes } from '../../dist/routes/leaderboard.js';

const URL = '/api/leaderboard/stats';

async function buildApp(t) {
  const app = Fastify();
  t.after(() => app.close());
  const calls = [];
  const now = Date.now();
  const messages = [
    { id: '1', userId: 'owner', mentions: ['opus'], timestamp: now, catId: null, content: '@opus' },
    { id: '2', userId: 'peer', mentions: ['codex'], timestamp: now, catId: null, content: '@codex' },
    {
      id: '3',
      userId: 'owner',
      mentions: ['gemini'],
      timestamp: now - 8 * 86_400_000,
      catId: null,
      content: '@gemini',
    },
  ];
  const achievementStore = new AchievementStore();
  achievementStore.unlock('owner', 'cvo-first-review');
  achievementStore.unlock('peer', 'daily-night-owl');
  const gameStore = new GameStore();
  await app.register(cookie);
  await app.register(sessionAuthPlugin);
  await app.register(sessionRoute, { ownerUserId: 'owner' });
  await app.register(leaderboardRoutes, {
    messageStore: {
      getRecent: (limit, userId) => {
        calls.push({ limit, userId });
        return messages.filter((message) => !userId || message.userId === userId);
      },
    },
    gameStore,
    achievementStore,
  });
  return { app, calls };
}

describe('leaderboard read projection', () => {
  it('requires an authorized identity before reading any messages', async (t) => {
    const { app, calls } = await buildApp(t);
    const response = await app.inject({ url: URL });
    assert.equal(response.statusCode, 401);
    assert.deepEqual(calls, []);
  });

  it('keeps remote bootstrap sessions outside the local leaderboard scope', async (t) => {
    const { app, calls } = await buildApp(t);
    const remoteAddress = '192.0.2.12';
    const session = await app.inject({ url: '/api/session', remoteAddress });
    assert.equal(session.statusCode, 200);
    const response = await app.inject({
      url: URL,
      remoteAddress,
      headers: { cookie: session.headers['set-cookie'].split(';')[0] },
    });
    assert.equal(response.statusCode, 401);
    assert.deepEqual(calls, []);
  });

  it('preserves the private projection for an existing owner session through a reverse proxy', async (t) => {
    const { app, calls } = await buildApp(t);
    const local = await app.inject({ url: '/api/session' });
    const ownerCookie = local.headers['set-cookie'].split(';')[0];
    const proxyHeaders = { 'x-forwarded-proto': 'https' };
    const unpaired = await app.inject({ url: '/api/session', headers: proxyHeaders });
    const unpairedCookie = unpaired.headers['set-cookie'].split(';')[0];

    const denied = await app.inject({ url: URL, headers: { ...proxyHeaders, cookie: unpairedCookie } });
    assert.equal(denied.statusCode, 401);
    assert.deepEqual(calls, []);

    const response = await app.inject({ url: URL, headers: { ...proxyHeaders, cookie: ownerCookie } });
    assert.equal(response.statusCode, 200);
    assert.equal(response.headers['cache-control'], 'private, no-store');
    assert.deepEqual(
      response.json().achievements.map(({ id }) => id),
      ['cvo-first-review'],
    );
    assert.deepEqual(calls, [{ limit: 10000, userId: 'owner' }]);
  });

  it('checks caller identity before range validation', async (t) => {
    const { app, calls } = await buildApp(t);
    const url = `${URL}?range=invalid`;
    assert.equal((await app.inject({ url })).statusCode, 401);
    assert.equal((await app.inject({ url, headers: { 'x-cat-cafe-user': 'peer' } })).statusCode, 400);
    assert.deepEqual(calls, []);
  });

  it('filters by the browser session and date range, and keeps the result private', async (t) => {
    const { app, calls } = await buildApp(t);
    const session = await app.inject({ url: '/api/session' });
    assert.equal(session.statusCode, 200);
    const response = await app.inject({
      url: `${URL}?range=7d`,
      headers: { cookie: session.headers['set-cookie'].split(';')[0], origin: 'http://localhost:3003' },
    });
    assert.equal(response.statusCode, 200);
    assert.equal(response.headers['cache-control'], 'private, no-store');
    const body = response.json();
    assert.equal(body.range, '7d');
    assert.deepEqual(
      body.mentions.favoriteCat.map(({ catId }) => catId),
      ['opus'],
    );
    assert.deepEqual(
      body.achievements.map(({ id }) => id),
      ['cvo-first-review'],
    );
    assert.equal(body.cvoLevel.progress, 0.5);
    assert.ok(body.work);
    assert.ok(body.games);
    assert.deepEqual(calls, [{ limit: 10000, userId: 'owner' }]);
  });

  it('keeps the explicit local CLI identity scoped to its own messages and achievements', async (t) => {
    const { app, calls } = await buildApp(t);
    const response = await app.inject({ url: URL, headers: { 'x-cat-cafe-user': 'peer' } });
    assert.equal(response.statusCode, 200);
    const body = response.json();
    assert.equal(body.range, 'all');
    assert.deepEqual(
      body.mentions.favoriteCat.map(({ catId }) => catId),
      ['codex'],
    );
    assert.deepEqual(
      body.achievements.map(({ id }) => id),
      ['daily-night-owl'],
    );
    assert.equal(body.cvoLevel.progress, 0);
    assert.deepEqual(calls, [{ limit: 10000, userId: 'peer' }]);
  });
});
