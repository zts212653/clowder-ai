import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { TranscriptWriter } from '../dist/domains/cats/services/session/TranscriptWriter.js';
import { readTranscriptInvocationIndex } from '../dist/domains/cats/services/session/transcript-index/transcript-invocation-index-worker.js';

// Reads of a session whose appends are not all written: the unwritten ones must be visible,
// match their lines once written, and keep the record in append order.

const info = { sessionId: 'session', threadId: 'thread', catId: 'cat', seq: 0 };
const original = { appendFile: fs.appendFile };

async function setUp(t, name) {
  const root = await fs.mkdtemp(join(tmpdir(), `transcript-append-read-${name}-`));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const directory = join(root, 'threads', info.threadId, info.catId, 'sessions', info.sessionId);
  return { writer: new TranscriptWriter({ dataDir: root }), directory };
}

function mockFs(t, methods) {
  for (const [name, implementation] of Object.entries(methods)) t.mock.method(fs, name, implementation);
  syncBuiltinESMExports();
  return () => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  };
}

async function lines(path) {
  return (await fs.readFile(path, 'utf8'))
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
}

const text = (content) => ({ type: 'text', content });
const contents = (events) => events.map((entry) => entry.event.content);

test('a line written after an index snapshot still matches it when an earlier append is given back', async (t) => {
  // The invocation index matches buffered entries to live lines on (hash, eventNo),
  // so an unwritten entry keeps its number when an append before it is given back.
  const { writer, directory } = await setUp(t, 'index-snapshot');
  writer.appendEvent(info, text('a'), 'inv');
  await writer.drainPendingWrites(info.sessionId);
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const restore = mockFs(t, {
    appendFile: async (path, data, ...rest) => {
      if (String(data).includes('"durable-D"')) {
        await gate;
        throw Object.assign(new Error('fixture transient EIO'), { code: 'EIO' });
      }
      return original.appendFile(path, data, ...rest);
    },
  });
  let snapshot;
  try {
    const reading = writer.readBufferedSnapshot(info);
    const durable = writer.appendDurableEvent(info, text('durable-D'), 'inv').catch((error) => error.code);
    writer.appendEvent(info, text('F'), 'inv');
    snapshot = await reading;
    assert.deepEqual(contents(snapshot.events), ['durable-D', 'F']);
    release();
    assert.equal(await durable, 'EIO');
    await writer.drainPendingWrites(info.sessionId);
  } finally {
    restore();
  }
  const result = await readTranscriptInvocationIndex({
    sessions: [
      {
        session: { id: info.sessionId, threadId: info.threadId, catId: info.catId, seq: 0, status: 'active' },
        directory,
        includeLive: true,
        buffered: snapshot.compact,
      },
    ],
    query: { kind: 'events', limit: 50 },
  });
  const read = result.pages[0].events.map((item) =>
    'event' in item ? item.event.event.content : snapshot.events[item.bufferIndex].event.content,
  );
  assert.equal(read.filter((content) => content === 'F').length, 1, `F is read once: ${JSON.stringify(read)}`);
  assert.equal(read.at(-1), 'F');
});

test('a backlog left by a disk outage drains in append order, around a given-back append', async (t) => {
  const { writer, directory } = await setUp(t, 'backlog');
  let failing = true;
  const restore = mockFs(t, {
    appendFile: async (path, data, ...rest) => {
      if (failing) throw Object.assign(new Error('fixture disk full'), { code: 'ENOSPC' });
      return original.appendFile(path, data, ...rest);
    },
  });
  const expected = [];
  try {
    for (let n = 0; n < 3000; n += 1) {
      if (n === 1500) {
        await assert.rejects(writer.appendDurableEvent(info, text('given-back'), 'inv'), { code: 'ENOSPC' });
      }
      writer.appendEvent(info, text(`e${n}`), 'inv');
      expected.push(`e${n}`);
      if (n % 500 === 499) await writer.drainPendingWrites(info.sessionId);
    }
    await writer.drainPendingWrites(info.sessionId);
    assert.equal((await writer.readBufferedSnapshot(info)).events.length, 3000);
    failing = false;
    writer.appendEvent(info, text('after'), 'inv');
    expected.push('after');
    await writer.drainPendingWrites(info.sessionId);
  } finally {
    restore();
  }
  assert.equal((await writer.readBufferedSnapshot(info)).events.length, 0);
  const live = await lines(join(directory, 'events.live.jsonl'));
  assert.deepEqual(contents(live), expected);
  assert.ok(
    live.every((entry, index) => index === 0 || entry.eventNo > live[index - 1].eventNo),
    'live lines keep their append order',
  );
  await writer.flush(info);
  const sealed = await lines(join(directory, 'events.jsonl'));
  assert.deepEqual(contents(sealed), expected);
  assert.deepEqual(
    sealed.map((entry) => entry.eventNo),
    expected.map((_, index) => index),
  );
});

test('an unwritten append is visible to invocation-index reads', async (t) => {
  const { writer } = await setUp(t, 'unwritten-visible');
  const edit = (path) =>
    writer.appendEvent(info, { type: 'tool_use', toolName: 'Edit', toolInput: { file_path: path } }, 'inv');
  edit('src/written.ts');
  await writer.drainPendingWrites(info.sessionId);
  const restore = mockFs(t, {
    appendFile: async (path, data, ...rest) => {
      if (String(data).includes('src/unwritten.ts'))
        throw Object.assign(new Error('fixture disk full'), { code: 'ENOSPC' });
      return original.appendFile(path, data, ...rest);
    },
  });
  try {
    edit('src/unwritten.ts');
    await writer.drainPendingWrites(info.sessionId);
    const files = await writer.getFilesTouched(info.sessionId, { threadId: info.threadId, catId: info.catId });
    assert.deepEqual(files.map((file) => file.path).sort(), ['src/unwritten.ts', 'src/written.ts']);
  } finally {
    restore();
  }
});
