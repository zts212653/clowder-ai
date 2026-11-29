import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createCatId } from '@cat-cafe/shared';
import Fastify from 'fastify';
import { withBallCustodyTaskEvents } from '../src/domains/ball-custody/BallCustodyTaskStore.js';
import { readGlobalWorksPage, WorksPageError } from '../src/domains/cats/services/agents/routing/global-works-page.js';
import { MessageStore } from '../src/domains/cats/services/stores/ports/MessageStore.js';
import { TaskStore } from '../src/domains/cats/services/stores/ports/TaskStore.js';
import type { IndependentWorkCataloguePort } from '../src/domains/collaborative-content/works/catalogue.js';
import { threadsRoutes } from '../src/routes/threads.js';

const owner = 'works-page-owner';
const headers = { 'x-cat-cafe-user': owner };

test('global Works attributes distinct source waits in ordered and legacy reads to the same request', async (t) => {
  for (const legacy of [false, true]) {
    await t.test(legacy ? 'legacy sources and final owner fence' : 'ordered sources and accepted files', async (t) => {
      let clock = 0;
      t.mock.method(performance, 'now', () => clock);
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
      const entries: Record<string, unknown>[] = [];
      const app = Fastify({
        logger: {
          level: 'info',
          stream: new Writable({
            write(chunk, _encoding, callback) {
              entries.push(JSON.parse(chunk.toString()) as Record<string, unknown>);
              callback();
            },
          }),
        },
      });
      t.after(() => app.close());
      const messages = new MessageStore();
      messages.append({
        userId: owner,
        threadId: 'T',
        from: { kind: 'system', service: 'content-review' },
        content: '',
        mentions: [],
        timestamp: 1,
        replyTo: 'source',
        extra: {
          systemKind: 'content_modification_receipt',
          contentModificationReceiptV1: {
            v: 1,
            state: 'applied',
            requestId: `f309-modification-${'a'.repeat(64)}`,
            sourceMessageId: 'source',
            targetCatId: 'codex61-sol',
            taskId: 'task',
            receiptRef: 'accepted-receipt',
            candidateRef: 'candidate',
            observedAt: 1,
            followUp: { kind: 'none', reason: 'not_applicable' },
          },
        },
      });
      const readMessages = messages.getOwnerBeforeBounded.bind(messages);
      t.mock.method(messages, 'getOwnerBeforeBounded', async (...args: Parameters<typeof readMessages>) => {
        await pause(args[0] === owner ? 120 : args[0] === 'system' ? 320 : 520);
        return readMessages(...args);
      });
      const tasks = new TaskStore();
      const readTasks = tasks.listByRegistrationBefore.bind(tasks);
      t.mock.method(tasks, 'listByRegistrationBefore', async (...args: Parameters<typeof readTasks>) => {
        await pause(args[0] === 'pr_tracking' ? 720 : 920);
        return readTasks(...args);
      });
      const independent: IndependentWorkCataloguePort = {
        async withRead(_ownerUserId, consume, observer) {
          const result = await consume(independent);
          await pause(400);
          observer?.({
            outcome: 'success',
            elapsedMs: 600,
            phases: {
              admission: 0,
              discovery: 200,
              visibility: 0,
              selectedVersions: 0,
              manifestValidation: 300,
              finalAuthorization: 100,
            },
            counts: { pages: 1, heads: 0, selectedVersions: 0, returned: 0 },
            mainLoop: { activeMs: 0, idleMs: 600, utilization: 0 },
          });
          return result;
        },
        async readRecent() {
          await pause(200);
          return { artifacts: [], complete: true };
        },
        async readThread() {
          await pause(200);
          return { artifacts: [], snapshot: 'snapshot' };
        },
      };
      await app.register(threadsRoutes, {
        threadStore: {
          list: async () => {
            await pause(1100);
            return [{ id: 'T', createdBy: owner }];
          },
        },
        messageStore: legacy
          ? new Proxy(messages, {
              get(target, key) {
                if (key === 'getOwnerBeforeBounded') return undefined;
                const value = Reflect.get(target, key, target);
                return typeof value === 'function' ? value.bind(target) : value;
              },
            })
          : messages,
        taskStore: tasks,
        artifactWorkLineage: { independent },
        acceptedWorkspaceArtifacts: {
          current: {
            read: async () => {
              await pause(180);
              return [];
            },
          },
        },
      });
      await app.ready();
      let settled = false;
      const response = app.inject({ url: '/api/artifacts?view=works&read=pages', headers }).then((result) => {
        settled = true;
        return result;
      });
      // Advance real production timeout callbacks, draining their promises after each 10ms virtual step.
      for (let step = 0; !settled && step < 400; step++) {
        await setImmediate();
        clock += 10;
        t.mock.timers.tick(10);
      }
      await setImmediate();
      assert.ok(settled, 'bounded virtual source reads must finish');
      const result = await response;
      assert.equal(result.statusCode, 200, result.body);
      const diagnostic = entries.find((entry) => entry.msg === '[F309] global artifact read diagnostic');
      assert.ok(diagnostic);
      const stages = diagnostic.stages as Record<string, number>;
      const near = (stage: string, expected: number) => {
        const value = stages[stage];
        assert.ok(value !== undefined && Math.abs(value - expected) <= 20, `${stage}=${value}, expected ${expected}`);
      };
      near('threads', 1100);
      near('acceptedFiles', 180);
      if (legacy) {
        const elapsed = stages.legacySources;
        assert.ok(elapsed !== undefined && elapsed >= 200 && elapsed < 500);
        near('independentWorks', 200);
      } else {
        near('messages', 300); // Includes the nested 180ms accepted-file read.
        near('system', 320);
        near('scheduler', 520);
        near('trackedTasks', 720);
        near('workTasks', 920);
        near('independentWorks', 600); // Includes final owner validation.
      }
      assert.ok(diagnostic.independentWorkRead, 'the final owner fence reports on both reader paths');
      assert.equal(
        (diagnostic.independentWorkRead as { phases: { manifestValidation: number } }).phases.manifestValidation,
        300,
      );
      const bounded = entries.find((entry) => entry.msg === 'Bounded global works page');
      const completed = entries.find((entry) => entry.msg === 'request completed');
      assert.ok(diagnostic.reqId);
      assert.equal(diagnostic.reqId, bounded?.reqId);
      assert.equal(diagnostic.reqId, completed?.reqId);
    });
  }
});

test('global Works records source and projection waits through the final owner fence without payloads', async (t) => {
  let clock = 0;
  t.mock.method(performance, 'now', () => clock);
  const entries: Record<string, unknown>[] = [];
  const app = Fastify({
    logger: {
      level: 'info',
      stream: new Writable({
        write(chunk, _encoding, callback) {
          entries.push(JSON.parse(chunk.toString()) as Record<string, unknown>);
          callback();
        },
      }),
    },
  });
  const privateTitle = 'private-catalogue-payload-canary';
  let failFence = false;
  const independent: IndependentWorkCataloguePort = {
    async withRead(_ownerUserId, consume, observer) {
      const started = clock;
      const result = await consume(independent);
      clock += 400;
      const report = {
        outcome: failFence ? ('failed' as const) : ('success' as const),
        elapsedMs: clock - started,
        phases: {
          admission: 0,
          discovery: 200,
          visibility: 0,
          selectedVersions: 0,
          manifestValidation: 300,
          finalAuthorization: 100,
        },
        counts: { pages: 1, heads: 1, selectedVersions: 1, returned: 1 },
        mainLoop: { activeMs: 0, idleMs: clock - started, utilization: 0 },
        privatePayload: privateTitle,
      };
      observer?.(report);
      if (failFence) throw new Error(privateTitle);
      return result;
    },
    async readRecent() {
      clock += 200;
      return {
        artifacts: [
          {
            type: 'image',
            name: privateTitle,
            catId: null,
            shelf: 'work',
            createdAt: 1,
            sourceMessageId: null,
            threadId: 'T',
            threadTitle: privateTitle,
            work: { contentRef: `work:${'a'.repeat(64)}`, ownerRevision: 1, currentOwnerRevision: 1 },
          },
        ],
        complete: true,
      };
    },
    async readThread() {
      throw new Error('ordered read must use the recent reader');
    },
  };
  await app.register(threadsRoutes, {
    threadStore: {
      list: async () => {
        clock += 1100;
        return [{ id: 'T', createdBy: owner }];
      },
    },
    messageStore: new MessageStore(),
    taskStore: new TaskStore(),
    artifactWorkLineage: {
      independent,
      current: {
        resolve: async ({ artifacts }, observer) => {
          clock += 2500;
          observer?.('identity', 1000);
          observer?.('candidates', 500);
          observer?.('landing', 1000);
          return artifacts.map(() => undefined);
        },
      },
    },
  });
  try {
    const response = await app.inject({ url: '/api/artifacts?view=works&read=pages', headers });
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.json().artifacts[0].name, privateTitle);
    assert.equal(response.json().complete, true);
    const diagnostic = entries.find((entry) => entry.msg === '[F309] global artifact read diagnostic');
    assert.ok(diagnostic, 'the real global route must report its stages, beyond the total page duration');
    assert.deepEqual(diagnostic.stages, {
      threads: 1100,
      messages: 0,
      system: 0,
      scheduler: 0,
      trackedTasks: 0,
      workTasks: 0,
      independentWorks: 3100,
      prTitles: 0,
      lineage: 2500,
    });
    assert.equal(diagnostic.handlerElapsedMs, 4200);
    assert.deepEqual(diagnostic.lineagePhases, { identity: 1000, candidates: 500, landing: 1000 });
    assert.equal(
      (diagnostic.independentWorkRead as { phases: { manifestValidation: number } }).phases.manifestValidation,
      300,
    );
    assert.doesNotMatch(JSON.stringify(diagnostic), /private-catalogue-payload-canary|privatePayload/);
    failFence = true;
    const denied = await app.inject({ url: '/api/artifacts?view=works&read=pages', headers });
    assert.equal(denied.statusCode, 200, denied.body);
    assert.deepEqual(denied.json().artifacts, [], 'a failed final owner fence contributes no retained rows');
    assert.equal(denied.json().complete, true, 'exhausted cursor state keeps its existing pagination meaning');
    assert.equal(denied.json().incompleteSources, true);
    const failedRead = entries.filter((entry) => entry.msg === '[F309] global artifact read diagnostic').at(-1);
    assert.ok(failedRead);
    assert.equal((failedRead.independentWorkRead as { outcome: string }).outcome, 'failed');
    assert.doesNotMatch(JSON.stringify(failedRead), /private-catalogue-payload-canary|privatePayload/);
  } finally {
    await app.close();
  }
});

test('starts the global catalogue with the latest publications across conversations, including sparse videos', async () => {
  const app = Fastify();
  const messageStore = new MessageStore();
  const append = (threadId: string, timestamp: number, fileName?: string) =>
    messageStore.append({
      userId: owner,
      from: { kind: 'agent', catId: createCatId('codex61-sol') },
      threadId,
      timestamp,
      content: '',
      mentions: [],
      ...(fileName
        ? { contentBlocks: [{ type: 'file' as const, fileName, url: `/uploads/${fileName}`, mimeType: 'video/mp4' }] }
        : {}),
    });
  for (let timestamp = 1; timestamp <= 140; timestamp++) append('zz-old', timestamp);
  append('second-conversation', 200, 'earlier.mp4');
  append('aa-recent', 300, 'latest.mp4');
  append('foreign-conversation', 400, 'outside-the-catalogue.mp4');
  await app.register(threadsRoutes, {
    threadStore: {
      list: async () => [
        { id: 'zz-old', createdAt: 1, createdBy: owner },
        { id: 'aa-recent', createdAt: 2, createdBy: owner },
        { id: 'second-conversation', createdAt: 3, createdBy: owner },
        { id: 'foreign-conversation', createdAt: 4, createdBy: 'someone-else' },
      ],
    },
    messageStore,
    taskStore: new TaskStore(),
    artifactWorkLineage: { current: { resolve: async ({ artifacts }) => artifacts.map(() => undefined) } },
  });
  try {
    for (const filter of ['', '&type=video']) {
      const response = await app.inject({ url: `/api/artifacts?view=works&read=pages${filter}`, headers });
      assert.equal(response.statusCode, 200, response.body);
      assert.deepEqual(
        response.json().artifacts.map((item) => item.name),
        ['latest.mp4', 'earlier.mp4'],
      );
      assert.equal(response.json().complete, true);
      assert.equal(response.json().nextCursor, undefined);
    }
  } finally {
    await app.close();
  }
});

test('owner works are paged even when no message or Task ever published them', async () => {
  const artifact = {
    type: 'video' as const,
    name: '独立保存的片子',
    catId: 'codex61-sol',
    createdAt: 1,
    sourceMessageId: null,
    work: { contentRef: `work:${'b'.repeat(64)}`, ownerRevision: 2, currentOwnerRevision: 2 },
  };
  const input = {
    userId: owner,
    threads: [{ id: 'T', createdBy: owner }],
    tasks: { listByThreadPage: async () => ({ tasks: [] }) },
    messages: {
      getByThreadBeforeBounded: async () => ({ messages: [], scannedCount: 0, storageRoundTrips: 1, exhausted: true }),
    },
    accepted: async () => [],
    ownedWorks: async (_threadId: string, after?: string, snapshot?: string) => {
      if (after) {
        assert.equal(after, 'next-work');
        assert.equal(snapshot, 'owner-snapshot');
        return { artifacts: [{ ...artifact, name: '第二件', ref: 'second' }], snapshot: 'owner-snapshot' };
      }
      return { artifacts: [artifact], nextCursor: 'next-work', snapshot: 'owner-snapshot' };
    },
  };
  const first = await readGlobalWorksPage(input);
  assert.equal(first.artifacts[0]?.name, artifact.name);
  assert.equal(first.complete, false);
  const second = await readGlobalWorksPage({ ...input, cursor: first.nextCursor });
  assert.equal(second.artifacts[0]?.name, '第二件');
  assert.equal(second.complete, true);
});

test('cursor positions cannot retain revoked thread access, and failed source reads never become an empty success', async () => {
  const input = {
    userId: owner,
    threads: [{ id: 'T', createdBy: owner }],
    tasks: { listByThreadPage: async () => ({ tasks: [] }) },
    messages: {
      getByThreadBeforeBounded: async () => ({
        messages: [],
        scannedCount: 128,
        storageRoundTrips: 1,
        exhausted: false,
        nextCursor: { timestamp: 1, id: 'older' },
      }),
    },
    accepted: async () => [],
  };
  const first = await readGlobalWorksPage(input);
  assert.equal(first.complete, false);
  assert.ok(first.nextCursor);
  await assert.rejects(
    readGlobalWorksPage({ ...input, cursor: first.nextCursor, threads: [] }),
    (error) => error instanceof WorksPageError && error.statusCode === 409,
  );
  await assert.rejects(
    readGlobalWorksPage({ ...input, cursor: first.nextCursor, userId: 'another-owner' }),
    (error) => error instanceof WorksPageError && error.statusCode === 400,
  );
  await assert.rejects(
    readGlobalWorksPage({
      ...input,
      messages: {
        getByThreadBeforeBounded: async () => {
          throw new Error('storage unavailable');
        },
      },
    }),
    /storage unavailable/,
  );
});

test('many PR attachments in one task page resume within the 512-candidate budget without dropping formal attachments', async () => {
  const tasks = Array.from({ length: 20 }, (_, i) => ({
    id: `task-${i}`,
    kind: 'work',
    userId: owner,
    title: 'Accepted delivery',
    ownerCatId: 'codex61-sol',
    updatedAt: i,
    entrustedWork: { artifactRefs: Array.from({ length: 64 }, (_, j) => `pr:org/repo#${i * 64 + j + 1}`) },
  }));
  const input = {
    userId: owner,
    threads: [{ id: 'T', createdBy: owner }],
    tasks: {
      listByThreadPage: async (_thread, _limit, afterId) => ({
        tasks: tasks.slice(afterId ? tasks.findIndex((t) => t.id === afterId) + 1 : 0),
      }),
    },
    messages: {
      getByThreadBeforeBounded: async () => ({ messages: [], scannedCount: 0, storageRoundTrips: 0, exhausted: true }),
    },
    accepted: async () => [],
  };
  const refs = new Set<string>();
  let cursor: string | undefined;
  for (let request = 0; request < 4; request++) {
    const page = await readGlobalWorksPage({ ...input, cursor });
    assert.ok(page.artifacts.length <= 512);
    page.artifacts.forEach((row) => {
      assert.ok(!refs.has(row.ref));
      refs.add(row.ref);
    });
    cursor = page.nextCursor;
    if (!cursor) {
      assert.equal(page.complete, true);
      break;
    }
  }
  assert.equal(refs.size, 1280);
});

test('global Works yields a bounded page before scanning long history, then resumes without losing older works', async () => {
  const app = Fastify();
  const messageStore = new MessageStore();
  for (let i = 0; i < 700; i++) {
    messageStore.append({
      userId: owner,
      from: { kind: 'agent', catId: createCatId('codex61-sol') },
      threadId: 'T',
      timestamp: i + 1,
      content: '',
      mentions: [],
      extra: {
        rich: { v: 1, blocks: [{ kind: 'file', v: 1, id: `f-${i}`, url: `/uploads/${i}.pdf`, fileName: `${i}.pdf` }] },
      },
    });
  }
  const readPage = messageStore.getOwnerBeforeBounded.bind(messageStore);
  let rawReads = 0;
  let custodyEvents = 0;
  const tasks = new TaskStore();
  tasks.listByThreadPage = () => ({ tasks: [], scannedCount: 0 });
  tasks.listByThread = () => assert.fail('unbounded task read');
  await app.register(threadsRoutes, {
    threadStore: { list: async () => [{ id: 'T', title: 'Long history', createdBy: owner }] },
    messageStore: Object.assign(messageStore, {
      getByThread: () => assert.fail('paged Works must not start an unbounded visible-message refill'),
      getByThreadBeforeBounded: () => assert.fail('initial Works pages must use the chronological owner index'),
      getOwnerBeforeBounded: (...args: Parameters<MessageStore['getOwnerBeforeBounded']>) => {
        assert.ok([owner, 'system', 'scheduler'].includes(args[0]));
        assert.ok(args[2] <= 128 && args[4] <= 128);
        const page = readPage(...args);
        rawReads += page.scannedCount;
        return page;
      },
    }),
    taskStore: withBallCustodyTaskEvents(tasks, {
      record: async () => {
        custodyEvents += 1;
      },
    }),
    artifactWorkLineage: { current: { resolve: async ({ artifacts }) => artifacts.map(() => undefined) } },
  });
  try {
    let cursor: string | undefined;
    const seen = new Set<string>();
    let complete = false;
    let requests = 0;
    const expectedPages = Math.ceil(700 / 24);
    do {
      const before = rawReads;
      const response = await app.inject({
        method: 'GET',
        url: `/api/artifacts?view=works&read=pages${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
        headers,
      });
      assert.equal(response.statusCode, 200, response.body);
      const body = response.json();
      assert.ok(rawReads > before, 'count the actual owner index reads');
      assert.ok(rawReads - before <= (requests === 0 ? 512 : 256), 'one HTTP request must bound its message scan');
      assert.ok(body.artifacts.length > 0 && body.artifacts.length <= 24);
      for (const artifact of body.artifacts) {
        assert.ok(!seen.has(artifact.sourceMessageId), 'continuation must not duplicate publication coordinates');
        seen.add(artifact.sourceMessageId);
      }
      if (body.nextCursor) assert.notEqual(body.nextCursor, cursor, 'continuation must advance');
      cursor = body.nextCursor;
      complete = body.complete;
      if (requests++ === 0) assert.equal(complete, false, 'the first batch cannot claim the global total is complete');
      assert.ok(requests <= expectedPages, 'cursor must make progress');
    } while (cursor);
    assert.equal(complete, true);
    assert.equal(requests, expectedPages);
    assert.equal(seen.size, 700);
    assert.equal(custodyEvents, 0, 'catalogue reads must not emit custody events');
  } finally {
    await app.close();
  }
});

test('reports consumed history across plain text, then returns its newly published video on a fresh page', async (t) => {
  for (const [total, changedAt] of [
    [2, 1],
    [800, 650],
  ]) {
    await t.test(`${total} messages`, async () => {
      const app = Fastify();
      const messageStore = new MessageStore();
      let changedId: string | undefined;
      for (let timestamp = 1; timestamp <= total; timestamp += 1) {
        const message = messageStore.append({
          userId: owner,
          from: { kind: 'agent', catId: createCatId('codex61-sol') },
          threadId: 'T',
          timestamp,
          content: 'original message',
          mentions: [],
          ...(timestamp === total
            ? {
                extra: {
                  rich: {
                    v: 1,
                    blocks: [
                      {
                        kind: 'file' as const,
                        v: 1 as const,
                        id: 'newer',
                        fileName: 'newer.pdf',
                        url: '/uploads/newer.pdf',
                      },
                    ],
                  },
                },
              }
            : {}),
        });
        if (timestamp === changedAt) changedId = message.id;
      }
      await app.register(threadsRoutes, {
        threadStore: { list: async () => [{ id: 'T', createdBy: owner, title: 'Works' }] },
        messageStore,
        taskStore: new TaskStore(),
        artifactWorkLineage: { current: { resolve: async ({ artifacts }) => artifacts.map(() => undefined) } },
      });
      try {
        const url = '/api/artifacts?view=works&read=pages&surface=home';
        const original = await app.inject({ url, headers });
        assert.equal(original.statusCode, 200, original.body);
        const before = original.json();
        assert.deepEqual(
          before.artifacts.map((item) => item.name),
          ['newer.pdf'],
        );
        assert.equal(before.complete, total === 2);
        assert.ok(before.refreshCursor);
        const refreshUrl = `${url}&refresh=${encodeURIComponent(before.refreshCursor)}`;
        const foreign = await app.inject({ url: refreshUrl, headers: { 'x-cat-cafe-user': 'someone-else' } });
        assert.equal(foreign.statusCode, 400);
        const otherFilter = await app.inject({ url: `${refreshUrl}&type=video`, headers });
        assert.equal(otherFilter.statusCode, 400);
        if (!before.complete) {
          assert.ok(before.nextCursor);
          assert.equal(before.refreshCursor, before.nextCursor);
        }
        assert.ok(changedId);
        const updated = messageStore.augmentStreamMetadata(changedId, {
          extra: {
            rich: {
              v: 1,
              blocks: [
                {
                  kind: 'file',
                  v: 1,
                  id: 'late',
                  fileName: 'late.mp4',
                  url: '/uploads/late.mp4',
                  mimeType: 'video/mp4',
                },
              ],
            },
          },
        });
        assert.ok(updated);
        const refreshed = await app.inject({ url: refreshUrl, headers });
        assert.equal(refreshed.statusCode, 200, refreshed.body);
        assert.deepEqual(
          refreshed.json().artifacts.map((item) => [item.name, item.catalogueTime]),
          [
            ['newer.pdf', total],
            ['late.mp4', changedAt],
          ],
        );
        if (before.nextCursor) {
          const oldContinuation = await app.inject({
            url: `${url}&cursor=${encodeURIComponent(before.nextCursor)}`,
            headers,
          });
          assert.equal(oldContinuation.statusCode, 200, oldContinuation.body);
          assert.deepEqual(oldContinuation.json().artifacts, []);
        }
      } finally {
        await app.close();
      }
    });
  }
});
