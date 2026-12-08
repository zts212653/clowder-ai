import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { RECALL_OPPORTUNITY_CATALOG_VERSION } from '@cat-cafe/shared';
import Database from 'better-sqlite3';
import { MemoryCueEpisodeStore } from '../dist/domains/memory/cue/MemoryCueEpisodeStore.js';
import { MemoryCuePlaneService } from '../dist/domains/memory/cue/MemoryCuePlaneService.js';
import { applyMigrations } from '../dist/domains/memory/schema.js';

test('a presented receipt awaits an index transaction without blocking the main-thread timer', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cue-presented-'));
  const dbPath = join(root, 'evidence.sqlite');
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  applyMigrations(db);
  const episodes = new MemoryCueEpisodeStore(db);
  const plane = new MemoryCuePlaneService(undefined, episodes);
  const scope = { ownerUserId: 'fixture-owner', threadId: 'fixture-thread', invocationId: 'fixture-invocation' };
  const cueId = 'fixture-cue';
  const receipt = {
    cueId,
    event: {
      cueId,
      opportunityId: 'fixture-opportunity',
      scope,
      consumerCatId: 'codex',
      resolverFamily: 'person_entity',
      sourceAnchor: 'person:fixture',
      sourceRevision: 'revision-1',
      axis: 'consumption',
      consumptionOutcome: 'presented',
      catalogVersion: RECALL_OPPORTUNITY_CATALOG_VERSION,
      resolverVersion: 1,
      occurredAt: 1_000,
    },
  };
  const confirmation = { generationId: 'fixture-prompt', evidenceRef: 'fixture-provider' };

  // Pause the shared index writer inside the INSERT transaction, before it can commit.
  const holder = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
      import assert from 'node:assert/strict';
      import Database from 'better-sqlite3';
      import { writeEvidenceItems } from './dist/domains/memory/write-evidence-items.js';
      import { prepareGenerationInvalidationConnection } from './dist/domains/memory/vector-generation-invalidation.js';
      const db = new Database(process.argv[1], { fileMustExist: true });
      prepareGenerationInvalidationConnection(db);
      db.function('pause_fixture_writer', () => {
        assert.equal(db.inTransaction, true);
        process.send('locked');
        const start = performance.now();
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1_250);
        assert.ok(performance.now() - start >= 1_000);
      });
      db.exec('CREATE TEMP TRIGGER hold_index_write BEFORE INSERT ON evidence_docs BEGIN SELECT pause_fixture_writer(); END');
      writeEvidenceItems(db, [{
        anchor: 'F990',
        kind: 'feature',
        status: 'active',
        title: 'Fixture document',
        authority: 'validated',
        updatedAt: '2026-12-07T00:00:00.000Z',
      }]);
      db.close();
      process.disconnect();
    `,
      dbPath,
    ],
    { cwd: new URL('../', import.meta.url), stdio: ['ignore', 'ignore', 'inherit', 'ipc'], windowsHide: true },
  );
  const exited = once(holder, 'exit');
  t.after(async () => {
    if (holder.exitCode === null && holder.signalCode === null) holder.kill();
    await exited;
    db.close();
    await rm(root, { recursive: true, force: true });
  });
  assert.equal(
    await Promise.race([once(holder, 'message').then(([message]) => message), exited.then(([code]) => code)]),
    'locked',
  );

  let presented = false;
  const startedAt = performance.now();
  const timer = delay(25).then(() => ({ elapsedMs: performance.now() - startedAt, waitedForWriter: !presented }));
  const presentation = plane.recordPresented([receipt], confirmation).then(() => {
    presented = true;
  });
  const [{ elapsedMs, waitedForWriter }, , [exitCode]] = await Promise.all([timer, presentation, exited]);
  assert.equal(exitCode, 0);
  assert.ok(db.prepare("SELECT 1 FROM evidence_docs WHERE anchor = 'F990'").get());
  t.diagnostic(`25 ms main-thread timer fired after ${elapsedMs.toFixed(1)} ms during the 1250 ms index write`);
  assert.ok(elapsedMs < 500, `presented receipt blocked the main-thread timer for ${elapsedMs} ms`);
  assert.equal(waitedForWriter, true);

  await plane.recordPresented([receipt], confirmation);
  assert.equal(episodes.listByCue(scope.ownerUserId, cueId).length, 1);
  const retry = { ...confirmation, generationId: 'fixture-prompt-retry' };
  db.exec(
    "CREATE TRIGGER fault_presented BEFORE INSERT ON memory_cue_events BEGIN SELECT RAISE(ABORT, 'presented write fault'); END",
  );
  await assert.rejects(plane.recordPresented([receipt], retry), /presented write fault/);
  assert.equal(episodes.listByCue(scope.ownerUserId, cueId).length, 1);
  db.exec('DROP TRIGGER fault_presented');
  await plane.recordPresented([receipt], retry);
  await plane.recordPresented([receipt], retry);
  assert.equal(episodes.listByCue(scope.ownerUserId, cueId).length, 2);
});
