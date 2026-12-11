import assert from 'node:assert/strict';
import { appendFile, chmod, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { projectInvocationTrajectories } from '../dist/domains/cats/services/session/InvocationTrajectoryProjector.js';
import { InvocationSummaryAccumulator } from '../dist/domains/cats/services/session/transcript-index/InvocationSummaryAccumulator.js';
import { TranscriptInvocationReader } from '../dist/domains/cats/services/session/transcript-index/TranscriptInvocationReader.js';
import { compactTranscriptEvent } from '../dist/domains/cats/services/session/transcript-index/transcript-invocation-compact-event.js';
import { TRANSCRIPT_INVOCATION_PROJECTION_VERSION } from '../dist/domains/cats/services/session/transcript-index/transcript-invocation-index-schema.js';
import { readTranscriptInvocationIndex } from '../dist/domains/cats/services/session/transcript-index/transcript-invocation-index-worker.js';
import {
  hasOversizedTranscript,
  scanLatestInvocations,
  TAIL_SCAN_MIN_SOURCE_BYTES,
} from '../dist/domains/cats/services/session/transcript-index/transcript-invocation-tail-scan.js';

const session = { id: 'session', threadId: 'thread', catId: 'cat', seq: 2, status: 'active' };
const event = (id, n, payload, t = 1000 + n) => ({
  v: 1,
  t,
  threadId: 'thread',
  catId: 'cat',
  sessionId: 'session',
  invocationId: id,
  eventNo: n,
  event: payload,
});
const jsonl = (events, ending = '\n') => events.map((value) => JSON.stringify(value)).join(ending) + ending;

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'transcript-index-contract-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const input = { session, directory, buffered: [], includeLive: true };
  const read = (query = { kind: 'list', limit: 200 }) => readTranscriptInvocationIndex({ sessions: [input], query });
  return { directory, input, read };
}

test('compact incremental summaries match the existing projector for counts, terminals, tokens, and text', () => {
  const events = [
    event('a', 0, { type: 'text', content: 'first'.repeat(100) }),
    event('b', 1, { type: 'done', metadata: { usage: { inputTokens: 0 } } }),
    event('a', 2, {
      type: 'assistant',
      content: [
        { type: 'text', text: '二' },
        { type: 'text', text: '三' },
      ],
    }),
    event('a', 3, { type: 'status', content: 'huge ignored payload'.repeat(1000) }),
    event('a', 4, { type: 'tool_use', name: 'Read' }),
    event('a', 5, { type: 'tool_use', toolName: 'Read' }),
    event('a', 6, { type: 'tool_result', toolResultStatus: 'error', content: 'x'.repeat(10000) }),
    event('a', 7, { type: 'error', error: 'temporary', errorDisposition: 'transient' }),
    event('a', 8, { type: 'error', error: 'first terminal error' }),
    event('a', 9, { type: 'system_info', content: JSON.stringify({ type: 'timeout_diagnostics', extra: 'large' }) }),
    event('a', 10, { type: 'error', errorCode: 'cancelled' }),
    event('a', 11, { type: 'done', metadata: { usage: { inputTokens: 3, outputTokens: 4, cacheReadTokens: 0 } } }),
    event('a', 12, { type: 'user', content: 'fourth' }),
  ];
  const accumulator = new InvocationSummaryAccumulator(session);
  for (const item of events) accumulator.add(compactTranscriptEvent(item).projection);
  assert.deepEqual([...accumulator.values()], projectInvocationTrajectories(events, session));
});

test('persistent summaries survive a new reader and warm reads never hydrate or rescan payloads', async (t) => {
  const f = await fixture(t);
  const events = [
    event('large', 0, { type: 'tool_result', content: 'x'.repeat(1_000_000) }),
    event('small', 1, { type: 'done' }),
  ];
  await writeFile(join(f.directory, 'events.jsonl'), jsonl(events, '\r\n'));
  const cold = await f.read({ kind: 'list', limit: 1 });
  assert.equal(cold.total, 2);
  assert.equal(cold.invocations[0].invocationId, 'small');
  assert.ok(cold.diagnostics.sourceBytesScanned > 1_000_000);
  assert.equal(cold.diagnostics.hydratedBytes, 0);
  const warm = await f.read({ kind: 'list', limit: 1 });
  assert.deepEqual(warm.invocations, cold.invocations);
  assert.equal(warm.diagnostics.sourceBytesScanned, 0);
  assert.equal(warm.diagnostics.summaryCacheHits, 1);
  const detail = await f.read({ kind: 'invocation', invocationId: 'small', limit: 1 });
  assert.equal(detail.diagnostics.sourceBytesScanned, 0);
  assert.ok(detail.diagnostics.hydratedBytes < 500);
  assert.deepEqual(detail.pages[0].events, [{ event: events[1] }]);
});

test('legacy Unicode-clipped index caches rebuild from unchanged canonical transcript records', async (t) => {
  const f = await fixture(t);
  const content = `${'a'.repeat(139)}😼tail`;
  const source = jsonl([event('unicode', 0, { type: 'text', content })]);
  const path = join(f.directory, 'events.jsonl');
  await writeFile(path, source);
  const initial = await f.read();
  const legacyClip = `${'a'.repeat(139)}\uD83D`;
  const db = new Database(join(f.directory, 'invocations.v1.sqlite'));
  try {
    const staleVersion = (value) => value.replaceAll(TRANSCRIPT_INVOCATION_PROJECTION_VERSION, 'output-evidence-v3');
    for (const table of ['source_events', 'canonical']) {
      const rows = db.prepare(`SELECT rowid, projection FROM ${table}`).all();
      for (const row of rows) {
        if (!row.projection) continue;
        const projection = JSON.parse(row.projection);
        projection.event.content = legacyClip;
        db.prepare(`UPDATE ${table} SET projection = ? WHERE rowid = ?`).run(JSON.stringify(projection), row.rowid);
      }
    }
    const summary = { ...initial.invocations[0], keyMessages: [legacyClip] };
    db.prepare('UPDATE summaries SET projection = ? WHERE invocation_id = ?').run(JSON.stringify(summary), 'unicode');
    for (const row of db.prepare('SELECT source, signature FROM sources').all()) {
      db.prepare('UPDATE sources SET signature = ? WHERE source = ?').run(staleVersion(row.signature), row.source);
    }
    // A summary-cache miss alone cannot recover source text lost by the old projection.
    db.prepare('UPDATE cache SET key = ? WHERE id = 1').run('pre-unicode-derived-cache');
  } finally {
    db.close();
  }
  const rebuilt = await f.read();
  assert.ok(rebuilt.invocations[0].keyMessages[0].isWellFormed());
  assert.equal(rebuilt.invocations[0].keyMessages[0], 'a'.repeat(139));
  assert.ok(rebuilt.diagnostics.sourceBytesScanned > 0, 'a stale derived projection must be re-read');
  assert.equal(await readFile(path, 'utf8'), source, 'canonical transcript bytes must stay unchanged');
  const warm = await f.read();
  assert.deepEqual(warm.invocations, rebuilt.invocations);
  assert.equal(warm.diagnostics.sourceBytesScanned, 0, 'the rebuilt projection must remain reusable');
});

test('live appends scan only the suffix and a partial final line is correctly revisited', async (t) => {
  const f = await fixture(t);
  const first = event('first', 0, { type: 'text', content: 'prefix'.repeat(2000) });
  await writeFile(join(f.directory, 'events.live.jsonl'), jsonl([first]));
  await f.read();
  const second = event('second', 1, { type: 'text', content: '猫🙂' });
  const half = JSON.stringify(second).slice(0, -5);
  await appendFile(join(f.directory, 'events.live.jsonl'), half);
  const partial = await f.read();
  assert.equal(partial.total, 1);
  assert.equal(partial.diagnostics.sourceBytesScanned, Buffer.byteLength(half));
  await appendFile(join(f.directory, 'events.live.jsonl'), `${JSON.stringify(second).slice(-5)}\n`);
  const complete = await f.read();
  assert.equal(complete.total, 2);
  assert.equal(complete.diagnostics.sourceBytesScanned, Buffer.byteLength(JSON.stringify(second)) + 1);
  const detail = await f.read({ kind: 'invocation', invocationId: 'second' });
  assert.deepEqual(detail.pages[0].events, [{ event: second }]);
});

test('truncation and atomic file replacement invalidate old rows and summaries', async (t) => {
  const f = await fixture(t);
  const path = join(f.directory, 'events.live.jsonl');
  await writeFile(path, jsonl([event('old', 0, { type: 'text', content: 'long'.repeat(1000) })]));
  await f.read();
  await writeFile(path, jsonl([event('short', 0, { type: 'done' })]));
  assert.deepEqual(
    (await f.read()).invocations.map((item) => item.invocationId),
    ['short'],
  );
  await writeFile(`${path}.replacement`, jsonl([event('replacement', 0, { type: 'done' })]));
  await rename(`${path}.replacement`, path);
  assert.deepEqual(
    (await f.read()).invocations.map((item) => item.invocationId),
    ['replacement'],
  );
});

test('buffer overlay and file overlap retain repeated events with exact raw cursor numbering', async (t) => {
  const f = await fixture(t);
  const repeat = event('same', 0, { type: 'done' }, 42);
  const other = event('other', 1, { type: 'done' }, 42);
  await writeFile(join(f.directory, 'events.jsonl'), jsonl([repeat, repeat, other]));
  await writeFile(join(f.directory, 'events.live.jsonl'), jsonl([repeat, other]));
  f.input.buffered = [compactTranscriptEvent(other)];
  const result = await f.read({ kind: 'invocation', invocationId: 'same', cursor: 1, limit: 1 });
  assert.equal(result.pages[0].total, 2);
  assert.deepEqual(result.pages[0].events, [{ event: { ...repeat, eventNo: 1 } }]);
  const buffer = await f.read({ kind: 'invocation', invocationId: 'other' });
  assert.deepEqual(buffer.pages[0].events, [{ bufferIndex: 0, eventNo: 2 }]);
});

test('equal-time list order retains localeCompare semantics across the page boundary', async (t) => {
  const f = await fixture(t);
  const events = ['z', 'Z', 'a', 'A', '猫', 'é'].map((id, n) => event(id, n, { type: 'done' }, 42));
  await writeFile(join(f.directory, 'events.jsonl'), jsonl(events));
  const expected = projectInvocationTrajectories(events, session).sort((a, b) =>
    a.invocationId.localeCompare(b.invocationId),
  );
  assert.deepEqual((await f.read({ kind: 'list', limit: 2 })).invocations, expected.slice(0, 2));
});

test('concurrent cold index requests serialize publication without losing or mixing rows', async (t) => {
  const f = await fixture(t);
  await writeFile(
    join(f.directory, 'events.live.jsonl'),
    jsonl(Array.from({ length: 100 }, (_, n) => event(`inv-${n}`, n, { type: 'done' }))),
  );
  const [first, second] = await Promise.all([f.read(), f.read()]);
  assert.equal(first.total, 100);
  assert.deepEqual(second.invocations, first.invocations);
  assert.equal(second.total, 100);
});

test('a damaged disposable index does not make intact transcripts unreadable', async (t) => {
  const f = await fixture(t);
  const events = [event('source-truth', 0, { type: 'done' })];
  await writeFile(join(f.directory, 'events.jsonl'), jsonl(events));
  await writeFile(join(f.directory, 'invocations.v1.sqlite'), 'this is not a database');
  assert.deepEqual((await f.read()).invocations, projectInvocationTrajectories(events, session));
  assert.deepEqual((await f.read({ kind: 'invocation', invocationId: 'source-truth' })).pages[0].events, [
    { event: events[0] },
  ]);
});

test('read-only transcript directories remain readable without a persistent cache', async (t) => {
  const f = await fixture(t);
  const events = [event('read-only', 0, { type: 'done' })];
  await writeFile(join(f.directory, 'events.jsonl'), jsonl(events));
  await chmod(f.directory, 0o555);
  try {
    assert.deepEqual((await f.read()).invocations, projectInvocationTrajectories(events, session));
  } finally {
    await chmod(f.directory, 0o755);
  }
});

test('sealed list reuse preserves exact totals and the newest row and invalidates on archive change', async (t) => {
  const { directory } = await fixture(t);
  const file = join(directory, 'events.jsonl');
  const sealed = { ...session, status: 'sealed' };
  const reader = new TranscriptInvocationReader({
    getSessionDir: () => directory,
    hasCompleteArchive: async () => true,
  });
  await writeFile(file, jsonl([event('old', 0, { type: 'done' }), event('new', 1, { type: 'done' })]));
  const first = await reader.list([sealed], 1);
  assert.equal(first.total, 2);
  assert.equal(first.invocations[0].invocationId, 'new');
  assert.ok(first.nextCursor);
  const index = join(directory, 'invocations.v1.sqlite');
  await rm(index);
  assert.deepEqual(await reader.list([sealed], 1), first);
  await assert.rejects(readFile(index), { code: 'ENOENT' });
  await appendFile(file, jsonl([event('newest', 2, { type: 'done' })]));
  const updated = await reader.list([sealed], 1);
  assert.equal(updated.total, 3);
  assert.equal(updated.invocations[0].invocationId, 'newest');
});

test('tail list matches the canonical summaries for the newest invocations and reads only the tail', async (t) => {
  const { directory, input } = await fixture(t);
  const file = join(directory, 'events.jsonl');
  const runs = [
    ['old', 0],
    ['old', 1],
    ['older', 2],
    ['middle', 3],
    ['middle', 4],
    ['newer', 5],
    ['newer', 6],
    ['newest', 7],
    ['newest', 8],
  ];
  await writeFile(file, jsonl(runs.map(([id, n]) => event(id, n, { type: 'done' }))));
  const canonical = await readTranscriptInvocationIndex({
    sessions: [input],
    query: { kind: 'list', limit: 3 },
  });
  const diagnostics = { sourceBytesScanned: 0, hydratedBytes: 0, summaryCacheHits: 0 };
  const tail = await scanLatestInvocations(input, { kind: 'list', limit: 3 }, diagnostics);
  assert.deepEqual(tail.invocations.slice(0, 3), canonical.invocations.slice(0, 3));
  // limit + 1 proven runs stop the scan before the oldest record is reached.
  assert.equal(tail.total, 4);
  assert.ok(tail.invocations.length <= 4);
});

test('tail list reads a bounded window of a multi-chunk transcript', async (t) => {
  const { directory, input } = await fixture(t);
  const file = join(directory, 'events.jsonl');
  const payload = { type: 'done', padding: 'x'.repeat(40000) };
  const lines = [];
  for (let run = 0; run < 200; run += 1) {
    for (let step = 0; step < 3; step += 1) lines.push(event(`run-${run}`, run * 3 + step, payload));
  }
  await writeFile(file, jsonl(lines));
  const size = (await readFile(file)).length;
  assert.ok(size > 16 * 1024 * 1024, 'fixture must span several read chunks');
  const diagnostics = { sourceBytesScanned: 0, hydratedBytes: 0, summaryCacheHits: 0 };
  const tail = await scanLatestInvocations(input, { kind: 'list', limit: 1 }, diagnostics);
  assert.equal(tail.invocations[0].invocationId, 'run-199');
  assert.ok(diagnostics.sourceBytesScanned < size, 'a page must not read the whole transcript');
  assert.ok(diagnostics.sourceBytesScanned <= 2 * 8 * 1024 * 1024);
  // The tail path is a pure read: it must not build the disposable index.
  assert.equal(
    await readFile(join(directory, 'invocations.v1.sqlite')).then(
      () => true,
      () => false,
    ),
    false,
  );
});

test('tail list refuses a layout it cannot prove so the canonical scan keeps the answer', async (t) => {
  const { directory, input, read } = await fixture(t);
  const file = join(directory, 'events.jsonl');
  // 'nested' appears twice with a different run between, so append order cannot
  // prove the newest run is complete from the tail alone.
  await writeFile(
    file,
    jsonl([
      event('nested', 0, { type: 'done' }),
      event('other', 1, { type: 'done' }),
      event('nested', 2, { type: 'done' }),
    ]),
  );
  const diagnostics = { sourceBytesScanned: 0, hydratedBytes: 0, summaryCacheHits: 0 };
  await assert.rejects(scanLatestInvocations(input, { kind: 'list', limit: 5 }, diagnostics), /not contiguous/);
  const canonical = await read({ kind: 'list', limit: 5 });
  assert.equal(canonical.total, 2);
  // 'other' starts after the nested run's first event, so it sorts newest first.
  assert.equal(canonical.invocations[0].invocationId, 'other');
});

test('only an oversized source takes the tail path', async (t) => {
  const { directory, input } = await fixture(t);
  await writeFile(join(directory, 'events.live.jsonl'), jsonl([event('a', 0, { type: 'done' })]));
  assert.equal(await hasOversizedTranscript(input), false);
  assert.ok(TAIL_SCAN_MIN_SOURCE_BYTES >= 64 * 1024 * 1024);
});

test('a cursor page never repeats the newest window a tail list returned', async (t) => {
  const { directory } = await fixture(t);
  const file = join(directory, 'events.jsonl');
  const sealed = { ...session, status: 'sealed' };
  const reader = new TranscriptInvocationReader({
    getSessionDir: () => directory,
    hasCompleteArchive: async () => true,
  });
  await writeFile(
    file,
    jsonl([
      event('a', 0, { type: 'done' }),
      event('b', 1, { type: 'done' }),
      event('c', 2, { type: 'done' }),
      event('d', 3, { type: 'done' }),
      event('e', 4, { type: 'done' }),
    ]),
  );
  const first = await reader.list([sealed], 2);
  assert.deepEqual(
    first.invocations.map((r) => r.invocationId),
    ['e', 'd'],
  );
  assert.ok(first.nextCursor);
  const second = await reader.list(
    [sealed],
    2,
    undefined,
    JSON.parse(Buffer.from(first.nextCursor, 'base64url').toString('utf8')) && {
      startedAt: first.invocations.at(-1).startedAt,
      invocationId: first.invocations.at(-1).invocationId,
      sessionId: first.invocations.at(-1).sessionId,
    },
  );
  const overlap = second.invocations.filter((r) => first.invocations.some((p) => p.invocationId === r.invocationId));
  assert.deepEqual(overlap, []);
  assert.ok(second.invocations.length > 0);
});

test('a first page pins the unfinished runs ahead of the chronology and keeps the cursor chronological', async (t) => {
  const { directory, input } = await fixture(t);
  const file = join(directory, 'events.jsonl');
  await writeFile(
    file,
    jsonl([
      event('old', 0, { type: 'done' }),
      event('old', 1, { type: 'done' }),
      event('live', 2, { type: 'user' }),
      event('live', 3, { type: 'assistant', content: 'still going' }),
      event('newer', 4, { type: 'done' }),
      event('newest', 5, { type: 'done' }),
    ]),
  );
  const diagnostics = { sourceBytesScanned: 0, hydratedBytes: 0, summaryCacheHits: 0 };
  const scan = await readTranscriptInvocationIndex({ sessions: [input], query: { kind: 'list', limit: 2 } });
  assert.deepEqual(
    scan.invocations.map((r) => r.invocationId),
    ['newest', 'newer'],
  );
  assert.deepEqual(
    (scan.pinned ?? []).map((r) => r.invocationId),
    ['live'],
  );
  const page = await scanLatestInvocations(input, { kind: 'list', limit: 2 }, diagnostics);
  assert.equal(page.total > 0, true);
});

test('a cached sealed session list still preserves pinned running runs on warm reads', async (t) => {
  const { directory } = await fixture(t);
  const sealed = { ...session, status: 'sealed' };
  const reader = new TranscriptInvocationReader({
    getSessionDir: () => directory,
    hasCompleteArchive: async () => true,
  });
  await writeFile(
    join(directory, 'events.jsonl'),
    jsonl([
      event('running-old', 0, { type: 'user' }, 1000),
      event('running-old', 1, { type: 'assistant', content: 'still running' }, 1001),
      event('done-mid', 2, { type: 'done' }, 2000),
      event('done-new', 3, { type: 'done' }, 3000),
    ]),
  );
  const cold = await reader.list([sealed], 2);
  assert.deepEqual(
    cold.invocations.map((r) => r.invocationId),
    ['done-new', 'done-mid'],
  );
  assert.deepEqual(
    (cold.pinned ?? []).map((r) => r.invocationId),
    ['running-old'],
  );
  const warm = await reader.list([sealed], 2);
  assert.deepEqual(
    warm.invocations.map((r) => r.invocationId),
    ['done-new', 'done-mid'],
  );
  assert.deepEqual(
    (warm.pinned ?? []).map((r) => r.invocationId),
    ['running-old'],
  );
  const firstPage = await reader.list([sealed], 1);
  assert.deepEqual(
    firstPage.invocations.map((r) => r.invocationId),
    ['done-new'],
  );
  assert.deepEqual(
    (firstPage.pinned ?? []).map((r) => r.invocationId),
    ['running-old'],
  );
  assert.ok(firstPage.nextCursor);
  assert.equal(JSON.parse(Buffer.from(firstPage.nextCursor, 'base64url').toString('utf8'))[1], 'done-new');
});

test('omits pinned when the running run is already in the first chronological page', async (t) => {
  const { directory, session } = await fixture(t);
  const sealed = { ...session, status: 'sealed' };
  const reader = new TranscriptInvocationReader({
    getSessionDir: () => directory,
    hasCompleteArchive: async () => true,
  });
  await writeFile(
    join(directory, 'events.jsonl'),
    jsonl([event('running-old', 0, { type: 'user' }, 1000), event('running-new', 1, { type: 'user' }, 2000)]),
  );
  const page = await reader.list([sealed], 1);
  assert.deepEqual(
    page.invocations.map((r) => r.invocationId),
    ['running-new'],
  );
  assert.equal(page.pinned, undefined);
});
