import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ThreadStore } from '../../../dist/domains/cats/services/stores/ports/ThreadStore.js';
import { withPluginCallContext } from '../../../dist/domains/plugin/carrier/plugin-call-context.js';
import { LifecycleHookRegistry } from '../../../dist/domains/plugin/declared/lifecycle/declared-lifecycle-hooks.js';
import { dispatchSessionSealed } from '../../../dist/domains/plugin/declared/lifecycle/dispatch-session-sealed.js';
import { createPluginSessionArchiveHost } from '../../../dist/domains/plugin/host-surface/conversation/plugin-session-archives.js';

test('session archive keeps exact owner scope, original event coordinates and a read-only source tree', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'plugin-session-archives-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const threads = new ThreadStore();
  const now = Date.now();
  const threadId = 'default';
  const catId = 'codex';
  const owner = 'archive-owner';
  const local = {
    id: 'session-owner',
    userId: owner,
    threadId,
    catId,
    seq: 0,
    status: 'sealed',
    createdAt: now - 300,
    updatedAt: now,
    sealedAt: now,
  };
  const foreign = { ...local, id: 'session-other', userId: 'other', updatedAt: now + 100 };
  const records = new Map([
    [local.id, local],
    [foreign.id, foreign],
  ]);
  const events = (session, values) =>
    values
      .map((event, eventNo) =>
        JSON.stringify({
          v: 1,
          t: now - 100 + eventNo,
          threadId,
          catId,
          sessionId: session.id,
          eventNo,
          invocationId: 'invocation',
          event,
        }),
      )
      .join('\n') + '\n';
  const archives = (session) => join(root, 'threads', threadId, catId, 'sessions', session.id);
  const sources = [
    { type: 'user', content: '为什么保留缓存？' },
    { type: 'tool_result', content: 'private tool payload' },
    { type: 'text', content: '已选择保留。' },
    { type: 'text', content: [{ type: 'text', text: 'structured assistant body' }] },
  ];
  await mkdir(archives(local), { recursive: true });
  await mkdir(archives(foreign), { recursive: true });
  await writeFile(join(archives(local), 'events.jsonl'), events(local, sources));
  await writeFile(
    join(archives(foreign), 'events.jsonl'),
    events(foreign, [{ type: 'user', content: 'another owner' }]),
  );
  const controller = new AbortController();
  const instance = 'archive-fixture';
  const port = createPluginSessionArchiveHost({
    source: {
      dataDir: root,
      sessions: {
        async get(id) {
          return records.get(id) ?? null;
        },
        async getChainByThread() {
          return [...records.values()];
        },
      },
    },
    threadStore: threads,
    ownerUserId: owner,
    pluginInstanceId: instance,
    assertActivation() {},
    activationSignal: controller.signal,
  });
  const list = { threadId, limit: 10 };
  const descriptors = await port.listSessionArchives(list);
  assert.deepEqual(
    descriptors.map(({ sessionId }) => sessionId),
    [local.id],
  );
  const request = { threadId, sessionId: local.id, revision: descriptors[0].revision, limit: 2 };
  const first = await port.readSessionArchive(request);
  assert.equal(first.status, 'ready');
  assert.deepEqual(first.events, [
    { kind: 'user', content: sources[0].content, t: now - 100, eventNo: 0, invocationId: 'invocation' },
  ]);
  assert.deepEqual(first.next, { eventNo: 2 });
  const second = await port.readSessionArchive({ ...request, cursor: first.next });
  assert.equal(second.status, 'ready');
  assert.deepEqual(
    second.events.map(({ kind, eventNo }) => [kind, eventNo]),
    [
      ['text', 2],
      ['assistant', 3],
    ],
  );
  assert.equal(second.next, undefined);
  assert.doesNotMatch(JSON.stringify([first, second]), /private tool|another owner/);
  assert.deepEqual(await port.readSessionArchive({ ...request, sessionId: foreign.id }), { status: 'missing' });
  assert.deepEqual(await readdir(archives(local)), ['events.jsonl']);

  const caller = { catId: 'user', threadId, userId: owner, invocationId: 'fixture', assertCurrent: async () => {} };
  await withPluginCallContext(instance, { ...caller, readOnlyOpening: true }, async () => {
    assert.deepEqual(await port.listSessionArchives(list), []);
    assert.deepEqual(await port.readSessionArchive(request), { status: 'missing' });
  });
  await withPluginCallContext(
    instance,
    {
      ...caller,
      userId: 'other',
      conversationRead: { userId: 'other', threadId },
    },
    async () => {
      assert.deepEqual(
        (await port.listSessionArchives(list)).map(({ sessionId }) => sessionId),
        [foreign.id],
      );
      assert.deepEqual(await port.readSessionArchive(request), { status: 'missing' });
    },
  );
  await appendFile(join(archives(local), 'events.jsonl'), '\n');
  assert.deepEqual(await port.readSessionArchive(request), { status: 'changed' });
  await assert.rejects(port.readSessionArchive({ ...request, sessionId: '..' }));

  const recovery = { ...local, id: 'late-seal', updatedAt: now + 100, status: 'sealing' };
  records.set(recovery.id, recovery);
  await mkdir(archives(recovery), { recursive: true });
  await writeFile(join(archives(recovery), '.seal-pending'), '');
  await writeFile(join(archives(recovery), 'events.jsonl'), events(recovery, [sources[0]]));
  await writeFile(join(archives(recovery), 'events.live.jsonl'), events(recovery, [sources[0], sources[2]]));
  const updating = (await port.listSessionArchives(list)).find(({ sessionId }) => sessionId === recovery.id);
  assert.ok(updating);
  const recovered = await port.readSessionArchive({ ...request, sessionId: recovery.id, revision: updating.revision });
  assert.equal(recovered.status, 'ready');
  assert.deepEqual(
    recovered.events.map(({ content }) => content),
    [sources[0].content, sources[2].content],
  );
  assert.deepEqual((await readdir(archives(recovery))).sort(), ['.seal-pending', 'events.jsonl', 'events.live.jsonl']);

  controller.abort(new Error('plugin disabled'));
  await assert.rejects(port.listSessionArchives(list), /plugin disabled/);
});

test('declared session seal notifications time out and stop with their own activation', async () => {
  const registry = new LifecycleHookRegistry();
  const active = new AbortController();
  const event = {
    ownerUserId: 'owner',
    catId: 'codex',
    threadId: 'thread',
    sessionId: 'session',
    sealReason: 'rotation',
  };
  const calls = [];
  const failures = [];
  const started = Promise.withResolvers();
  const keepEventLoop = setTimeout(() => {}, 1_000);
  const release = registry.register(
    { pluginId: 'stopping-plugin', pluginInstanceId: 'stopping' },
    [
      {
        type: 'lifecycle-hook',
        id: 'seal',
        hook: 'session.sealed',
        method: 'archiveSeal',
      },
    ],
    async (_instance, method, payload, signal, phase) => {
      calls.push([method, payload, phase]);
      started.resolve(signal);
      return new Promise(() => {});
    },
    active.signal,
  );
  registry.register(
    { pluginId: 'timed-plugin', pluginInstanceId: 'timed' },
    [
      {
        type: 'lifecycle-hook',
        id: 'slow-seal',
        hook: 'session.sealed',
        method: 'slowSeal',
        timeoutMs: 10,
      },
      {
        type: 'lifecycle-hook',
        id: 'turn',
        hook: 'turn.ended',
        method: 'turn',
      },
    ],
    async (_instance, method) => {
      calls.push(method);
      return new Promise(() => {});
    },
    active.signal,
  );
  try {
    const operation = dispatchSessionSealed(registry, event, (pluginId, error) =>
      failures.push([pluginId, error.name]),
    );
    const signal = await started.promise;
    release();
    await operation;
    assert.equal(signal.aborted, true);
    assert.deepEqual(calls, [['archiveSeal', event, 'session.sealed'], 'slowSeal']);
    assert.deepEqual(failures, [['timed-plugin', 'TimeoutError']]);
  } finally {
    clearTimeout(keepEventLoop);
    active.abort();
  }
});
