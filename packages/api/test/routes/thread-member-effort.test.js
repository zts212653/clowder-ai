import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { catRegistry, createCatId } from '@cat-cafe/shared';
import Fastify from 'fastify';
import { threadMemberEffortRoutes } from '../../dist/routes/thread-member-effort.js';

const HEADERS = { 'x-cat-cafe-user': 'test-user', 'content-type': 'application/json' };
const THREAD_ID = 'thread-effort-001';
const GOOGLE_EFFORT_SUPPORTED = 'test-google-effort-supported';
const GOOGLE_EFFORT_UNSUPPORTED = 'test-google-effort-unsupported';
const GOOGLE_NEON_XHIGH = 'test-google-neon-xhigh';
const CLAUDE_WITH_XHIGH = 'test-claude-with-xhigh';
const CLAUDE_PRE_XHIGH = 'test-claude-pre-xhigh';

if (!catRegistry.has('codex-sol')) {
  const base = catRegistry.getOrThrow('codex').config;
  catRegistry.register('codex-sol', {
    ...base,
    id: createCatId('codex-sol'),
    displayName: 'Sol',
    defaultModel: 'gpt-5.6-sol',
  });
}

// Capability assertions use explicit models, not the catalog's changing Gemini default.
for (const [catId, model] of [
  [GOOGLE_EFFORT_SUPPORTED, 'gemini-4-carbon-high'],
  [GOOGLE_EFFORT_UNSUPPORTED, 'gemini-2.5-pro'],
  [GOOGLE_NEON_XHIGH, 'gemini-4-neon-xhigh'],
]) {
  catRegistry.register(catId, {
    ...catRegistry.getOrThrow('gemini').config,
    id: createCatId(catId),
    clientId: 'google',
    displayName: catId,
    defaultModel: model,
    ...(catId === GOOGLE_NEON_XHIGH
      ? { agyProfile: { enabled: true, carrier: 'native', profileId: catId, model, autoApprove: true } }
      : {}),
  });
}

// xhigh exists from Opus 4.7 / Sonnet 5 on; Opus 4.6 stops at max.
for (const [catId, model] of [
  [CLAUDE_WITH_XHIGH, 'claude-sonnet-5-5'],
  [CLAUDE_PRE_XHIGH, 'claude-opus-4-6'],
]) {
  catRegistry.register(catId, {
    ...catRegistry.getOrThrow('opus').config,
    id: createCatId(catId),
    clientId: 'anthropic',
    displayName: catId,
    defaultModel: model,
  });
}

function createMockThreadStore() {
  const threads = new Map();
  const efforts = new Map();
  const nexts = new Map();
  let bulkReads = 0;

  return {
    get(id) {
      return threads.get(id) ?? null;
    },
    updateMemberEffort(threadId, catId, effort) {
      const key = `${threadId}:${catId}`;
      if (effort === null) efforts.delete(key);
      else efforts.set(key, effort);
    },
    getMemberEffort(threadId, catId, _userId) {
      return efforts.get(`${threadId}:${catId}`);
    },
    getMemberEfforts(threadId, _userId) {
      bulkReads += 1;
      return Object.fromEntries(
        [...efforts.entries()]
          .filter(([key]) => key.startsWith(`${threadId}:`))
          .map(([key, value]) => [key.slice(threadId.length + 1), value]),
      );
    },
    setMemberNextEffort(threadId, catId, next) {
      const key = `${threadId}:${catId}`;
      if (next === null) nexts.delete(key);
      else nexts.set(key, next);
    },
    getMemberNextEfforts(threadId) {
      return Object.fromEntries(
        [...nexts.entries()]
          .filter(([key]) => key.startsWith(`${threadId}:`))
          .map(([key, value]) => [key.slice(threadId.length + 1), value]),
      );
    },
    takeMemberNextEffort(threadId, catId) {
      const key = `${threadId}:${catId}`;
      const next = nexts.get(key);
      nexts.delete(key);
      return next;
    },
    _setNext(threadId, catId, next) {
      nexts.set(`${threadId}:${catId}`, next);
    },
    _next(threadId, catId) {
      return nexts.get(`${threadId}:${catId}`);
    },
    _addThread(id, createdBy = 'test-user', participants = []) {
      threads.set(id, { id, createdBy, participants });
    },
    _setEffort(threadId, catId, effort) {
      efforts.set(`${threadId}:${catId}`, effort);
    },
    _bulkReads() {
      return bulkReads;
    },
  };
}

function buildApp(threadStore, log) {
  const app = Fastify();
  app.register(threadMemberEffortRoutes, { threadStore, ...(log ? { log } : {}) });
  return app;
}

describe('F262 thread member effort routes', () => {
  let app;
  let threadStore;

  beforeEach(() => {
    threadStore = createMockThreadStore();
    threadStore._addThread(THREAD_ID, 'test-user', ['codex-sol', 'opus']);
    app = buildApp(threadStore);
  });

  afterEach(async () => {
    await app.close();
  });

  it('GET returns participant-first effort-capable rows from one bulk read', async () => {
    threadStore._setEffort(THREAD_ID, 'codex-sol', 'max');
    threadStore._setEffort(THREAD_ID, 'codex', 'ultra');

    const res = await app.inject({ method: 'GET', url: `/api/threads/${THREAD_ID}/members/effort`, headers: HEADERS });
    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.payload);
    assert.equal(body.threadId, THREAD_ID);
    assert.equal(threadStore._bulkReads(), 1);

    const sol = body.members.find((row) => row.catId === 'codex-sol');
    assert.ok(sol);
    assert.equal(sol.isParticipant, true);
    assert.equal(sol.override, 'max');
    assert.equal(sol.effective, 'max');
    assert.equal(sol.source, 'thread_override');
    assert.ok(sol.options.includes('ultra'));

    const stale = body.members.find((row) => row.catId === 'codex');
    assert.ok(stale);
    assert.equal(stale.override, 'ultra');
    assert.equal(stale.compatibility, 'incompatible');
    assert.equal(stale.source, 'inherited');
    assert.notEqual(stale.effective, 'ultra');

    assert.equal(
      body.members.some((row) => row.catId === GOOGLE_EFFORT_UNSUPPORTED),
      false,
    );
    const google = body.members.find((row) => row.catId === GOOGLE_EFFORT_SUPPORTED);
    assert.ok(google);
    assert.deepEqual(google.options, ['low', 'medium', 'high']);
    const neon = body.members.find((row) => row.catId === GOOGLE_NEON_XHIGH);
    assert.ok(neon);
    assert.deepEqual(neon.options, ['low', 'medium', 'high', 'xhigh']);
    assert.equal(neon.inherited, 'xhigh');
    assert.equal(neon.effective, 'xhigh');
    const firstNonParticipant = body.members.findIndex((row) => !row.isParticipant);
    assert.ok(firstNonParticipant >= 0);
    assert.ok(body.members.slice(0, firstNonParticipant).every((row) => row.isParticipant));
  });

  for (const [catId, effort] of [
    ['codex-sol', 'ultra'],
    [GOOGLE_EFFORT_SUPPORTED, 'high'],
    [GOOGLE_NEON_XHIGH, 'xhigh'],
    [GOOGLE_NEON_XHIGH, 'low'],
  ]) {
    it(`PATCH ${catId} writes a valid override and null clears back to inheritance`, async () => {
      const setRes = await app.inject({
        method: 'PATCH',
        url: `/api/threads/${THREAD_ID}/members/${catId}/effort`,
        headers: HEADERS,
        payload: { effort },
      });
      assert.equal(setRes.statusCode, 200);
      assert.equal(JSON.parse(setRes.payload).effective, effort);

      const clearRes = await app.inject({
        method: 'PATCH',
        url: `/api/threads/${THREAD_ID}/members/${catId}/effort`,
        headers: HEADERS,
        payload: { effort: null },
      });
      assert.equal(clearRes.statusCode, 200);
      const cleared = JSON.parse(clearRes.payload);
      assert.equal(cleared.override, null);
      assert.equal(cleared.source, 'inherited');
      assert.equal(cleared.effective, cleared.inherited);
      assert.equal(cleared.compatibility, 'compatible');
    });
  }

  it('offers xhigh to Claude models that have it and keeps it away from Opus 4.6', async () => {
    const listRes = await app.inject({
      method: 'GET',
      url: `/api/threads/${THREAD_ID}/members/effort`,
      headers: HEADERS,
    });
    const members = JSON.parse(listRes.payload).members;
    assert.deepEqual(members.find((row) => row.catId === CLAUDE_WITH_XHIGH).options, [
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ]);
    assert.deepEqual(members.find((row) => row.catId === CLAUDE_PRE_XHIGH).options, ['low', 'medium', 'high', 'max']);

    const accepted = await app.inject({
      method: 'PATCH',
      url: `/api/threads/${THREAD_ID}/members/${CLAUDE_WITH_XHIGH}/effort`,
      headers: HEADERS,
      payload: { effort: 'xhigh' },
    });
    assert.equal(accepted.statusCode, 200);
    const row = JSON.parse(accepted.payload);
    assert.equal(row.effective, 'xhigh');
    assert.equal(row.source, 'thread_override');

    const rejected = await app.inject({
      method: 'PATCH',
      url: `/api/threads/${THREAD_ID}/members/${CLAUDE_PRE_XHIGH}/effort`,
      headers: HEADERS,
      payload: { effort: 'xhigh' },
    });
    assert.equal(rejected.statusCode, 400);
  });

  it('offers and accepts GPT-6 model effort tiers through the thread API', async () => {
    const previousSolModel = process.env.CAT_CODEX_SOL_MODEL;
    try {
      process.env.CAT_CODEX_SOL_MODEL = 'gpt-6-sol';
      const solList = await app.inject({
        method: 'GET',
        url: `/api/threads/${THREAD_ID}/members/effort`,
        headers: HEADERS,
      });
      const sol = JSON.parse(solList.payload).members.find((row) => row.catId === 'codex-sol');
      assert.deepEqual(sol.options, ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);

      const solMax = await app.inject({
        method: 'PATCH',
        url: `/api/threads/${THREAD_ID}/members/codex-sol/effort`,
        headers: HEADERS,
        payload: { effort: 'max' },
      });
      assert.equal(solMax.statusCode, 200);
      assert.equal(JSON.parse(solMax.payload).effective, 'max');

      process.env.CAT_CODEX_SOL_MODEL = 'gpt-6-luna';
      const lunaList = await app.inject({
        method: 'GET',
        url: `/api/threads/${THREAD_ID}/members/effort`,
        headers: HEADERS,
      });
      const luna = JSON.parse(lunaList.payload).members.find((row) => row.catId === 'codex-sol');
      assert.deepEqual(luna.options, ['low', 'medium', 'high', 'xhigh', 'max']);

      const lunaUltra = await app.inject({
        method: 'PATCH',
        url: `/api/threads/${THREAD_ID}/members/codex-sol/effort`,
        headers: HEADERS,
        payload: { effort: 'ultra' },
      });
      assert.equal(lunaUltra.statusCode, 400);
    } finally {
      if (previousSolModel === undefined) delete process.env.CAT_CODEX_SOL_MODEL;
      else process.env.CAT_CODEX_SOL_MODEL = previousSolModel;
    }
  });

  it('projects options and validates overrides against the runtime-effective model', async () => {
    const previousCodexModel = process.env.CAT_CODEX_MODEL;
    const previousSolModel = process.env.CAT_CODEX_SOL_MODEL;
    try {
      process.env.CAT_CODEX_MODEL = 'gpt-5.6-sol';
      const upgraded = await app.inject({
        method: 'PATCH',
        url: `/api/threads/${THREAD_ID}/members/codex/effort`,
        headers: HEADERS,
        payload: { effort: 'ultra' },
      });
      assert.equal(upgraded.statusCode, 200);
      assert.ok(JSON.parse(upgraded.payload).options.includes('ultra'));

      process.env.CAT_CODEX_SOL_MODEL = 'gpt-5.4';
      threadStore._setEffort(THREAD_ID, 'codex-sol', 'ultra');
      const downgraded = await app.inject({
        method: 'GET',
        url: `/api/threads/${THREAD_ID}/members/effort`,
        headers: HEADERS,
      });
      assert.equal(downgraded.statusCode, 200);
      const sol = JSON.parse(downgraded.payload).members.find((row) => row.catId === 'codex-sol');
      assert.ok(sol);
      assert.equal(sol.compatibility, 'incompatible');
      assert.equal(sol.options.includes('ultra'), false);

      const rejected = await app.inject({
        method: 'PATCH',
        url: `/api/threads/${THREAD_ID}/members/codex-sol/effort`,
        headers: HEADERS,
        payload: { effort: 'ultra' },
      });
      assert.equal(rejected.statusCode, 400);
    } finally {
      if (previousCodexModel === undefined) delete process.env.CAT_CODEX_MODEL;
      else process.env.CAT_CODEX_MODEL = previousCodexModel;
      if (previousSolModel === undefined) delete process.env.CAT_CODEX_SOL_MODEL;
      else process.env.CAT_CODEX_SOL_MODEL = previousSolModel;
    }
  });

  it('rejects invalid, unsupported, shared-default, missing, and foreign requests', async () => {
    const invalid = await app.inject({
      method: 'PATCH',
      url: `/api/threads/${THREAD_ID}/members/codex/effort`,
      headers: HEADERS,
      payload: { effort: 'ultra' },
    });
    assert.equal(invalid.statusCode, 400);

    const unsupported = await app.inject({
      method: 'PATCH',
      url: `/api/threads/${THREAD_ID}/members/${GOOGLE_EFFORT_UNSUPPORTED}/effort`,
      headers: HEADERS,
      payload: { effort: 'high' },
    });
    assert.equal(unsupported.statusCode, 400);
    assert.equal(JSON.parse(unsupported.payload).error, 'Cat does not support effort overrides');

    threadStore._addThread('default', 'system');
    const shared = await app.inject({ method: 'GET', url: '/api/threads/default/members/effort', headers: HEADERS });
    assert.equal(shared.statusCode, 400);

    const missing = await app.inject({ method: 'GET', url: '/api/threads/missing/members/effort', headers: HEADERS });
    assert.equal(missing.statusCode, 404);

    threadStore._addThread('foreign', 'other-user');
    const foreign = await app.inject({ method: 'GET', url: '/api/threads/foreign/members/effort', headers: HEADERS });
    assert.equal(foreign.statusCode, 403);

    const unauth = await app.inject({ method: 'GET', url: `/api/threads/${THREAD_ID}/members/effort` });
    assert.equal(unauth.statusCode, 401);
  });
  it('F262 Phase C: GET shows a cat-set one-shot on that cat only, and omits the field elsewhere', async () => {
    threadStore._setNext(THREAD_ID, CLAUDE_WITH_XHIGH, { effort: 'xhigh', setAt: 99, why: 'hard bug' });

    const res = await app.inject({ method: 'GET', url: `/api/threads/${THREAD_ID}/members/effort`, headers: HEADERS });
    const body = JSON.parse(res.payload);
    const claude = body.members.find((row) => row.catId === CLAUDE_WITH_XHIGH);
    assert.deepEqual(claude.nextEffort, { effort: 'xhigh', setAt: 99, why: 'hard bug' });
    assert.equal(claude.override, null, 'the one-shot is not a human override');
    const sol = body.members.find((row) => row.catId === 'codex-sol');
    assert.equal('nextEffort' in sol, false);
  });

  it('F262 Phase C: a human PATCH on that cat clears its pending one-shot, for a value and for inherit', async () => {
    for (const effort of ['low', null]) {
      threadStore._setNext(THREAD_ID, CLAUDE_WITH_XHIGH, { effort: 'xhigh', setAt: 1 });
      const res = await app.inject({
        method: 'PATCH',
        url: `/api/threads/${THREAD_ID}/members/${CLAUDE_WITH_XHIGH}/effort`,
        headers: HEADERS,
        payload: JSON.stringify({ effort }),
      });
      assert.equal(res.statusCode, 200);
      assert.equal(
        'nextEffort' in JSON.parse(res.payload),
        false,
        `response row carries no stale one-shot (${effort})`,
      );
      assert.equal(threadStore._next(THREAD_ID, CLAUDE_WITH_XHIGH), undefined, `cleared by PATCH ${effort}`);
    }
  });

  it('F262 Phase C: a human PATCH that drops a pending one-shot records it with the reason; nothing pending, nothing logged', async () => {
    const logged = [];
    const loggedApp = buildApp(threadStore, { info: (o, m) => logged.push({ ...o, m }) });
    const patch = (catId, effort) =>
      loggedApp.inject({
        method: 'PATCH',
        url: `/api/threads/${THREAD_ID}/members/${catId}/effort`,
        headers: HEADERS,
        payload: JSON.stringify({ effort }),
      });

    threadStore._setNext(THREAD_ID, CLAUDE_WITH_XHIGH, { effort: 'xhigh', setAt: 77 });
    assert.equal((await patch(CLAUDE_WITH_XHIGH, 'low')).statusCode, 200);
    threadStore._setNext(THREAD_ID, CLAUDE_WITH_XHIGH, { effort: 'high', setAt: 78 });
    assert.equal((await patch(CLAUDE_WITH_XHIGH, null)).statusCode, 200, 'the inherit/clear path records it too');
    assert.equal((await patch(CLAUDE_WITH_XHIGH, 'medium')).statusCode, 200, 'nothing pending any more');

    assert.equal(logged.length, 2);
    assert.deepEqual(
      logged.map((l) => ({
        evt: l.evt,
        outcome: l.outcome,
        dropped: l.dropped,
        requested: l.requested,
        setAt: l.setAt,
        humanEffort: l.humanEffort,
        via: l.via,
      })),
      [
        {
          evt: 'self_effort_resolved',
          outcome: 'dropped',
          dropped: 'human_override',
          requested: 'xhigh',
          setAt: 77,
          humanEffort: 'low',
          via: 'thread_panel',
        },
        {
          evt: 'self_effort_resolved',
          outcome: 'dropped',
          dropped: 'human_override',
          requested: 'high',
          setAt: 78,
          humanEffort: null,
          via: 'thread_panel',
        },
      ],
    );
    await loggedApp.close();
  });

  it("F262 Phase C: a human PATCH on one cat leaves another cat's pending one-shot alone", async () => {
    threadStore._setNext(THREAD_ID, CLAUDE_WITH_XHIGH, { effort: 'high', setAt: 5 });
    const res = await app.inject({
      method: 'PATCH',
      url: `/api/threads/${THREAD_ID}/members/codex-sol/effort`,
      headers: HEADERS,
      payload: JSON.stringify({ effort: 'low' }),
    });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(threadStore._next(THREAD_ID, CLAUDE_WITH_XHIGH), { effort: 'high', setAt: 5 });
  });
});
