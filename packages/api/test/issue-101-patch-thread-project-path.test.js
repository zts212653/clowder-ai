import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import Fastify from 'fastify';

const { threadsRoutes } = await import('../dist/routes/threads.js');

const AUTH_OWNER = { 'x-cat-cafe-user': 'alice' };
const AUTH_STRANGER = { 'x-cat-cafe-user': 'mallory' };

function makeThread(overrides = {}) {
  return {
    id: 'T1',
    title: 'Initial Title',
    projectPath: '/removed/worktree/path',
    createdBy: 'alice',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    pinned: false,
    favorited: false,
    ...overrides,
  };
}

function makeFakeStore(initialThread) {
  const current = initialThread ? { ...initialThread } : null;
  const calls = { updateTitle: [], updateProjectPath: [], markThreadDirty: [] };
  const threadStore = {
    get: async (id) => (current && id === current.id ? { ...current } : null),
    updateTitle: async (id, title) => {
      calls.updateTitle.push({ id, title });
      if (current && id === current.id) current.title = title;
    },
    updateProjectPath: async (id, projectPath) => {
      calls.updateProjectPath.push({ id, projectPath });
      if (current && id === current.id) current.projectPath = projectPath;
    },
    list: async () => (current ? [current] : []),
    listByProject: async () => (current ? [current] : []),
  };
  const indexBuilder = {
    markThreadDirty: (id) => {
      calls.markThreadDirty.push(id);
    },
  };
  return { threadStore, indexBuilder, calls, getCurrent: () => current };
}

describe('PATCH /api/threads/:id projectPath rebinding (clowder-ai#101)', () => {
  let app;
  let tempRoot;
  let prevAllowedRoots;
  let prevRuntimeRoot;
  let prevWorkspaceRoot;

  afterEach(async () => {
    if (app) await app.close();
    app = null;
    if (prevAllowedRoots === undefined) {
      delete process.env.PROJECT_ALLOWED_ROOTS;
    } else {
      process.env.PROJECT_ALLOWED_ROOTS = prevAllowedRoots;
    }
    if (prevRuntimeRoot === undefined) {
      delete process.env.CAT_CAFE_RUNTIME_ROOT;
    } else {
      process.env.CAT_CAFE_RUNTIME_ROOT = prevRuntimeRoot;
    }
    if (prevWorkspaceRoot === undefined) {
      delete process.env.CAT_CAFE_WORKSPACE_ROOT;
    } else {
      process.env.CAT_CAFE_WORKSPACE_ROOT = prevWorkspaceRoot;
    }
    if (tempRoot) {
      rmSync(tempRoot, { recursive: true, force: true });
      tempRoot = null;
    }
  });

  function setupTempDirs() {
    prevAllowedRoots = process.env.PROJECT_ALLOWED_ROOTS;
    prevRuntimeRoot = process.env.CAT_CAFE_RUNTIME_ROOT;
    prevWorkspaceRoot = process.env.CAT_CAFE_WORKSPACE_ROOT;
    tempRoot = realpathSync(mkdtempSync(join(tmpdir(), 'patch-project-path-')));
    const allowedRoot = join(tempRoot, 'allowed');
    const targetDir = join(allowedRoot, 'repo-a');
    const outsideDir = join(tempRoot, 'outside');
    const runtimeDir = join(allowedRoot, 'runtime');
    mkdirSync(targetDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    mkdirSync(runtimeDir, { recursive: true });
    process.env.PROJECT_ALLOWED_ROOTS = allowedRoot;
    process.env.CAT_CAFE_RUNTIME_ROOT = runtimeDir;
    process.env.CAT_CAFE_WORKSPACE_ROOT = targetDir;
    return { allowedRoot, targetDir, outsideDir, runtimeDir };
  }

  async function buildApp(thread) {
    const fake = makeFakeStore(thread);
    app = Fastify();
    await app.register(threadsRoutes, {
      threadStore: fake.threadStore,
      messageStore: { getByThread: async () => [], getByThreadBefore: async () => [] },
      taskStore: { listByThread: async () => [] },
      indexBuilder: fake.indexBuilder,
    });
    return fake;
  }

  it('rebinds projectPath to an existing allowed directory and marks evidence index dirty', async () => {
    const { targetDir } = setupTempDirs();
    const fake = await buildApp(makeThread());

    const res = await app.inject({
      method: 'PATCH',
      url: '/api/threads/T1',
      headers: AUTH_OWNER,
      payload: { projectPath: targetDir },
    });

    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.projectPath, realpathSync(targetDir));
    assert.deepEqual(fake.calls.updateProjectPath, [{ id: 'T1', projectPath: realpathSync(targetDir) }]);
    assert.deepEqual(fake.calls.markThreadDirty, ['T1']);
  });

  it('allows resetting an orphaned projectPath back to default', async () => {
    setupTempDirs();
    const fake = await buildApp(makeThread());

    const res = await app.inject({
      method: 'PATCH',
      url: '/api/threads/T1',
      headers: AUTH_OWNER,
      payload: { projectPath: 'default' },
    });

    assert.equal(res.statusCode, 200);
    assert.equal(res.json().projectPath, 'default');
    assert.deepEqual(fake.calls.updateProjectPath, [{ id: 'T1', projectPath: 'default' }]);
  });

  it('rejects non-existent or out-of-root paths without partially mutating title', async () => {
    const { allowedRoot, outsideDir } = setupTempDirs();
    const fake = await buildApp(makeThread());

    const missingRes = await app.inject({
      method: 'PATCH',
      url: '/api/threads/T1',
      headers: AUTH_OWNER,
      payload: { title: 'Should Not Apply', projectPath: join(allowedRoot, 'does-not-exist') },
    });
    assert.equal(missingRes.statusCode, 400);
    assert.equal(fake.calls.updateTitle.length, 0);
    assert.equal(fake.calls.updateProjectPath.length, 0);

    const outsideRes = await app.inject({
      method: 'PATCH',
      url: '/api/threads/T1',
      headers: AUTH_OWNER,
      payload: { title: 'Should Not Apply Either', projectPath: outsideDir },
    });
    assert.equal(outsideRes.statusCode, 400);
    assert.equal(fake.calls.updateTitle.length, 0);
    assert.equal(fake.calls.updateProjectPath.length, 0);
  });

  it('rejects runtime checkout root with 403 and no mutation', async () => {
    const { runtimeDir } = setupTempDirs();
    const fake = await buildApp(makeThread());

    const res = await app.inject({
      method: 'PATCH',
      url: '/api/threads/T1',
      headers: AUTH_OWNER,
      payload: { title: 'Should Not Apply', projectPath: runtimeDir },
    });
    assert.equal(res.statusCode, 403);
    assert.equal(fake.calls.updateTitle.length, 0);
    assert.equal(fake.calls.updateProjectPath.length, 0);
  });

  it('returns 404 when a non-owner attempts to change projectPath', async () => {
    const { targetDir } = setupTempDirs();
    const fake = await buildApp(makeThread());

    const res = await app.inject({
      method: 'PATCH',
      url: '/api/threads/T1',
      headers: AUTH_STRANGER,
      payload: { title: 'Hijack', projectPath: targetDir },
    });
    assert.equal(res.statusCode, 404);
    assert.equal(fake.calls.updateTitle.length, 0);
    assert.equal(fake.calls.updateProjectPath.length, 0);
  });

  it('rejects projectPath changes on concierge and games/* virtual threads', async () => {
    const { targetDir } = setupTempDirs();
    const fakeGame = await buildApp(makeThread({ projectPath: 'games/werewolf' }));
    const gameRes = await app.inject({
      method: 'PATCH',
      url: '/api/threads/T1',
      headers: AUTH_OWNER,
      payload: { projectPath: targetDir },
    });
    assert.equal(gameRes.statusCode, 400);
    assert.equal(fakeGame.calls.updateProjectPath.length, 0);

    await app.close();
    app = null;

    const fakeConcierge = await buildApp(makeThread({ threadKind: 'concierge', projectPath: 'default' }));
    const conciergeRes = await app.inject({
      method: 'PATCH',
      url: '/api/threads/T1',
      headers: AUTH_OWNER,
      payload: { projectPath: targetDir },
    });
    assert.equal(conciergeRes.statusCode, 400);
    assert.equal(fakeConcierge.calls.updateProjectPath.length, 0);
  });

  it('rejects empty or whitespace-only projectPath at schema layer', async () => {
    setupTempDirs();
    const fake = await buildApp(makeThread());

    const res = await app.inject({
      method: 'PATCH',
      url: '/api/threads/T1',
      headers: AUTH_OWNER,
      payload: { projectPath: '   ' },
    });
    assert.equal(res.statusCode, 400);
    assert.equal(fake.calls.updateProjectPath.length, 0);
  });
});
