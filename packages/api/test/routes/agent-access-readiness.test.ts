import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import { test } from 'node:test';
import { agentAccessDetectionSchema, agentAdapterDetection } from '@clowder-ai/agent-contract';
import Fastify from 'fastify';
import { BUNDLED_AGENT_DEFINITIONS } from '../../src/domains/plugin/bundled-plugin-definitions.ts';
import {
  matchesRuntimeOfficialAgentProvider,
  officialAgentBindings,
} from '../../src/domains/plugin/declared/agent-adapter-official-clients.ts';
import { registerAgentAccessRoutes } from '../../src/routes/agent-adapters/agent-access-routes.ts';

function collectLogs(lines: Record<string, unknown>[]) {
  let buffered = '';
  return new Writable({
    write(chunk, _encoding, callback) {
      buffered += chunk.toString();
      for (let newline = buffered.indexOf('\n'); newline >= 0; newline = buffered.indexOf('\n')) {
        const line = buffered.slice(0, newline);
        buffered = buffered.slice(newline + 1);
        if (line.trim()) lines.push(JSON.parse(line));
      }
      callback();
    },
  });
}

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
    ): Promise<{
      status: 'ready' | 'login-required' | 'unavailable';
      binding: ReturnType<typeof bindingFor>;
      setupTarget?: 'inline' | 'accounts' | 'plugin';
      setupHint?: string;
      requiresSetup?: boolean;
    }>;
    describe(target?: { pluginId: string; contributionId: string }): Promise<{ title: string }>;
    declaration(): { adapters: { id: string; clientId: string; carriers: string[]; operations: string[] }[] };
  },
  authority: Map<string, { instance: ReturnType<typeof instanceFor> }>,
  probeTimeoutMs: number,
  logs?: Record<string, unknown>[],
) {
  const app = Fastify(logs ? { logger: { level: 'info', stream: collectLogs(logs) } } : {});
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
  const instances = [...fast, ...slow].map((target) => instanceFor(target.pluginId, target.contributionId));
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

test('bundled public packages expose seven one-contribution archives covering nine historical entries and all time out retryably', async (t) => {
  assert.equal(BUNDLED_AGENT_DEFINITIONS.length, 7, 'bundled archives expose seven public Agent packages');
  const expected = [
    {
      pluginId: 'official.agent-agy',
      contributionId: 'agy',
      clientId: 'google',
      carriers: ['acp', 'cli'],
      legacyRefs: [],
    },
    {
      pluginId: 'official.agent-claude-code',
      contributionId: 'claude-code',
      clientId: 'anthropic',
      carriers: ['sdk', 'cli'],
      legacyRefs: [
        'plugin:local.agent-claude-code-sdk-candidate/claude-sdk',
        'plugin:official.agent-claude-code/claude-sdk',
      ],
    },
    {
      pluginId: 'official.agent-codex',
      contributionId: 'codex',
      clientId: 'openai',
      carriers: ['app_server', 'cli'],
      legacyRefs: [
        'plugin:local.agent-codex-app-server-candidate/codex-app-server',
        'plugin:official.agent-codex/codex-app-server',
      ],
    },
    {
      pluginId: 'official.agent-dsh',
      contributionId: 'dsh',
      clientId: 'acp',
      carriers: ['acp'],
      legacyRefs: [],
    },
    {
      pluginId: 'official.agent-kimi',
      contributionId: 'kimi',
      clientId: 'kimi',
      carriers: ['acp', 'cli'],
      legacyRefs: [],
    },
    {
      pluginId: 'official.agent-opencode',
      contributionId: 'opencode',
      clientId: 'opencode',
      carriers: ['acp', 'cli'],
      legacyRefs: [
        'plugin:local.agent-opencode-run-json-candidate/opencode-run-json',
        'plugin:official.agent-opencode/opencode-run-json',
      ],
    },
    {
      pluginId: 'official.agent-a2a',
      contributionId: 'a2a',
      clientId: 'a2a',
      carriers: ['cli'],
      legacyRefs: [],
    },
  ] as const;
  const actual = BUNDLED_AGENT_DEFINITIONS.map(({ manifest, producer }) => {
    assert.equal(
      producer.adapterDeclaration.adapters.length,
      1,
      `${manifest.pluginId} must publish exactly one bundled contribution`,
    );
    const [adapter] = producer.adapterDeclaration.adapters;
    return {
      pluginId: manifest.pluginId,
      contributionId: adapter.id,
      clientId: adapter.clientId,
      carriers: adapter.carriers,
      legacyRefs: adapter.legacyRefs ?? [],
    };
  });
  assert.deepEqual(
    actual.map(({ pluginId, contributionId, clientId }) => ({ pluginId, contributionId, clientId })),
    expected.map(({ pluginId, contributionId, clientId }) => ({ pluginId, contributionId, clientId })),
  );
  for (const contribution of expected) {
    const archive = actual.find(({ pluginId }) => pluginId === contribution.pluginId);
    assert.ok(archive, contribution.pluginId);
    assert.deepEqual([...archive.carriers].sort(), [...contribution.carriers].sort(), contribution.pluginId);
    assert.deepEqual([...archive.legacyRefs].sort(), [...contribution.legacyRefs].sort(), contribution.pluginId);
  }

  // Historical entries that were merged into one bundled contribution per public package.
  const historicalEntries = [
    { pluginId: 'official.agent-agy', entryId: 'agy', canonicalId: 'agy', carriers: ['acp', 'cli'] },
    {
      pluginId: 'official.agent-claude-code',
      entryId: 'claude-code',
      canonicalId: 'claude-code',
      carriers: ['sdk', 'cli'],
    },
    {
      pluginId: 'official.agent-claude-code',
      entryId: 'claude-sdk',
      canonicalId: 'claude-code',
      carriers: ['sdk', 'cli'],
    },
    { pluginId: 'official.agent-codex', entryId: 'codex', canonicalId: 'codex', carriers: ['app_server', 'cli'] },
    {
      pluginId: 'official.agent-codex',
      entryId: 'codex-app-server',
      canonicalId: 'codex',
      carriers: ['app_server', 'cli'],
    },
    { pluginId: 'official.agent-dsh', entryId: 'dsh', canonicalId: 'dsh', carriers: ['acp'] },
    { pluginId: 'official.agent-kimi', entryId: 'kimi', canonicalId: 'kimi', carriers: ['acp', 'cli'] },
    { pluginId: 'official.agent-opencode', entryId: 'opencode', canonicalId: 'opencode', carriers: ['acp', 'cli'] },
    {
      pluginId: 'official.agent-opencode',
      entryId: 'opencode-run-json',
      canonicalId: 'opencode',
      carriers: ['acp', 'cli'],
    },
  ] as const;
  assert.equal(historicalEntries.length, 9, 'every historical entry point stays covered');
  for (const { pluginId, entryId, canonicalId, carriers } of historicalEntries) {
    const canonicalRef = `plugin:${pluginId}/${canonicalId}`;
    const entryRef = `plugin:${pluginId}/${entryId}`;
    const canonical = officialAgentBindings.metadata(canonicalRef);
    assert.ok(canonical, canonicalRef);
    assert.deepEqual(canonical.ref, { pluginId, contributionId: canonicalId });
    assert.equal(canonical.isFirstParty, true);
    assert.deepEqual([...canonical.memberCarriers].sort(), [...carriers].sort(), canonicalRef);
    assert.deepEqual(officialAgentBindings.metadata(entryRef), canonical, entryRef);
    assert.equal(matchesRuntimeOfficialAgentProvider(entryRef, canonicalRef), true, entryRef);
    for (const carrier of carriers) {
      assert.deepEqual(
        officialAgentBindings.resolve({ clientId: canonical.clientId, carrier, agentProvider: entryRef }, undefined),
        { pluginId, contributionId: canonicalId },
        `${entryRef} carrier ${carrier}`,
      );
    }
  }
  for (const { pluginId, contributionId, legacyRefs } of expected) {
    const canonicalRef = `plugin:${pluginId}/${contributionId}`;
    const canonical = officialAgentBindings.metadata(canonicalRef);
    assert.ok(canonical, canonicalRef);
    for (const legacyRef of legacyRefs) {
      assert.deepEqual(officialAgentBindings.metadata(legacyRef), canonical, legacyRef);
      assert.equal(matchesRuntimeOfficialAgentProvider(legacyRef, canonicalRef), true, legacyRef);
      for (const carrier of canonical.memberCarriers) {
        assert.deepEqual(
          officialAgentBindings.resolve({ clientId: canonical.clientId, carrier, agentProvider: legacyRef }, undefined),
          { pluginId, contributionId },
          `${legacyRef} carrier ${carrier}`,
        );
      }
    }
  }
  // Cross-plugin or forged historical identifiers never inherit official identity.
  assert.equal(officialAgentBindings.metadata('plugin:official.agent-codex/claude-sdk'), undefined);
  assert.equal(
    matchesRuntimeOfficialAgentProvider('plugin:official.agent-codex/claude-sdk', 'plugin:official.agent-codex/codex'),
    false,
  );

  const targets = BUNDLED_AGENT_DEFINITIONS.flatMap(({ manifest, producer }) =>
    producer.adapterDeclaration.adapters.map(({ id }) => ({ pluginId: manifest.pluginId, contributionId: id })),
  );
  assert.equal(targets.length, 7, 'all seven public packages contribute one active adapter');
  const instances = targets.map(({ pluginId, contributionId }) => instanceFor(pluginId, contributionId));
  const bindings = targets.map((target, index) => bindingFor(target, instances[index]));
  const response = await fixture(
    t,
    {
      list: async () => bindings,
      detectWithBinding: (_target, { signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        }),
      describe: async () => ({ title: 'Slow' }),
      declaration: () => ({ adapters: [] }),
    },
    new Map(targets.map(({ pluginId }, index) => [pluginId, { instance: instances[index] }])),
    50,
  );
  assert.equal(response.statusCode, 200, response.body);
  const body = response.json();
  assert.deepEqual(body.candidates, []);
  assert.deepEqual(
    body.partialFailures,
    bindings.map(({ ref }) => ({ id: ref, reason: 'timeout' })),
  );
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

test('every adapter probe emits one structured timing log with its outcome', async (t) => {
  const logs: Record<string, unknown>[] = [];
  const fast = { pluginId: 'test.logged-fast', contributionId: 'fast' };
  const slow = { pluginId: 'test.logged-slow', contributionId: 'slow' };
  const fastInstance = instanceFor(fast.pluginId, fast.contributionId);
  const slowInstance = instanceFor(slow.pluginId, slow.contributionId);
  const fastBinding = bindingFor(fast, fastInstance);
  const slowBinding = bindingFor(slow, slowInstance);
  // A ref the session contract cannot parse is skipped before any plugin probe runs.
  const skippedBinding = {
    ref: 'legacy:not-a-plugin-ref',
    pluginInstanceId: 'skipped-instance',
    packageDigest: 'skipped-bytes',
    lifecycleRevision: 1,
  };
  const authority = new Map([
    [fast.pluginId, { instance: fastInstance }],
    [slow.pluginId, { instance: slowInstance }],
  ]);
  const response = await fixture(
    t,
    {
      list: async () => [fastBinding, skippedBinding, slowBinding],
      async detectWithBinding(target, { signal }) {
        if (target.pluginId === fast.pluginId) return { status: 'ready', binding: fastBinding };
        await new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
        return { status: 'ready', binding: slowBinding };
      },
      describe: async () => ({ title: 'Probe' }),
      declaration: () => ({
        adapters: [{ id: fast.contributionId, clientId: 'openai', carriers: ['app_server'], operations: [] }],
      }),
    },
    authority,
    100,
    logs,
  );
  assert.equal(response.statusCode, 200, response.body);
  const probeLogs = logs.filter(({ event }) => event === 'agent-adapter-probe');
  assert.equal(probeLogs.length, 3, `expected one log per adapter, got ${JSON.stringify(probeLogs)}`);
  assert.ok(probeLogs.every(({ msg }) => msg === 'agent-adapter probe completed'));
  for (const [ref, outcome] of [
    [fastBinding.ref, 'ready'],
    [skippedBinding.ref, 'excluded'],
    [slowBinding.ref, 'timeout'],
  ] as const) {
    const record = probeLogs.find(({ adapterRef }) => adapterRef === ref);
    assert.ok(record, `missing probe log for ${ref}`);
    assert.equal(record.outcome, outcome, `unexpected outcome for ${ref}`);
    assert.equal(typeof record.durationMs, 'number', `durationMs for ${ref} must be a number`);
    assert.ok(Number.isFinite(record.durationMs), `durationMs for ${ref} must be finite`);
    assert.ok((record.durationMs as number) >= 0, `durationMs for ${ref} must be non-negative`);
  }
});

function multiCarrierFixture(
  t: test.TestContext,
  statuses: Readonly<Record<string, 'ready' | 'login-required' | 'unavailable'>>,
  logs?: Record<string, unknown>[],
) {
  const pluginId = 'test.multi-carrier';
  const instance = {
    pluginId,
    pluginInstanceId: 'multi-instance',
    packageDigest: 'multi-bytes',
    lifecycleRevision: 1,
    activationState: 'enabled' as const,
    runtimeState: 'healthy' as const,
    lifecycleState: 'installed' as const,
  };
  const binding = (contributionId: string) => ({
    ref: `plugin:${pluginId}/${contributionId}`,
    pluginInstanceId: instance.pluginInstanceId,
    packageDigest: instance.packageDigest,
    lifecycleRevision: instance.lifecycleRevision,
  });
  return fixture(
    t,
    {
      list: async () => [binding('command'), binding('service')],
      async detectWithBinding(target) {
        const status = statuses[target.contributionId] ?? 'ready';
        return {
          status,
          binding: binding(target.contributionId),
          ...(status === 'unavailable'
            ? { reason: target.contributionId === 'command' ? 'native_executable_unavailable' : 'private-error-detail' }
            : {}),
        };
      },
      describe: async (target: { contributionId: string }) => ({
        title: target.contributionId === 'command' ? 'Agent Command' : 'Agent Service',
      }),
      declaration: () => ({
        adapters: [
          { id: 'command', clientId: 'openai', carriers: ['cli'], operations: [] },
          { id: 'service', clientId: 'openai', carriers: ['app_server'], operations: [] },
        ],
      }),
    },
    new Map([[pluginId, { instance }]]),
    100,
    logs,
  ).then((response) => response.json());
}

test('two contributions of one plugin and client collapse into one client row with carrier options', async (t) => {
  const body = await multiCarrierFixture(t, { command: 'ready', service: 'ready' });
  assert.equal(body.candidates.length, 1);
  assert.deepEqual(body.candidates[0], {
    id: 'plugin:test.multi-carrier/command',
    label: 'Agent Command',
    clientId: 'openai',
    memberCarriers: ['cli', 'app_server'],
    carrierRefs: { cli: 'plugin:test.multi-carrier/command', app_server: 'plugin:test.multi-carrier/service' },
    installed: true,
    models: [],
    defaultCarrier: 'cli',
    supportedCarriers: ['cli', 'app_server'],
  });
});

test('a client only advertises the installed carrier when its sibling probe is unavailable', async (t) => {
  const body = await multiCarrierFixture(t, { command: 'ready', service: 'unavailable' });
  assert.deepEqual(body.candidates[0].memberCarriers, ['cli']);
  assert.deepEqual(body.candidates[0].supportedCarriers, ['cli']);
  assert.equal(body.candidates[0].defaultCarrier, 'cli');
});

test('an unavailable client exposes no default or selectable carrier even when both adapters were declared', async (t) => {
  const logs: Record<string, unknown>[] = [];
  const body = await multiCarrierFixture(t, { command: 'unavailable', service: 'unavailable' }, logs);
  assert.equal(logs.find((entry) => entry.adapterId === 'command')?.outcome, 'launch_unavailable');
  assert.equal(logs.find((entry) => entry.adapterId === 'service')?.outcome, 'unavailable');
  assert.doesNotMatch(JSON.stringify([logs, body]), /private-error-detail/);
  assert.equal(body.candidates.length, 1);
  const candidate = body.candidates[0];
  assert.equal(candidate.installed, false);
  assert.equal(candidate.defaultCarrier, undefined);
  assert.equal(candidate.memberCarriers, undefined);
  assert.equal(candidate.supportedCarriers, undefined);
  assert.deepEqual(Object.keys(candidate.carrierRefs).sort(), ['app_server', 'cli']);
});

test('the ready carrier represents the client when a sibling carrier needs login', async (t) => {
  const body = await multiCarrierFixture(t, { command: 'login-required', service: 'ready' });
  assert.equal(body.candidates.length, 1);
  assert.equal(body.candidates[0].id, 'plugin:test.multi-carrier/service');
  assert.equal(body.candidates[0].label, 'Agent Service');
  assert.equal(body.candidates[0].installed, true);
  assert.equal(body.candidates[0].readiness, undefined, 'a usable carrier keeps the client ready');
  assert.deepEqual(body.candidates[0].memberCarriers, ['cli', 'app_server']);
});

test('neutral setup guidance from a plugin passes the contract and the detect response unchanged', async (t) => {
  const target = { pluginId: 'test.setup-guidance', contributionId: 'client' };
  const instance = instanceFor(target.pluginId, target.contributionId);
  const binding = bindingFor(target, instance);
  const setup = {
    status: 'login-required' as const,
    requiresSetup: true,
    setupTarget: 'accounts' as const,
    setupHint: 'Connect an account in Settings → Accounts',
  };
  // The plugin-facing detection contract accepts the guidance before the Host projects it.
  assert.equal(agentAdapterDetection.parse(setup).setupTarget, 'accounts');

  const response = await fixture(
    t,
    {
      list: async () => [binding],
      async detectWithBinding() {
        return { ...setup, binding };
      },
      describe: async () => ({ title: 'Guidance Client' }),
      declaration: () => ({
        adapters: [{ id: target.contributionId, clientId: 'openai', carriers: ['cli'], operations: [] }],
      }),
    },
    new Map([[target.pluginId, { instance }]]),
    100,
  );
  assert.equal(response.statusCode, 200, response.body);
  // The whole response must satisfy the strict Host contract, with the guidance intact.
  const [candidate] = agentAccessDetectionSchema.parse(response.json()).candidates;
  assert.equal(candidate.setupTarget, 'accounts');
  assert.equal(candidate.setupHint, 'Connect an account in Settings → Accounts');
  assert.equal(candidate.requiresSetup, true);
  assert.deepEqual(candidate.readiness, { status: 'login_required', checkedAt: candidate.readiness.checkedAt });
});
