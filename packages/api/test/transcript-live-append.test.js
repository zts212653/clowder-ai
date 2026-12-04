import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs, { appendFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { TranscriptWriter } from '../dist/domains/cats/services/session/TranscriptWriter.js';

const execFileAsync = promisify(execFile);
const WRITER_URL = new URL('../dist/domains/cats/services/session/TranscriptWriter.js', import.meta.url).href;

test('written live events are not retained in the API heap of an unsealed session', async (t) => {
  // Written live events must become collectible before sealing. A separate process permits GC.
  const child = `
    import { mkdtemp, rm } from 'node:fs/promises';
    import { tmpdir } from 'node:os';
    import { join } from 'node:path';
    import { setImmediate } from 'node:timers/promises';
    const { TranscriptWriter } = await import(${JSON.stringify(WRITER_URL)});
    const dataDir = await mkdtemp(join(tmpdir(), 'transcript-retention-'));
    try {
      const writer = new TranscriptWriter({ dataDir });
      const session = { sessionId: 'unsealed', threadId: 'thread', catId: 'codex', seq: 0 };
      const append = async (from, count) => {
        for (let index = from; index < from + count; index += 1) {
          writer.appendEvent(session, { type: 'text', content: index + ':' + 'x'.repeat(1024) }, 'inv');
          if (index % 500 === 499) await writer.drainPendingWrites(session.sessionId);
        }
        await writer.drainPendingWrites(session.sessionId);
      };
      await append(0, 200);
      await setImmediate();
      global.gc(); global.gc();
      const before = process.memoryUsage().heapUsed;
      await append(200, 20000);
      await setImmediate();
      global.gc(); global.gc();
      const after = process.memoryUsage().heapUsed;
      // The API logger replaces console.log; write the result line directly.
      const result = { before, after, growth: after - before, events: writer.getEventCount('unsealed') };
      process.stdout.write('RESULT ' + JSON.stringify(result) + String.fromCharCode(10));
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  `;
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  delete env.NODE_V8_COVERAGE;
  const { stdout } = await execFileAsync(
    process.execPath,
    ['--expose-gc', '--max-old-space-size=256', '--input-type=module', '--eval', child],
    { env, timeout: 120_000, maxBuffer: 64 * 1024 },
  );
  const memory = JSON.parse(
    stdout
      .split('\n')
      .find((line) => line.startsWith('RESULT '))
      .slice('RESULT '.length),
  );
  assert.equal(memory.events, 20200);
  t.diagnostic(`Retained heap growth after 20,000 more events: ${(memory.growth / 1024 ** 2).toFixed(2)} MiB`);
  assert.ok(memory.growth < 8 * 1024 * 1024, `unsealed session retained written events: ${JSON.stringify(memory)}`);
});

test('a failed live append is retried before later lines, so seal keeps append order', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'transcript-retry-order-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const writer = new TranscriptWriter({ dataDir });
  const session = { sessionId: 'retry', threadId: 'thread', catId: 'codex', seq: 0 };
  const sessionDir = join(dataDir, 'threads', 'thread', 'codex', 'sessions', 'retry');
  const originalAppend = fs.appendFile;
  let failures = 0;
  t.mock.method(fs, 'appendFile', async (path, data, ...rest) => {
    if (String(data).includes('"second"') && failures === 0) {
      failures += 1;
      // ENOSPC can leave part of the record behind before the write fails.
      await originalAppend(path, String(data).slice(0, 25), ...rest);
      throw Object.assign(new Error('fixture disk full'), { code: 'ENOSPC' });
    }
    return originalAppend(path, data, ...rest);
  });
  syncBuiltinESMExports();
  try {
    for (const content of ['first', 'second', 'third']) writer.appendEvent(session, { type: 'text', content }, 'inv');
    await writer.drainPendingWrites(session.sessionId);
    assert.equal(failures, 1);
    const active = await writer.readActiveEvents(session);
    assert.deepEqual(
      active.map((entry) => entry.event.content),
      ['first', 'second', 'third'],
    );
    writer.appendEvent(session, { type: 'text', content: 'fourth' }, 'inv');
    await writer.flush(session);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  const sealed = (await readFile(join(sessionDir, 'events.jsonl'), 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.deepEqual(
    sealed.map((entry) => [entry.eventNo, entry.event.content]),
    [
      [0, 'first'],
      [1, 'second'],
      [2, 'third'],
      [3, 'fourth'],
    ],
  );
});

test('a restarted writer seals the live record when the previous process left a partial line', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'transcript-partial-tail-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const session = { sessionId: 'partial', threadId: 'thread', catId: 'codex', seq: 0 };
  const first = new TranscriptWriter({ dataDir });
  first.appendEvent(session, { type: 'text', content: 'before restart' }, 'inv');
  await first.drainPendingWrites(session.sessionId);
  const live = join(dataDir, 'threads', 'thread', 'codex', 'sessions', 'partial', 'events.live.jsonl');
  await appendFile(live, '{"v":1,"t":1,"threadId":"thread","cat');

  const restarted = new TranscriptWriter({ dataDir });
  restarted.appendEvent(session, { type: 'text', content: 'after restart' }, 'inv');
  await restarted.flush(session);
  const sealed = (
    await readFile(join(dataDir, 'threads', 'thread', 'codex', 'sessions', 'partial', 'events.jsonl'), 'utf8')
  )
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line).event.content);
  assert.deepEqual(sealed, ['before restart', 'after restart']);
});

test('a retried line written while seal reads the live file is published once after a restart', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'transcript-retry-during-seal-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const session = { sessionId: 'restart-race', threadId: 'thread', catId: 'codex', seq: 0 };
  const sessionDir = join(dataDir, 'threads', 'thread', 'codex', 'sessions', 'restart-race');
  const before = new TranscriptWriter({ dataDir });
  for (const content of ['pre-a', 'pre-b']) before.appendEvent(session, { type: 'text', content }, 'inv');
  await before.drainPendingWrites(session.sessionId);

  // After a restart this process numbers its appends from 0 again, unlike line positions in the live file.
  const restarted = new TranscriptWriter({ dataDir });
  const originalAppend = fs.appendFile;
  const originalRead = fs.readFile;
  let failed = false;
  let raced = false;
  t.mock.method(fs, 'appendFile', async (path, data, ...rest) => {
    if (!failed && String(data).includes('"post-c"')) {
      failed = true;
      throw Object.assign(new Error('fixture disk full'), { code: 'ENOSPC' });
    }
    return originalAppend(path, data, ...rest);
  });
  t.mock.method(fs, 'readFile', async (path, ...rest) => {
    if (!raced && String(path).endsWith('events.live.jsonl')) {
      // Seal has taken its snapshot of unwritten events; a new append retries post-c first.
      raced = true;
      restarted.appendEvent(session, { type: 'text', content: 'post-d' }, 'inv');
      await restarted.drainPendingWrites(session.sessionId);
    }
    return originalRead(path, ...rest);
  });
  syncBuiltinESMExports();
  try {
    restarted.appendEvent(session, { type: 'text', content: 'post-c' }, 'inv');
    await restarted.drainPendingWrites(session.sessionId);
    assert.equal(failed, true);
    await restarted.flush(session);
    assert.equal(raced, true);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  const sealed = (await readFile(join(sessionDir, 'events.jsonl'), 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.deepEqual(
    sealed.map((entry) => [entry.eventNo, entry.event.content]),
    [
      [0, 'pre-a'],
      [1, 'pre-b'],
      [2, 'post-c'],
      [3, 'post-d'],
    ],
  );
});
