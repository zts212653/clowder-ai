import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import Fastify from 'fastify';
import { tasteBrowseRoutes } from '../dist/routes/taste-browse.js';
import { createTasteBrowseFixture } from './helpers/taste-browse-fixture.js';

const publicPath = 'docs/taste/vignettes/approved.md';
const privatePath = 'private/taste/private.md';
const vignette = (privacy = 'public', quote = 'synthetic draft') =>
  `---\nwhen: 2026-09-25\nquotes: ["${quote}"]\nscene: "fixture"\ntags: ["fixture"]\ndimension: visual-quality\nprivacy: ${privacy}\n---\n`;

async function bootTaste(t, canonicalRoot, options) {
  const app = Fastify();
  app.addHook('preHandler', async (request) => {
    request.sessionUserId = request.headers['x-test-session'];
    request.sessionBindingId = 'taste-fixture-session';
    request.sessionCsrfToken = 'taste-fixture-csrf';
  });
  await app.register(tasteBrowseRoutes, {
    ownerUserId: 'owner',
    browse:
      options.browse ??
      createTasteBrowseFixture({ canonicalRoot: () => canonicalRoot, approvalLockKey: () => 'unused' }),
    readPublicationSource: options.readPublicationSource,
    lifecycleService: options.lifecycleService,
    readObservatory: async () => ({ entries: [], coverage: { totalUnverified: 0 }, dimensionHints: null }),
    proposalStore: { get: async () => null },
    threadStore: { get: async () => null, list: async () => [] },
    messageStore: { getById: async () => null },
  });
  t.after(() => app.close());
  return (url, request = {}) =>
    app.inject({
      ...request,
      url,
      headers: { 'x-test-session': 'owner', ...request.headers },
    });
}

test('a workspace without a Git publication source returns 200, not_published and an empty page', async (t) => {
  const plain = mkdtempSync(join(tmpdir(), 'f321-taste-nogit-'));
  mkdirSync(join(plain, 'docs/taste/vignettes'), { recursive: true });
  writeFileSync(join(plain, publicPath), vignette());
  try {
    const getPage = await bootTaste(t, plain, { readPublicationSource: async () => 'no_git' });
    const response = await getPage('/api/memory/taste');
    assert.equal(response.statusCode, 200, response.body);
    const body = response.json();
    assert.deepEqual(body.entries, []);
    assert.equal(body.readStatus, 'ready');
    assert.equal(body.publicationStatus, 'not_published');
  } finally {
    rmSync(plain, { recursive: true, force: true });
  }
});

test('valid owner detail and action requests return 404 without a Git publication source', async (t) => {
  const executeOwnerAction = t.mock.fn(async () => ({ status: 'retired' }));
  const id = 'taste-' + 'a'.repeat(24);
  const get = await bootTaste(t, null, {
    readPublicationSource: async () => 'no_git',
    browse: {
      get: async () => ({
        sourcePath: publicPath,
        visibility: 'public',
        status: 'active',
        payload: { when: '2026-09-25', quotes: ['synthetic draft'], scene: 'fixture', tags: ['fixture'] },
      }),
      actionSource: async () => publicPath,
    },
    lifecycleService: { executeOwnerAction },
  });
  const detail = await get('/api/memory/taste/' + id);
  const action = await get('/api/memory/taste/' + id + '/actions', {
    method: 'POST',
    headers: { origin: 'http://127.0.0.1:3000', 'x-csrf-token': 'taste-fixture-csrf' },
    payload: {
      action: 'retire',
      requestId: 'owner-action:018f2d5e-9f45-7d8c-a829-88f6440a4f15',
      expectedRevision: 'sha256:' + 'b'.repeat(64),
    },
  });
  assert.deepEqual([detail.statusCode, action.statusCode], [404, 404]);
  assert.equal(executeOwnerAction.mock.callCount(), 0);
});

test('unpublished public drafts are filtered while authorized private entries stay visible', async (t) => {
  const repo = mkdtempSync(join(tmpdir(), 'f321-taste-noref-'));
  mkdirSync(join(repo, 'docs/taste/vignettes'), { recursive: true });
  mkdirSync(join(repo, 'private/taste'), { recursive: true });
  writeFileSync(join(repo, publicPath), vignette());
  writeFileSync(join(repo, privatePath), vignette('sensitive', 'synthetic private'));
  try {
    execFileSync('git', ['-C', repo, 'init', '-b', 'main'], { stdio: 'pipe' });
    const getPage = await bootTaste(t, repo, { readPublicationSource: async () => 'not_published' });
    const response = await getPage('/api/memory/taste');
    assert.equal(response.statusCode, 200, response.body);
    const body = response.json();
    assert.equal(
      body.entries.some((entry) => entry.visibility === 'public'),
      false,
      'unpublished public worktree drafts must not be listed',
    );
    assert.equal(
      body.entries.some((entry) => entry.visibility === 'private'),
      true,
      'authorized private entries stay visible',
    );
    assert.equal(body.publicationStatus, 'not_published');
    const publicId = 'taste-' + createHash('sha256').update(publicPath).digest('hex').slice(0, 24);
    assert.equal((await getPage('/api/memory/taste/' + publicId)).statusCode, 404);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('a failed Git probe or a disabled plugin still returns 503', async (t) => {
  const getPage = await bootTaste(t, null, {
    readPublicationSource: async () => {
      throw new Error('Git probe failed');
    },
    browse: { list: async () => assert.fail('failed probe must never read the plugin') },
  });
  const stopped = await bootTaste(t, null, {
    readPublicationSource: async () => 'not_published',
    browse: {
      list: async () => {
        throw new Error('memory_unavailable');
      },
    },
  });
  for (const read of [getPage, stopped]) {
    const response = await read('/api/memory/taste');
    assert.equal(response.statusCode, 503, response.body);
    assert.equal(response.json().error, 'Taste source unavailable');
  }
});
