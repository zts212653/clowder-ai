import assert from 'node:assert/strict';
import { test } from 'node:test';
import cookie from '@fastify/cookie';
import Fastify from 'fastify';
import { InvocationRegistry } from '../dist/domains/cats/services/agents/invocation/InvocationRegistry.js';
import { sessionAuthPlugin, sessionRoute } from '../dist/infrastructure/session-auth.js';
import { storyRenderingRoutes } from '../dist/routes/story-rendering.js';
import './helpers/setup-cat-registry.js';

const STORY = '/api/story/feat:f252/rendering';
const baseEntry = { featId: 'F252', subjectKey: 'feat:F252', source: 'event-stream' };
const entries = [
  {
    ...baseEntry,
    entryId: 'split:one',
    at: 1000,
    kind: 'thread_split',
    payload: { parentThreadId: 'thread_main', childThreadId: 'thread_review', catId: 'codex' },
  },
  {
    ...baseEntry,
    entryId: 'merge:one',
    at: 2000,
    kind: 'thread_merge',
    payload: { sourceThreadId: 'thread_review', targetThreadId: 'thread_main', catId: 'opus' },
  },
  {
    ...baseEntry,
    entryId: 'git:one',
    at: 3000,
    kind: 'branch_pushed',
    source: 'git-ref-snapshot',
    payload: { snapshot: { associatedThreadIds: ['thread_main', 'thread_git'] } },
  },
];
const projection = {
  featId: 'F252',
  entries,
  countsBySource: { 'event-stream': 2, 'historical-stitched': 0, 'git-ref-snapshot': 1 },
  countsByKind: { thread_split: 1, thread_merge: 1, branch_pushed: 1 },
  appliedEntryCount: 3,
  createdAt: 1000,
  updatedAt: 3000,
};

async function buildApp(t, { includeThreadReader = true, callbackRegistry } = {}) {
  const app = Fastify();
  t.after(() => app.close());
  const trajectoryReads = [];
  const threadReads = [];
  async function loadTrajectory(featId) {
    trajectoryReads.push(featId);
    return featId === projection.featId ? projection : null;
  }
  async function loadThreadTitle(threadId) {
    threadReads.push(threadId);
    if (threadId === 'thread_review') throw new Error('Thread title temporarily unavailable');
    return threadId === 'thread_main' ? 'Main Discussion' : null;
  }
  await app.register(cookie);
  await app.register(sessionAuthPlugin);
  await app.register(sessionRoute);
  await app.register(storyRenderingRoutes, {
    sources: { loadTrajectory, ...(includeThreadReader ? { loadThreadTitle } : {}) },
    callbackRegistry,
  });
  const session = await app.inject({ url: '/api/session' });
  assert.equal(session.statusCode, 200);
  const headers = { cookie: session.headers['set-cookie'].split(';')[0] };
  return { app, headers, trajectoryReads, threadReads };
}

test('Story rendering reads the canonical trajectory, labels each lane once and keeps fallback labels', async (t) => {
  const { app, headers, trajectoryReads, threadReads } = await buildApp(t);
  const response = await app.inject({ url: STORY, headers });
  assert.equal(response.statusCode, 200);
  const story = response.json();
  assert.equal(story.storyId, 'feat:F252');
  assert.equal(story.title, 'F252: Feature Story');
  assert.deepEqual(
    story.lanes.map(({ threadId, threadName }) => [threadId, threadName]),
    [
      ['thread_main', 'Main Discussion'],
      ['thread_review', 'thread_review'],
      ['thread_git', 'thread_git'],
    ],
  );
  assert.deepEqual(
    story.edges.map(({ kind }) => kind),
    ['thread_split', 'thread_merge'],
  );
  assert.deepEqual(story.timeRange, { start: 1000, end: 3000 });
  assert.deepEqual(trajectoryReads, ['F252']);
  assert.deepEqual(threadReads.sort(), ['thread_git', 'thread_main', 'thread_review']);
});

test('Story rendering can use the trajectory reader alone', async (t) => {
  const { app, headers, threadReads } = await buildApp(t, { includeThreadReader: false });
  const response = await app.inject({ url: STORY, headers });
  assert.equal(response.statusCode, 200);
  assert.ok(response.json().lanes.every(({ threadId, threadName }) => threadId === threadName));
  assert.deepEqual(threadReads, []);
});

test('Story rendering rejects missing authorization or invalid IDs before reading the sources', async (t) => {
  const { app, headers, trajectoryReads, threadReads } = await buildApp(t);
  assert.equal((await app.inject({ url: STORY })).statusCode, 401);
  const invalidKind = await app.inject({ url: '/api/story/session:one/rendering', headers });
  assert.equal(invalidKind.statusCode, 400);
  assert.equal(invalidKind.json().error, 'invalid_story_id');
  const invalidId = await app.inject({ url: '/api/story/feat:invalid/rendering', headers });
  assert.equal(invalidId.statusCode, 400);
  assert.equal(invalidId.json().error, 'invalid_feat_id');
  assert.deepEqual(trajectoryReads, []);
  assert.deepEqual(threadReads, []);
});

test('Story rendering returns 404 for a missing trajectory before looking up titles', async (t) => {
  const { app, headers, trajectoryReads, threadReads } = await buildApp(t);
  const response = await app.inject({ url: '/api/story/feat:F999/rendering', headers });
  assert.equal(response.statusCode, 404);
  assert.equal(response.json().error, 'not_found');
  assert.deepEqual(trajectoryReads, ['F999']);
  assert.deepEqual(threadReads, []);
});

test('Story rendering accepts a registered callback invocation without a browser session', async (t) => {
  const callbackRegistry = new InvocationRegistry();
  const { app, trajectoryReads } = await buildApp(t, { callbackRegistry });
  const { invocationId, callbackToken } = await callbackRegistry.create('story-owner', 'codex', 'story-thread');
  const headers = { 'x-invocation-id': invocationId, 'x-callback-token': callbackToken };

  const invalidStory = await app.inject({ url: '/api/story/session:one/rendering', headers });
  assert.equal(invalidStory.statusCode, 400);
  assert.equal(invalidStory.json().error, 'invalid_story_id');
  assert.deepEqual(trajectoryReads, []);

  const response = await app.inject({ url: STORY, headers });
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().storyId, 'feat:F252');
  assert.deepEqual(trajectoryReads, ['F252']);
});
