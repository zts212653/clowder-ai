import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { MessageStore } from '../dist/domains/cats/services/stores/ports/MessageStore.js';
import { TaskStore } from '../dist/domains/cats/services/stores/ports/TaskStore.js';
import { WorkCatalogue } from '../dist/domains/collaborative-content/works/catalogue.js';
import { MediaOwnerError } from '../dist/domains/video-studio/content-owner/media-errors.js';
import { threadsRoutes } from '../dist/routes/threads.js';
import { workCatalogueFixture } from './helpers/work-catalogue-fixture.js';

const actor = { kind: 'cat', actorId: 'codex61-sol' };
const caller = (threadId = 'owned', userId = 'owner') => ({ userId, threadId, actor });

async function realApp(
  t,
  f,
  messages = new MessageStore(),
  resolver = async ({ artifacts }) => artifacts.map((item) => item.work),
) {
  const app = Fastify();
  t.after(() => app.close());
  const threads = [
    { id: 'owned', createdBy: 'owner', title: 'Original conversation' },
    { id: 'other', createdBy: 'owner', title: 'Other' },
  ];
  await app.register(threadsRoutes, {
    threadStore: {
      list: async () => threads,
      get: async (id) => threads.find((item) => item.id === id),
      getThreadMemory: async () => null,
    },
    messageStore: messages,
    taskStore: new TaskStore(),
    artifactWorkLineage: {
      independent: new WorkCatalogue(f.service),
      current: { resolve: resolver },
    },
  });
  return app;
}

test('real silent saves and a new version survive the 512 raw-message window within physical read budgets', async (t) => {
  const f = await workCatalogueFixture(t);
  const first = await f.service.commit(f.command('old-video'), caller());
  for (let i = 0; i < 20; i++) await f.service.commit(f.command(`film-${i}`), caller(i % 2 ? 'owned' : 'other'));
  await f.service.commit(f.command('hidden-thread'), caller('not-in-owner-thread-map'));
  await f.service.commit(f.command('foreign'), caller('owned', 'foreign'));
  const messages = new MessageStore();
  messages.append({
    userId: 'owner',
    threadId: 'owned',
    from: { kind: 'agent', catId: 'codex61-sol' },
    mentions: [],
    content: 'old publication',
    timestamp: 1,
    extra: {
      rich: { v: 1, blocks: [{ kind: 'file', v: 1, id: 'old', fileName: 'old.pdf', url: '/uploads/old.pdf' }] },
    },
  });
  for (let i = 0; i < 700; i++)
    messages.append({
      userId: 'owner',
      threadId: 'owned',
      from: { kind: 'agent', catId: 'codex61-sol' },
      mentions: [],
      content: 'ordinary text',
      timestamp: 100 + i,
    });
  const app = await realApp(t, f, messages);
  const headers = { 'x-cat-cafe-user': 'owner' };
  const counter = f.countReads();
  for await (const _head of f.owner.retainedThreadMediaHeads('owner', 'owned')) {
    /* complete legacy migration */
  }
  t.diagnostic(JSON.stringify({ coldMigrationAndWarmup: counter.stats() }));
  counter.reset();
  let response = await app.inject({ url: '/api/artifacts?view=recent-works&limit=12', headers });
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(response.json().artifacts.length, 12);
  assert.ok(
    response
      .json()
      .artifacts.every((item) => item.sourceMessageId === null && ['owned', 'other'].includes(item.threadId)),
  );
  assert.equal(response.json().complete, false, 'the raw-message ceiling is still an honest partial source');
  assert.ok(counter.stats().stateReads <= 2 * 23 + 3 * 12, JSON.stringify(counter.stats()));
  t.diagnostic(JSON.stringify({ recentLimit: 12, ...counter.stats() }));
  const revised = await f.service.commit(
    { ...f.command('new-version'), action: 'submit', contentRef: first.reference.contentRef, expectedOwnerRevision: 1 },
    caller(),
  );
  counter.reset();
  response = await app.inject({ url: '/api/artifacts?view=recent-works&limit=3', headers });
  assert.equal(response.statusCode, 200, response.body);
  const updated = response.json().artifacts.find((item) => item.ref === revised.reference.contentRef);
  assert.equal(updated?.name, 'Film new-version');
  assert.equal(updated?.work.ownerRevision, 2);
  assert.equal(updated?.sourceMessageId, null);
  assert.ok(counter.stats().stateReads <= 2 * 23 + 3 * 3, JSON.stringify(counter.stats()));
  t.diagnostic(JSON.stringify({ recentLimit: 3, ...counter.stats() }));

  for (const query of ['&surface=home', '&surface=home&type=video', '&type=video']) {
    const page = await app.inject({ url: `/api/artifacts?view=works&read=pages${query}`, headers });
    assert.equal(page.statusCode, 200, page.body);
    const work = page.json().artifacts.find((item) => item.ref === revised.reference.contentRef);
    assert.equal(work?.sourceMessageId, null);
    assert.equal(work?.work.ownerRevision, 2);
    assert.ok(page.json().nextCursor, 'current native works do not complete the historical sources');
  }
});

test('recent owner discovery skips denied scopes and does not reinterpret unavailable manifests as complete', async (t) => {
  const f = await workCatalogueFixture(t);
  await f.service.commit(f.command('visible'), caller());
  await f.service.commit(f.command('denied'), caller('other'));
  f.setAuthorize(async ({ principal, scope }) => {
    if (principal.userId !== 'owner' || scope?.threadId === 'other') throw new MediaOwnerError('access_denied');
  });
  const messages = new MessageStore();
  messages.append({
    userId: 'owner',
    threadId: 'owned',
    from: { kind: 'agent', catId: 'codex61-sol' },
    mentions: [],
    content: 'guide',
    timestamp: Date.now(),
    extra: {
      rich: { v: 1, blocks: [{ kind: 'file', v: 1, id: 'guide', fileName: 'guide.pdf', url: '/uploads/guide.pdf' }] },
    },
  });
  const app = await realApp(t, f, messages);
  const headers = { 'x-cat-cafe-user': 'owner' };
  let response = await app.inject({ url: '/api/artifacts?view=recent-works&limit=12', headers });
  assert.equal(response.statusCode, 200, response.body);
  assert.deepEqual(
    response
      .json()
      .artifacts.map((item) => item.name)
      .sort(),
    ['Film visible', 'guide.pdf'],
  );
  f.owner.retainedThreadMediaHeads = async function* () {
    throw new Error('unavailable canonical thread catalogue');
  };
  response = await app.inject({ url: '/api/artifacts?view=recent-works&limit=12', headers });
  assert.equal(response.statusCode, 200, response.body);
  assert.deepEqual(
    response.json().artifacts.map((item) => item.name),
    ['guide.pdf'],
  );
  assert.equal(response.json().complete, false);
});

test('recent HTTP includes an independent saved Work without a rich message', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  await app.register(threadsRoutes, {
    threadStore: {
      list: async () => [{ id: 'owned', createdBy: 'owner', title: 'Original conversation' }],
      get: async () => ({ id: 'owned', createdBy: 'owner' }),
      getThreadMemory: async () => null,
    },
    messageStore: new MessageStore(),
    taskStore: { listByThread: async () => [] },
    artifactWorkLineage: {
      current: { resolve: async ({ artifacts }) => artifacts.map((item) => item.work) },
      independent: {
        readRecent: async () => ({
          artifacts: [
            {
              type: 'video',
              name: 'Saved without a message',
              shelf: 'work',
              catId: 'codex61-sol',
              createdAt: 1792652262392,
              sourceMessageId: null,
              threadId: 'owned',
              threadTitle: 'Original conversation',
              ref: 'work:silent',
              work: { contentRef: 'work:silent', ownerRevision: 2, currentOwnerRevision: 2 },
              url: '/api/content-publications/work%3Asilent/media/2',
            },
          ],
          complete: true,
        }),
        readThread: async () => {
          throw new Error('recent read must not scan every thread');
        },
      },
    },
  });
  const response = await app.inject({
    url: '/api/artifacts?view=recent-works&limit=3',
    headers: { 'x-cat-cafe-user': 'owner' },
  });
  assert.equal(response.statusCode, 200, response.body);
  assert.deepEqual(
    response.json().artifacts.map((item) => item.name),
    ['Saved without a message'],
  );
});

test('canonical Work saves invalidate the owner projection after create and revision, never after denied admission', async (t) => {
  const events = [];
  const f = await workCatalogueFixture(t, { changed: (owner) => events.push(owner) });
  const first = await f.service.commit(f.command('notify-create'), caller());
  await f.service.commit(
    {
      ...f.command('notify-revision'),
      action: 'submit',
      contentRef: first.reference.contentRef,
      expectedOwnerRevision: 1,
    },
    caller(),
  );
  assert.deepEqual(events, ['owner', 'owner']);
  f.setAuthorize(async () => {
    throw new MediaOwnerError('access_denied');
  });
  await assert.rejects(f.service.commit(f.command('denied-create'), caller()), /access_denied/);
  assert.deepEqual(events, ['owner', 'owner']);
});

test('recent selection participates in the original final manifest validation, including canonical commit time', async (t) => {
  const f = await workCatalogueFixture(t);
  await f.service.commit(f.command('fixed-version'), caller());
  const original = f.owner.retainedThreadMediaHeads.bind(f.owner);
  let walks = 0;
  f.owner.retainedThreadMediaHeads = async function* (owner, threadId) {
    const final = ++walks === 2;
    for await (const head of original(owner, threadId))
      yield final ? { ...head, committedAt: '2026-10-23T00:00:00.000Z' } : head;
  };
  const catalogue = new WorkCatalogue(f.service);
  await assert.rejects(
    catalogue.withRead('owner', (reader) =>
      reader.readRecent({ ownerUserId: 'owner', threadTitles: new Map([['owned', 'Original']]), limit: 3 }),
    ),
    /publication_changed/,
  );
});

test('a failed selected recent version joins other admitted reads before closing its request scope', async (t) => {
  const f = await workCatalogueFixture(t);
  await f.service.commit(f.command('one'), caller());
  await f.service.commit(f.command('two'), caller());
  const originalRead = f.service.read.bind(f.service);
  const originalScope = f.service.withCatalogueRead.bind(f.service);
  let inFlight = 0,
    closeInFlight = null,
    started = 0,
    signalStarted,
    release;
  const bothStarted = new Promise((resolve) => {
    signalStarted = resolve;
  });
  const delayed = new Promise((resolve) => {
    release = resolve;
  });
  f.service.read = async (...args) => {
    inFlight++;
    const index = ++started;
    if (started === 2) signalStarted();
    try {
      if (index === 1) throw new Error('selected source unavailable');
      await delayed;
      return await originalRead(...args);
    } finally {
      inFlight--;
    }
  };
  f.service.withCatalogueRead = (owner, consume) =>
    originalScope(owner, async (reader) => {
      try {
        return await consume(reader);
      } finally {
        closeInFlight = inFlight;
      }
    });
  const catalogue = new WorkCatalogue(f.service);
  const pending = catalogue
    .withRead('owner', (reader) =>
      reader.readRecent({ ownerUserId: 'owner', threadTitles: new Map([['owned', 'Original']]), limit: 3 }),
    )
    .then(
      () => null,
      (error) => error,
    );
  await bothStarted;
  // One event-loop turn drains failure microtasks before the delayed source is allowed to finish.
  await new Promise((resolve) => setImmediate(resolve));
  release();
  assert.match(String(await pending), /selected source unavailable/);
  assert.equal(closeInFlight, 0, 'the request scope must not close around still-running selected reads');
});

test('an older message alias cannot displace a higher independent owner revision even with a later message timestamp', async (t) => {
  const f = await workCatalogueFixture(t);
  const first = await f.service.commit(f.command('original'), caller());
  const revised = await f.service.commit(
    {
      ...f.command('current-revision'),
      action: 'submit',
      contentRef: first.reference.contentRef,
      expectedOwnerRevision: 1,
    },
    caller(),
  );
  const messages = new MessageStore();
  const alias = messages.append({
    userId: 'owner',
    threadId: 'owned',
    from: { kind: 'agent', catId: 'codex61-sol' },
    mentions: [],
    content: 'late old version reference',
    timestamp: Date.now() + 10000,
    extra: {
      rich: {
        v: 1,
        blocks: [
          {
            kind: 'file',
            v: 1,
            id: 'old-version',
            fileName: 'stale.mp4',
            url: '/uploads/stale.mp4',
            mimeType: 'video/mp4',
          },
        ],
      },
    },
  });
  const app = await realApp(t, f, messages, async ({ artifacts }) =>
    artifacts.map((item) =>
      item.sourceMessageId === alias.id ? { ...first.reference, currentOwnerRevision: 2 } : item.work,
    ),
  );
  const response = await app.inject({
    url: '/api/artifacts?view=recent-works&limit=1',
    headers: { 'x-cat-cafe-user': 'owner' },
  });
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(response.json().artifacts.length, 1);
  assert.equal(response.json().artifacts[0].work.ownerRevision, revised.reference.ownerRevision);
  assert.equal(response.json().artifacts[0].name, 'Film current-revision');
});

const globalWorks = '/api/artifacts?view=works&read=pages';
const ownerHeaders = { 'x-cat-cafe-user': 'owner' };
function chatVideos(messages, files, timestamp) {
  messages.append({
    userId: 'owner',
    threadId: 'other',
    from: { kind: 'agent', catId: 'codex61-sol' },
    mentions: [],
    content: 'Chat delivery',
    timestamp,
    extra: {
      rich: {
        v: 1,
        blocks: files.map((fileName) => ({
          kind: 'file',
          v: 1,
          id: fileName,
          fileName,
          url: `/uploads/${fileName}`,
          mimeType: 'video/mp4',
        })),
      },
    },
  });
}
async function readPage(app, query, cursor) {
  const response = await app.inject({
    url: `${globalWorks}${query}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
    headers: ownerHeaders,
  });
  assert.equal(response.statusCode, 200, response.body);
  return response.json();
}

test('Home reads the twelve newest works across sources before filling the next page with older silent saves', async (t) => {
  const f = await workCatalogueFixture(t);
  for (let i = 0; i < 12; i++) await f.service.commit(f.command(`saved-${i}`), caller());
  const at = Date.now();
  const messages = new MessageStore();
  for (let i = 1; i <= 11; i++) chatVideos(messages, [`chat-${i}.mp4`], at + i);
  for (let i = 0; i < 127; i++)
    messages.append({
      userId: 'owner',
      threadId: 'owned',
      from: { kind: 'agent', catId: 'codex61-sol' },
      mentions: [],
      content: 'plain',
      timestamp: at + 12 + i,
    });
  chatVideos(messages, ['chat-12.mp4'], at + 139);
  const app = await realApp(t, f, messages);
  await new Promise((resolve) => setTimeout(resolve, Math.max(0, at + 140 - Date.now())));
  const query = '&surface=home&type=video';
  const first = await readPage(app, query);
  assert.deepEqual(
    first.artifacts.map((item) => item.name),
    Array.from({ length: 12 }, (_, i) => `chat-${12 - i}.mp4`),
  );
  assert.ok(first.nextCursor);
  const second = await readPage(app, query, first.nextCursor);
  assert.equal(second.artifacts.length, 12);
  assert.ok(second.artifacts.every((item) => item.sourceMessageId === null && item.name.startsWith('Film saved-')));
});

test('a split 30-file Work message keeps its unread coordinates ahead of older independent videos', async (t) => {
  const f = await workCatalogueFixture(t);
  for (let i = 0; i < 25; i++) await f.service.commit(f.command(`saved-${i}`), caller());
  const messages = new MessageStore();
  const files = Array.from({ length: 30 }, (_, i) => `same-message-${i}.mp4`);
  chatVideos(messages, files, Date.now() + 1);
  const app = await realApp(t, f, messages);
  const query = '&type=video';
  const first = await readPage(app, query);
  const second = await readPage(app, query, first.nextCursor);
  const third = await readPage(app, query, second.nextCursor);
  assert.deepEqual(
    first.artifacts.map((item) => item.name),
    files.slice(0, 24),
  );
  assert.deepEqual(
    second.artifacts.slice(0, 6).map((item) => item.name),
    files.slice(24),
  );
  assert.equal(second.artifacts.length, 24);
  assert.equal(third.artifacts.length, 7);
  const all = [...first.artifacts, ...second.artifacts, ...third.artifacts];
  assert.equal(new Set(all.map((item) => item.name)).size, 55);
  assert.ok(all.slice(30).every((item) => item.sourceMessageId === null));
});

test('a failed final manifest validation removes native rows while keeping verified chat works visible', async (t) => {
  const f = await workCatalogueFixture(t);
  await f.service.commit(f.command('native-before-final-check'), caller());
  const messages = new MessageStore();
  chatVideos(messages, ['verified-chat.mp4'], Date.now());
  const original = f.owner.retainedMediaHeads.bind(f.owner);
  let walks = 0;
  f.owner.retainedMediaHeads = async function* (...args) {
    if (++walks === 2) throw new Error('cannot verify native manifest');
    yield* original(...args);
  };
  const app = await realApp(t, f, messages);
  const page = await readPage(app, '&surface=home');
  assert.equal(walks, 2, 'the failed read is the final validation');
  assert.deepEqual(
    page.artifacts.map((item) => item.name),
    ['verified-chat.mp4'],
  );
  assert.equal(page.incompleteSources, true);
});

test('Home refresh leaves unseen saved works for the historical cursor even after scanning old plain text', async (t) => {
  const f = await workCatalogueFixture(t);
  const messages = new MessageStore();
  messages.append({
    userId: 'owner',
    threadId: 'owned',
    from: { kind: 'agent', catId: 'codex61-sol' },
    mentions: [],
    content: 'Already read, but no work',
    timestamp: 1,
  });
  for (let i = 0; i < 24; i++) await f.service.commit(f.command(`saved-${i}`), caller('other'));
  const app = await realApp(t, f, messages);
  const query = '&surface=home';
  const original = await readPage(app, query);
  assert.equal(original.artifacts.length, 12);
  assert.ok(original.nextCursor && original.refreshCursor);
  await f.service.commit(f.command('new-save'), caller('other'));

  const refresh = await readPage(app, `${query}&refresh=${encodeURIComponent(original.refreshCursor)}`);
  const remainder = await readPage(app, query, refresh.nextCursor);
  assert.equal(remainder.complete, true);
  assert.deepEqual(
    [...refresh.artifacts, ...remainder.artifacts].map((item) => item.name),
    ['Film new-save', ...original.artifacts.map((item) => item.name)],
  );
  const unchangedHistory = await readPage(app, query, original.nextCursor);
  assert.equal(unchangedHistory.artifacts.length, 12);
  assert.ok(unchangedHistory.artifacts.every((item) => !original.artifacts.some((before) => before.ref === item.ref)));
});

test('a refresh of a partially read chat publication does not expose its unchanged unread suffix', async (t) => {
  const f = await workCatalogueFixture(t);
  const messages = new MessageStore();
  const files = Array.from({ length: 30 }, (_, i) => `same-message-${i}.mp4`);
  chatVideos(messages, files, 10);
  const app = await realApp(t, f, messages);
  const query = '&surface=home&type=video';
  const original = await readPage(app, query);
  assert.deepEqual(
    original.artifacts.map((item) => item.name),
    files.slice(0, 12),
  );
  chatVideos(messages, ['new-chat.mp4'], Date.now() + 1);
  await new Promise((resolve) => setTimeout(resolve, 3));

  const refresh = await readPage(app, `${query}&refresh=${encodeURIComponent(original.refreshCursor)}`);
  const remainder = await readPage(app, query, refresh.nextCursor);
  assert.equal(remainder.complete, true);
  assert.deepEqual(
    [...refresh.artifacts, ...remainder.artifacts].map((item) => item.name),
    ['new-chat.mp4', ...files.slice(0, 12)],
  );
  const historical = await readPage(app, query, original.nextCursor);
  assert.deepEqual(
    historical.artifacts.map((item) => item.name),
    files.slice(12, 24),
  );
});
