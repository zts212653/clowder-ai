import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { TranscriptWriter } from '../dist/domains/cats/services/session/TranscriptWriter.js';

// Failed and given-back live appends: the live file plus the unwritten appends must stay the
// session's complete ordered record, with each event exactly once.

const info = { sessionId: 'session', threadId: 'thread', catId: 'cat', seq: 0 };
const original = { appendFile: fs.appendFile, readFile: fs.readFile, writeFile: fs.writeFile };

async function setUp(t, name) {
  const root = await fs.mkdtemp(join(tmpdir(), `transcript-append-failure-${name}-`));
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
const numbered = (events) => events.map((entry) => [entry.eventNo, entry.event.content]);

test('a durable append that fails while seal reads is left out, and the next line is published once', async (t) => {
  const { writer, directory } = await setUp(t, 'durable-during-seal');
  writer.appendEvent(info, text('a'), 'inv');
  await writer.drainPendingWrites(info.sessionId);
  let failDurable = true;
  let armed = false;
  const restore = mockFs(t, {
    appendFile: async (path, data, ...rest) => {
      if (String(data).includes('"slow"')) await sleep(30);
      if (failDurable && String(data).includes('"durable-D"')) {
        failDurable = false;
        throw Object.assign(new Error('fixture transient EIO'), { code: 'EIO' });
      }
      return original.appendFile(path, data, ...rest);
    },
    readFile: async (path, ...rest) => {
      if (armed && String(path).endsWith('events.live.jsonl')) {
        armed = false;
        await sleep(50); // D fails and F is written while the seal reads
      }
      return original.readFile(path, ...rest);
    },
  });
  let durable;
  try {
    writer.appendEvent(info, text('slow'), 'inv');
    armed = true;
    const sealing = writer.flush(info);
    durable = writer.appendDurableEvent(info, text('durable-D'), 'inv').catch((error) => error.code);
    writer.appendEvent(info, text('F'), 'inv');
    await sealing;
  } finally {
    restore();
  }
  assert.equal(await durable, 'EIO');
  assert.deepEqual(numbered(await lines(join(directory, 'events.jsonl'))), [
    [0, 'a'],
    [1, 'slow'],
    [2, 'F'],
  ]);
});

for (const when of ['while seal writes the archive', 'after seal wrote the archive']) {
  test(`a durable append given back ${when} is not in the archive`, async (t) => {
    const { writer, directory } = await setUp(t, `durable-${when.replaceAll(' ', '-')}`);
    writer.appendEvent(info, text('a'), 'inv');
    await writer.drainPendingWrites(info.sessionId);
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    let durable;
    const restore = mockFs(t, {
      readFile: async (path, ...rest) => {
        const content = await original.readFile(path, ...rest);
        if (!durable && String(path).endsWith('events.live.jsonl')) {
          // Both arrive after seal read the live file; D's write fails once the archive is written.
          durable = writer.appendDurableEvent(info, text('durable-D'), 'inv').catch((error) => error.code);
          writer.appendEvent(info, text('F'), 'inv');
        }
        return content;
      },
      appendFile: async (path, data, ...rest) => {
        if (String(data).includes('"durable-D"')) {
          await gate;
          if (when.startsWith('after')) await sleep(20);
          throw Object.assign(new Error('fixture transient EIO'), { code: 'EIO' });
        }
        return original.appendFile(path, data, ...rest);
      },
      writeFile: async (path, ...rest) => {
        const last = when.startsWith('after') ? 'digest.extractive.json' : '.events.';
        if (String(path).includes(join(directory, last))) release();
        return original.writeFile(path, ...rest);
      },
    });
    try {
      await writer.flush(info, { createdAt: 1, sealedAt: 2 });
    } finally {
      restore();
    }
    assert.equal(await durable, 'EIO');
    assert.deepEqual(numbered(await lines(join(directory, 'events.jsonl'))), [
      [0, 'a'],
      [1, 'F'],
    ]);
    await assert.rejects(fs.stat(join(directory, 'events.live.jsonl')), { code: 'ENOENT' });
  });
}

test('a given-back durable append leaves no gap in read or sealed numbering', async (t) => {
  const { writer, directory } = await setUp(t, 'numbering');
  writer.appendEvent(info, text('a'), 'inv');
  const restore = mockFs(t, {
    appendFile: async (path, data, ...rest) => {
      if (String(data).includes('"durable-D"')) throw Object.assign(new Error('fixture EIO'), { code: 'EIO' });
      return original.appendFile(path, data, ...rest);
    },
  });
  try {
    await assert.rejects(writer.appendDurableEvent(info, text('durable-D'), 'inv'), { code: 'EIO' });
    writer.appendEvent(info, text('F'), 'inv');
    await writer.drainPendingWrites(info.sessionId);
  } finally {
    restore();
  }
  assert.equal(writer.getEventCount(info.sessionId), 2);
  assert.deepEqual(numbered(await writer.readActiveEvents(info)), [
    [0, 'a'],
    [1, 'F'],
  ]);
  await writer.flush(info);
  assert.deepEqual(numbered(await lines(join(directory, 'events.jsonl'))), [
    [0, 'a'],
    [1, 'F'],
  ]);
});

for (const landed of ['the whole line', 'the line without its newline']) {
  test(`a failed append that wrote ${landed} is recorded once after its retry`, async (t) => {
    const { writer, directory } = await setUp(t, landed.replaceAll(' ', '-'));
    let failed = 0;
    const restore = mockFs(t, {
      appendFile: async (path, data, ...rest) => {
        const line = String(data);
        if (failed === 0 && line.includes('"second"')) {
          failed += 1;
          // e.g. close() fails after the write, or ENOSPC exactly at the newline
          await original.appendFile(path, landed === 'the whole line' ? line : line.slice(0, -1), ...rest);
          throw Object.assign(new Error('fixture write failed after the record'), { code: 'EIO' });
        }
        return original.appendFile(path, data, ...rest);
      },
    });
    try {
      for (const content of ['first', 'second', 'third']) writer.appendEvent(info, text(content), 'inv');
      await writer.drainPendingWrites(info.sessionId);
    } finally {
      restore();
    }
    assert.equal(failed, 1);
    const live = join(directory, 'events.live.jsonl');
    assert.deepEqual(contents(await lines(live)), ['first', 'second', 'third']);
    assert.deepEqual(contents(await writer.readActiveEvents(info)), ['first', 'second', 'third']);
    await writer.flush(info);
    assert.deepEqual(contents(await lines(join(directory, 'events.jsonl'))), ['first', 'second', 'third']);
  });
}

test('a given-back durable append whose record reached the disk is not sealed', async (t) => {
  const { writer, directory } = await setUp(t, 'durable-landed');
  writer.appendEvent(info, text('a'), 'inv');
  const restore = mockFs(t, {
    appendFile: async (path, data, ...rest) => {
      if (String(data).includes('"durable-D"')) {
        await original.appendFile(path, data, ...rest);
        throw Object.assign(new Error('fixture close failed'), { code: 'EIO' });
      }
      return original.appendFile(path, data, ...rest);
    },
  });
  try {
    await assert.rejects(writer.appendDurableEvent(info, text('durable-D'), 'inv'), { code: 'EIO' });
    writer.appendEvent(info, text('F'), 'inv');
    await writer.flush(info);
  } finally {
    restore();
  }
  assert.deepEqual(contents(await lines(join(directory, 'events.jsonl'))), ['a', 'F']);
});

test('when a failed append cannot be cut back, its retry preserves the next record', async (t) => {
  const { writer, directory } = await setUp(t, 'no-cut-back');
  let failed = false;
  const restore = mockFs(t, {
    appendFile: async (path, data, ...rest) => {
      if (!failed && String(data).includes('"second"')) {
        failed = true;
        await original.appendFile(path, String(data).slice(0, 25), ...rest);
        throw Object.assign(new Error('fixture disk full'), { code: 'ENOSPC' });
      }
      return original.appendFile(path, data, ...rest);
    },
    truncate: async () => {
      throw Object.assign(new Error('fixture truncate failed'), { code: 'EIO' });
    },
  });
  try {
    for (const content of ['first', 'second', 'third']) writer.appendEvent(info, text(content), 'inv');
    await writer.drainPendingWrites(info.sessionId);
  } finally {
    restore();
  }
  assert.deepEqual(contents(await writer.readActiveEvents(info)), ['first', 'second', 'third']);
  await writer.flush(info);
  assert.deepEqual(numbered(await lines(join(directory, 'events.jsonl'))), [
    [0, 'first'],
    [1, 'second'],
    [2, 'third'],
  ]);
});

test('an append whose live line cannot be built is skipped and later lines keep flowing', async (t) => {
  // In production this is an event close to the maximum string length; a BigInt
  // invocation id, which JSON cannot encode, stands in for it.
  const { writer, directory } = await setUp(t, 'unbuildable');
  writer.appendEvent(info, text('a'), 'inv');
  writer.appendEvent(info, text('unbuildable'), 10n);
  writer.appendEvent(info, text('b'), 'inv');
  await writer.drainPendingWrites(info.sessionId);
  assert.deepEqual(contents(await lines(join(directory, 'events.live.jsonl'))), ['a', 'b']);
  await writer.flush(info);
  assert.deepEqual(numbered(await lines(join(directory, 'events.jsonl'))), [
    [0, 'a'],
    [1, 'b'],
  ]);
});

test('a live file read error cannot replace the persisted prefix with the unwritten suffix', async (t) => {
  const { writer, directory } = await setUp(t, 'locked-read');
  const live = join(directory, 'events.live.jsonl');
  writer.appendEvent(info, text('persisted'), 'inv');
  await writer.drainPendingWrites(info.sessionId);

  let release;
  try {
    if (process.platform === 'win32') {
      // Windows permits deletion of this handle's file, while refusing other reads and writes.
      const holder = spawn(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          "$ErrorActionPreference='Stop'; $f=[IO.File]::Open($env:TRANSCRIPT_LOCK_FILE,'Open','Read','Delete'); " +
            "[Console]::WriteLine('locked'); [void][Console]::ReadLine(); $f.Dispose()",
        ],
        { env: { ...process.env, TRANSCRIPT_LOCK_FILE: live }, windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] },
      );
      const closed = once(holder, 'close');
      release = async () => {
        holder.stdin.end('\n');
        await closed;
      };
      const ready = await Promise.race([once(holder.stdout, 'data').then(([data]) => String(data).trim()), closed]);
      assert.equal(ready, 'locked');
    } else {
      const locked =
        (originalMethod) =>
        (path, ...args) => {
          if (path === live)
            return Promise.reject(Object.assign(new Error('fixture sharing violation'), { code: 'EBUSY' }));
          return originalMethod(path, ...args);
        };
      release = mockFs(t, { appendFile: locked(original.appendFile), readFile: locked(original.readFile) });
    }
    writer.appendEvent(info, text('unwritten'), 'inv');
    await writer.drainPendingWrites(info.sessionId);
    await assert.rejects(writer.flush(info), { code: 'EBUSY' });
    await assert.rejects(fs.stat(join(directory, 'events.jsonl')), { code: 'ENOENT' });
  } finally {
    await release?.();
  }
  assert.deepEqual(contents(await lines(live)), ['persisted']);
  await writer.flush(info);
  assert.deepEqual(contents(await lines(join(directory, 'events.jsonl'))), ['persisted', 'unwritten']);
});

for (const [ending, landed] of [
  ['complete line', (bytes) => bytes],
  ['missing newline', (bytes) => bytes.subarray(0, -1)],
  ['partial UTF-8 character', (bytes) => bytes.subarray(0, bytes.indexOf('猫') + 1)],
]) {
  test(`retry resumes after a failed truncate with a ${ending}`, async (t) => {
    const { writer, directory } = await setUp(t, 'failed-truncate');
    let failed = false;
    const restore = mockFs(t, {
      appendFile: async (path, data, ...rest) => {
        if (!failed && String(data).includes('猫')) {
          failed = true;
          await original.appendFile(path, landed(Buffer.from(data)), ...rest);
          throw Object.assign(new Error('fixture write failed'), { code: 'EIO' });
        }
        return original.appendFile(path, data, ...rest);
      },
      truncate: async () => {
        throw Object.assign(new Error('fixture truncate blocked'), { code: 'EBUSY' });
      },
    });
    try {
      for (const value of ['first', '猫', 'last']) writer.appendEvent(info, text(value), 'inv');
      await writer.drainPendingWrites(info.sessionId);
    } finally {
      restore();
    }
    assert.ok(failed);
    const expected = ['first', '猫', 'last'];
    assert.deepEqual(contents(await lines(join(directory, 'events.live.jsonl'))), expected);
    await writer.flush(info);
    assert.deepEqual(contents(await lines(join(directory, 'events.jsonl'))), expected);
  });
}
