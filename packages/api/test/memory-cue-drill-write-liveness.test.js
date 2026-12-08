import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { RECALL_OPPORTUNITY_CATALOG_VERSION } from '@cat-cafe/shared';
import Database from 'better-sqlite3';
import Fastify from 'fastify';
import { InvocationRegistry } from '../dist/domains/cats/services/agents/invocation/InvocationRegistry.js';
import { MemoryCueDrillHandleService } from '../dist/domains/memory/cue/MemoryCueDrillHandleService.js';
import { MemoryCueEpisodeStore } from '../dist/domains/memory/cue/MemoryCueEpisodeStore.js';
import { applyMigrations } from '../dist/domains/memory/schema.js';
import { registerCallbackAuthHook } from '../dist/routes/callback-auth-prehandler.js';
import { registerCallbackMemoryCueRoutes } from '../dist/routes/callback-memory-cue-routes.js';

const require = createRequire(import.meta.url);

test('authenticated cue drill records through a real SQLite writer lock without blocking the API timer', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cue-drill-'));
  const dbPath = join(root, 'evidence.sqlite');
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  applyMigrations(db);
  const app = Fastify();
  t.after(async () => {
    await app.close();
    db.close();
  });

  const episodes = new MemoryCueEpisodeStore(db);
  const handles = new MemoryCueDrillHandleService(Buffer.alloc(32, 7), episodes);
  const registry = new InvocationRegistry();
  const catId = 'codex';
  const credentials = await registry.create('fixture-owner', catId, 'fixture-thread');
  const scope = { ownerUserId: 'fixture-owner', threadId: 'fixture-thread', invocationId: credentials.invocationId };
  const cue = {
    cueId: 'contended-cue',
    opportunityId: 'fixture-opportunity',
    scope,
    consumerCatId: catId,
    resolverFamily: 'person_entity',
    catalogVersion: RECALL_OPPORTUNITY_CATALOG_VERSION,
    resolverVersion: 1,
    family: 'person_memory',
    anchor: 'person:fixture',
    revision: 'revision-1',
    expiresAt: 10_000,
  };
  episodes.append({
    eventId: 'fixture-presented',
    idempotencyKey: 'fixture-presented',
    cueId: cue.cueId,
    opportunityId: cue.opportunityId,
    scope,
    consumerCatId: catId,
    resolverFamily: cue.resolverFamily,
    sourceAnchor: cue.anchor,
    sourceRevision: cue.revision,
    catalogVersion: cue.catalogVersion,
    resolverVersion: cue.resolverVersion,
    occurredAt: 1_000,
    axis: 'consumption',
    consumptionOutcome: 'presented',
  });

  let observeContention;
  const payload = { body: 'fixture source' };
  registerCallbackAuthHook(app, registry);
  registerCallbackMemoryCueRoutes(app, {
    episodeStore: episodes,
    handles,
    now: () => 2_000,
    sourceReader: {
      async read() {
        observeContention?.();
        return { status: 'ok', payload };
      },
    },
  });
  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  const handle = handles.issue(cue);
  const drill = (requestId, authorized = true) =>
    fetch(address + '/api/callbacks/memory-cues/drill', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(authorized
          ? { 'x-invocation-id': credentials.invocationId, 'x-callback-token': credentials.callbackToken }
          : {}),
      },
      body: JSON.stringify({ handle, requestId }),
    });
  assert.equal((await drill('unauthorized', false)).status, 401);

  const holder = spawn(
    process.execPath,
    [
      '-e',
      [
        'const db = new (require(process.argv[1]))(process.argv[2]);',
        "db.exec('BEGIN IMMEDIATE');",
        "process.send('locked');",
        "setTimeout(() => { db.exec('ROLLBACK'); db.close(); process.disconnect(); }, 1250);",
      ].join('\n'),
      require.resolve('better-sqlite3'),
      dbPath,
    ],
    { stdio: ['ignore', 'ignore', 'inherit', 'ipc'], windowsHide: true },
  );
  const exited = once(holder, 'exit');
  const [locked] = await Promise.race([once(holder, 'message'), exited.then(([code]) => ['exited:' + code])]);
  assert.equal(locked, 'locked');

  const timer = Promise.withResolvers();
  let responseSettled = false;
  observeContention = () => {
    observeContention = undefined;
    const started = performance.now();
    setTimeout(() => {
      timer.resolve({ elapsedMs: performance.now() - started, waitedForWriter: !responseSettled });
    }, 25);
  };
  const responsePromise = drill('same-read').then((response) => {
    responseSettled = true;
    return response;
  });
  const [{ elapsedMs: timerMs, waitedForWriter }, response, [exitCode]] = await Promise.all([
    timer.promise,
    responsePromise,
    exited,
  ]);
  assert.equal(exitCode, 0);
  t.diagnostic('API 25 ms timer ran after ' + timerMs.toFixed(1) + ' ms');
  assert.ok(timerMs < 500, 'write contention blocked the API timer for ' + timerMs + ' ms');
  assert.equal(waitedForWriter, true, 'read receipt must wait for the writer');
  assert.equal(response.status, 200);
  const first = await response.json();
  assert.deepEqual(first, { status: 'ok', payload, source: { family: cue.family, revision: cue.revision } });

  const replay = await drill('same-read');
  assert.equal(replay.status, 200);
  assert.deepEqual(await replay.json(), first);
  const readEvents = () =>
    episodes.listByCue(scope.ownerUserId, cue.cueId).filter((event) => event.consumptionOutcome === 'drilled');
  assert.equal(readEvents().length, 1);

  db.exec(
    "CREATE TRIGGER fault_cue_drill BEFORE INSERT ON memory_cue_events BEGIN SELECT RAISE(ABORT, 'write fault'); END",
  );
  const failed = await drill('failed-read');
  assert.equal(failed.status, 503);
  assert.deepEqual(await failed.json(), { error: 'read_commit_failed', retryable: true });
  assert.equal(readEvents().length, 1);
});
