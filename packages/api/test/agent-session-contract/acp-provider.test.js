import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createAcpServiceForConfig } from '../../dist/domains/cats/services/agents/providers/acp/AcpServiceFactory.js';
import { transformAcpEvent } from '../../dist/domains/cats/services/agents/providers/acp/acp-event-transformer.js';
import { AgentSessionBridgeService } from '../../dist/domains/cats/services/agents/session-contract/AgentSessionBridgeService.js';
import { AcpSessionProvider } from '../../dist/domains/cats/services/agents/session-contract/acp-session-provider.js';
import {
  createConfiguredAcpMember,
  createDeclaredAcpMember,
} from '../../dist/domains/cats/services/agents/session-contract/configured-acp-member.js';
import { SessionImplementationRegistry } from '../../dist/domains/cats/services/agents/session-contract/implementation-registry.js';
import { registerPluginAgentProvider } from '../../dist/domains/cats/services/agents/session-contract/plugin-agent-provider-registration.js';
import { createRefreshingAcpSessionProvider } from '../../dist/domains/cats/services/agents/session-contract/refreshing-acp-session-provider.js';
import {
  RegisteredSessionAgentService,
  selectSessionAgentService,
} from '../../dist/domains/cats/services/agents/session-contract/registered-session-agent-service.js';
import { collect, deferred, options } from './fake-session-provider.js';

const message = (type, extra = {}) => ({ catId: 'codex', type, timestamp: 1, ...extra });
function harness(service) {
  const provider = new AcpSessionProvider({ catId: 'codex', service });
  const bridge = new AgentSessionBridgeService({
    catId: 'codex',
    provider,
    passHostOptions: true,
    resolveHostSession: (opts) => ({ sessionId: opts.hostSessionId ?? 'host', resumeNativeSessionId: opts.sessionId }),
  });
  return { provider, bridge };
}
test('adapter options preserve Host fields but override identity, credentials, native id and signal', async () => {
  const calls = [];
  const released = [];
  const service = {
    async *invoke(text, opts) {
      calls.push({ text, opts });
      yield message('session_init', { sessionId: 'bound' });
      yield message('done');
    },
    async releaseSession(id) {
      released.push(id);
    },
  };
  const { provider, bridge } = harness(service);
  const hostOnly = { runtimeInteractionPort: {}, spawnCliOverride: () => {}, systemPrompt: 'identity' };
  const opts = options({ ...hostOnly, sessionId: 'resume', callbackEnv: { token: 'test' } });
  await collect(bridge.invoke('one', opts));
  await collect(bridge.invoke('two', options(hostOnly)));
  assert.equal(calls[0].opts.runtimeInteractionPort, hostOnly.runtimeInteractionPort);
  assert.equal(calls[0].opts.spawnCliOverride, hostOnly.spawnCliOverride);
  assert.equal(calls[0].opts.sessionId, 'resume');
  assert.equal(calls[1].opts.sessionId, 'bound');
  assert.equal(calls[0].opts.invocationId, 'inv');
  assert.equal(calls[0].opts.callbackEnv, opts.callbackEnv);
  assert.ok(calls[0].opts.signal instanceof AbortSignal);
  assert.deepEqual(provider.capabilities(), {
    input: 'unsupported',
    inputReadReceipt: 'unsupported',
    inspectInput: 'unsupported',
    compact: 'unsupported',
    cancelTurn: 'supported',
    observesCompaction: false,
    continuityEvidence: 'none',
  });
  await bridge.releaseAll('disabled');
  await bridge.releaseAll('again');
  assert.deepEqual(released, ['bound']);
  assert.deepEqual(await provider.input(), { status: 'unsupported' });
});
test('an exact Host resume uses the requested ID after a cached ACP turn', async () => {
  const seen = [];
  const { bridge } = harness({
    async *invoke(_text, opts) {
      seen.push(opts.sessionId);
      if (opts.sessionId === 'missing') {
        assert.equal(opts.requireExactResume, true);
        yield message('error', { errorCode: 'resume_unavailable', error: 'Exact native session is unavailable' });
        yield message('done', { errorCode: 'resume_unavailable' });
        return;
      }
      yield message('session_init', { sessionId: 'bound' });
      yield message('done');
    },
  });

  await collect(bridge.invoke('bind', options()));
  await collect(bridge.invoke('ordinary', options({ invocationId: 'ordinary', sessionId: 'ignored-legacy-id' })));
  const resumed = await collect(
    bridge.invoke('strict resume', options({ invocationId: 'strict', sessionId: 'missing', requireExactResume: true })),
  );
  await collect(bridge.invoke('ordinary again', options({ invocationId: 'ordinary-again' })));

  assert.deepEqual(seen, [undefined, 'bound', 'missing', 'bound']);
  assert.deepEqual(
    resumed.map(({ type, errorCode }) => [type, errorCode]),
    [
      ['error', 'resume_unavailable'],
      ['done', 'resume_unavailable'],
    ],
  );
});
test('adapter rejects deferred, busy and absent sessions; cancellation aborts exact turn', async () => {
  const hold = deferred();
  let signal;
  const { provider } = harness({
    async *invoke(_text, opts) {
      signal = opts.signal;
      await hold.promise;
      yield message('done');
    },
  });
  await provider.openSession({ sessionId: 'host' });
  const input = { invocation: { invocationId: 'inv', callbackEnv: {}, mcpServers: [] }, prompt: { kind: 'deferred' } };
  assert.deepEqual(await provider.startTurn('host', input, new AbortController().signal), {
    ok: false,
    code: 'failed',
    reason: 'deferred_prompt_unsupported',
  });
  input.prompt = { kind: 'frozen', text: 'x' };
  assert.equal((await provider.startTurn('absent', input, new AbortController().signal)).code, 'session_unavailable');
  const started = await provider.startTurn('host', input, new AbortController().signal);
  const run = collect(started.events);
  assert.equal((await provider.startTurn('host', input, new AbortController().signal)).code, 'busy');
  assert.equal((await provider.cancelTurn('host', { invocationId: 'other' })).code, 'turn_ended');
  assert.deepEqual(await provider.cancelTurn('host', { invocationId: 'inv' }), { ok: true });
  assert.equal(signal.aborted, true);
  hold.resolve();
  assert.equal((await run).at(-1).outcome, 'cancelled');
  assert.equal((await provider.cancelTurn('host', { invocationId: 'inv' })).code, 'turn_ended');
});
test('adapter reports missing terminal on EOF; errors/outcomes/metadata/status map as agreed', async () => {
  const { bridge } = harness({
    async *invoke() {
      yield message('session_init', { sessionId: 'native' });
      yield message('text', {
        content: 'snapshot',
        textMode: 'replace',
        metadata: { provider: 'acp', model: 'm', usage: { inputTokens: 2 } },
      });
      yield message('tool_use', { toolName: 'read', toolUseId: 'call', toolInput: { path: 'x' } });
      yield message('tool_result', {
        toolName: 'read',
        toolUseId: 'call',
        content: 'result',
        toolResultStatus: 'error',
      });
      yield message('provider_signal', { content: 'capacity retry warning' });
      yield message('error', { error: 'failed' });
    },
  });
  const messages = await collect(bridge.invoke('x', options()));
  assert.deepEqual(
    messages.map((m) => m.type),
    ['session_init', 'text', 'tool_use', 'tool_result', 'provider_signal', 'error', 'done'],
  );
  assert.equal(messages[1].textMode, 'replace');
  assert.equal(messages[1].metadata.model, 'm');
  assert.equal(messages[3].toolResultStatus, 'error');
  assert.equal(messages[4].content, 'capacity retry warning');
  assert.equal(messages[5].errorCode, 'provider_error');
  assert.equal(messages.at(-1).errorCode, 'provider_stream_ended_without_done');
  assert.equal(messages.at(-1).providerTeardown, 'unconfirmed');
});

test('adapter retains its busy turn after EOF or an explicitly unconfirmed terminal', async () => {
  for (const terminal of [undefined, message('done', { providerTeardown: 'unconfirmed' })]) {
    const { provider, bridge } = harness({
      async *invoke() {
        if (terminal) yield terminal;
      },
    });
    const messages = await collect(bridge.invoke('x', options()));
    assert.equal(messages.at(-1).providerTeardown, 'unconfirmed');
    const next = await collect(bridge.invoke('must wait', options({ invocationId: 'next' })));
    assert.equal(next.at(-1).errorCode, 'busy');
  }
});
test('release reports errors; native id absence strips stale Host sessionId', async () => {
  let received;
  const { provider, bridge } = harness({
    async *invoke(_text, opts) {
      received = opts;
      yield message('done');
    },
  });
  await provider.openSession({ sessionId: 'direct' });
  const started = await provider.startTurn(
    'direct',
    {
      prompt: { kind: 'frozen', text: '' },
      invocation: { invocationId: 'inv', callbackEnv: {} },
      hostOptions: { sessionId: 'stale' },
    },
    new AbortController().signal,
  );
  await collect(started.events);
  assert.equal(Object.hasOwn(received, 'sessionId'), false);
  const failing = harness({
    async *invoke() {
      yield message('session_init', { sessionId: 'native' });
      yield message('done', { errorCode: 'e' });
    },
    async releaseSession() {
      throw new Error('close failed');
    },
  });
  assert.equal((await collect(failing.bridge.invoke('x', options()))).at(-1).errorCode, 'e');
  assert.deepEqual(await failing.provider.release('host'), { ok: false, code: 'failed', reason: 'close failed' });
  await bridge.releaseAll('done');
});
test('real ACP transformer replay preserves thinking, loop telemetry and existing consumed fields', async () => {
  const metadata = { provider: 'acp', model: 'fixture' };
  const updates = [
    { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hello' } },
    { sessionUpdate: 'tool_call', toolName: 'read_file', toolInput: { path: '/tmp/test.txt' }, toolCallId: 'call' },
    { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking' } },
    { sessionUpdate: 'usage_update', used: 85000, size: 100000 },
  ];
  const native = updates
    .map((update) => transformAcpEvent({ sessionId: 's1', update }, 'codex', structuredClone(metadata)))
    .filter(Boolean);
  const { bridge } = harness({
    async *invoke() {
      yield message('session_init', { sessionId: 's1' });
      yield* native;
      yield message('done');
    },
  });
  const messages = await collect(bridge.invoke('x', options()));
  const fields = (m) => ({
    type: m.type,
    content: m.content,
    toolName: m.toolName,
    toolInput: m.toolInput,
    toolUseId: m.toolUseId,
    errorCode: m.errorCode,
    model: m.metadata?.model,
    usage: m.metadata?.usage,
  });
  for (const original of native.filter((m) => ['text', 'tool_use'].includes(m.type)))
    assert.deepEqual(fields(messages.find((m) => m.type === original.type)), fields(original));
  for (const type of ['system_info', 'agent_loop'])
    assert.deepEqual(fields(messages.find((m) => m.type === type)), fields(native.find((m) => m.type === type)));
});
for (const explicitBinding of [false, true]) {
  test(
    `reference ACP subprocess: ${explicitBinding ? 'explicit third-party binding' : 'unbound catalog fallback'}`,
    { timeout: 25_000 },
    async () => {
      const root = await mkdtemp(join(tmpdir(), 'session-reference-'));
      let member;
      const previousMode = process.env.CAT_CAFE_WINDOWS_ACP_BOOTSTRAP_MODE;
      // The transport fixture does not attest trust in the host machine's Temp ancestors.
      if (process.platform === 'win32') process.env.CAT_CAFE_WINDOWS_ACP_BOOTSTRAP_MODE = 'trusted-host';
      const acp = {
        command: 'node',
        startupArgs: [
          fileURLToPath(new URL('../fixtures/agent-session-reference/fake-acp-agent.mjs', import.meta.url)),
        ],
        supportsMultiplexing: true,
        bootstrapRoot: join(root, 'bootstrap'),
        pool: { maxLiveProcesses: 1 },
      };
      const input = (acpConfig) => ({
        projectRoot: root,
        config: {
          id: 'codex',
          clientId: 'acp',
          defaultModel: 'fixture',
          mcpSupport: false,
          configurationSource: 'native_tool',
        },
        model: '',
        acpConfig,
      });
      const registry = new SessionImplementationRegistry();
      const ref = explicitBinding ? { pluginId: 'local.agent-session-reference', contributionId: 'agent' } : undefined;
      const registration =
        ref &&
        registerPluginAgentProvider(registry, {
          pluginId: ref.pluginId,
          declaration: { id: ref.contributionId, transport: 'acp', acp },
          createProvider: (declaration) =>
            createDeclaredAcpMember(
              () => input(declaration.acp),
              (created) => {
                member = created;
              },
            ),
        });
      try {
        const service = await selectSessionAgentService(
          ref,
          (selected) => new RegisteredSessionAgentService({ catId: 'codex', ref: selected, registry }),
          () => {
            member = createConfiguredAcpMember(input(acp));
            return member.service;
          },
        );
        assert.ok(service);
        if (service instanceof RegisteredSessionAgentService) await service.prepare();
        assert.equal(service.freshnessCarrierCapability().activeInvocationGuidance, 'unsupported');
        const run = (prompt, opts = {}) => collect(service.invoke(prompt, options({ hostSessionId: 'host', ...opts })));
        let registeredInput = false;
        const first = await run('first', {
          activeRunDispatch: {
            invocationId: 'inv',
            register() {
              registeredInput = true;
            },
          },
        });
        assert.equal(registeredInput, false);
        assert.ok(
          first.some((m) => m.type === 'text'),
          JSON.stringify(first),
        );
        const id = first.find((m) => m.type === 'session_init').sessionId;
        const second = await run('second #tool', { sessionId: id });
        assert.ok(second.some((m) => m.content?.includes('previous=first')));
        assert.ok(second.some((m) => m.type === 'tool_use'));
        const resumed = await run('resumed', { hostSessionId: 'new-host', sessionId: id, requireExactResume: true });
        assert.ok(resumed.some((m) => m.content?.includes('previous=second #tool')));
        assert.deepEqual(
          resumed.filter((m) => m.type === 'session_init').map((m) => m.sessionId),
          [id],
        );

        const receipts = [];
        const exact = await run('#empty-resume', {
          hostSessionId: 'exact-empty',
          sessionId: id,
          requireExactResume: true,
          beforeProviderLaunch: async (request) => receipts.push(request),
        });
        assert.deepEqual(
          exact.filter((m) => m.type === 'session_init').map((m) => m.sessionId),
          [id],
        );
        assert.ok(exact.some((m) => m.type === 'error'));
        assert.deepEqual(
          receipts.map(({ boundaryReason }) => boundaryReason),
          [undefined],
        );
        receipts.length = 0;
        const replacement = await run('#empty-resume', {
          hostSessionId: 'fallback',
          sessionId: id,
          resumeFallbackSystemPrompt: 'restore fixture identity',
          beforeProviderLaunch: async (request) => receipts.push(request),
        });
        const ids = replacement.filter((m) => m.type === 'session_init').map((m) => m.sessionId);
        assert.equal(ids.length, 2);
        assert.equal(ids[0], id);
        assert.notEqual(ids[1], id);
        assert.deepEqual(
          receipts.map(({ boundaryReason, message }) => [boundaryReason, message.body]),
          [
            [undefined, '#empty-resume'],
            ['missing_session', 'restore fixture identity\n\n#empty-resume'],
          ],
        );
        assert.deepEqual(receipts[1].runtime, receipts[0].runtime);
        assert.deepEqual(receipts[1].tools, receipts[0].tools);

        const hold = async (hostSessionId, sessionId) => {
          const controller = new AbortController();
          const iterator = service
            .invoke('#wait', options({ hostSessionId, sessionId, signal: controller.signal }))
            [Symbol.asyncIterator]();
          let next;
          do {
            next = await iterator.next();
          } while (!next.done && next.value.content !== 'waiting');
          assert.equal(next.done, false);
          return { controller, iterator };
        };
        const firstHeld = await hold('fallback', ids[1]);
        const sibling = await hold('sibling');
        const pool = member;
        assert.equal(pool.getMetrics().liveProcessCount, 1);
        assert.equal(pool.getMetrics().activeLeaseCount, 2);
        firstHeld.controller.abort();
        const stopped = await collect(firstHeld.iterator);
        assert.equal(stopped.at(-1).type, 'done');
        assert.equal(pool.getMetrics().activeLeaseCount, 1);
        const trigger = await run('#release-peer', { hostSessionId: 'trigger' });
        assert.match(trigger.find((message) => message.type === 'text')?.content ?? '', /cancellationCount=1$/);
        const finished = await collect(sibling.iterator);
        assert.ok(finished.some((m) => m.type === 'text' && m.content?.includes('current=#wait')));
        assert.equal(finished.at(-1).type, 'done');
        assert.equal(pool.getMetrics().activeLeaseCount, 0);
        assert.equal(pool.getMetrics().liveProcessCount, 1);
        const scope = await run('#inspect-scope', {
          hostSessionId: 'mcp-probe',
          frozenAcpMcpServers: [
            { name: 'approved', command: 'unused', args: [], env: [] },
            { name: 'fixture__revoked', command: 'unused', args: [], env: [], hostSource: 'plugin' },
          ],
          frozenAcpMcpCurrentness: [{ capabilityId: 'fixture:revoked', isCurrent: () => false }],
        });
        assert.deepEqual(JSON.parse(scope.find(({ type }) => type === 'text').content), {
          cwd: root,
          tools: ['approved'],
        });

        if (service instanceof RegisteredSessionAgentService) await service.releaseAll('test_complete');
      } finally {
        registration?.unregister();
        await member?.stop();
        if (previousMode === undefined) delete process.env.CAT_CAFE_WINDOWS_ACP_BOOTSTRAP_MODE;
        else process.env.CAT_CAFE_WINDOWS_ACP_BOOTSTRAP_MODE = previousMode;
        await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      }
    },
  );
}

test('return before first event consumption clears active turn and abort link', async () => {
  let invokes = 0;
  const { provider } = harness({
    async *invoke() {
      invokes++;
      yield message('done');
    },
  });
  await provider.openSession({ sessionId: 'host' });
  const input = { invocation: { invocationId: 'inv', callbackEnv: {} }, prompt: { kind: 'frozen', text: '' } };
  const controller = new AbortController();
  const first = await provider.startTurn('host', input, controller.signal);
  controller.abort();
  await first.events[Symbol.asyncIterator]().return();
  const second = await provider.startTurn('host', input, new AbortController().signal);
  assert.equal(second.ok, true);
  await collect(second.events);
  assert.equal(invokes, 1);
});

test('member/account revision refreshes the Host ACP factory while retaining provider identity', async () => {
  const { createRefreshingAcpSessionProvider } = await import(
    '../../dist/domains/cats/services/agents/session-contract/acp-session-provider.js'
  );
  let revision = 1;
  let creations = 0;
  const provider = createRefreshingAcpSessionProvider({
    catId: 'codex',
    scope: {},
    revision: () => revision,
    createService: async () => {
      creations++;
      const model = `model-${revision}`;
      return {
        async *invoke() {
          yield message('text', { content: 'ok', metadata: { provider: 'acp', model } });
          yield message('done');
        },
      };
    },
  });
  const bridge = new AgentSessionBridgeService({
    catId: 'codex',
    provider,
    passHostOptions: true,
    resolveHostSession: () => ({ sessionId: 'host' }),
  });
  await collect(bridge.invoke('one', options()));
  await collect(bridge.invoke('two', options()));
  assert.equal(creations, 1);
  revision++;
  const refreshed = await collect(bridge.invoke('three', options()));
  assert.equal(creations, 2);
  assert.equal(refreshed[0].metadata.model, 'model-2');
  await bridge.releaseAll('done');
});

test(
  'reference HTTP mode POSTs only sessionId/text through a mocked fetch (no HTTP server)',
  { timeout: 15000 },
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'session-http-'));
    const pools = new Map();
    const previousMode = process.env.CAT_CAFE_WINDOWS_ACP_BOOTSTRAP_MODE;
    // This case tests HTTP payload projection, not trust in the machine's Temp ancestors.
    // Native strict-mode rejection remains covered by acp-bootstrap-strict-native.test.ts.
    if (process.platform === 'win32') process.env.CAT_CAFE_WINDOWS_ACP_BOOTSTRAP_MODE = 'trusted-host';
    try {
      const preload = join(root, 'mock-fetch.mjs');
      await writeFile(
        preload,
        `globalThis.fetch = async (url, options) => {
      const body = JSON.parse(options.body);
      if (url !== 'https://fixture.invalid/agent' || options.method !== 'POST' || Object.keys(body).sort().join() !== 'sessionId,text') throw new Error('invalid HTTP handoff');
      return { json: async () => ({ text: 'HTTP:' + body.text }) };
    };`,
      );
      const service = await createAcpServiceForConfig({
        projectRoot: root,
        bootstrapRoot: join(root, 'bootstrap'),
        profileId: 'codex',
        config: {
          id: 'codex',
          clientId: 'acp',
          defaultModel: 'fixture',
          mcpSupport: false,
          configurationSource: 'native_tool',
        },
        effectiveModel: '',
        acpConfig: {
          command: 'node',
          startupArgs: [
            '--import',
            pathToFileURL(preload).href,
            fileURLToPath(new URL('../fixtures/agent-session-reference/fake-acp-agent.mjs', import.meta.url)),
            '--http',
            'https://fixture.invalid/agent',
          ],
        },
        poolRegistry: pools,
        log: { info() {}, warn() {} },
      });
      const { bridge } = harness(service);
      const messages = await collect(bridge.invoke('question', options()));
      assert.ok(messages.some((m) => m.content === 'HTTP:question'));
      await bridge.releaseAll('done');
    } finally {
      await Promise.all([...pools.values()].map((pool) => pool.closeAll()));
      if (previousMode === undefined) delete process.env.CAT_CAFE_WINDOWS_ACP_BOOTSTRAP_MODE;
      else process.env.CAT_CAFE_WINDOWS_ACP_BOOTSTRAP_MODE = previousMode;
      await rm(root, { recursive: true, force: true });
    }
  },
);

test('configuration refresh and plugin replacement serialize factories in the same Host pool scope', async () => {
  const { createRefreshingAcpSessionProvider } = await import(
    '../../dist/domains/cats/services/agents/session-contract/acp-session-provider.js'
  );
  const scope = {};
  const gate = deferred();
  const entered = deferred();
  let builds = 0;
  let revision = 1;
  const service = {
    async *invoke() {
      yield message('done');
    },
  };
  const createService = async () => {
    builds++;
    if (builds === 1) {
      entered.resolve();
      await gate.promise;
    }
    return service;
  };
  const make = () =>
    createRefreshingAcpSessionProvider({ catId: 'codex', scope, revision: () => revision, createService });
  const bridge = (provider) =>
    new AgentSessionBridgeService({
      catId: 'codex',
      provider,
      resolveHostSession: (opts) => ({ sessionId: opts.hostSessionId }),
    });
  const old = bridge(make());
  const first = collect(old.invoke('old', options({ hostSessionId: 'old' })));
  await entered.promise;
  revision++;
  const fresh = bridge(make());
  const second = collect(fresh.invoke('new', options({ hostSessionId: 'new' })));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(builds, 1);
  gate.resolve();
  await Promise.all([first, second]);
  assert.equal(builds, 2);
  await old.releaseAll('done');
  await fresh.releaseAll('done');
});

test('startTurn calls invoke before returning without consuming the returned iterable, including no hostOptions', async () => {
  const calls = [];
  let iterations = 0;
  const { provider } = harness({
    invoke(text, opts) {
      calls.push({ text, opts });
      return {
        async *[Symbol.asyncIterator]() {
          iterations++;
          yield message('done');
        },
      };
    },
  });
  await provider.openSession({ sessionId: 'host', resume: { nativeSessionId: 'resume' } });
  const input = {
    invocation: { invocationId: 'inv', callbackEnv: { token: 'host' } },
    prompt: { kind: 'frozen', text: 'x' },
  };
  assert.equal((await provider.startTurn('absent', input, new AbortController().signal)).code, 'session_unavailable');
  assert.equal(
    (await provider.startTurn('host', { ...input, prompt: { kind: 'deferred' } }, new AbortController().signal)).code,
    'failed',
  );
  assert.equal(calls.length, 0);
  const started = await provider.startTurn('host', input, new AbortController().signal);
  assert.equal(started.ok, true);
  assert.equal((await provider.startTurn('host', input, new AbortController().signal)).code, 'busy');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].text, 'x');
  assert.equal(calls[0].opts.invocationId, 'inv');
  assert.equal(calls[0].opts.callbackEnv, input.invocation.callbackEnv);
  assert.equal(calls[0].opts.sessionId, 'resume');
  assert.ok(calls[0].opts.signal instanceof AbortSignal);
  assert.equal(iterations, 0);
  await started.events[Symbol.asyncIterator]().return();
  assert.equal(calls[0].opts.signal.aborted, true);
  assert.equal(iterations, 0);
});

test('a synchronously throwing invoke leaves no busy turn', async () => {
  let fail = true;
  const { provider } = harness({
    invoke() {
      if (fail) throw new Error('sync invoke failed');
      return {
        async *[Symbol.asyncIterator]() {
          yield message('done');
        },
      };
    },
  });
  await provider.openSession({ sessionId: 'host' });
  const input = { invocation: { invocationId: 'inv', callbackEnv: {} }, prompt: { kind: 'frozen', text: 'x' } };
  await assert.rejects(provider.startTurn('host', input, new AbortController().signal), /sync invoke failed/);
  fail = false;
  const started = await provider.startTurn('host', input, new AbortController().signal);
  assert.equal(started.ok, true);
  await collect(started.events);
});

test('reopening preserves native_bound and active turns; an explicit resume overrides native id', async () => {
  const calls = [];
  const { provider } = harness({
    invoke(_text, opts) {
      calls.push(opts);
      return {
        async *[Symbol.asyncIterator]() {
          yield message('session_init', { sessionId: 'bound' });
          yield message('done');
        },
      };
    },
  });
  const input = { invocation: { invocationId: 'inv', callbackEnv: {} }, prompt: { kind: 'frozen', text: 'x' } };
  const start = () => provider.startTurn('host', input, new AbortController().signal);
  await provider.openSession({ sessionId: 'host' });
  await collect((await start()).events);
  assert.deepEqual(await provider.openSession({ sessionId: 'host' }), {
    ok: true,
    binding: { state: 'pending_first_input' },
  });
  const second = await start();
  assert.equal(calls[1].sessionId, 'bound');
  await provider.openSession({ sessionId: 'host' });
  assert.equal((await start()).code, 'busy');
  await collect(second.events);
  await provider.openSession({ sessionId: 'host', resume: { nativeSessionId: 'replacement' } });
  const third = await start();
  assert.equal(calls[2].sessionId, 'replacement');
  await collect(third.events);
  const fourth = await start();
  assert.equal(calls[3].sessionId, 'bound');
  await collect(fourth.events);
});
