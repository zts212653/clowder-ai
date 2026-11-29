import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import Fastify from 'fastify';
import pino from 'pino';
import { blockMs, IndexYieldControl } from '../../dist/domains/memory/index-yield-control.js';
import { installIndexYieldControl } from '../../dist/domains/memory/index-yield-workload.js';
import {
  logVectorSearchDegradesTo,
  publishVectorReadRepeat,
  publishVectorSearchDegrade,
} from '../../dist/domains/memory/vector-search-degrade-report.js';
import { registerCallbackAuthHook } from '../../dist/routes/callback-auth-prehandler.js';
import { registerCallbackMemoryRoutes } from '../../dist/routes/callback-memory-routes.js';
import { executeMessageSearch } from '../../dist/routes/message-search-handler.js';

test('a message search records the verified caller role and final degradation on its HTTP request', async (t) => {
  const lines = [];
  const log = pino(
    new Writable({
      write(chunk, _encoding, next) {
        lines.push(JSON.parse(chunk));
        next();
      },
    }),
  );
  const app = Fastify({ logger: log });
  t.after(() => app.close());
  const allowed = ['GET /api/callbacks/search-evidence'];
  registerCallbackAuthHook(app, {
    verify: async (id) => ({
      ok: true,
      record: {
        invocationId: id,
        catId: 'private-cat',
        threadId: 'private-thread',
        userId: 'private-owner',
        ...(id === 'anonymous-member'
          ? { toolExecutionPolicy: { mode: 'watcher_panel', allowedCallbackRoutes: allowed } }
          : {}),
      },
    }),
  });
  let fail = false;
  await registerCallbackMemoryRoutes(app, {
    evidenceStore: {},
    messageSearchService: {
      search() {
        if (fail) throw new DOMException('private failure text', 'TimeoutError');
        return {
          results: [],
          meta: { effectiveMode: 'lexical', degradeReason: 'passage_vector_admission_budget_insufficient' },
        };
      },
    },
  });
  const url = '/api/callbacks/search-evidence?q=private-query&resultUnit=message&mode=hybrid&callerRole=watcher';
  for (const id of ['ordinary-execution', 'anonymous-member', 'anonymous-member']) {
    const reply = await app.inject({
      url,
      headers: { 'x-invocation-id': id, 'x-callback-token': 'private-credential' },
    });
    assert.equal(reply.statusCode, fail ? 503 : 200);
    if (id === 'anonymous-member') fail = true;
  }
  const outcomes = lines.filter((row) => row.msg === 'Message search outcome');
  assert.equal(outcomes.length, 3);
  for (const row of outcomes) {
    assert.ok(lines.some((entry) => entry.msg === 'request completed' && entry.reqId === row.reqId));
    assert.doesNotMatch(JSON.stringify(row), /private-|anonymous-member/);
  }
  assert.deepEqual(
    outcomes.map((row) => row.messageSearchOutcome.caller),
    [{ role: 'member', invocationId: 'ordinary-execution' }, { role: 'watcher' }, { role: 'watcher' }],
  );
  assert.equal(outcomes[0].messageSearchOutcome.degradeReason, 'passage_vector_admission_budget_insufficient');
  assert.equal(outcomes[0].messageSearchOutcome.effectiveMode, 'lexical');
  assert.ok(Number.isSafeInteger(outcomes[0].messageSearchOutcome.searchStartedAt));
  assert.ok(outcomes[0].messageSearchOutcome.searchStartedAt <= outcomes[0].time);
  assert.equal(outcomes[1].messageSearchOutcome.searchStartedAt, undefined);
  assert.equal(outcomes[2].messageSearchOutcome.degradeReason, 'message_search_timeout');
  assert.equal(outcomes[2].messageSearchOutcome.effectiveMode, null);
});

test('losing the independent member outcome log withdraws the trial and preserves the search answer', async (t) => {
  const app = Fastify();
  const db = new Database(':memory:');
  let now = Date.now();
  const ctl = new IndexYieldControl(
    db,
    'private',
    () => {},
    () => now,
  );
  const uninstall = installIndexYieldControl(ctl);
  t.after(async () => {
    await app.close();
    uninstall();
    db.close();
  });
  registerCallbackAuthHook(app, {
    verify: async (invocationId) => ({
      ok: true,
      record: { invocationId, catId: 'fixture', threadId: 'fixture', userId: 'fixture' },
    }),
  });
  const failedWrites = [];
  app.addHook('onRequest', async (request, reply) => {
    const inherited = request.log;
    request.log = Object.create(inherited);
    request.log.info = (fields, ...rest) => {
      if (fields?.evidenceSearchOutcome || fields?.messageSearchOutcome) {
        failedWrites.push(fields.evidenceSearchOutcome ? 'document' : 'message');
        throw new Error('test outcome sink unavailable');
      }
      inherited.info(fields, ...rest);
    };
    reply.log = request.log;
  });
  await registerCallbackMemoryRoutes(app, {
    evidenceStore: { search: async () => [] },
    messageSearchService: { search: async () => ({ results: [], meta: { effectiveMode: 'hybrid', degraded: false } }) },
  });
  for (const kind of ['document', 'message']) {
    ctl.startTrial(ctl.get().revision, 'owner');
    now += blockMs;
    assert.equal(ctl.get().enabled, true);
    const response = await app.inject({
      url: `/api/callbacks/search-evidence?q=fixture&resultUnit=${kind}`,
      headers: { 'x-invocation-id': 'member', 'x-callback-token': 'fixture' },
    });
    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual(response.json().results, []);
    assert.equal(failedWrites.at(-1), kind);
    assert.equal(ctl.get().enabled, false);
    assert.equal(ctl.history()[0].reason, 'member-outcome-audit-unavailable');
  }
});

test('concurrent message warnings keep their originating request ids when the warning sink throws', async (t) => {
  const lines = [];
  const app = Fastify({
    logger: pino(
      new Writable({
        write(chunk, _encoding, done) {
          lines.push(JSON.parse(chunk));
          done();
        },
      }),
    ),
  });
  t.after(() => app.close());
  t.after(
    logVectorSearchDegradesTo({
      warn(fields, message) {
        app.log.warn(fields, message);
        throw new Error('fixture optional warning failed');
      },
    }),
  );
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const service = {
    async search(input) {
      if (input.query === 'first') {
        entered.resolve();
        await resume.promise;
      }
      const errorCode = input.query === 'first' ? 'SQLITE_BUSY' : 'SQLITE_LOCKED';
      publishVectorSearchDegrade({
        stage: 'message_passage_hybrid',
        errorName: 'Error',
        errorCode,
        errorCategory: 'sqlite',
      });
      publishVectorReadRepeat({ operationId: input.query, outcome: 'recovered', firstAttemptMs: 1, repeatMs: 1 });
      return { results: [], meta: { effectiveMode: 'hybrid' } };
    },
  };
  app.get('/check/:slot', (req, reply) =>
    executeMessageSearch(
      service,
      { query: req.params.slot },
      { userId: 'fixture-owner', viewer: { type: 'user' } },
      reply,
    ),
  );
  const first = app.inject('/check/first').then((r) => r);
  await entered.promise;
  const second = await app.inject('/check/second');
  resume.resolve();
  assert.equal((await first).statusCode, 200);
  assert.equal(second.statusCode, 200);
  for (const [slot, code] of [
    ['first', 'SQLITE_BUSY'],
    ['second', 'SQLITE_LOCKED'],
  ]) {
    const id = lines.find((row) => row.req?.url === '/check/' + slot).reqId;
    assert.equal(lines.find((row) => row.errorCode === code).reqId, id);
    assert.equal(lines.find((row) => row.operationId === slot).reqId, id);
  }
  publishVectorSearchDegrade({
    stage: 'projection_publication',
    errorName: 'Error',
    errorCode: null,
    errorCategory: 'other',
  });
  assert.equal(lines.at(-1).reqId, undefined);
  await new Promise((resolve) => setImmediate(resolve));
});
