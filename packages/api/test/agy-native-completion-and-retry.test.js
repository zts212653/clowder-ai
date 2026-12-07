import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { AgyNativeAgentService } from '../dist/domains/cats/services/agents/providers/agy-native/AgyNativeAgentService.js';
import { createGoogleAgentService } from '../dist/domains/cats/services/agents/providers/agy-native/agy-native-carrier-selection.js';
import { AgyNativeProgress } from '../dist/domains/cats/services/agents/providers/agy-native/agy-native-progress.js';
import {
  projectAgyNativeTurn,
  readAgyNativeTurn,
} from '../dist/domains/cats/services/agents/providers/agy-native/agy-native-turn.js';
import { resolveAuthoritativeCompactionSupport } from '../dist/domains/cats/services/session/context/authoritative-compaction.js';
import { answer, input, result, runNative } from './helpers/agy-followup-fixture.js';

describe('carrier-selection', () => {
  test('one profile selects one AGY carrier without a fallback', () => {
    for (const profile of [undefined, { enabled: true, carrier: 'legacy', profileId: 'gemini38' }]) {
      assert.throws(
        () => createGoogleAgentService('gemini38', profile),
        (error) => error.reason?.code === 'AGY_NATIVE_SETUP_REQUIRED',
      );
    }
    const native = createGoogleAgentService('gemini38', {
      enabled: true,
      carrier: 'native',
      profileId: 'gemini38',
      homeRoot: '/tmp/f325-isolated-profile',
      model: 'gemini-3.8-flash-high',
    });
    assert.equal(native.constructor.name, 'AgyNativeAgentService');
    assert.equal(native.supportsToolExecutionPolicy({ mode: 'callback_allowlist', allowedCallbackRoutes: [] }), false);
    assert.equal(native.supportsToolExecutionPolicy({ mode: 'collective_participation' }), false);
    assert.equal(native.supportsToolExecutionPolicy({ mode: 'read_only' }), true);
  });
});

describe('completion-boundary', () => {
  test('missing B input DONE cannot assign C read or success to B', async () => {
    const reads = [];
    const completions = [];
    const state = await runNative(async function* (s) {
      yield input(0);
      for (const id of ['B', 'C']) {
        const dispatch = await s.dispatcher.dispatch(
          {
            text: id,
            messageIds: [id],
            deliveryId: `delivery-${id}`,
            onInputRead: async () => {
              reads.push(id);
            },
            onInputCompleted: async (ok) => {
              completions.push([id, ok]);
            },
          },
          { expectedInvocationId: 'inv' },
        );
        assert.equal(dispatch.accepted, true);
      }
      yield answer(1, 'A done.', 10);
      yield result('A done.');
      yield input(2, 'ACTIVE');
      yield answer(3, 'B response without confirmed input.', 10);
      yield result('B response without confirmed input.', 2);
      yield input(4);
      yield answer(5, 'C done.', 10);
      yield result('C done.', 3);
    });
    assert.equal(state.messages.at(-1).errorCode, 'AGY_NATIVE_FAILED');
    assert.deepEqual(reads, [], 'a missing read confirmation closes the run before C can impersonate B');
    assert.deepEqual(completions, [
      ['B', false],
      ['C', false],
    ]);
  });

  test('B closes at the next verified input while a later C transport failure affects only C', async () => {
    const reads = [];
    const completions = [];
    const state = await runNative(async function* (s) {
      yield input(0);
      for (const id of ['B', 'C']) {
        assert.equal(
          (
            await s.dispatcher.dispatch(
              {
                text: id,
                messageIds: [id],
                deliveryId: `delivery-${id}`,
                onInputRead: async () => {
                  reads.push(id);
                },
                onInputCompleted: async (ok) => {
                  completions.push([id, ok]);
                },
              },
              { expectedInvocationId: 'inv' },
            )
          ).accepted,
          true,
        );
      }
      yield result('A done.');
      yield input(2);
      yield result('B done.', 2);
      assert.deepEqual(completions, []);
      yield input(4, 'ACTIVE');
      assert.deepEqual(completions, [['B', true]]);
      yield input(4);
      yield result('C done.', 3);
      assert.deepEqual(completions, [['B', true]]);
      yield { __cliError: true, message: 'transport failed after C', exitCode: 1, signal: null };
    });
    assert.equal(state.messages.at(-1).errorCode, 'AGY_NATIVE_FAILED');
    assert.deepEqual(reads, ['B', 'C']);
    assert.deepEqual(completions, [
      ['B', true],
      ['C', false],
    ]);
  });

  test('a failing completion observer is signed once without contradictory disposal compensation', async () => {
    const completed = [];
    const state = await runNative(async function* (s) {
      yield input(0);
      await s.dispatcher.dispatch(
        {
          text: 'B',
          messageIds: ['B'],
          deliveryId: 'delivery-B',
          onInputCompleted: async (ok) => {
            completed.push(ok);
            throw new Error('fixture completion observer failed');
          },
        },
        { expectedInvocationId: 'inv' },
      );
      yield result('A done.');
      yield input(2);
      yield result('B done.', 2);
    });
    assert.ok(state.messages.at(-1).errorCode);
    assert.deepEqual(completed, [true]);
  });
});

describe('compaction', () => {
  const checkpoint = {
    kind: 'step',
    conversationId: 'native-one',
    stepIndex: 4,
    stepType: 'checkpoint',
    state: 'DONE',
    raw: {},
  };
  function fixture(t, { newError = false, checkpointState = 'DONE', rawStatus = 'SUCCESS', exitCode } = {}) {
    const base = mkdtempSync(join(tmpdir(), 'native-compact-'));
    const workspace = join(base, 'workspace');
    mkdirSync(workspace);
    t.after(() => rmSync(base, { recursive: true, force: true }));
    const calls = [];
    const spawn = async function* (options) {
      calls.push(options);
      const compact = options.stdinInput.includes('/compact');
      yield {
        event: 'init',
        conversation_id: 'native-one',
        init: {
          cwd: options.cwd,
          agent: options.args.includes('--agent') ? options.args[options.args.indexOf('--agent') + 1] : undefined,
          model: 'gemini-3.8-flash-high',
          permission_mode: 'always-proceed',
        },
      };
      if (compact) {
        yield {
          event: 'step_update',
          step_update: { conversation_id: 'native-one', step_index: 2, state: 'DONE', step_type: 'user_input' },
        };
        yield {
          event: 'step_update',
          step_update: {
            conversation_id: 'native-one',
            step_index: 4,
            state: checkpointState,
            step_type: 'checkpoint',
          },
        };
        if (newError)
          yield {
            event: 'step_update',
            step_update: { conversation_id: 'native-one', step_index: 5, state: 'DONE', step_type: 'error_message' },
          };
      }
      yield {
        event: 'result',
        result: {
          conversation_id: 'native-one',
          status: compact ? rawStatus : 'SUCCESS',
          response: compact ? '' : 'hello',
          num_turns: compact ? 2 : 1,
          ...(rawStatus === 'ERROR' ? { error: 'retained prior error' } : {}),
        },
      };
      if (compact && exitCode)
        yield { __cliError: true, exitCode, signal: null, message: `CLI exited ${exitCode}`, command: 'agy' };
    };
    const config = {
      catId: 'gemini38',
      command: '/usr/bin/true',
      profile: {
        enabled: true,
        autoApprove: true,
        profileId: 'gemini38',
        homeRoot: join(base, 'profiles'),
        model: 'gemini-3.8-flash-high',
      },
      l0CompilerFn: async () => '# Identity\nNative fixture.',
      spawnCliFn: spawn,
    };
    return { workspace, calls, config, spawn, service: new AgyNativeAgentService(config) };
  }

  for (const variant of [{ rawStatus: 'SUCCESS' }, { rawStatus: 'ERROR' }, { rawStatus: 'ERROR', exitCode: 3 }])
    test(`explicit native compaction accepts verified checkpoint evidence ${JSON.stringify(variant)}`, async (t) => {
      const f = fixture(t, variant);
      const first = [];
      for await (const msg of f.service.invoke('hello', { workingDirectory: f.workspace, spawnCliOverride: f.spawn }))
        first.push(msg);
      const binding = first.find((m) => m.type === 'session_init').nativeSessionBinding;
      // Reconstruct the service: the canonical binding, not a process-local session map, owns resume.
      const reconstructed = new AgyNativeAgentService(f.config);
      const event = await reconstructed.requestNativeCompaction({
        sessionId: binding.cliSessionId,
        nativeSessionBinding: binding,
        invocationId: 'compact-fixture',
        timeoutMs: 5000,
        userId: 'fixture-owner',
      });
      assert.equal(event.runtimeSessionId, binding.cliSessionId);
      assert.match(event.eventId, /native-one.*4/);
      assert.match(event.evidenceRef, /agy.*checkpoint/);
      assert.equal(f.calls.length, 2);
      assert.equal(f.calls[1].args[f.calls[1].args.indexOf('--conversation') + 1], binding.cliSessionId);
      assert.equal(JSON.parse(f.calls[1].stdinInput).message.content[0].text, '/compact');
    });

  for (const variant of [
    { newError: true },
    { checkpointState: 'ACTIVE' },
    { rawStatus: 'ERROR', exitCode: 1 },
    { rawStatus: 'ERROR', exitCode: 3, newError: true },
  ])
    test(`compaction refuses incomplete or failed current evidence ${JSON.stringify(variant)}`, async (t) => {
      const f = fixture(t, variant);
      const first = [];
      for await (const msg of f.service.invoke('hello', { workingDirectory: f.workspace, spawnCliOverride: f.spawn }))
        first.push(msg);
      const binding = first.find((m) => m.type === 'session_init').nativeSessionBinding;
      await assert.rejects(
        f.service.requestNativeCompaction({
          sessionId: binding.cliSessionId,
          nativeSessionBinding: binding,
          invocationId: 'compact-fixture',
          timeoutMs: 5000,
        }),
        /compaction.*failed/,
      );
    });

  test('a checkpoint is routed once to its own carrier and cannot borrow Codex authority', () => {
    const progress = new AgyNativeProgress('gemini38', { provider: 'google', sessionId: 'native-one' });
    const messages = progress.step(checkpoint);
    assert.equal(messages.filter((m) => m.contextCompaction).length, 1);
    assert.equal(progress.step(checkpoint).length, 0);
    const eventSource = messages[0].contextCompaction.eventSource;
    assert.equal(
      resolveAuthoritativeCompactionSupport({
        eventSource,
        capability: { provider: 'google', carrier: 'agy_stream_json' },
      }).status,
      'supported',
    );
    assert.equal(
      resolveAuthoritativeCompactionSupport({ eventSource, capability: { provider: 'openai', carrier: 'app_server' } })
        .status,
      'unsupported',
    );
  });

  test('idle native control refuses a raced conversation lease instead of waiting and compacting a stale target', async (t) => {
    const f = fixture(t);
    const first = [];
    for await (const msg of f.service.invoke('hello', { workingDirectory: f.workspace, spawnCliOverride: f.spawn }))
      first.push(msg);
    const binding = first.find((m) => m.type === 'session_init').nativeSessionBinding;
    const { acquireAgyNativeProfileTurn } = await import(
      '../dist/domains/cats/services/agents/providers/agy-native/agy-native-profile-turn.js'
    );
    const release = acquireAgyNativeProfileTurn(binding.profileHome, 'other-active-invocation', {
      conversationId: binding.cliSessionId,
    });
    try {
      await assert.rejects(
        f.service.requestNativeCompaction({
          sessionId: binding.cliSessionId,
          nativeSessionBinding: binding,
          invocationId: 'compact-fixture',
          // Preflight/filesystem latency must not turn lease contention into timeout cancellation.
          // The held lease and unchanged spawn count below enforce refusal without queueing.
          timeoutMs: 5000,
        }),
        /session_owner_unavailable/,
      );
      assert.equal(f.calls.length, 1);
    } finally {
      release();
    }
  });
});

describe('recovered-retry', () => {
  // Sanitized projection of invocation 8ec3f911: error 70, successful work 71–92,
  // matching final 93, then an ERROR envelope retaining the earlier API error.
  const recorded = () =>
    readFileSync(new URL('./fixtures/agy-stream-json/recovered-retry-turn.ndjson', import.meta.url), 'utf8')
      .trim()
      .split('\n')
      .map(JSON.parse);
  async function replay(events, { cancelled = false, compaction = false } = {}) {
    const observed = await readAgyNativeTurn(
      (async function* () {
        yield* events;
      })(),
      {
        agentName: 'fixture-agent',
        spawnCwd: '/fixture',
        model: 'gemini-4-argon-high',
      },
    );
    const metadata = {};
    const messages = projectAgyNativeTurn('gemini-argon', metadata, observed, cancelled, undefined, compaction);
    return { observed, metadata, messages };
  }

  for (const numTurns of [2, 1]) {
    test(`recovered retry finishes without a trailing failure (session turn ${numTurns})`, async () => {
      const events = recorded();
      events.at(-1).result.num_turns = numTurns;
      const { observed, metadata, messages } = await replay(events);
      assert.equal(observed.turn.upstreamStatus, 'ERROR');
      assert.equal(messages.at(-1).errorCode, undefined);
      assert.equal(
        messages.some((m) => m.type === 'error'),
        false,
      );
      assert.equal(messages.find((m) => m.type === 'text').content, 'Recovered review\n');
      assert.deepEqual(metadata.diagnostics.agyNative.recoveredErrorSteps, [70]);
      assert.match(metadata.diagnostics.agyNative.retainedSessionError, /attempt 1/);
      assert.equal(messages.filter((m) => m.type === 'tool_result').length, 16);
    });
  }

  for (const [label, mutate, options] of [
    [
      'new terminal error',
      (events) =>
        events.splice(-1, 0, {
          event: 'step_update',
          step_update: {
            conversation_id: 'recovered-retry-session',
            step_index: 94,
            step_type: 'error_message',
            state: 'DONE',
          },
        }),
    ],
    [
      'error index beyond final',
      (events) => {
        events.find((e) => e.step_update?.step_type === 'error_message').step_update.step_index = 94;
      },
    ],
    [
      'unfinished error',
      (events) => {
        events.find((e) => e.step_update?.step_type === 'error_message').step_update.state = 'ACTIVE';
      },
    ],
    [
      'unfinished response',
      (events) => {
        events.findLast((e) => e.step_update?.step_index === 93).step_update.state = 'ACTIVE';
      },
    ],
    [
      'mismatching final',
      (events) => {
        events.at(-1).result.response = 'different answer';
      },
    ],
    [
      'new unknown step',
      (events) => {
        events.find((e) => e.step_update?.step_type === 'error_message').step_update.step_type = 'future_error';
      },
    ],
    ['cancelled', () => {}, { cancelled: true }],
    [
      'transport exit',
      (events) => events.push({ __cliError: true, exitCode: 3, signal: null, message: 'CLI exited 3', command: 'agy' }),
    ],
    ['transport timeout', (events) => events.push({ __cliTimeout: true, message: 'CLI timed out', command: 'agy' })],
    [
      'first-turn terminal error without recovery',
      (events) => {
        events.at(-1).result.num_turns = 1;
        events.splice(
          events.findIndex((e) => e.step_update?.step_type === 'error_message'),
          1,
        );
      },
    ],
  ]) {
    test(`recovered retry does not hide ${label}`, async () => {
      const events = recorded();
      mutate(events);
      const { messages } = await replay(events, options);
      assert.ok(messages.at(-1).errorCode, label);
    });
  }

  test('first-turn compaction can recover an earlier error but cannot hide a later error or transport failure', async () => {
    const events = recorded().filter((e) => !e.step_update || e.step_update.step_index <= 70);
    events.at(-1).result.num_turns = 1;
    events.at(-1).result.response = '';
    events.splice(-1, 0, {
      event: 'step_update',
      step_update: {
        conversation_id: 'recovered-retry-session',
        step_index: 71,
        step_type: 'checkpoint',
        state: 'DONE',
      },
    });
    const { messages } = await replay(events, { compaction: true });
    assert.equal(messages.at(-1).errorCode, undefined);
    const retainedExit = [
      ...events,
      { __cliError: true, exitCode: 3, signal: null, message: 'CLI exited 3', command: 'agy' },
    ];
    assert.equal((await replay(retainedExit, { compaction: true })).messages.at(-1).errorCode, undefined);
    const laterError = structuredClone(events);
    laterError.splice(-1, 0, {
      event: 'step_update',
      step_update: {
        conversation_id: 'recovered-retry-session',
        step_index: 72,
        step_type: 'error_message',
        state: 'DONE',
      },
    });
    assert.ok((await replay(laterError, { compaction: true })).messages.at(-1).errorCode);
    events.push({ __cliError: true, exitCode: 1, signal: null, message: 'CLI exited 1', command: 'agy' });
    assert.ok((await replay(events, { compaction: true })).messages.at(-1).errorCode);
  });
});
