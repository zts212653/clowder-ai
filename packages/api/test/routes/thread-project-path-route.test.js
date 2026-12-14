import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import Fastify from 'fastify';

const { threadsRoutes } = await import('../../dist/routes/threads.js');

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
  const calls = { updateTitle: [], updateProjectPath: [], updateLabels: [], observeThreadIndex: [] };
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
    updateLabels: async (id, labels) => {
      calls.updateLabels.push({ id, labels });
      if (current && id === current.id) current.labels = labels;
    },
    updateBacklogItem: async (id, backlogItemId) => {
      if (current && id === current.id) current.backlogItemId = backlogItemId;
    },
    list: async () => (current ? [current] : []),
    listByProject: async () => (current ? [current] : []),
  };
  const observeThreadIndex = async (input) => {
    calls.observeThreadIndex.push({ input, projectPath: current.projectPath, title: current.title });
  };
  return { threadStore, observeThreadIndex, calls, getCurrent: () => current };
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
    tempRoot = realpathSync(mkdtempSync(join(tmpdir(), 'thread-project-path-route-')));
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

  async function buildApp(thread, extraOpts = {}) {
    const fake = makeFakeStore(thread);
    app = Fastify({ logger: false });
    app.addHook('onRequest', async (request) => {
      const uid = request.headers['x-cat-cafe-user'];
      if (typeof uid === 'string') {
        request.sessionUserId = uid;
      }
    });
    await app.register(threadsRoutes, {
      threadStore: fake.threadStore,
      messageStore: { getByThread: async () => [], getByThreadBefore: async () => [] },
      taskStore: { listByThread: async () => [] },
      observeThreadIndex: fake.observeThreadIndex,
      ...extraOpts,
    });
    return fake;
  }

  it('observes the owner and the new workspace after rebinding to an allowed directory', async () => {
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
    assert.deepEqual(fake.calls.observeThreadIndex, [
      { input: { threadId: 'T1', userId: 'alice' }, projectPath: realpathSync(targetDir), title: 'Initial Title' },
    ]);
  });

  for (const detachFeature of [false, true]) {
    it(`observes a combined title and directory PATCH once (detach feature: ${detachFeature})`, async () => {
      const { targetDir } = setupTempDirs();
      const fake = await buildApp(makeThread({ backlogItemId: 'feature-1' }));
      const res = await app.inject({
        method: 'PATCH',
        url: '/api/threads/T1',
        headers: AUTH_OWNER,
        payload: { title: 'Moved', projectPath: targetDir, ...(detachFeature ? { backlogItemId: null } : {}) },
      });
      assert.equal(res.statusCode, 200, res.body);
      assert.equal(res.json().backlogItemId, detachFeature ? null : 'feature-1');
      assert.deepEqual(fake.calls.observeThreadIndex, [
        {
          input: { threadId: 'T1', userId: 'alice', ...(detachFeature ? { immediate: true } : {}) },
          projectPath: realpathSync(targetDir),
          title: 'Moved',
        },
      ]);
    });
  }

  it('keeps a successful rebind when the optional index observer fails', async () => {
    const { targetDir } = setupTempDirs();
    let observations = 0;
    const fake = await buildApp(makeThread(), {
      observeThreadIndex: async () => {
        observations++;
        throw new Error('fixture index unavailable');
      },
    });
    const res = await app.inject({
      method: 'PATCH',
      url: '/api/threads/T1',
      headers: AUTH_OWNER,
      payload: { projectPath: targetDir },
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(observations, 1);
    assert.equal(fake.getCurrent().projectPath, realpathSync(targetDir));
  });

  it('does not grant workspace rebinding to an implicit default user', async () => {
    const { targetDir } = setupTempDirs();
    const fake = await buildApp(makeThread({ createdBy: 'default-user' }));
    const res = await app.inject({
      method: 'PATCH',
      url: '/api/threads/T1',
      payload: { title: 'Should Not Apply', projectPath: targetDir },
    });
    assert.equal(res.statusCode, 404);
    assert.deepEqual(fake.calls.updateTitle, []);
    assert.deepEqual(fake.calls.updateProjectPath, []);
    assert.deepEqual(fake.calls.observeThreadIndex, []);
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

  it('rejects combined PATCH with valid projectPath and foreign label IDs without mutating workspace or index', async () => {
    const { targetDir } = setupTempDirs();
    const fake = await buildApp(makeThread(), {
      labelStore: {
        list: async () => [{ id: 'label-owned-by-alice', name: 'Owned' }],
      },
    });

    const res = await app.inject({
      method: 'PATCH',
      url: '/api/threads/T1',
      headers: AUTH_OWNER,
      payload: {
        title: 'Should Not Apply',
        projectPath: targetDir,
        labels: ['label-owned-by-someone-else'],
      },
    });

    assert.equal(res.statusCode, 400);
    assert.deepEqual(res.json().invalidIds, ['label-owned-by-someone-else']);
    assert.equal(fake.calls.updateTitle.length, 0);
    assert.equal(fake.calls.updateProjectPath.length, 0);
    assert.equal(fake.calls.updateLabels.length, 0);
    assert.equal(fake.calls.observeThreadIndex.length, 0);
    assert.equal(fake.getCurrent().projectPath, '/removed/worktree/path');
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

  it('rejects projectPath changes on system-managed threads and virtual namespace bindings neutrally', async () => {
    const { targetDir } = setupTempDirs();
    for (const overrides of [
      { projectPath: 'games/werewolf' },
      { projectPath: 'virtual/room-42' },
      { threadKind: 'concierge', projectPath: 'default' },
      { threadKind: 'gate-keeping', projectPath: 'default' },
    ]) {
      const fake = await buildApp(makeThread(overrides));
      const res = await app.inject({
        method: 'PATCH',
        url: '/api/threads/T1',
        headers: AUTH_OWNER,
        payload: { projectPath: targetDir },
      });
      assert.equal(res.statusCode, 400, `expected 400 for ${JSON.stringify(overrides)}`);
      assert.equal(fake.calls.updateProjectPath.length, 0);
      await app.close();
      app = null;
    }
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
