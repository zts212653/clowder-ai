import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import Fastify from 'fastify';

const { registerActiveExecutionRoutes } = await import('../dist/routes/active-execution-routes.js');
const { waitForWindowsProviderFinalization } = await import('../dist/utils/windows-provider-host.js');

const USER_ID = 'user-a';

function buildDeps(projectPath = '/project/cafe') {
  const threads = [
    { id: 'thread-a', title: 'A', projectPath, createdBy: USER_ID },
    { id: 'thread-b', title: 'B', projectPath, createdBy: USER_ID },
    { id: 'thread-c', title: 'C', projectPath: '/project/other', createdBy: USER_ID },
  ];
  const executions = new Map([
    ['thread-a', { catId: 'codex-sol', executionId: 'inv-a', startedAt: 100 }],
    ['thread-b', { catId: 'opus5', executionId: 'inv-b', startedAt: 200 }],
    ['thread-c', { catId: 'codex-terra', executionId: 'inv-c', startedAt: 300 }],
  ]);
  return {
    threadStore: {
      get: mock.fn(async (threadId) => threads.find((thread) => thread.id === threadId) ?? null),
      listByProject: mock.fn(async (userId, projectPath) =>
        userId === USER_ID ? threads.filter((thread) => thread.projectPath === projectPath) : [],
      ),
    },
    invocationTracker: {
      getUserId: (threadId) => (executions.has(threadId) ? USER_ID : null),
      getExecutionId: (threadId) => executions.get(threadId)?.executionId,
    },
    dynamicTaskStore: { getAll: () => [] },
    turnExecutions: {
      get: mock.fn(async (id) => ({
        invocationId: id,
        parentInvocationId: 'inv-a',
        threadId: 'thread-a',
        userId: USER_ID,
        catId: 'codex-sol',
        status: 'running',
      })),
    },
    resolveLiveExecutions: mock.fn(async (threadId, userId) => {
      const execution = executions.get(threadId);
      if (!execution || userId !== USER_ID) return [];
      return [
        {
          ...execution,
          invocationId: `child-${execution.executionId}`,
          ownerUserId: USER_ID,
          controlSource: 'tracker',
        },
      ];
    }),
    cancelExactLiveInvocation: mock.fn(async () => ({ cancelled: true })),
  };
}

function inject(app, projectPath, userId = USER_ID) {
  return new Promise((resolve, reject) => {
    app.inject(
      {
        method: 'GET',
        url: `/api/executions/active?projectPath=${encodeURIComponent(projectPath)}`,
        headers: { 'x-cat-cafe-user': userId },
      },
      (error, response) => {
        if (error) reject(error);
        else resolve(response);
      },
    );
  });
}

describe('F295 user/project active execution resource', () => {
  let app;
  let deps;

  beforeEach(async () => {
    deps = buildDeps();
    app = Fastify();
    registerActiveExecutionRoutes(app, deps);
    await app.ready();
  });

  afterEach(async () => {
    await app?.close();
  });

  it('shows finalizing without hiding exact Stop or changing another execution', async () => {
    deps.cancelExactLiveInvocation.mock.mockImplementation(async () => ({
      cancelled: false,
      cancellationRequested: true,
    }));
    const execution = {
      executionId: 'inv-a',
      invocationId: 'child-inv-a',
      threadId: 'thread-a',
      userId: USER_ID,
      catId: 'codex-sol',
    };
    let confirm;
    const exit = new Promise((resolve) => {
      confirm = resolve;
    });
    const completed = waitForWindowsProviderFinalization(execution, () => exit);
    try {
      const response = await inject(app, '/project/cafe');
      const [first, second] = response.json().executions;
      assert.equal(first.phase, 'finalizing');
      assert.deepEqual(first.cancelability, {
        state: 'cancelable',
        target: { kind: 'live_invocation', threadId: 'thread-a', catId: 'codex-sol', executionId: 'inv-a' },
      });
      assert.equal(second.phase, undefined);
      const stop = await app.inject({
        method: 'POST',
        url: '/api/threads/thread-a/executions/live/inv-a/cancel',
        payload: { catId: 'codex-sol', expectedInvocationId: 'child-inv-a' },
        headers: { 'x-cat-cafe-user': USER_ID },
      });
      assert.equal(stop.statusCode, 202);
      assert.equal(stop.json().cancellationRequested, true);
      assert.equal(deps.cancelExactLiveInvocation.mock.callCount(), 1);
      assert.equal(deps.cancelExactLiveInvocation.mock.calls[0].arguments[0].candidate.invocationId, 'child-inv-a');
    } finally {
      confirm(true);
      await completed;
    }
  });

  it('uses the same user-wide resource across project anchors and hydrates only admitted live candidates', async () => {
    const candidateRead = mock.fn(async (userId, ids) =>
      userId === USER_ID && ids.includes('thread-c')
        ? [{ id: 'thread-c', title: 'C', projectPath: '/project/other', createdBy: USER_ID }]
        : [],
    );
    deps.threadStore.listCandidates = candidateRead;
    deps.buildLiveCandidateSnapshot = async () => ({ threadIds: ['thread-c', 'foreign'], complete: true });
    const response = await app.inject({
      method: 'GET',
      url: '/api/executions/active?scope=all',
      headers: { 'x-cat-cafe-user': USER_ID },
    });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(candidateRead.mock.calls[0].arguments, [USER_ID, ['thread-c', 'foreign']]);
    assert.deepEqual(
      response.json().executions.map((row) => [row.threadId, row.projectPath]),
      [['thread-c', '/project/other']],
    );
    assert.equal(deps.threadStore.listByProject.mock.callCount(), 0);
    assert.deepEqual(
      deps.resolveLiveExecutions.mock.calls.map((call) => call.arguments[0]),
      ['thread-c'],
    );
  });

  it('falls back to complete visible enumeration when a global candidate snapshot is incomplete', async () => {
    deps.threadStore.list = mock.fn(async () => [
      { id: 'thread-c', title: 'C', projectPath: '/project/other', createdBy: USER_ID },
    ]);
    deps.threadStore.listCandidates = mock.fn(async () => []);
    deps.buildLiveCandidateSnapshot = async () => ({ threadIds: [], complete: false });
    const response = await app.inject({
      method: 'GET',
      url: '/api/executions/active?scope=all',
      headers: { 'x-cat-cafe-user': USER_ID },
    });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(
      response.json().executions.map((row) => row.threadId),
      ['thread-c'],
    );
    assert.equal(deps.threadStore.listCandidates.mock.callCount(), 0);
  });

  it('keeps other projects fresh when one project live read fails and does not reuse its previous rows', async () => {
    deps.threadStore.list = async () => [
      { id: 'thread-a', title: 'A', projectPath: '/project/cafe', createdBy: USER_ID },
      { id: 'thread-c', title: 'C', projectPath: '/project/other', createdBy: USER_ID },
    ];
    const resolve = deps.resolveLiveExecutions;
    deps.resolveLiveExecutions = async (...args) => {
      if (args[0] === 'thread-c') throw new Error('provider secret must not escape');
      return resolve(...args);
    };
    const response = await app.inject({
      url: '/api/executions/active?scope=all',
      headers: { 'x-cat-cafe-user': USER_ID },
    });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(
      response.json().executions.map((row) => row.threadId),
      ['thread-a'],
    );
    assert.deepEqual(response.json().unavailableProjectPaths, ['/project/other']);
    assert.equal(response.body.includes('provider secret'), false);
  });

  it('keeps pre-admission tracker reservations out of running replies without dropping exact cancellation', async () => {
    deps.resolveLiveExecutions.mock.mockImplementation(async (threadId) =>
      threadId === 'thread-a'
        ? [
            {
              catId: 'codex-sol',
              executionId: 'inv-a',
              startedAt: 100,
              ownerUserId: USER_ID,
              controlSource: 'tracker',
            },
          ]
        : [],
    );
    const list = await app.inject({
      method: 'GET',
      url: '/api/executions/active?projectPath=%2Fproject%2Fcafe',
      headers: { 'x-cat-cafe-user': USER_ID },
    });
    assert.equal(list.statusCode, 200, list.body);
    assert.deepEqual(list.json().executions, []);
    const cancel = await app.inject({
      method: 'POST',
      url: '/api/threads/thread-a/executions/live/inv-a/cancel',
      headers: { 'x-cat-cafe-user': USER_ID },
      payload: { catId: 'codex-sol' },
    });
    assert.equal(cancel.statusCode, 200, cancel.body);
    assert.equal(deps.cancelExactLiveInvocation.mock.callCount(), 1);
  });

  it('a frozen child selector cannot cancel a replacement child under the same parent execution', async () => {
    let child = 'child-original';
    deps.resolveLiveExecutions.mock.mockImplementation(async () => [
      {
        catId: 'codex-sol',
        executionId: 'inv-a',
        invocationId: child,
        startedAt: 100,
        ownerUserId: USER_ID,
        controlSource: 'tracker',
      },
    ]);
    const cancel = () =>
      app.inject({
        method: 'POST',
        url: '/api/threads/thread-a/executions/live/inv-a/cancel',
        headers: { 'x-cat-cafe-user': USER_ID },
        payload: { catId: 'codex-sol', expectedInvocationId: 'child-original' },
      });
    const first = await cancel();
    assert.equal(first.statusCode, 200, first.body);
    assert.equal(deps.cancelExactLiveInvocation.mock.calls[0].arguments[0].candidate.invocationId, 'child-original');
    child = 'child-replacement';
    const stale = await cancel();
    assert.equal(stale.statusCode, 409, stale.body);
    assert.equal(stale.json().code, 'EXECUTION_REPLACED');
    assert.equal(deps.cancelExactLiveInvocation.mock.callCount(), 1);
  });

  it('projects the canonical watcher role while retaining the same exact stop target', async () => {
    deps.resolveLiveExecutions.mock.mockImplementation(async (threadId) =>
      threadId === 'thread-a'
        ? [
            {
              catId: 'codex-sol',
              executionId: 'inv-a',
              invocationId: 'watcher-child',
              startedAt: 100,
              ownerUserId: USER_ID,
              controlSource: 'process_owner',
            },
          ]
        : [],
    );
    deps.turnExecutions.get.mock.mockImplementation(async (id) => ({
      invocationId: id,
      parentInvocationId: 'inv-a',
      threadId: 'thread-a',
      userId: USER_ID,
      catId: 'codex-sol',
      executionKind: 'watcher',
      status: 'running',
    }));
    const response = await app.inject({
      url: '/api/executions/active?projectPath=%2Fproject%2Fcafe',
      headers: { 'x-cat-cafe-user': USER_ID },
    });
    assert.equal(response.statusCode, 200);
    const row = response.json().executions[0];
    assert.equal(row.executionKind, 'watcher');
    assert.equal(row.turnInvocationId, 'watcher-child');
    assert.deepEqual(row.cancelability.target, {
      kind: 'live_invocation',
      threadId: 'thread-a',
      catId: 'codex-sol',
      executionId: 'inv-a',
    });
  });

  it('rechecks the tracker after an awaited canonical child read before sending any cancel', async () => {
    deps.resolveLiveExecutions.mock.mockImplementation(async () => [
      {
        catId: 'codex-sol',
        executionId: 'inv-a',
        invocationId: 'child-original',
        startedAt: 100,
        ownerUserId: USER_ID,
        controlSource: 'tracker',
      },
    ]);
    deps.turnExecutions.get.mock.mockImplementation(async (id) => {
      deps.invocationTracker.getExecutionId = () => 'inv-replacement';
      return {
        invocationId: id,
        parentInvocationId: 'inv-a',
        threadId: 'thread-a',
        userId: USER_ID,
        catId: 'codex-sol',
        status: 'running',
      };
    });
    const response = await app.inject({
      method: 'POST',
      url: '/api/threads/thread-a/executions/live/inv-a/cancel',
      headers: { 'x-cat-cafe-user': USER_ID },
      payload: { catId: 'codex-sol', expectedInvocationId: 'child-original' },
    });
    assert.equal(response.statusCode, 409, response.body);
    assert.equal(response.json().code, 'EXECUTION_REPLACED');
    assert.equal(deps.cancelExactLiveInvocation.mock.callCount(), 0);
  });

  it('a projection pairing an old child with a newer tracker parent cannot stop that newer parent', async () => {
    deps.resolveLiveExecutions.mock.mockImplementation(async () => [
      {
        catId: 'codex-sol',
        executionId: 'inv-new',
        invocationId: 'child-original',
        startedAt: 100,
        ownerUserId: USER_ID,
        controlSource: 'tracker',
      },
    ]);
    const stale = await app.inject({
      method: 'POST',
      url: '/api/threads/thread-a/executions/live/inv-new/cancel',
      headers: { 'x-cat-cafe-user': USER_ID },
      payload: { catId: 'codex-sol', expectedInvocationId: 'child-original' },
    });
    assert.equal(stale.statusCode, 409, stale.body);
    assert.equal(stale.json().code, 'EXECUTION_REPLACED');
    assert.equal(deps.cancelExactLiveInvocation.mock.callCount(), 0);
  });

  it('a frozen child selector never inherits the legacy per-cat replacement intent', async () => {
    deps.resolveLiveExecutions.mock.mockImplementation(async () => [
      {
        catId: 'codex-sol',
        executionId: 'new-parent',
        invocationId: 'new-child',
        startedAt: 200,
        ownerUserId: USER_ID,
      },
    ]);
    deps.reconcileInactiveLiveInvocation = mock.fn(async () => ({ reconciled: true }));
    const response = await app.inject({
      method: 'POST',
      url: '/api/threads/thread-a/executions/live/inv-a/cancel',
      headers: { 'x-cat-cafe-user': USER_ID },
      payload: { catId: 'codex-sol', expectedInvocationId: 'child-original' },
    });
    assert.equal(response.statusCode, 409, response.body);
    assert.equal(response.json().code, 'EXECUTION_REPLACED');
    assert.equal(deps.cancelExactLiveInvocation.mock.callCount(), 0);
    assert.equal(deps.reconcileInactiveLiveInvocation.mock.callCount(), 0);
  });

  it('an absent frozen child with incomplete control truth cannot trigger legacy read-repair', async () => {
    deps.resolveLiveExecutions.mock.mockImplementation(async () => []);
    deps.isLiveExecutionControlPlaneComplete = async () => false;
    deps.reconcileInactiveLiveInvocation = mock.fn(async () => ({ reconciled: true }));
    const response = await app.inject({
      method: 'POST',
      url: '/api/threads/thread-a/executions/live/inv-a/cancel',
      headers: { 'x-cat-cafe-user': USER_ID },
      payload: { catId: 'codex-sol', expectedInvocationId: 'child-original' },
    });
    assert.equal(response.statusCode, 503, response.body);
    assert.equal(deps.reconcileInactiveLiveInvocation.mock.callCount(), 0);
    assert.equal(deps.cancelExactLiveInvocation.mock.callCount(), 0);
  });

  it('unknown canonical child truth refuses an exact Stop without replacing its authority', async () => {
    deps.resolveLiveExecutions.mock.mockImplementation(async () => [
      {
        catId: 'codex-sol',
        executionId: 'inv-a',
        invocationId: 'child-original',
        startedAt: 100,
        ownerUserId: USER_ID,
      },
    ]);
    deps.turnExecutions.get.mock.mockImplementation(async () => null);
    const response = await app.inject({
      method: 'POST',
      url: '/api/threads/thread-a/executions/live/inv-a/cancel',
      headers: { 'x-cat-cafe-user': USER_ID },
      payload: { catId: 'codex-sol', expectedInvocationId: 'child-original' },
    });
    assert.equal(response.statusCode, 503, response.body);
    assert.equal(deps.cancelExactLiveInvocation.mock.callCount(), 0);
  });

  it('native control receipts preserve the exact authorized child and observe only a real cancel', async () => {
    await app.close();
    let authorized = false;
    const port = {
      authorize: mock.fn(() => authorized),
      observe: mock.fn(),
    };
    deps.controlReceipts = () => port;
    deps.resolveLiveExecutions.mock.mockImplementation(async () => [
      {
        catId: 'codex-sol',
        executionId: 'inv-a',
        invocationId: 'child-original',
        startedAt: 100,
        ownerUserId: USER_ID,
      },
    ]);
    app = Fastify();
    registerActiveExecutionRoutes(app, deps);
    const cancel = () =>
      app.inject({
        method: 'POST',
        url: '/api/threads/thread-a/executions/live/inv-a/cancel?controlReceiptRef=owned-receipt',
        headers: { 'x-cat-cafe-user': USER_ID },
        payload: { catId: 'codex-sol', expectedInvocationId: 'child-original' },
      });
    assert.equal((await cancel()).statusCode, 409);
    assert.equal(deps.cancelExactLiveInvocation.mock.callCount(), 0);
    assert.equal(port.observe.mock.callCount(), 0);
    authorized = true;
    const success = await cancel();
    assert.equal(success.statusCode, 200, success.body);
    assert.deepEqual(port.authorize.mock.calls.at(-1).arguments, [
      'owned-receipt',
      USER_ID,
      {
        kind: 'live',
        threadId: 'thread-a',
        executionId: 'inv-a',
        catId: 'codex-sol',
        invocationId: 'child-original',
      },
    ]);
    assert.deepEqual(port.observe.mock.calls.at(-1).arguments, ['owned-receipt', USER_ID, 200, true, undefined]);
  });

  it('emits queryable stage traces without encoding a latency threshold', async () => {
    await app.close();
    const records = [];
    app = Fastify({
      logger: {
        level: 'info',
        stream: { write: (line) => records.push(JSON.parse(line)) },
      },
    });
    registerActiveExecutionRoutes(app, deps);
    await app.ready();

    const response = await inject(app, '/project/cafe');

    assert.equal(response.statusCode, 200);
    const stages = records
      .filter((record) => record.measurement === 'active_execution_projection')
      .map((record) => record.stage);
    assert.deepEqual(stages, ['candidate_enumeration', 'owner_truth', 'classification_assembly', 'total']);
  });

  it('single-flights concurrent callers for the same user and project', async () => {
    // This stored project selector bypasses filesystem resolution before the single-flight lookup.
    const projectPath = 'default';
    await app.close();
    deps = buildDeps(projectPath);
    app = Fastify();
    const secondHandlerStarted = Promise.withResolvers();
    let handlersStarted = 0;
    app.addHook('preHandler', (_request, _reply, done) => {
      done();
      // The handler has queued its project selector continuation before the test wakes.
      if (++handlersStarted === 2) secondHandlerStarted.resolve();
    });
    registerActiveExecutionRoutes(app, deps);
    await app.ready();

    let activeBuilders = 0;
    let maxBuildersPerKey = 0;
    let signalBuilderEntered;
    let releaseProjectRead;
    const builderEntered = new Promise((resolve) => {
      signalBuilderEntered = resolve;
    });
    const projectReadGate = new Promise((resolve) => {
      releaseProjectRead = resolve;
    });
    const listByProject = deps.threadStore.listByProject;
    deps.threadStore.listByProject = mock.fn(async (...args) => {
      activeBuilders += 1;
      maxBuildersPerKey = Math.max(maxBuildersPerKey, activeBuilders);
      signalBuilderEntered();
      await projectReadGate;
      activeBuilders -= 1;
      return listByProject(...args);
    });

    const first = inject(app, projectPath);
    await builderEntered;
    const second = inject(app, projectPath);
    await secondHandlerStarted.promise;
    releaseProjectRead();
    const responses = await Promise.all([first, second]);

    assert.deepEqual(
      responses.map((response) => response.statusCode),
      [200, 200],
    );
    assert.equal(maxBuildersPerKey, 1);
    assert.equal(deps.threadStore.listByProject.mock.callCount(), 1);
    assert.deepEqual(deps.threadStore.listByProject.mock.calls[0].arguments, [USER_ID, projectPath]);
  });

  it('isolates overlapping project resources and rejects a foreign user scope', async () => {
    const listByProject = deps.threadStore.listByProject;
    let activeBuilders = 0;
    let maxBuildersAcrossKeys = 0;
    let signalOtherEntered;
    const otherEntered = new Promise((resolve) => {
      signalOtherEntered = resolve;
    });
    let releaseCafe;
    let signalCafeEntered;
    const cafeGate = new Promise((resolve) => {
      releaseCafe = resolve;
    });
    const cafeEntered = new Promise((resolve) => {
      signalCafeEntered = resolve;
    });
    deps.threadStore.listByProject = mock.fn(async (userId, projectPath) => {
      activeBuilders += 1;
      maxBuildersAcrossKeys = Math.max(maxBuildersAcrossKeys, activeBuilders);
      if (projectPath === '/project/cafe') {
        signalCafeEntered();
        await cafeGate;
      } else {
        signalOtherEntered();
      }
      activeBuilders -= 1;
      return listByProject(userId, projectPath);
    });

    const cafe = inject(app, '/project/cafe');
    await cafeEntered;
    const other = inject(app, '/project/other');
    await otherEntered;
    releaseCafe();
    const [cafeResponse, otherResponse] = await Promise.all([cafe, other]);

    assert.equal(maxBuildersAcrossKeys, 2);
    assert.equal(cafeResponse.json().projectPath, '/project/cafe');
    assert.equal(
      cafeResponse.json().executions.some((execution) => execution.executionId === 'inv-c'),
      false,
    );
    assert.equal(otherResponse.json().projectPath, '/project/other');
    assert.equal(
      otherResponse.json().executions.some((execution) => execution.executionId === 'inv-c'),
      true,
    );

    const foreignUser = await inject(app, '/project/other', 'user-b');
    assert.equal(foreignUser.statusCode, 404);
    assert.equal(foreignUser.json().code, 'PROJECT_NOT_FOUND');
  });
});
