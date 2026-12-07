import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { catRegistry } from '@cat-cafe/shared';
import {
  applyUsageEvidenceToInvocationSnapshot,
  resolveInvocationCapacitySnapshot,
} from '../dist/domains/cats/services/agents/invocation/invocation-capacity-snapshot.js';
import { resolveManagedSessionPolicySnapshot } from '../dist/domains/cats/services/agents/invocation/session-policy-snapshot.js';
import { AgyNativeAgentService } from '../dist/domains/cats/services/agents/providers/agy-native/AgyNativeAgentService.js';
import { resolveAgyCapacityScope } from '../dist/domains/cats/services/agents/providers/agy-native/run/agy-native-capacity-store.js';
import { agyCapacityFixture, agyCapacityFixture as fixture } from './helpers/agy-capacity-fixture.js';

describe('capacity-boundary', () => {
  const scenarios = [];
  for (const earlierCheckpoint of [false, true])
    for (const failure of ['undeclared', 'transport', 'none'])
      for (const manual of [false, true]) scenarios.push({ earlierCheckpoint, failure, manual, third: false });
  scenarios.push({ earlierCheckpoint: false, failure: 'none', manual: true, third: true });

  for (const { earlierCheckpoint, failure, manual, third } of scenarios)
    test(`capacity belongs to its consumed turn (${earlierCheckpoint}, ${failure}, compact=${manual}, third=${third})`, async (t) => {
      const f = agyCapacityFixture(t);
      const service = f.makeService();
      let dispatcher;
      const completed = [];
      const step = (index, type, extra = {}) => ({
        event: 'step_update',
        step_update: {
          conversation_id: 'capacity-session',
          step_index: index,
          step_type: type,
          state: 'DONE',
          ...extra,
        },
      });
      const result = {
        event: 'result',
        result: { conversation_id: 'capacity-session', status: 'SUCCESS', response: 'Done', num_turns: 1 },
      };
      const events = await Array.fromAsync(
        service.invoke('first', {
          invocationId: 'capacity-multi',
          workingDirectory: f.workspace,
          activeRunDispatch: {
            invocationId: 'capacity-multi',
            register(value) {
              dispatcher = value;
              return () => {};
            },
          },
          spawnCliOverride: async function* (launch) {
            launch.onStdinReady(() => {});
            yield {
              event: 'init',
              conversation_id: 'capacity-session',
              init: {
                cwd: launch.cwd,
                agent: launch.args.includes('--agent') ? launch.args[launch.args.indexOf('--agent') + 1] : undefined,
                model: f.model,
                permission_mode: 'always-proceed',
                tools: [],
              },
            };
            yield step(0, 'user_input');
            assert.equal(
              (
                await dispatcher.dispatch(
                  {
                    text: manual ? '/compact' : 'second',
                    messageIds: ['second'],
                    onInputCompleted: async (ok) => {
                      completed.push(['B', ok]);
                    },
                  },
                  { expectedInvocationId: 'capacity-multi' },
                )
              ).accepted,
              true,
            );
            if (third)
              assert.equal(
                (
                  await dispatcher.dispatch(
                    {
                      text: 'third',
                      messageIds: ['third'],
                      onInputCompleted: async (ok) => {
                        completed.push(['C', ok]);
                      },
                    },
                    { expectedInvocationId: 'capacity-multi' },
                  )
                ).accepted,
                true,
              );
            if (earlierCheckpoint)
              yield step(1, 'checkpoint', { usage: { input_tokens: 0, cache_read_tokens: 511499, output_tokens: 0 } });
            yield step(2, 'agent_response', { text_delta: 'First done' });
            yield result;
            yield step(3, 'user_input');
            yield step(4, 'checkpoint', { usage: { input_tokens: 0, cache_read_tokens: 490000, output_tokens: 0 } });
            if (failure === 'undeclared')
              yield step(5, 'tool', { tool_name: 'unexpected_capacity_tool', tool_info: { output: 'fixture' } });
            yield step(6, 'agent_response', { text_delta: 'Second done' });
            yield result;
            if (third) {
              yield step(7, 'user_input');
              yield step(8, 'checkpoint', { usage: { input_tokens: 0, cache_read_tokens: 480000, output_tokens: 0 } });
              yield step(9, 'agent_response', { text_delta: 'Third done' });
              yield result;
            }
            if (failure === 'transport')
              yield {
                __cliError: true,
                message: 'fixture transport failed after second result',
                exitCode: 1,
                signal: null,
              };
          },
        }),
      );
      assert.equal(
        events.at(-1).errorCode,
        failure === 'undeclared' ? 'AGY_UNEXPECTED_TOOL' : failure === 'transport' ? 'AGY_NATIVE_FAILED' : undefined,
      );
      assert.deepEqual(
        completed,
        third
          ? [
              ['B', true],
              ['C', true],
            ]
          : [['B', failure === 'none']],
      );
      const next = await f.run(f.makeService());
      assert.equal(next.errorCode, undefined);
      assert.equal(
        next.metadata.contextWindowObservation?.windowTokens,
        third ? 480000 : failure === 'none' && !manual ? 490000 : earlierCheckpoint ? 511499 : undefined,
        'queued manual input cannot change A; manual B cannot mint evidence; normal C can observe its own checkpoint',
      );
    });
});

describe('capacity-observation', () => {
  test('an effort override records its verified effective model without lending evidence to the configured model', async (t) => {
    const f = fixture(t);
    const low = await f.run(f.makeService(), { checkpoint: true, reasoningEffortOverride: 'low' });
    assert.equal(low.errorCode, undefined);
    assert.equal(low.metadata.model, 'gemini-4-carbon-low');
    assert.equal(low.metadata.contextWindowObservation?.model, 'gemini-4-carbon-low');
    const inherited = await f.run(f.makeService());
    assert.equal(inherited.errorCode, undefined);
    assert.equal(inherited.metadata.contextWindowObservation, undefined);
  });

  test('a verified automatic checkpoint supplies a durable observed ceiling for that exact native scope', async (t) => {
    const f = fixture(t);
    const first = await f.run(f.makeService(), { checkpoint: true });
    assert.equal(first.errorCode, undefined);
    const observation = first.metadata.contextWindowObservation;
    assert.equal(
      observation?.windowTokens,
      511499,
      'use checkpoint input plus cached input, not catalog or binary defaults',
    );
    assert.equal(observation.cliVersion, '1.5.9');
    assert.equal(observation.model, f.model);
    assert.match(observation.evidenceRef, /agy_native_checkpoint:capacity-session:1/);
    assert.match(observation.scopeId, /^[a-f0-9]{64}$/);
    const resumed = await f.run(f.makeService());
    assert.equal(resumed.metadata.contextWindowObservation?.windowTokens, 511499, 'survives service reconstruction');
    const larger = await f.run(f.makeService(), { checkpoint: true, tokens: 525714 });
    assert.equal(
      larger.metadata.contextWindowObservation.windowTokens,
      511499,
      'later larger samples cannot inflate the observed operational ceiling',
    );
    const smaller = await f.run(f.makeService(), { checkpoint: true, tokens: 500000 });
    assert.equal(smaller.metadata.contextWindowObservation.windowTokens, 500000);
    assert.equal(
      (await f.run(f.makeService({ model: 'gemini-4-argon-high' }))).metadata.contextWindowObservation,
      undefined,
    );
    assert.equal(
      (await f.run(f.makeService({ profileId: 'another-profile' }))).metadata.contextWindowObservation,
      undefined,
    );
    f.setGrant('synthetic-refresh-grant-B');
    assert.equal(
      (await f.run(f.makeService())).metadata.contextWindowObservation,
      undefined,
      're-login in the same credential directory cannot borrow the old grant',
    );
    f.setGrant('synthetic-refresh-grant-A');
    f.setVersion('1.6.0');
    assert.equal(
      (await f.run(f.makeService())).metadata.contextWindowObservation,
      undefined,
      'an upgraded CLI needs its own evidence',
    );
  });

  for (const variant of [
    { checkpoint: false },
    { checkpoint: true, prompt: '/compact' },
    { checkpoint: true, state: 'ACTIVE' },
    { checkpoint: true, state: 'ERROR' },
    { checkpoint: true, error: true },
    { checkpoint: true, failure: 'undeclared' },
    { checkpoint: true, failure: 'transport' },
    { checkpoint: true, tokens: 0 },
    { checkpoint: true, tokens: -1 },
  ])
    test(`non-evidence cannot create an automatic checkpoint ceiling: ${JSON.stringify(variant)}`, async (t) => {
      const f = fixture(t);
      const terminal = await f.run(f.makeService(), variant);
      if (variant.failure)
        assert.equal(
          terminal.errorCode,
          variant.failure === 'undeclared' ? 'AGY_UNEXPECTED_TOOL' : 'AGY_NATIVE_FAILED',
        );
      assert.equal((await f.run(f.makeService())).metadata.contextWindowObservation, undefined);
    });

  test('a damaged persisted sample remains unknown instead of turning into actionable capacity', async (t) => {
    const f = fixture(t);
    const first = await f.run(f.makeService(), { checkpoint: true });
    const scope = first.metadata.contextWindowObservation.scopeId;
    writeFileSync(
      join(f.root, 'profiles/fixture/.gemini/config/.cat-cafe-context-capacity', scope, '511499.json'),
      '{}',
    );
    assert.equal((await f.run(f.makeService())).metadata.contextWindowObservation, undefined);
  });

  test('the real invocation snapshot binds observed capacity without claiming a provider configuration or native report', () => {
    const catId = 'test-f325-observed-capacity';
    const savedConfigs = catRegistry.getAllConfigs();
    catRegistry.register(catId, {
      id: catId,
      name: 'fixture',
      displayName: 'fixture',
      mentionPatterns: [],
      clientId: 'google',
      defaultModel: 'gemini-4-carbon-high',
      mcpSupport: false,
      avatar: '/fixture.svg',
      color: { primary: '#123456', secondary: '#ffffff' },
    });
    try {
      const service = new AgyNativeAgentService({ catId, profile: { enabled: true, model: 'gemini-4-carbon-high' } });
      const before = resolveInvocationCapacitySnapshot({ catId, service });
      assert.equal(before.capacity.actionable, false);
      const observedWindow = {
        provider: 'google',
        carrier: 'agy_stream_json',
        model: before.model,
        cliVersion: '1.5.9',
        scopeId: 'a'.repeat(64),
        windowTokens: 511499,
        observedAt: Date.now(),
        evidenceRef: 'agy_native_checkpoint:fixture:1',
      };
      const after = applyUsageEvidenceToInvocationSnapshot({
        snapshot: before,
        catId,
        capability: service.contextCapability(),
        observedWindow,
      });
      assert.equal(after.capacity.source, 'observed');
      assert.equal(after.capacity.windowTokens, 511499);
      assert.equal(after.capacity.inputCeilingTokens, 495499);
      assert.equal(after.capacity.actionable, true);
      assert.equal(after.binding.source, 'observed');
      assert.equal(after.nativeWindowTokens, null);
      assert.equal(after.capability.reportsRuntimeWindow, false);
      assert.equal(
        applyUsageEvidenceToInvocationSnapshot({
          snapshot: { ...before, model: undefined },
          catId,
          capability: service.contextCapability(),
          observedWindow: { ...observedWindow, model: undefined },
        }).capacity.actionable,
        false,
      );
      const policy = resolveManagedSessionPolicySnapshot({
        catId,
        evidence: {
          capacitySnapshot: after,
          authoritativeUsage: true,
          sessionRotation: true,
          continuityBootstrap: true,
        },
        base: {
          config: { strategy: 'handoff' },
          source: 'default',
          revision: 0,
          changedAt: 0,
          execution: { status: 'unavailable', missingCapabilities: [] },
        },
      });
      assert.equal(policy.execution.status, 'active');
      const manual = {
        ...before,
        memberWindowTokens: 200000,
        capacity: {
          ...before.capacity,
          source: 'manual',
          windowTokens: 200000,
          inputCeilingTokens: 184000,
          actionable: true,
        },
      };
      const capped = applyUsageEvidenceToInvocationSnapshot({
        snapshot: manual,
        catId,
        capability: service.contextCapability(),
        observedWindow,
      });
      assert.equal(capped.capacity.windowTokens, 200000, 'operator caps still constrain observed ceilings');
      const catalog = {
        ...before,
        capacity: { ...before.capacity, source: 'catalog', windowTokens: 400000, inputCeilingTokens: 384000 },
      };
      assert.equal(
        applyUsageEvidenceToInvocationSnapshot({
          snapshot: catalog,
          catId,
          capability: service.contextCapability(),
          observedWindow,
        }).capacity.windowTokens,
        400000,
      );
      for (const bad of [
        { ...observedWindow, model: 'another-model' },
        { ...observedWindow, windowTokens: Infinity },
        { ...observedWindow, windowTokens: -1 },
        { ...observedWindow, evidenceRef: '' },
      ]) {
        assert.equal(
          applyUsageEvidenceToInvocationSnapshot({
            snapshot: before,
            catId,
            capability: service.contextCapability(),
            observedWindow: bad,
          }).capacity.actionable,
          false,
        );
      }
    } finally {
      catRegistry.reset();
      for (const [id, config] of Object.entries(savedConfigs)) catRegistry.register(id, config);
    }
  });
});

describe('capacity-shared-startup', () => {
  function fixture(t) {
    const f = agyCapacityFixture(t);
    const log = join(f.root, 'probes.jsonl');
    const first = join(f.root, 'first-probe');
    const gate = join(f.root, 'release-probe');
    writeFileSync(
      f.command,
      `#!${process.execPath}
  const fs = require('node:fs');
  if (process.argv[2] !== '--version') process.exit(2);
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ pid: process.pid }) + '\\n');
  let first = false;
  try { fs.closeSync(fs.openSync(${JSON.stringify(first)}, 'wx')); first = true; } catch {}
  if (first) {
    const timer = setInterval(() => {
      if (fs.existsSync(${JSON.stringify(gate)})) { clearInterval(timer); console.log('AGY CLI version 1.5.9'); }
    }, 10);
  } else console.log('AGY CLI version 1.5.9');
  `,
    );
    const credentialHome = join(f.root, 'account');
    const dir = join(credentialHome, '.gemini/antigravity-cli');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(dir, 'antigravity-oauth-token'),
      JSON.stringify({
        auth_method: 'consumer',
        token: {
          access_token: 'synthetic-shared-access',
          refresh_token: 'synthetic-shared-grant',
          expiry: '2099-01-01T00:00:00Z',
        },
      }),
      { mode: 0o600 },
    );
    const service = (catId, profileId) =>
      new AgyNativeAgentService({
        catId,
        command: f.command,
        profile: { enabled: true, autoApprove: true, profileId, homeRoot: join(f.root, 'profiles'), model: f.model },
        l0CompilerFn: async () => '# Identity\nShared-account capacity fixture.\n',
        rawArchive: { append: async () => {} },
      });
    return { ...f, log, gate, credentialHome, service };
  }

  async function started(log) {
    for (let i = 0; i < 500; i++) {
      if (existsSync(log)) {
        const record = readFileSync(log, 'utf8');
        const end = record.indexOf('\n');
        if (end >= 0) return JSON.parse(record.slice(0, end));
      }
      await delay(10);
    }
    assert.fail('first real version child did not start');
  }

  async function invoke(f, service, id, signal, observe = () => {}) {
    const messages = [];
    for await (const message of service.invoke('checkpoint', {
      workingDirectory: f.workspace,
      signal,
      invocationId: id,
      agyAccount: { storage: 'cli_file', credentialHome: f.credentialHome },
      livenessProbe: { sampleIntervalMs: 20, softWarningMs: 60, stallWarningMs: 120, stallAutoKill: false },
      spawnCliOverride: async function* (launch) {
        yield {
          event: 'init',
          conversation_id: id,
          init: {
            cwd: launch.cwd,
            agent: launch.args.includes('--agent') ? launch.args[launch.args.indexOf('--agent') + 1] : undefined,
            model: f.model,
            permission_mode: 'always-proceed',
            tools: [],
          },
        };
        yield {
          event: 'step_update',
          step_update: {
            conversation_id: id,
            step_index: 1,
            step_type: 'checkpoint',
            state: 'DONE',
            usage: { input_tokens: 0, cache_read_tokens: 511499, output_tokens: 0 },
          },
        };
        yield { event: 'result', result: { conversation_id: id, status: 'SUCCESS', response: 'Done', num_turns: 1 } };
      },
    })) {
      messages.push(message);
      await observe(message);
    }
    return messages.at(-1);
  }

  for (const sameProfile of [false, true])
    test(`a pending version probe does not block a shared-account peer; sameProfile=${sameProfile}`, async (t) => {
      const f = fixture(t);
      const a = new AbortController(),
        b = new AbortController();
      const running = [];
      try {
        running.push(invoke(f, f.service('gemini-carbon', 'fixture'), 'pending-A', a.signal));
        await Promise.race([started(f.log), running[0].then((done) => assert.fail(JSON.stringify(done)))]);
        running.push(
          invoke(
            f,
            f.service(sameProfile ? 'gemini-carbon' : 'gemini-argon', sameProfile ? 'fixture' : 'peer'),
            'peer-B',
            b.signal,
          ),
        );
        const done = await Promise.race([running[1], delay(3000).then(() => undefined)]);
        assert.ok(done, 'peer B must complete while A version discovery is still gated');
        assert.equal(done.errorCode, undefined);
        assert.equal(done.metadata.contextWindowObservation?.windowTokens, 511499);
        assert.equal(existsSync(f.gate), false, 'A remains pending, not silently cancelled to let B start');
        assert.equal(a.signal.aborted, false);
      } finally {
        a.abort();
        b.abort();
        writeFileSync(f.gate, 'released');
        await Promise.allSettled(running);
      }
    });

  test('pending capacity discovery emits a real liveness warning before cancellation and child release', async (t) => {
    const f = fixture(t);
    const controller = new AbortController();
    const messages = [];
    const pending = invoke(f, f.service('gemini-carbon', 'fixture'), 'pending-warning', controller.signal, (m) =>
      messages.push(m),
    );
    try {
      const { pid } = await Promise.race([started(f.log), pending.then((done) => assert.fail(JSON.stringify(done)))]);
      for (let i = 0; i < 100 && !messages.some((m) => m.type === 'system_info'); i++) await delay(10);
      const notice = messages.find((m) => m.type === 'system_info');
      assert.ok(notice, 'pending version discovery must be observable before spawnCli starts');
      const warning = JSON.parse(notice.content);
      assert.equal(warning.type, 'liveness_warning');
      assert.equal(warning.phase, 'capacity_version_discovery');
      assert.equal(warning.processAlive, true);
      assert.equal(
        messages.some((m) => m.type === 'session_init' || m.type === 'done'),
        false,
      );
      assert.equal(process.kill(pid, 0), true, 'warning alone must not terminate the pending version child');
      controller.abort();
      assert.equal((await pending).errorCode, 'AGY_CANCELLED');
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    } finally {
      controller.abort();
      await pending;
    }
  });

  test('closing the consumer at a discovery warning reaps its child and permits the next launch', async (t) => {
    const f = fixture(t);
    const controller = new AbortController();
    const disconnected = new Error('fixture consumer disconnected');
    const deadline = setTimeout(() => controller.abort(), 2000);
    let pid;
    try {
      await assert.rejects(
        invoke(f, f.service('gemini-carbon', 'fixture'), 'consumer-close', controller.signal, async (message) => {
          if (message.type === 'system_info') {
            ({ pid } = await started(f.log));
            throw disconnected;
          }
        }),
        (error) => error === disconnected,
      );
      assert.ok(pid);
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
      const next = await invoke(f, f.service('gemini-carbon', 'fixture'), 'after-consumer-close', undefined);
      assert.equal(next.errorCode, undefined);
      assert.equal(next.metadata.contextWindowObservation?.windowTokens, 511499);
    } finally {
      clearTimeout(deadline);
      controller.abort();
    }
  });
});

describe('capacity-version', () => {
  function fixture(t, options = {}) {
    const f = agyCapacityFixture(t);
    const log = join(f.root, 'version-probes.jsonl');
    const mode = join(f.root, 'version-mode');
    const gate = join(f.root, 'version-release');
    writeFileSync(mode, options.mode ?? 'valid');
    mkdirSync(join(f.root, 'profiles/fixture/.gemini/config'), { recursive: true });
    writeFileSync(
      f.command,
      `#!${process.execPath}
  const fs = require('node:fs');
  if (process.argv[2] !== '--version') process.exit(2);
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ pid: process.pid }) + '\\n');
  function respond() {
    const mode = fs.readFileSync(${JSON.stringify(mode)}, 'utf8');
    if (mode === 'failure') process.exit(7);
    console.log(mode === 'invalid' ? 'version unavailable' : 'AGY CLI version 1.5.9');
  }
  if (${Boolean(options.gated)}) {
    const timer = setInterval(() => {
      if (fs.existsSync(${JSON.stringify(gate)})) { clearInterval(timer); respond(); }
    }, 10);
  } else setTimeout(respond, ${options.delayMs ?? 0});
  `,
    );
    const input = { command: f.command, profileHome: join(f.root, 'profiles/fixture'), model: f.model };
    return { ...f, log, mode, gate, input };
  }

  const probes = (file) =>
    existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];

  async function started(file, count = 1) {
    for (let i = 0; i < 500; i++) {
      if (probes(file).length >= count) return probes(file);
      await delay(10);
    }
    assert.fail('owned version probe did not start');
  }

  function alive(pid) {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  test('slow version discovery keeps the event loop responsive for concurrent capacity consumers', async (t) => {
    const fixtures = Array.from({ length: 3 }, () => fixture(t, { delayMs: 2500 }));
    let heartbeats = 0;
    const heartbeat = setInterval(() => heartbeats++, 20);
    try {
      const scopes = await Promise.all(
        fixtures.map((f) => Promise.resolve().then(() => resolveAgyCapacityScope(f.input))),
      );
      assert.ok(heartbeats > 0, 'the shared API loop must advance while real version children are pending');
      for (const scope of scopes) assert.equal(scope?.cliVersion, '1.5.9');
    } finally {
      clearInterval(heartbeat);
    }
  });

  test('delayed version discovery preserves successful checkpoints and durable evidence for concurrent real services', async (t) => {
    const fixtures = Array.from({ length: 3 }, () => fixture(t, { delayMs: 2500 }));
    const first = await Promise.all(
      fixtures.map((f) => f.run(f.makeService(), { checkpoint: true, reasoningEffortOverride: 'low' })),
    );
    for (const done of first) {
      assert.equal(done.errorCode, undefined);
      assert.equal(done.metadata.contextWindowObservation?.windowTokens, 511499);
      assert.equal(done.metadata.contextWindowObservation?.model, 'gemini-4-carbon-low');
      assert.equal(done.metadata.contextWindowObservation?.cliVersion, '1.5.9');
    }
    const inherited = await Promise.all(
      fixtures.map((f) => f.run(f.makeService(), { reasoningEffortOverride: 'low' })),
    );
    for (const done of inherited) assert.equal(done.metadata.contextWindowObservation?.windowTokens, 511499);
  });

  for (const mode of ['invalid', 'failure'])
    test(`a ${mode} version result can recover without changing the executable fingerprint`, async (t) => {
      const f = fixture(t, { mode });
      assert.equal(await resolveAgyCapacityScope(f.input), undefined);
      writeFileSync(f.mode, 'valid');
      const recovered = await resolveAgyCapacityScope(f.input);
      assert.equal(recovered?.cliVersion, '1.5.9');
      assert.equal((await resolveAgyCapacityScope(f.input))?.scopeId, recovered.scopeId);
      assert.equal(probes(f.log).length, 2, 'retry unknown results, then reuse the verified positive cache');
      f.setVersion('1.6.0');
      const replaced = await resolveAgyCapacityScope(f.input);
      assert.equal(replaced?.cliVersion, '1.6.0');
      assert.notEqual(
        replaced.scopeId,
        recovered.scopeId,
        'executable replacement must invalidate the cache and scope',
      );
    });

  test('cancellation advances during version discovery and joins the owned child before returning', async (t) => {
    const f = fixture(t, { gated: true });
    const controller = new AbortController();
    const pending = Promise.resolve()
      .then(() => resolveAgyCapacityScope({ ...f.input, signal: controller.signal }))
      .then(
        (value) => ({ value }),
        (error) => ({ error }),
      );
    try {
      const [{ pid }] = await started(f.log);
      controller.abort();
      const outcome = await pending;
      assert.equal(outcome.error?.name, 'AbortError');
      assert.equal(alive(pid), false, 'cancellation is complete only when its real version child has stopped');
    } finally {
      controller.abort();
      await pending;
    }
  });

  test('the real service forwards cancellation to discovery and releases its launch ownership', async (t) => {
    const f = fixture(t, { gated: true });
    const controller = new AbortController();
    const pending = f.run(f.makeService(), { checkpoint: true, signal: controller.signal });
    try {
      const children = await started(f.log);
      controller.abort();
      assert.equal((await pending).errorCode, 'AGY_CANCELLED');
      for (const { pid } of children) assert.equal(alive(pid), false);
      writeFileSync(f.gate, 'released');
      const next = await f.run(f.makeService(), { checkpoint: true });
      assert.equal(next.errorCode, undefined);
      assert.equal(next.metadata.contextWindowObservation?.windowTokens, 511499);
    } finally {
      controller.abort();
      await pending;
    }
  });

  test('one cancelled version consumer cannot cancel another owner waiting for the same executable', async (t) => {
    const f = fixture(t, { gated: true });
    const cancelled = new AbortController();
    const survivor = new AbortController();
    const first = Promise.resolve()
      .then(() => resolveAgyCapacityScope({ ...f.input, signal: cancelled.signal }))
      .then(
        (value) => ({ value }),
        (error) => ({ error }),
      );
    const second = Promise.resolve().then(() => resolveAgyCapacityScope({ ...f.input, signal: survivor.signal }));
    try {
      await started(f.log, 2);
      cancelled.abort();
      assert.equal((await first).error?.name, 'AbortError');
      writeFileSync(f.gate, 'released');
      assert.equal((await second)?.cliVersion, '1.5.9');
    } finally {
      cancelled.abort();
      survivor.abort();
      await Promise.allSettled([first, second]);
    }
  });

  test('an executable changed during pending discovery cannot receive the old version scope', async (t) => {
    const f = fixture(t, { gated: true });
    const controller = new AbortController();
    const pending = Promise.resolve().then(() => resolveAgyCapacityScope({ ...f.input, signal: controller.signal }));
    try {
      await started(f.log);
      f.setVersion('1.6.0');
      writeFileSync(f.gate, 'released');
      assert.equal(await pending, undefined);
      assert.equal((await resolveAgyCapacityScope(f.input))?.cliVersion, '1.6.0');
    } finally {
      controller.abort();
      await Promise.allSettled([pending]);
    }
  });
});
