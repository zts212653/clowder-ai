import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import nativeFs from 'node:fs';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { getEventAuditLog } from '../dist/domains/cats/services/orchestration/EventAuditLog.js';
import { SessionSealer } from '../dist/domains/cats/services/session/SessionSealer.js';
import { TranscriptReader } from '../dist/domains/cats/services/session/TranscriptReader.js';
import { TranscriptWriter } from '../dist/domains/cats/services/session/TranscriptWriter.js';
import { TranscriptInvocationReader } from '../dist/domains/cats/services/session/transcript-index/TranscriptInvocationReader.js';

import { SessionChainStore } from '../dist/domains/cats/services/stores/ports/SessionChainStore.js';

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

for (const share of ['Delete', 'ReadWrite']) {
  test(
    `Windows partial seal recovers through a normal reader with ${share} sharing`,
    { skip: process.platform !== 'win32' },
    async (t) => {
      const { root, writer } = await setUp(t, 'partial-seal');
      const store = new SessionChainStore();
      const record = store.create({ threadId: 'thread', catId: 'cat', userId: 'user', cliSessionId: 'cli' });
      const session = { ...info, sessionId: record.id };
      const args = [record.id, record.threadId, record.catId];
      const sealer = new SessionSealer(store, writer);
      t.mock.method(getEventAuditLog(), 'append', async () => {});
      let hooks = 0;
      sealer.registerPostSealHook(async () => {
        hooks++;
      });
      writer.appendEvent(session, { type: 'text', content: 'A' }, 'inv');
      await writer.drainPendingWrites(record.id);
      const directory = join(root, 'threads', session.threadId, session.catId, 'sessions', record.id);
      const holder = spawn(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          "$ErrorActionPreference='Stop'; $f=[IO.File]::Open($env:TRANSCRIPT_LOCK_FILE,'Open','Read',$env:TRANSCRIPT_SHARE); " +
            "[Console]::WriteLine('locked'); [void][Console]::ReadLine(); $f.Dispose()",
        ],
        {
          env: { ...process.env, TRANSCRIPT_LOCK_FILE: join(directory, 'events.live.jsonl'), TRANSCRIPT_SHARE: share },
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'inherit'],
        },
      );
      const closed = once(holder, 'close');
      // A fresh writer has none of the first owner's buffered events.
      const restartedSealer = new SessionSealer(store, new TranscriptWriter({ dataDir: root }));
      const reader = new TranscriptReader({
        dataDir: root,
        recoverPendingSeal: (id) => restartedSealer.recoverPendingTranscript(id),
      });
      try {
        assert.equal(
          await Promise.race([once(holder.stdout, 'data').then(([s]) => String(s).trim()), closed]),
          'locked',
        );
        writer.appendEvent(session, { type: 'text', content: 'B' }, 'inv');
        await writer.drainPendingWrites(record.id);
        assert.equal((await sealer.requestSeal({ sessionId: record.id, reason: 'manual' })).accepted, true);
        const sealed = await sealer.finalize({ sessionId: record.id });
        assert.deepEqual(sealed, { sealed: true, clean: share === 'ReadWrite' });
        assert.equal(store.get(record.id).status, 'sealed');
        if (share === 'ReadWrite') {
          // Archive, index and digest published successfully even while live cannot be deleted.
          assert.ok(await reader.readDigest(...args));
        } else {
          assert.equal(await reader.readDigest(...args), null);
        }
      } finally {
        holder.stdin.end('\n');
        await closed;
      }
      const [events, digest] = await Promise.all([reader.readAllEvents(...args), reader.readDigest(...args)]);
      assert.deepEqual(
        events.map((e) => e.event.content),
        ['A', 'B'],
      );
      assert.equal(digest.time.sealedAt, store.get(record.id).sealedAt);
      assert.equal(JSON.parse(await fs.readFile(join(directory, 'index.json'), 'utf8')).eventCount, 2);
      assert.equal(hooks, 1);
      await assert.rejects(fs.stat(join(directory, '.seal-pending')), { code: 'ENOENT' });
    },
  );
}

test('a reader shares the in-flight transcript publication after finalize times out', async (t) => {
  const { root, writer } = await setUp(t, 'timed-out-publish');
  const store = new SessionChainStore();
  const record = store.create({ threadId: 'thread', catId: 'cat', userId: 'user', cliSessionId: 'cli' });
  const session = { ...info, sessionId: record.id };
  t.mock.method(getEventAuditLog(), 'append', async () => {});
  const sealer = new SessionSealer(store, writer, undefined, undefined, undefined, { finalizeTimeoutMs: 100 });
  const reader = new TranscriptReader({
    dataDir: root,
    recoverPendingSeal: (id) => sealer.recoverPendingTranscript(id),
  });
  writer.appendEvent(session, { type: 'text', content: 'A' }, 'inv');
  await writer.drainPendingWrites(record.id);
  await sealer.requestSeal({ sessionId: record.id, reason: 'manual' });
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const joined = Promise.withResolvers();
  const operations = [];
  const originalFlush = writer.flush.bind(writer);
  t.mock.method(writer, 'flush', (...args) => {
    const operation = originalFlush(...args);
    operations.push(operation);
    if (operations.length === 2) joined.resolve();
    return operation;
  });
  const writing = t.mock.method(fs, 'writeFile', async (path, ...rest) => {
    if (String(path).includes('.events.')) {
      entered.resolve();
      await release.promise;
    }
    return original.writeFile(path, ...rest);
  });
  syncBuiltinESMExports();
  try {
    const sealing = sealer.finalize({ sessionId: record.id });
    await entered.promise;
    assert.deepEqual(await sealing, { sealed: true, clean: false });
    const whileStuck = reader.readDigest(record.id, record.threadId, record.catId);
    await joined.promise;
    assert.equal(await whileStuck, null);
    release.resolve();
    await operations[0];
    assert.ok(await reader.readDigest(record.id, record.threadId, record.catId));
    assert.equal(operations[0], operations[1]);
  } finally {
    release.resolve();
    writing.mock.restore();
    syncBuiltinESMExports();
  }
});

for (const firstLanded of ['partial UTF-8', 'complete line']) {
  test(`restarted seal restores two failure boundaries in order after a ${firstLanded}`, async (t) => {
    const { root, writer } = await setUp(t, 'two-tail-boundaries');
    const store = new SessionChainStore();
    const record = store.create({ threadId: 'thread', catId: 'cat', userId: 'user', cliSessionId: 'cli' });
    store.update(record.id, { status: 'sealed', sealedAt: 2 });
    const sealer = new SessionSealer(store, writer);
    const reader = new TranscriptReader({
      dataDir: root,
      recoverPendingSeal: (id) => sealer.recoverPendingTranscript(id),
    });
    const directory = reader.getSessionDir(record.threadId, record.catId, record.id);
    await fs.mkdir(directory, { recursive: true });
    const line = (content, eventNo) =>
      JSON.stringify({
        v: 1,
        t: 1,
        threadId: record.threadId,
        catId: record.catId,
        sessionId: record.id,
        invocationId: 'inv',
        eventNo,
        event: { type: 'text', content },
      });
    const a = Buffer.from(line('A', 0) + '\n');
    const b = Buffer.from(line('B猫', 1));
    const landed = firstLanded === 'partial UTF-8' ? b.subarray(0, b.indexOf('猫') + 1) : b;
    // After the first restart D was written in full, before E and F hit the second lock.
    const live = Buffer.concat([a, landed, Buffer.from('\n' + line('D', 0) + '\n')]);
    await fs.writeFile(join(directory, 'events.live.jsonl'), live);
    await fs.writeFile(
      join(directory, '.seal-pending'),
      JSON.stringify([
        { offset: a.length, line: b.toString() },
        { offset: a.length, line: line('C', 2) },
        { offset: live.length, line: line('E', 1) },
        { offset: live.length, line: line('F', 2) },
      ]),
    );
    const events = await reader.readAllEvents(record.id, record.threadId, record.catId);
    assert.deepEqual(
      events.map((row) => row.event.content),
      ['A', 'B猫', 'C', 'D', 'E', 'F'],
    );
    assert.deepEqual(
      events.map((row) => row.eventNo),
      [0, 1, 2, 3, 4, 5],
    );
  });
}
