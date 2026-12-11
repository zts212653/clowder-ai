import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { registerAgentAccessRoutes } from '../../src/routes/agent-adapters/agent-access-routes.ts';

const instanceFor = (pluginId: string, contributionId: string) => ({
  pluginId,
  pluginInstanceId: `${contributionId}-instance`,
  packageDigest: `${contributionId}-bytes`,
  lifecycleRevision: 1,
  activationState: 'enabled' as const,
  runtimeState: 'healthy' as const,
  lifecycleState: 'installed' as const,
});

const bindingFor = (
  target: { pluginId: string; contributionId: string },
  instance: ReturnType<typeof instanceFor>,
) => ({
  ref: `plugin:${target.pluginId}/${target.contributionId}`,
  pluginInstanceId: instance.pluginInstanceId,
  packageDigest: instance.packageDigest,
  lifecycleRevision: instance.lifecycleRevision,
});

async function fixture(
  t: test.TestContext,
  adapter: {
    list(): Promise<ReturnType<typeof bindingFor>[]>;
    detectWithBinding(
      target: { pluginId: string; contributionId: string },
      options: { signal: AbortSignal },
    ): Promise<{ status: 'ready'; binding: ReturnType<typeof bindingFor> }>;
    describe(): Promise<{ title: string }>;
    declaration(): { adapters: { id: string; clientId: string; carriers: string[]; operations: string[] }[] };
  },
  authority: Map<string, { instance: ReturnType<typeof instanceFor> }>,
  probeTimeoutMs: number,
) {
  const app = Fastify();
  t.after(() => app.close());
  app.addHook('preHandler', async (request) => {
    request.sessionUserId = 'owner';
  });
  registerAgentAccessRoutes(app, {
    inventory: { readCurrentAuthority: async (pluginId) => authority.get(pluginId) },
    agentAdaptersV2: adapter,
    probeTimeoutMs,
  } as never);
  return app.inject({
    method: 'POST',
    url: '/api/agent-access/v1/detect',
    headers: { host: 'localhost:3004', 'x-test-session-user': 'owner' },
    payload: {},
  });
}

test('a usable candidate keeps readiness ready even when another probe times out', async (t) => {
  const fast = { pluginId: 'test.fast', contributionId: 'fast' };
  const slow = { pluginId: 'test.slow', contributionId: 'slow' };
  const fastInstance = instanceFor(fast.pluginId, fast.contributionId);
  const slowInstance = instanceFor(slow.pluginId, slow.contributionId);
  const fastBinding = bindingFor(fast, fastInstance);
  const slowBinding = bindingFor(slow, slowInstance);
  const authority = new Map([
    [fast.pluginId, { instance: fastInstance }],
    [slow.pluginId, { instance: slowInstance }],
  ]);
  const response = await fixture(
    t,
    {
      list: async () => [fastBinding, slowBinding],
      async detectWithBinding(target, { signal }) {
        if (target.pluginId === fast.pluginId) return { status: 'ready', binding: fastBinding };
        await new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
        return { status: 'ready', binding: slowBinding };
      },
      describe: async () => ({ title: 'Probe' }),
      declaration: () => ({
        adapters: [
          { id: fast.contributionId, clientId: 'openai', carriers: ['app_server'], operations: [] },
          { id: slow.contributionId, clientId: 'acp', carriers: ['acp'], operations: [] },
        ],
      }),
    },
    authority,
    100,
  );
  assert.equal(response.statusCode, 200, response.body);
  const body = response.json();
  assert.deepEqual(
    body.candidates.map(({ id }: { id: string }) => id),
    [fastBinding.ref],
  );
  assert.deepEqual(body.partialFailures, [{ id: slowBinding.ref, reason: 'timeout' }]);
  assert.deepEqual(body.readiness, { state: 'ready' });
});

test('seven ready candidates survive three timed-out probes and keep readiness ready', async (t) => {
  const fast = Array.from({ length: 7 }, (_, index) => ({
    pluginId: `test.ready-${index}`,
    contributionId: `ready-${index}`,
  }));
  const slow = Array.from({ length: 3 }, (_, index) => ({
    pluginId: `test.slow-${index}`,
    contributionId: `slow-${index}`,
  }));
  const instances = [...fast, ...slow].map((target) =>
    instanceFor(target.pluginId, target.contributionId),
  );
  const bindings = [...fast, ...slow].map((target, index) => bindingFor(target, instances[index]));
  const authority = new Map(
    [...fast, ...slow].map((target, index) => [target.pluginId, { instance: instances[index] }]),
  );
  const response = await fixture(
    t,
    {
      list: async () => bindings,
      async detectWithBinding(target, { signal }) {
        const index = [...fast, ...slow].findIndex((item) => item.pluginId === target.pluginId);
        if (index < fast.length) return { status: 'ready' as const, binding: bindings[index] };
        await new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
        return { status: 'ready' as const, binding: bindings[index] };
      },
      describe: async () => ({ title: 'Probe' }),
      declaration: () => ({
        adapters: [...fast, ...slow].map((target, index) => ({
          id: target.contributionId,
          clientId: index % 2 === 0 ? 'openai' : 'acp',
          carriers: index % 2 === 0 ? ['app_server'] : ['acp'],
          operations: [],
        })),
      }),
    },
    authority,
    80,
  );
  assert.equal(response.statusCode, 200, response.body);
  const body = response.json();
  assert.equal(body.candidates.length, 7);
  assert.equal(body.partialFailures.length, 3);
  assert.ok(body.partialFailures.every(({ reason }: { reason: string }) => reason === 'timeout'));
  assert.deepEqual(body.readiness, { state: 'ready' });
});

test('an empty scan whose only probes timed out is retryable, not ready', async (t) => {
  const slow = { pluginId: 'test.all-slow', contributionId: 'slow' };
  const instance = instanceFor(slow.pluginId, slow.contributionId);
  const binding = bindingFor(slow, instance);
  const response = await fixture(
    t,
    {
      list: async () => [binding],
      async detectWithBinding(_target, { signal }) {
        await new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
        return { status: 'ready', binding };
      },
      describe: async () => ({ title: 'Slow' }),
      declaration: () => ({
        adapters: [{ id: slow.contributionId, clientId: 'acp', carriers: ['acp'], operations: [] }],
      }),
    },
    new Map([[slow.pluginId, { instance }]]),
    50,
  );
  assert.equal(response.statusCode, 200, response.body);
  const body = response.json();
  assert.deepEqual(body.candidates, []);
  assert.deepEqual(body.partialFailures, [{ id: binding.ref, reason: 'timeout' }]);
  assert.deepEqual(body.readiness, { state: 'starting', action: 'retry' });
});

test('a short-lived probe cache reuses the same adapter generation until an explicit refresh', async (t) => {
  const target = { pluginId: 'test.cache', contributionId: 'cache' };
  const instance = instanceFor(target.pluginId, target.contributionId);
  const binding = bindingFor(target, instance);
  let probes = 0;
  const adapter = {
    list: async () => [binding],
    async detectWithBinding() {
      probes++;
      return { status: 'ready' as const, binding };
    },
    describe: async () => ({ title: 'Cached' }),
    declaration: () => ({
      adapters: [{ id: target.contributionId, clientId: 'acp', carriers: ['acp'], operations: [] }],
    }),
  };
  const app = Fastify();
  t.after(() => app.close());
  app.addHook('preHandler', async (request) => {
    request.sessionUserId = 'owner';
  });
  registerAgentAccessRoutes(app, {
    inventory: { readCurrentAuthority: async () => ({ instance }) },
    agentAdaptersV2: adapter,
    probeTimeoutMs: 500,
  } as never);
  const send = (payload: Record<string, unknown>) =>
    app.inject({
      method: 'POST',
      url: '/api/agent-access/v1/detect',
      headers: { host: 'localhost:3004', 'x-test-session-user': 'owner' },
      payload,
    });

  assert.deepEqual((await send({})).json().readiness, { state: 'ready' });
  assert.deepEqual((await send({})).json().readiness, { state: 'ready' });
  assert.equal(probes, 1, 'the completed probe is reused for an unchanged generation');
  assert.deepEqual((await send({ refresh: true })).json().readiness, { state: 'ready' });
  assert.equal(probes, 2, 'explicit refresh bypasses the short-lived probe cache');
});
