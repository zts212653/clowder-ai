import assert from 'node:assert/strict';
import { test } from 'node:test';

import { MessageStore } from '../../dist/domains/cats/services/stores/ports/MessageStore.js';
import {
  invalidateWorkspaceLinkArtifactCache,
  resolveWorkspaceLinkArtifactCached,
} from '../../dist/domains/workspace/artifacts/workspace-link-artifact-cache.js';
import { invalidateRecentWorksViewCache, readRecentWorksView } from '../../dist/routes/recent-works-view.js';

const owner = 'work-owner';
const thread = { id: 'work-thread', createdBy: owner, title: 'Work thread', projectPath: 'default' };
const work = (name, timestamp) => ({
  id: name,
  threadId: thread.id,
  timestamp,
  userId: owner,
  catId: 'codex-sol',
  content: name,
  mentions: [],
  extra: { rich: { v: 1, blocks: [{ kind: 'file', v: 1, id: name, fileName: name, url: `/uploads/${name}` }] } },
});

test('older independent Works cannot suppress bounded hydration of newer history', async () => {
  const newest = work('new.md', 1_000);
  const linkedReads = [];
  const lineageSizes = [];
  let batches = 0;
  const threadStore = { list: () => [thread] };
  const input = {
    userId: owner,
    limit: 3,
    threadStore,
    independent: {
      readRecent: async () => ({
        artifacts: Array.from({ length: 3 }, (_, index) => ({
          type: 'file',
          name: `older-work-${index}.md`,
          url: `/uploads/older-work-${index}.md`,
          catId: 'codex-sol',
          createdAt: 200 - index,
          threadId: thread.id,
          threadTitle: thread.title,
        })),
        complete: true,
      }),
      readThread: async () => ({ artifacts: [], snapshot: 'empty' }),
    },
    messageStore: {
      getOwnerBeforeBounded: async (_owner, _time, _limit, cursor) => ({
        messages: cursor ? [] : [newest],
        scannedCount: cursor ? 0 : 1,
        exhausted: false,
        oldestTimelineGroupComplete: !cursor,
        nextCursor: cursor ? undefined : { id: newest.id, timestamp: newest.timestamp },
      }),
      getRecentOwnerWorkCandidates: async () => ({
        messages: [],
        complete: true,
        async *batches() {
          batches += 1;
          yield {
            messages: [newest, ...Array.from({ length: 32 }, (_, i) => work(`work-${i}.md`, 900 - i))],
            oldestTime: 869,
            endsTimelineGroup: true,
          };
          batches += 1;
          yield { messages: [work('too-old.md', 100)], oldestTime: 100, endsTimelineGroup: true };
        },
      }),
    },
    readLinked: async (message) => {
      linkedReads.push(message.id);
      return [];
    },
    resolveLineage: async (artifacts) => {
      lineageSizes.push(artifacts.length);
      return { artifacts, workLineage: 'resolved' };
    },
    readAccepted: async () => ({ artifacts: [], complete: true }),
  };
  const result = await readRecentWorksView(input);
  assert.deepEqual(
    result.artifacts.map(({ name }) => name),
    ['new.md', 'work-0.md', 'work-1.md'],
  );
  assert.equal(batches, 1);
  assert.equal(linkedReads.filter((id) => id === newest.id).length, 1);
  assert.ok(lineageSizes.length > 0 && Math.max(...lineageSizes) <= 24);
});

test('full independent fallback still resumes a history window with no proven prefix', async () => {
  let resumeRequested = false;
  const result = await readRecentWorksView({
    userId: owner,
    limit: 1,
    threadStore: { list: () => [thread] },
    independent: {
      readRecent: async () => ({
        artifacts: [
          {
            type: 'file',
            name: 'older-work.md',
            url: '/uploads/older-work.md',
            catId: 'codex-sol',
            createdAt: 200,
            threadId: thread.id,
            threadTitle: thread.title,
          },
        ],
        complete: true,
      }),
      readThread: async () => ({ artifacts: [], snapshot: 'empty' }),
    },
    messageStore: {
      getOwnerBeforeBounded: async () => ({
        messages: [],
        scannedCount: 0,
        exhausted: false,
        oldestTimelineGroupComplete: false,
      }),
      getRecentOwnerWorkCandidates: async (_owner, ready) => {
        if (ready.resume) {
          resumeRequested = true;
          return 'pending';
        }
        ready.generation = 1;
        return { messages: [], complete: false, async *batches() {} };
      },
    },
    resolveLineage: async (artifacts) => ({ artifacts, workLineage: 'resolved' }),
    readAccepted: async () => ({ artifacts: [], complete: true }),
  });
  assert.equal(result.artifacts[0].name, 'older-work.md');
  assert.equal(result.historyPending, true);
  assert.equal(resumeRequested, true);
});

test('project recent works use only authorized thread windows and stop after a proven history batch', async () => {
  const calls = [];
  const project = '/target';
  let historyBatches = 0;
  const result = await readRecentWorksView({
    userId: owner,
    limit: 2,
    projectId: project,
    threadStore: {
      list: () => [
        { ...thread, projectPath: project, lastActiveAt: 1_000 },
        { ...thread, id: 'outside-project', lastActiveAt: 2_000 },
        { ...thread, id: 'other-owner', projectPath: project, createdBy: 'other', lastActiveAt: 2_000 },
      ],
    },
    independent: undefined,
    messageStore: {
      getByThreadBeforeBounded: async (id) => {
        calls.push(id);
        return { messages: [], scannedCount: 0, exhausted: false };
      },
      getRecentOwnerWorkCandidates: async (_user, _ready, scope) => {
        assert.deepEqual(scope, { threadIds: [thread.id] });
        return {
          messages: [],
          complete: false,
          async *batches() {
            historyBatches += 1;
            yield { messages: [work('new.md', 500), work('second.md', 400)], oldestTime: 399, endsTimelineGroup: true };
            assert.fail('the project frontier was already proven');
          },
        };
      },
    },
    resolveLineage: async (artifacts) => ({ artifacts, workLineage: 'resolved' }),
    readAccepted: async () => ({ artifacts: [], complete: true }),
  });
  assert.deepEqual(calls, [thread.id]);
  assert.equal(historyBatches, 1);
  assert.deepEqual(
    result.artifacts.map(({ name }) => name),
    ['new.md', 'second.md'],
  );
});

test('recent message scan cache keeps authorization fresh and isolates owners, projects and workspace access', async () => {
  const project = '/target';
  const other = 'other-owner';
  const sharedThread = { ...thread, createdBy: 'system', projectPath: project, lastActiveAt: 1 };
  const authorizationReads = [];
  const scans = [];
  let ownerHasAccess = true;
  let linkedName = 'linked.md';
  const store = new MessageStore();
  const append = (name, userId, timestamp) =>
    store.append({
      userId,
      threadId: thread.id,
      from: { kind: 'agent', catId: 'codex-sol' },
      content: name,
      mentions: [],
      timestamp,
      extra: work(name, timestamp).extra,
    });
  append('owner.md', owner, 10);
  append('other.md', other, 20);
  const readProject = store.getByThreadBeforeBounded.bind(store);
  const readOwner = store.getOwnerBeforeBounded.bind(store);
  store.getByThreadBeforeBounded = (...args) => {
    scans.push(['project', args[4], args[6]?.artifactProjection]);
    return readProject(...args);
  };
  store.getOwnerBeforeBounded = (...args) => {
    scans.push(['lobby', args[0], args[5]?.artifactProjection]);
    return readOwner(...args);
  };
  const input = {
    userId: owner,
    limit: 1,
    projectId: project,
    cacheView: true,
    threadStore: {
      list: (userId) => {
        authorizationReads.push(userId);
        return userId !== owner || ownerHasAccess ? [sharedThread] : [];
      },
    },
    messageStore: store,
    independent: undefined,
    resolveLineage: async (artifacts) => ({ artifacts, workLineage: 'resolved' }),
    readAccepted: async () => ({ artifacts: [], complete: true }),
  };
  const read = async (overrides = {}) =>
    (await readRecentWorksView({ ...input, ...overrides })).artifacts.map(({ name }) => name);
  const readLinked = async (message) => [
    {
      type: 'file',
      name: linkedName,
      createdAt: message.timestamp + 1,
      catId: message.catId,
      sourceMessageId: message.id,
    },
  ];

  assert.deepEqual(await read(), ['owner.md']);
  assert.deepEqual(await read(), ['owner.md']);
  assert.deepEqual(authorizationReads, [owner, owner]);
  assert.deepEqual(scans, [['project', owner, true]]);
  ownerHasAccess = false;
  assert.deepEqual(await read(), []);
  ownerHasAccess = true;
  assert.equal(authorizationReads.length, 3);
  assert.equal(scans.length, 1);

  assert.deepEqual(await read({ projectId: undefined }), ['owner.md']);
  assert.deepEqual(await read({ userId: other }), ['other.md']);
  assert.deepEqual(await read({ readLinked }), ['linked.md']);
  assert.deepEqual(await read({ readLinked }), ['linked.md']);
  assert.deepEqual(await read(), ['owner.md']);
  assert.deepEqual(scans, [
    ['project', owner, true],
    ['lobby', owner, true],
    ['project', other, true],
    ['project', owner, 'with-content'],
  ]);

  append('published.md', owner, 30);
  invalidateRecentWorksViewCache(owner);
  assert.deepEqual(await read(), ['published.md']);
  assert.deepEqual(await read({ userId: other }), ['other.md']);
  assert.deepEqual(await read({ readLinked }), ['linked.md']);
  assert.deepEqual(scans.slice(4), [
    ['project', owner, true],
    ['project', owner, 'with-content'],
  ]);

  linkedName = 'linked-after-invalidation.md';
  invalidateWorkspaceLinkArtifactCache();
  assert.deepEqual(await read({ readLinked }), ['linked-after-invalidation.md']);
  assert.deepEqual(scans.slice(6), [['project', owner, 'with-content']]);
  assert.equal(authorizationReads.length, 12);
});

test('workspace link cache reuses confirmed ENOENT and resolved links and observes explicit invalidation', async () => {
  const key = '/synthetic/file.md';
  const lookupResult = {
    locator: { worktreeId: 'fixture', path: 'file.md' },
    mime: 'text/markdown',
    physicalPath: key,
  };
  const missing = (error) => error.code === 'ENOENT';
  let exists = false;
  let attempts = 0;
  const lookup = () =>
    resolveWorkspaceLinkArtifactCached(
      key,
      async () => {
        attempts += 1;
        if (!exists) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
        return lookupResult;
      },
      missing,
    );

  assert.equal(await lookup(), undefined);
  assert.equal(await lookup(), undefined);
  assert.equal(attempts, 1);
  exists = true;
  invalidateWorkspaceLinkArtifactCache();
  assert.deepEqual(await lookup(), lookupResult);
  assert.deepEqual(await lookup(), lookupResult);
  assert.equal(attempts, 2);
});
