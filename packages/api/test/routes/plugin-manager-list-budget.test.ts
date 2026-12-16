import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify, { type FastifyRequest } from 'fastify';
import {
  PLUGIN_LIST_ONLINE_BUDGET_MS,
  registerPluginManagerReadRoutes,
} from '../../src/routes/plugin-manager-read-routes.js';
import type { PluginManagerRouteOptions } from '../../src/routes/plugin-manager-routes.js';

const url = '/api/plugin-manager/plugins';
const readHeaders = { 'x-test-session-user': 'owner-user' };

type ListFn = () => Promise<unknown>;

function listResponse(pluginId: string, status: 'fresh' | 'loading') {
  return {
    plugins: [{ pluginId }],
    catalog: { status, refreshedAt: status === 'fresh' ? 1 : null },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function delay(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

function budgetApp(list: ListFn, listLocal: ListFn, prepare?: (request: FastifyRequest) => void) {
  const app = Fastify();
  app.addHook('preHandler', async (request) => {
    const raw = request.headers['x-test-session-user'];
    if (typeof raw === 'string' && raw.trim())
      (request as FastifyRequest & { sessionUserId?: string }).sessionUserId = raw.trim();
    prepare?.(request);
  });
  registerPluginManagerReadRoutes(app, {
    manager: { list, listLocal } as unknown as PluginManagerRouteOptions['manager'],
  });
  return app;
}

test('a fast complete online list is returned unchanged and never reads the local projection', async () => {
  const calls = { list: 0, local: 0 };
  const app = budgetApp(
    async () => {
      calls.list++;
      return listResponse('official.online', 'fresh');
    },
    async () => {
      calls.local++;
      return listResponse('official.local', 'loading');
    },
  );
  try {
    const reply = await app.inject({ method: 'GET', url, headers: readHeaders });
    assert.equal(reply.statusCode, 200);
    assert.deepEqual(reply.json(), listResponse('official.online', 'fresh'));
    assert.deepEqual(calls, { list: 1, local: 0 });
  } finally {
    await app.close();
  }
});

test('a slow online catalog is cut over to the local projection inside the 1s budget', async () => {
  const online = deferred<unknown>();
  const calls = { list: 0, local: 0 };
  const app = budgetApp(
    () => {
      calls.list++;
      return online.promise;
    },
    async () => {
      calls.local++;
      return listResponse('official.local', 'loading');
    },
  );
  try {
    const started = performance.now();
    const reply = await app.inject({ method: 'GET', url, headers: readHeaders });
    const elapsedMs = performance.now() - started;
    assert.equal(reply.statusCode, 200);
    assert.equal(reply.json().plugins[0].pluginId, 'official.local');
    assert.deepEqual(calls, { list: 1, local: 1 });
    assert.ok(
      elapsedMs >= PLUGIN_LIST_ONLINE_BUDGET_MS - 100,
      `local fallback must wait for the online budget, took ${Math.round(elapsedMs)}ms`,
    );
    assert.ok(elapsedMs < 1_000, `local fallback must stay inside 1s, took ${Math.round(elapsedMs)}ms`);
    online.resolve(listResponse('official.online', 'fresh'));
  } finally {
    await app.close();
  }
});

test('a real online failure is reported instead of being masked by the local projection', async () => {
  let localReads = 0;
  const app = budgetApp(
    async () => {
      throw new Error('online discovery unavailable');
    },
    async () => {
      localReads++;
      return listResponse('official.local', 'loading');
    },
  );
  try {
    const reply = await app.inject({ method: 'GET', url, headers: readHeaders });
    assert.equal(reply.statusCode, 500);
    assert.equal(reply.json().code, 'PLUGIN_MANAGER_FAILED');
    assert.equal(localReads, 0);
  } finally {
    await app.close();
  }
});

test('the read guard rejects an unauthenticated request before any list work starts', async () => {
  const calls = { list: 0, local: 0 };
  const app = budgetApp(
    async () => {
      calls.list++;
      return listResponse('official.online', 'fresh');
    },
    async () => {
      calls.local++;
      return listResponse('official.local', 'loading');
    },
  );
  try {
    const reply = await app.inject({ method: 'GET', url });
    assert.equal(reply.statusCode, 401);
    assert.deepEqual(calls, { list: 0, local: 0 });
  } finally {
    await app.close();
  }
});

test('the request lifecycle is revalidated after the list read', async () => {
  const app = budgetApp(
    async () => listResponse('official.online', 'fresh'),
    async () => listResponse('official.local', 'loading'),
    (request) => {
      request.assertSessionCurrent = () => {
        throw new Error('session was revoked while listing');
      };
    },
  );
  try {
    const reply = await app.inject({ method: 'GET', url, headers: readHeaders });
    assert.equal(reply.statusCode, 401);
    assert.equal(reply.json().error, 'Plugin read endpoint requires an authenticated session');
  } finally {
    await app.close();
  }
});

test('a late online rejection after the local fallback is consumed, not unhandled', async () => {
  const online = deferred<unknown>();
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  const app = budgetApp(
    () => online.promise,
    async () => listResponse('official.local', 'loading'),
  );
  try {
    const reply = await app.inject({ method: 'GET', url, headers: readHeaders });
    assert.equal(reply.statusCode, 200);
    assert.equal(reply.json().plugins[0].pluginId, 'official.local');
    online.reject(new Error('late online failure'));
    await delay(100);
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', onUnhandled);
    await app.close();
  }
});

test('an over-budget local fallback never reports a previously fresh catalog as fresh', async () => {
  const online = deferred<unknown>();
  const app = budgetApp(
    () => online.promise,
    async () => listResponse('official.local', 'fresh'),
  );
  try {
    const reply = await app.inject({ method: 'GET', url, headers: readHeaders });
    assert.equal(reply.statusCode, 200);
    const body = reply.json();
    assert.equal(body.plugins[0].pluginId, 'official.local');
    assert.equal(body.catalog.status, 'loading');
    assert.equal(body.catalog.refreshedAt, 1);
    assert.equal(typeof body.catalog.message, 'string');
    online.resolve(listResponse('official.online', 'fresh'));
  } finally {
    await app.close();
  }
});

test('an over-budget local fallback keeps a degraded catalog outcome and its message', async () => {
  const online = deferred<unknown>();
  const degraded = {
    plugins: [{ pluginId: 'official.local' }],
    catalog: { status: 'degraded', refreshedAt: 7, message: 'registry refresh failed' },
  };
  const app = budgetApp(
    () => online.promise,
    async () => degraded,
  );
  try {
    const reply = await app.inject({ method: 'GET', url, headers: readHeaders });
    assert.equal(reply.statusCode, 200);
    assert.deepEqual(reply.json(), degraded);
    online.resolve(listResponse('official.online', 'fresh'));
  } finally {
    await app.close();
  }
});

test('concurrent slow requests coalesce one local projection scan', async () => {
  const online = deferred<unknown>();
  let localReads = 0;
  const app = budgetApp(
    () => online.promise,
    async () => {
      localReads++;
      await delay(40);
      return listResponse('official.local', 'loading');
    },
  );
  try {
    const [first, second] = await Promise.all([
      app.inject({ method: 'GET', url, headers: readHeaders }),
      app.inject({ method: 'GET', url, headers: readHeaders }),
    ]);
    assert.equal(first.statusCode, 200);
    assert.equal(second.statusCode, 200);
    assert.equal(localReads, 1);
    online.resolve(listResponse('official.online', 'fresh'));
  } finally {
    await app.close();
  }
});
