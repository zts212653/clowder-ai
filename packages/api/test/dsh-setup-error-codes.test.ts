import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { RedisClient } from '@cat-cafe/shared/utils';
import Fastify from 'fastify';
import { RedisDshMemberConnectionCheckStore } from '../src/domains/cats/services/stores/redis/RedisDshMemberConnectionCheckStore.js';
import { dshDesktopAdapterRef } from '../src/domains/plugin/declared/agent-adapter-official-clients.js';
import { type DshSetupRouteOptions, registerDshSetupRoutes } from '../src/routes/dsh-setup-route.js';
import {
  dshConnectionFailureReason,
  registerDshMemberConnectionChecks,
} from '../src/routes/member-connection-check.js';

function useFixtureOwner(t: test.TestContext) {
  const previous = process.env.DEFAULT_OWNER_USER_ID;
  process.env.DEFAULT_OWNER_USER_ID = 'fixture-owner';
  t.after(() => {
    if (previous === undefined) delete process.env.DEFAULT_OWNER_USER_ID;
    else process.env.DEFAULT_OWNER_USER_ID = previous;
  });
}

const desktopSource = {
  command: 'C:/DSH/resources/runtime/cli/bin/dsh.cmd',
  cwd: 'C:/project',
  nativeHome: 'C:/native',
  nativeCwd: 'C:/native/profiles/desktop',
};

function setupApp(t: test.TestContext, options: DshSetupRouteOptions = {}) {
  const app = Fastify();
  t.after(() => app.close());
  app.decorateRequest('sessionUserId', 'fixture-owner');
  registerDshSetupRoutes(app, { audit: async () => {}, ...options });
  return app;
}

const desktopRuntime = async () => ({
  id: dshDesktopAdapterRef,
  label: 'DeepSeek Desktop',
  clientId: 'acp' as const,
  models: [],
  installed: true,
  dshDesktop: true as const,
  command: desktopSource.command,
});

test('DSH setup routes surface inspector and runtime codes instead of collapsing them', async (t) => {
  useFixtureOwner(t);
  for (const code of [
    'dsh_setup_timeout',
    'dsh_setup_spawn_failed',
    'dsh_setup_runtime_crashed',
    'dsh_setup_runtime_output_too_large',
    'dsh_setup_runtime_module_missing',
    'dsh_setup_pi_bundle_missing',
    'dsh_setup_official_bundle_missing',
  ]) {
    const app = setupApp(t, {
      readDshAdapterDesktop: desktopRuntime,
      resolveDesktopLaunch: async () => desktopSource,
      readDesktop: async () => {
        throw Error(code);
      },
    });
    const response = await app.inject({
      method: 'POST',
      url: '/api/cats/dsh-setup/inspect',
      payload: { runtimeId: dshDesktopAdapterRef },
    });
    assert.equal(response.statusCode, 422, `${code}: ${response.body}`);
    assert.deepEqual(response.json(), { error: code });
  }
});

test('DSH setup routes keep dsh_setup_unavailable only for an unknown failure', async (t) => {
  useFixtureOwner(t);
  const app = setupApp(t, {
    readDshAdapterDesktop: desktopRuntime,
    resolveDesktopLaunch: async () => desktopSource,
    readDesktop: async () => {
      throw Error('PRIVATE_VALUE https://private.invalid');
    },
  });
  const response = await app.inject({
    method: 'POST',
    url: '/api/cats/dsh-setup/inspect',
    payload: { runtimeId: dshDesktopAdapterRef },
  });
  assert.equal(response.statusCode, 422);
  assert.deepEqual(response.json(), { error: 'dsh_setup_unavailable' });
  assert.equal(response.body.includes('PRIVATE_VALUE'), false);
  assert.equal(response.body.includes('private.invalid'), false);
});

test('the DSH setup test action surfaces connection diagnostic reason codes instead of dsh_setup_unavailable', async (t) => {
  useFixtureOwner(t);
  const root = mkdtempSync(join(tmpdir(), 'dsh-setup-test-reason-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const patch = '[]';
  const path = join(root, 'member.patch.yml');
  writeFileSync(path, patch);
  const patchHash = createHash('sha256').update(patch).digest('hex');
  const receiptId = randomUUID();
  const app = setupApp(t, {
    readDshAdapterDesktop: desktopRuntime,
    resolveDesktopLaunch: async () => desktopSource,
    prepareDesktop: async () => ({
      id: receiptId,
      path,
      patchHash,
      provider: 'fixture',
      model: 'fixture-model',
      launch: {
        command: desktopSource.command,
        args: ['--profile', 'acp', '--patch', path],
        cwd: desktopSource.cwd,
        profileIndex: 1,
      },
    }),
    runConnection: async () => ({ outcome: 'unknown', reasonCode: 'check_timed_out' }),
  });
  const prepared = await app.inject({
    method: 'POST',
    url: '/api/cats/dsh-setup/prepare',
    payload: {
      runtimeId: dshDesktopAdapterRef,
      revision: 'a'.repeat(64),
      provider: 'fixture',
      model: 'fixture-model',
    },
  });
  assert.equal(prepared.statusCode, 200, prepared.body);
  const { id } = prepared.json() as { id: string };
  const tested = await app.inject({ method: 'POST', url: '/api/cats/dsh-setup/test', payload: { id } });
  assert.equal(tested.statusCode, 422, tested.body);
  assert.deepEqual(tested.json(), { error: 'check_timed_out' });
});

test('DSH setup routes forward runtime diagnostics to request.log.warn as structured dsh_runtime_error events', async (t) => {
  useFixtureOwner(t);
  const logs: Record<string, unknown>[] = [];
  const app = Fastify({
    logger: {
      level: 'info',
      stream: {
        write(line: string) {
          logs.push(JSON.parse(line) as Record<string, unknown>);
        },
      },
    },
  });
  t.after(() => app.close());
  app.decorateRequest('sessionUserId', 'fixture-owner');
  registerDshSetupRoutes(app, {
    readDshAdapterDesktop: desktopRuntime,
    resolveDesktopLaunch: async () => desktopSource,
    readDesktop: async (_desktop, options) => {
      options?.onDiagnostic?.({
        event: 'dsh_runtime_error',
        code: 'dsh_setup_runtime_crashed',
        stderr: 'bounded stderr',
        stderrTruncated: true,
      });
      throw Error('dsh_setup_runtime_crashed');
    },
    audit: async () => {},
  });
  const response = await app.inject({
    method: 'POST',
    url: '/api/cats/dsh-setup/inspect',
    payload: { runtimeId: dshDesktopAdapterRef },
  });
  assert.equal(response.statusCode, 422, response.body);
  assert.deepEqual(response.json(), { error: 'dsh_setup_runtime_crashed' });
  const event = logs.find((entry) => entry.event === 'dsh_runtime_error');
  assert.ok(event, JSON.stringify(logs));
  assert.equal(event.code, 'dsh_setup_runtime_crashed');
  assert.equal(event.stderr, 'bounded stderr');
  assert.equal(event.stderrTruncated, true);
  assert.equal(event.action, 'inspect');
  assert.equal(event.runtimeId, dshDesktopAdapterRef);
  assert.equal(event.operator, 'fixture-owner');
});

test('DSH setup routes report the adapter generation failure reason from a detail reader', async (t) => {
  useFixtureOwner(t);
  for (const code of [
    'dsh_setup_adapter_unbound',
    'dsh_setup_adapter_generation_mismatch',
    'dsh_setup_plugin_source_untrusted',
  ] as const) {
    const app = setupApp(t, { readConnectionGenerationDetail: async () => ({ code }) });
    const response = await app.inject({
      method: 'POST',
      url: '/api/cats/dsh-setup/inspect',
      payload: { runtimeId: 'dsh' },
    });
    assert.equal(response.statusCode, 422, response.body);
    assert.deepEqual(response.json(), { error: code });
  }
});

test('a legacy generation reader returning undefined reports dsh_setup_adapter_unbound', async (t) => {
  useFixtureOwner(t);
  const app = setupApp(t, { readConnectionGeneration: async () => undefined });
  const response = await app.inject({
    method: 'POST',
    url: '/api/cats/dsh-setup/inspect',
    payload: { runtimeId: 'dsh' },
  });
  assert.equal(response.statusCode, 422, response.body);
  assert.deepEqual(response.json(), { error: 'dsh_setup_adapter_unbound' });
});

function factStore() {
  const data = new Map<string, string>();
  return new RedisDshMemberConnectionCheckStore({
    get: async (key: string) => data.get(key) ?? null,
    set: async (key: string, value: string, mode?: string) => {
      if (mode === 'NX' && data.has(key)) return null;
      data.set(key, value);
      return 'OK';
    },
  } as unknown as RedisClient);
}

test('member connection checks surface adapter generation codes from a detail reader', async (t) => {
  useFixtureOwner(t);
  for (const code of [
    'dsh_setup_adapter_unbound',
    'dsh_setup_adapter_generation_mismatch',
    'dsh_setup_plugin_source_untrusted',
  ] as const) {
    const app = Fastify();
    t.after(() => app.close());
    app.decorateRequest('sessionUserId', 'fixture-owner');
    registerDshMemberConnectionChecks(app, {
      store: factStore(),
      readConnectionGenerationDetail: async () => ({ code }),
    });
    const response = await app.inject({
      method: 'POST',
      url: '/api/cats/fixture/connection-check',
      payload: { attemptId: randomUUID() },
    });
    assert.deepEqual(response.json(), { state: 'unknown', reasonCode: code });
  }
});

test('a legacy member check generation reader still reports dsh_setup_adapter_unbound', async (t) => {
  useFixtureOwner(t);
  const app = Fastify();
  t.after(() => app.close());
  app.decorateRequest('sessionUserId', 'fixture-owner');
  registerDshMemberConnectionChecks(app, {
    store: factStore(),
    readConnectionGeneration: async () => undefined,
  });
  const response = await app.inject({
    method: 'POST',
    url: '/api/cats/fixture/connection-check',
    payload: { attemptId: randomUUID() },
  });
  assert.deepEqual(response.json(), { state: 'unknown', reasonCode: 'dsh_setup_adapter_unbound' });
});

test('member checks keep dsh_setup_unavailable for a missing diagnostic runner and map lost implementations', async (t) => {
  useFixtureOwner(t);
  const app = Fastify();
  t.after(() => app.close());
  app.decorateRequest('sessionUserId', 'fixture-owner');
  registerDshMemberConnectionChecks(app, {
    store: factStore(),
    readConnectionGenerationDetail: async () => ({ generation: 'gen-1' }),
  });
  const response = await app.inject({
    method: 'POST',
    url: '/api/cats/fixture/connection-check',
    payload: { attemptId: randomUUID() },
  });
  assert.deepEqual(response.json(), { state: 'unknown', reasonCode: 'dsh_setup_unavailable' });
  assert.equal(
    dshConnectionFailureReason(new Error('session_implementation_unavailable')),
    'dsh_setup_adapter_unbound',
  );
  assert.equal(dshConnectionFailureReason(new Error('unclassified fixture failure')), 'check_result_unknown');
});
