import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { TranscriptWriter } from '../dist/domains/cats/services/session/TranscriptWriter.js';

// Appends for a session that is being sealed: request-generation lifecycle events fall back to
// the sealing session, and PreCompact / unseal replacement seals do not wait for the invocation.
// Each test makes the append land in the unfavorable order: after seal took what was unwritten,
// and for "read" after it had already captured the live file.

const info = { sessionId: 'session', threadId: 'thread', catId: 'cat', seq: 0 };

async function setUp(t, name) {
  const root = await fs.mkdtemp(join(tmpdir(), `transcript-seal-late-${name}-`));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const directory = join(root, 'threads', info.threadId, info.catId, 'sessions', info.sessionId);
  return { writer: new TranscriptWriter({ dataDir: root }), directory };
}

async function lines(path) {
  return (await fs.readFile(path, 'utf8'))
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
}

const original = {
  readFile: fs.readFile,
  mkdir: fs.mkdir,
  writeFile: fs.writeFile,
  appendFile: fs.appendFile,
  unlink: fs.unlink,
};

for (const phase of ['read', 'mkdir', 'publish']) {
  for (const kind of ['best-effort', 'durable']) {
    test(`a ${kind} append that arrives at seal's ${phase} step is in the archive`, async (t) => {
      const { writer, directory } = await setUp(t, `${phase}-${kind}`);
      for (const content of ['a', 'b', 'c']) writer.appendEvent(info, { type: 'text', content }, 'inv');
      await writer.drainPendingWrites(info.sessionId);
      let sealing = false;
      let late;
      const arrive = () => {
        if (late || !sealing) return;
        const event = { type: 'text', content: 'late' };
        late =
          kind === 'durable'
            ? writer.appendDurableEvent(info, event, 'inv').then(() => 'resolved')
            : Promise.resolve(writer.appendEvent(info, event, 'inv')).then(() => 'appended');
      };
      t.mock.method(fs, 'readFile', async (path, ...rest) => {
        const content = await original.readFile(path, ...rest);
        if (phase === 'read' && String(path).endsWith('events.live.jsonl')) arrive();
        return content;
      });
      t.mock.method(fs, 'mkdir', async (path, ...rest) => {
        if (phase === 'mkdir' && path === directory) arrive();
        return original.mkdir(path, ...rest);
      });
      t.mock.method(fs, 'writeFile', async (path, ...rest) => {
        if (phase === 'publish' && String(path).startsWith(join(directory, '.events.'))) arrive();
        return original.writeFile(path, ...rest);
      });
      syncBuiltinESMExports();
      try {
        sealing = true;
        await writer.flush(info, { createdAt: 1, sealedAt: 2 });
        sealing = false;
        assert.ok(late, 'the append must arrive while the seal runs');
        assert.equal(await late, kind === 'durable' ? 'resolved' : 'appended');
        await writer.drainPendingWrites(info.sessionId);
      } finally {
        t.mock.restoreAll();
        syncBuiltinESMExports();
      }
      assert.deepEqual(
        (await lines(join(directory, 'events.jsonl'))).map((entry) => [entry.eventNo, entry.event.content]),
        [
          [0, 'a'],
          [1, 'b'],
          [2, 'c'],
          [3, 'late'],
        ],
      );
      await assert.rejects(fs.stat(join(directory, 'events.live.jsonl')), { code: 'ENOENT' });
    });
  }
}

test('an append whose line lands after seal captured the live file is in the archive', async (t) => {
  const { writer, directory } = await setUp(t, 'after-capture');
  writer.appendEvent(info, { type: 'text', content: 'a' }, 'inv');
  await writer.drainPendingWrites(info.sessionId);
  let armed = false;
  t.mock.method(fs, 'appendFile', async (path, data, ...rest) => {
    if (String(data).includes('"slow"')) await sleep(30);
    return original.appendFile(path, data, ...rest);
  });
  t.mock.method(fs, 'readFile', async (path, ...rest) => {
    if (!armed || !String(path).endsWith('events.live.jsonl')) return original.readFile(path, ...rest);
    armed = false;
    const content = await original.readFile(path, ...rest);
    await sleep(50); // the pending line lands now, after the content was captured
    return content;
  });
  syncBuiltinESMExports();
  try {
    writer.appendEvent(info, { type: 'text', content: 'slow' }, 'inv');
    armed = true;
    const sealing = writer.flush(info);
    writer.appendEvent(info, { type: 'text', content: 'X' }, 'inv');
    await sealing;
    assert.equal(armed, false);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  assert.deepEqual(
    (await lines(join(directory, 'events.jsonl'))).map((entry) => entry.event.content),
    ['a', 'slow', 'X'],
  );
});

test('an append that arrives while seal removes the live file is written to a new live file', async (t) => {
  const { writer, directory } = await setUp(t, 'during-removal');
  for (const content of ['a', 'b']) writer.appendEvent(info, { type: 'text', content }, 'inv');
  await writer.drainPendingWrites(info.sessionId);
  const live = join(directory, 'events.live.jsonl');
  let arrived = false;
  t.mock.method(fs, 'unlink', async (path, ...rest) => {
    if (!arrived && path === live) {
      arrived = true;
      writer.appendEvent(info, { type: 'text', content: 'after' }, 'inv');
    }
    return original.unlink(path, ...rest);
  });
  syncBuiltinESMExports();
  try {
    await writer.flush(info, { createdAt: 1, sealedAt: 2 });
    await writer.drainPendingWrites(info.sessionId);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  assert.ok(arrived);
  assert.deepEqual(
    (await lines(join(directory, 'events.jsonl'))).map((entry) => entry.event.content),
    ['a', 'b'],
  );
  // Like any append after the seal, it is not deleted; it is not in this archive either.
  assert.deepEqual(
    (await lines(live)).map((entry) => entry.event.content),
    ['after'],
  );
  writer.appendEvent(info, { type: 'text', content: 'later' }, 'inv');
  await writer.drainPendingWrites(info.sessionId);
  assert.deepEqual(
    (await lines(live)).map((entry) => entry.event.content),
    ['after', 'later'],
  );
});

test('a later append waits behind an append that arrived during the removal, also when that one fails', async (t) => {
  // One writer owns the new live file: a second one could cut its own failed write back over the other's line.
  const { writer, directory } = await setUp(t, 'behind-removal');
  writer.appendEvent(info, { type: 'text', content: 'a' }, 'inv');
  await writer.drainPendingWrites(info.sessionId);
  const live = join(directory, 'events.live.jsonl');
  let arrived = false;
  let failed = false;
  t.mock.method(fs, 'unlink', async (path, ...rest) => {
    if (!arrived && path === live) {
      arrived = true;
      writer.appendEvent(info, { type: 'text', content: 'after' }, 'inv');
    }
    return original.unlink(path, ...rest);
  });
  t.mock.method(fs, 'appendFile', async (path, data, ...rest) => {
    if (!failed && String(data).includes('"after"')) {
      failed = true;
      await sleep(50);
      throw Object.assign(new Error('fixture transient EIO'), { code: 'EIO' });
    }
    return original.appendFile(path, data, ...rest);
  });
  syncBuiltinESMExports();
  try {
    await writer.flush(info, { createdAt: 1, sealedAt: 2 });
    writer.appendEvent(info, { type: 'text', content: 'later' }, 'inv');
    await writer.drainPendingWrites(info.sessionId);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  assert.ok(failed);
  assert.deepEqual(
    (await lines(live)).map((entry) => entry.event.content),
    ['after', 'later'],
  );
});

test('a seal that keeps receiving appends stops and keeps the later ones on disk', async (t) => {
  const { writer, directory } = await setUp(t, 'stream');
  for (const content of ['a', 'b']) writer.appendEvent(info, { type: 'text', content }, 'inv');
  await writer.drainPendingWrites(info.sessionId);
  let arrivals = 0;
  t.mock.method(fs, 'writeFile', async (path, ...rest) => {
    if (String(path).startsWith(join(directory, '.events.'))) {
      arrivals += 1;
      writer.appendEvent(info, { type: 'text', content: `late-${arrivals}` }, 'inv');
    }
    return original.writeFile(path, ...rest);
  });
  syncBuiltinESMExports();
  try {
    await writer.flush(info, { createdAt: 1, sealedAt: 2 });
    await writer.drainPendingWrites(info.sessionId);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  const all = ['a', 'b', ...Array.from({ length: arrivals }, (_, n) => `late-${n + 1}`)];
  const sealed = (await lines(join(directory, 'events.jsonl'))).map((entry) => entry.event.content);
  assert.ok(arrivals >= 2, 'later rounds publish what arrived during the earlier ones');
  assert.deepEqual(sealed, all.slice(0, sealed.length), 'the archive is a prefix of the record');
  assert.equal(sealed.length, all.length - 1, 'only the last round left an append behind');
  assert.deepEqual(
    (await lines(join(directory, 'events.live.jsonl'))).map((entry) => entry.event.content),
    all,
    'the live file still holds the complete record',
  );
  assert.deepEqual(
    (await writer.readActiveEvents(info)).map((entry) => entry.event.content),
    all,
  );
});
