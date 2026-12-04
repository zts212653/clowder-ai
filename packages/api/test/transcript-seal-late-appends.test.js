import assert from 'node:assert/strict';
import nativeFs from 'node:fs';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { TranscriptReader } from '../dist/domains/cats/services/session/TranscriptReader.js';
import { TranscriptWriter } from '../dist/domains/cats/services/session/TranscriptWriter.js';
import { TranscriptInvocationReader } from '../dist/domains/cats/services/session/transcript-index/TranscriptInvocationReader.js';

// Appends for a session that is being sealed: request-generation lifecycle events fall back to
// the sealing session, and PreCompact / unseal replacement seals do not wait for the invocation.
// Each test makes the append land in the unfavorable order: after seal took what was unwritten,
// and for "read" after it had already captured the live file.

const info = { sessionId: 'session', threadId: 'thread', catId: 'cat', seq: 0 };

async function setUp(t, name) {
  const root = await fs.mkdtemp(join(tmpdir(), `transcript-seal-late-${name}-`));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const directory = join(root, 'threads', info.threadId, info.catId, 'sessions', info.sessionId);
  return {
    writer: new TranscriptWriter({ dataDir: root }),
    reader: new TranscriptReader({ dataDir: root }),
    root,
    directory,
  };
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

for (const phase of ['read', 'mkdir', 'publish', 'digest']) {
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
        if (phase === 'digest' && String(path).startsWith(join(directory, 'digest.extractive.json.'))) arrive();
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

for (const reopened of [false, true]) {
  test(`sealed pagination recovers every append after a busy seal, including after restart (reopened=${reopened})`, async (t) => {
    const { writer, reader, directory, root } = await setUp(t, `busy-${reopened}`);
    const append = (content) => writer.appendEvent(info, { type: 'text', content }, content);
    const expected = [];
    if (reopened) {
      append('previous');
      await writer.flush(info, { createdAt: 1, sealedAt: 2 });
      expected.push('previous');
    }
    append('initial');
    expected.push('initial');
    await writer.drainPendingWrites(info.sessionId);
    let rounds = 0;
    t.mock.method(fs, 'writeFile', async (path, ...rest) => {
      if (String(path).startsWith(join(directory, '.events.'))) {
        const content = `late-${++rounds}`;
        append(content);
        expected.push(content);
      }
      return original.writeFile(path, ...rest);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(writer.flush(info, { createdAt: 1, sealedAt: 3 }), /still receiving appends/);
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
    assert.equal(rounds, 3);
    await writer.drainPendingWrites(info.sessionId);
    const session = { id: info.sessionId, threadId: info.threadId, catId: info.catId, seq: 0, status: 'sealed' };
    const restarted = new TranscriptInvocationReader(reader);
    const first = await restarted.readEvents(session, { limit: 2 });
    const rest = await restarted.readEvents(session, { cursor: first.nextCursor.eventNo, limit: 10 });
    const list = await restarted.list([session], 20);
    assert.equal(list.total, expected.length);
    assert.equal(first.total, expected.length);
    assert.equal(rest.total, expected.length);
    assert.deepEqual(
      [...first.events, ...rest.events].map((event) => event.event.content),
      expected,
    );
    assert.deepEqual(
      (await reader.readAllEvents(info.sessionId, info.threadId, info.catId)).map((event) => event.event.content),
      expected,
    );

    await new TranscriptWriter({ dataDir: root }).flush(info, { createdAt: 1, sealedAt: 4 });
    const archive = await lines(join(directory, 'events.jsonl'));
    assert.deepEqual(
      archive.map((event) => event.event.content),
      expected,
    );
    assert.deepEqual(
      archive.map((event) => event.eventNo),
      expected.map((_, n) => n),
    );
    assert.equal(JSON.parse(await fs.readFile(join(directory, 'index.json'), 'utf8')).eventCount, expected.length);
    const digest = await reader.readDigest(info.sessionId, info.threadId, info.catId);
    assert.equal(digest.time.sealedAt, 4);
    assert.deepEqual(
      digest.recentMessages.map((message) => message.content),
      expected.slice(-digest.recentMessages.length),
    );
    await assert.rejects(fs.stat(join(directory, 'events.live.jsonl')), { code: 'ENOENT' });
  });
}

for (const [sidecar, reopened] of [
  ['index.json', false],
  ['events.jsonl', true],
  ['digest.extractive.json', true],
]) {
  test(`a failed ${sidecar} rename preserves sealed pagination and suppresses stale digest`, async (t) => {
    const { writer, reader, directory, root } = await setUp(t, `rename-${sidecar}`);
    const expected = [];
    const append = (content) => {
      writer.appendEvent(info, { type: 'text', content }, content);
      expected.push(content);
    };
    if (reopened) {
      append('previous');
      await writer.flush(info, { createdAt: 1, sealedAt: 2 });
    }
    for (const content of ['a', 'b', 'c']) append(content);
    await writer.drainPendingWrites(info.sessionId);

    const rename = nativeFs.renameSync;
    const lock = t.mock.method(nativeFs, 'renameSync', (source, destination) => {
      if (destination === join(directory, sidecar))
        throw Object.assign(new Error('sharing violation'), { code: 'EBUSY' });
      return rename(source, destination);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(writer.flush(info, { createdAt: 1, sealedAt: 3 }), { code: 'EBUSY' });
    } finally {
      lock.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(await reader.readDigest(info.sessionId, info.threadId, info.catId), null);
    const first = await reader.readEvents(info.sessionId, info.threadId, info.catId, undefined, 1);
    const rest = await reader.readEvents(info.sessionId, info.threadId, info.catId, first.nextCursor, 10);
    assert.equal(first.total, expected.length);
    assert.equal(rest.total, expected.length);
    assert.deepEqual(
      [...first.events, ...rest.events].map((e) => e.event.content),
      expected,
    );
    await new TranscriptWriter({ dataDir: root }).flush(info, { createdAt: 1, sealedAt: 4 });
    assert.equal((await reader.readDigest(info.sessionId, info.threadId, info.catId)).time.sealedAt, 4);
    assert.equal(JSON.parse(await fs.readFile(join(directory, 'index.json'), 'utf8')).eventCount, expected.length);
    assert.deepEqual(
      (await lines(join(directory, 'events.jsonl'))).map((e) => e.event.content),
      expected,
    );
  });
}

test('a restart keeps the full published prefix and only appends excess live copies after a failed cleanup', async (t) => {
  const { root, directory, reader, writer } = await setUp(t, 'locked-cleanup');
  const event = (content) => ({ type: 'text', content });
  const write = (owner, content) => owner.appendEvent(info, event(content), 'inv');
  t.mock.method(Date, 'now', () => 12345);
  for (const content of ['A', 'A', 'B']) write(writer, content);
  await writer.drainPendingWrites();
  const rm = nativeFs.rmSync;
  const removeLock = t.mock.method(nativeFs, 'rmSync', (path, ...args) => {
    if (path === join(directory, 'events.live.jsonl')) throw Object.assign(new Error('locked live'), { code: 'EBUSY' });
    return rm(path, ...args);
  });
  const appendLock = t.mock.method(fs, 'appendFile', async (path, data, ...args) => {
    if (String(data).includes('"content":"C"')) throw Object.assign(new Error('full disk'), { code: 'ENOSPC' });
    return original.appendFile(path, data, ...args);
  });
  syncBuiltinESMExports();
  try {
    write(writer, 'C');
    await writer.drainPendingWrites();
    await assert.rejects(writer.flush(info), { code: 'EBUSY' });
  } finally {
    removeLock.mock.restore();
    appendLock.mock.restore();
    syncBuiltinESMExports();
  }
  const archive = join(directory, 'events.jsonl');
  const contents = (rows) => rows.map((row) => row.event.content);
  assert.deepEqual(contents(await lines(archive)), ['A', 'A', 'B', 'C']);
  assert.deepEqual(contents(await lines(join(directory, 'events.live.jsonl'))), ['A', 'A', 'B']);
  const restarted = new TranscriptWriter({ dataDir: root });
  for (const content of ['D', 'A']) write(restarted, content);
  await restarted.drainPendingWrites();
  const expected = ['A', 'A', 'B', 'C', 'D', 'A'];
  assert.deepEqual(contents(await reader.readAllEvents(info.sessionId, info.threadId, info.catId)), expected);
  await restarted.flush(info);
  const sealed = await lines(archive);
  assert.deepEqual(contents(sealed), expected);
  assert.deepEqual(
    sealed.map((row) => row.eventNo),
    [0, 1, 2, 3, 4, 5],
  );
});
