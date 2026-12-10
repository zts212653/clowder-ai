import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { CatId } from '@cat-cafe/shared';
import {
  type OpenAdapterEvent,
  OpenAdapterSessionGoneError,
  type OpenAdapterStartInput,
  OpenAdapterTurnFailureError,
  type OpenAdapterTurnInput,
  type OpenAgentAdapter,
  validateOpenAgentAdapterMeta,
} from '@clowder-ai/agent-contract';
import { SessionImplementationRegistry } from '../../src/domains/cats/services/agents/session-contract/implementation-registry.js';
import {
  bridgeOpenAgentAdapter,
  registerOpenAgentAdapter,
} from '../../src/domains/cats/services/agents/session-contract/open-adapter/index.js';
import type { AgentSessionEvent, TurnInput } from '../../src/domains/cats/services/agents/session-contract/types.js';

async function collectEvents(stream: AsyncIterable<AgentSessionEvent>): Promise<AgentSessionEvent[]> {
  const out: AgentSessionEvent[] = [];
  for await (const event of stream) {
    out.push(event);
  }
  return out;
}

function makeTurnInput(invocationId: string, text: string, extra?: Partial<TurnInput>): TurnInput {
  return {
    invocation: {
      invocationId,
      callbackEnv: {},
      mcpServers: [],
    },
    prompt: { kind: 'frozen', text },
    ...extra,
  };
}

describe('OpenAgentAdapter contract & SessionImplementationRegistry bridge', () => {
  it('validates open adapter metadata with arbitrary vendor-neutral IDs', () => {
    const ok = validateOpenAgentAdapterMeta({
      id: 'intranet.custom-agent-v1',
      title: 'Custom Intranet Agent',
      append: true,
      protocols: ['openai-compatible', 'intranet-sso'],
      mcpSchemaDelivery: 'native-deferred',
      applies: { tools: 'live', prompt: 'new-session', model: 'restart', options: 'restart' },
    });
    assert.equal(ok.success, true);

    const bad = validateOpenAgentAdapterMeta({
      id: 'INVALID ID WITH SPACES',
      title: 'Bad',
      applies: { tools: 'live', prompt: 'live', model: 'live', options: 'live' },
    });
    assert.equal(bad.success, false);
  });

  it('registers into SessionImplementationRegistry and bridges streaming turn, tools, usage, and images', async () => {
    const seenStarts: OpenAdapterStartInput[] = [];
    const seenTurns: OpenAdapterTurnInput[] = [];

    const adapter: OpenAgentAdapter = {
      id: 'custom.echo-stream',
      title: 'Custom Echo Stream',
      append: true,
      mcpSchemaDelivery: 'eager',
      applies: { tools: 'live', prompt: 'new-session', model: 'restart', options: 'restart' },
      open(ctx) {
        let nativeId = '';
        return {
          async start(input) {
            seenStarts.push(input);
            nativeId = input.sessionId ?? 'native-sess-1';
            return nativeId;
          },
          send(turn) {
            seenTurns.push(turn);
            ctx.emit({ type: 'turn_start', turn: turn.turnId, origin: 'self' });
            ctx.emit({ type: 'model', turn: turn.turnId, model: 'custom-model-2' });
            ctx.emit({ type: 'thinking', turn: turn.turnId, delta: 'planning...' });
            ctx.emit({
              type: 'tool',
              turn: turn.turnId,
              id: 'call-1',
              phase: 'start',
              name: 'read_file',
              input: { path: 'README.md' },
            });
            ctx.emit({ type: 'tool', turn: turn.turnId, id: 'call-1', phase: 'end', name: 'read_file', output: 'ok' });
            ctx.emit({ type: 'text', turn: turn.turnId, delta: `echo:${turn.text}` });
            ctx.emit({
              type: 'usage',
              turn: turn.turnId,
              usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30, contextSize: 128_000 },
            });
            ctx.emit({ type: 'turn_end', turn: turn.turnId, outcome: 'completed' });
          },
          async append() {},
          async interrupt() {},
          async stop() {},
        };
      },
    };

    const registry = new SessionImplementationRegistry();
    const ref = { pluginId: 'thirdparty.custom-echo', contributionId: 'echo' };
    const unregister = registerOpenAgentAdapter(registry, ref, adapter);
    assert.equal(registry.has(ref), true);

    const impl = registry.resolve(ref, { catId: 'cat-intranet-1' as CatId });
    assert.ok(impl);
    assert.equal(impl.mcpSchemaDelivery, 'eager');

    const opened = await impl.openSession(
      {
        sessionId: 'host-sess-1',
        cwd: process.cwd(),
        instructions: 'Be concise.',
        model: 'custom-model-2',
      },
      new AbortController().signal,
    );
    assert.deepEqual(opened, { ok: true, binding: { state: 'bound', nativeSessionId: 'native-sess-1' } });
    assert.equal(impl.capabilities('host-sess-1').input, 'supported');

    const turnResult = await impl.startTurn(
      'host-sess-1',
      makeTurnInput('inv-1', 'hello', {
        images: ['/tmp/sample.png'],
        invocation: {
          invocationId: 'inv-1',
          callbackEnv: {},
          mcpServers: [{ name: 'docs', url: 'http://127.0.0.1:9000/mcp' }],
          toolExecutionPolicy: { mode: 'read_only', replayDeniedToolNames: [] },
          requiredTools: ['read_file'],
        },
      }),
      new AbortController().signal,
    );
    assert.equal(turnResult.ok, true);
    if (!turnResult.ok) return;

    const events = await collectEvents(turnResult.events);
    assert.equal(seenStarts.length, 2);
    assert.deepEqual(seenStarts[1].changed, ['tools']);
    assert.equal(seenStarts[1].readOnly, true);
    assert.deepEqual(seenStarts[1].allowedTools, ['read_file']);
    assert.deepEqual(seenTurns[0].contentBlocks, [{ type: 'image', path: '/tmp/sample.png' }]);

    assert.ok(events.some((e) => e.scope === 'session' && e.type === 'context' && e.model === 'custom-model-2'));
    assert.ok(events.some((e) => e.scope === 'turn' && e.type === 'thinking' && e.text === 'planning...'));
    assert.ok(events.some((e) => e.scope === 'turn' && e.type === 'tool_call' && e.callId === 'call-1'));
    assert.ok(events.some((e) => e.scope === 'turn' && e.type === 'tool_result' && e.status === 'ok'));
    assert.ok(events.some((e) => e.scope === 'turn' && e.type === 'output' && e.text === 'echo:hello'));
    assert.ok(events.some((e) => e.scope === 'turn' && e.type === 'done' && e.outcome === 'completed'));

    const released = await impl.release('host-sess-1', 'test_done');
    assert.deepEqual(released, { ok: true });
    unregister();
    assert.equal(registry.has(ref), false);
  });

  it('handles SessionGoneError for both fail and start_new resume policies plus deferred prompt evidence', async () => {
    let calls = 0;
    const adapter: OpenAgentAdapter = {
      id: 'custom.resume-test',
      title: 'Resume Test',
      applies: { tools: 'restart', prompt: 'new-session', model: 'restart', options: 'restart' },
      open(ctx) {
        return {
          async start(input) {
            calls += 1;
            if (input.sessionId === 'expired-id') {
              throw new OpenAdapterSessionGoneError('native session expired');
            }
            return `fresh-id-${calls}`;
          },
          send(turn) {
            ctx.emit({ type: 'text', turn: turn.turnId, delta: turn.text });
            ctx.emit({ type: 'turn_end', turn: turn.turnId, outcome: 'completed' });
          },
          async interrupt() {},
          async stop() {},
        };
      },
    };

    const impl = bridgeOpenAgentAdapter(adapter);

    const failed = await impl.openSession(
      {
        sessionId: 's-fail',
        cwd: process.cwd(),
        instructions: '',
        resume: { nativeSessionId: 'expired-id', onUnavailable: 'fail' },
      },
      new AbortController().signal,
    );
    assert.equal(failed.ok, false);
    if (!failed.ok) {
      assert.equal(failed.code, 'resume_unavailable');
    }

    const fallback = await impl.openSession(
      {
        sessionId: 's-fallback',
        cwd: process.cwd(),
        instructions: '',
        resume: { nativeSessionId: 'expired-id', onUnavailable: 'start_new' },
      },
      new AbortController().signal,
    );
    assert.equal(fallback.ok, true);
    if (fallback.ok) {
      assert.equal(fallback.binding.state, 'bound');
      assert.deepEqual(fallback.resumeFallback, { previousSessionId: 'expired-id', reason: 'unavailable' });
    }

    let settledEvidenceKind = '';
    const turnRes = await impl.startTurn(
      's-fallback',
      {
        invocation: { invocationId: 'inv-deferred', callbackEnv: {}, mcpServers: [] },
        prompt: {
          kind: 'deferred',
          requestedRuntimeSessionId: 'expired-id',
          async settle({ evidence }) {
            settledEvidenceKind = evidence.kind;
            return { prompt: 'settled-prompt', promptGenerationId: 'gen-1' };
          },
        },
      },
      new AbortController().signal,
    );
    assert.equal(turnRes.ok, true);
    if (!turnRes.ok) return;
    const events = await collectEvents(turnRes.events);
    assert.equal(settledEvidenceKind, 'replaced');
    assert.ok(events.some((e) => e.scope === 'turn' && e.type === 'output' && e.text === 'settled-prompt'));
    await impl.release('s-fallback', 'done');
  });

  it('bridges mid-turn append, interrupt, native compact, and structured failure dispositions', async () => {
    const appended: string[] = [];
    let emitRef: ((e: OpenAdapterEvent) => void) | null = null;
    let activeTurnId = '';

    const adapter: OpenAgentAdapter = {
      id: 'custom.controls',
      title: 'Controls Test',
      append: true,
      applies: { tools: 'restart', prompt: 'new-session', model: 'restart', options: 'restart' },
      open(ctx) {
        emitRef = ctx.emit;
        return {
          async start() {
            return 'native-ctrl-1';
          },
          send(turn) {
            activeTurnId = turn.turnId;
            if (turn.text === 'boom-network') {
              throw new OpenAdapterTurnFailureError('network', 'upstream 503', Date.now() + 5_000);
            }
          },
          async append(turn) {
            appended.push(turn.text);
          },
          async compact() {
            return { observed: true, eventId: 'cmp-1', sessionId: 'native-ctrl-1' };
          },
          async interrupt() {
            emitRef?.({ type: 'turn_end', turn: activeTurnId, outcome: 'canceled' });
          },
          async stop() {},
        };
      },
    };

    const impl = bridgeOpenAgentAdapter(adapter);
    await impl.openSession({ sessionId: 's-ctrl', cwd: process.cwd(), instructions: '' }, new AbortController().signal);
    assert.equal(impl.capabilities('s-ctrl').compact, 'supported');

    // Compact while idle
    let observedCompactionId = '';
    const compactRes = await impl.compact?.('s-ctrl', {
      invocationId: 'inv-cmp',
      timeoutMs: 5_000,
      signal: new AbortController().signal,
      async onObserved(obs) {
        observedCompactionId = obs.eventId;
      },
    });
    assert.equal(compactRes?.status, 'completed');
    assert.equal(observedCompactionId, 'cmp-1');

    // Append and cancel during active turn
    const running = await impl.startTurn('s-ctrl', makeTurnInput('inv-run', 'wait'), new AbortController().signal);
    assert.equal(running.ok, true);
    if (!running.ok) return;

    const appendRes = await impl.input('s-ctrl', running.turn, {
      text: 'extra context',
      messageIds: ['m1'],
      deliveryId: 'd1',
    });
    assert.deepEqual(appendRes, { status: 'accepted' });
    assert.deepEqual(appended, ['extra context']);

    const cancelRes = await impl.cancelTurn('s-ctrl', running.turn, 'user_stop');
    assert.deepEqual(cancelRes, { ok: true });
    const cancelEvents = await collectEvents(running.events);
    assert.ok(cancelEvents.some((e) => e.scope === 'turn' && e.type === 'done' && e.outcome === 'cancelled'));

    // Structured transient failure
    const failing = await impl.startTurn(
      's-ctrl',
      makeTurnInput('inv-fail', 'boom-network'),
      new AbortController().signal,
    );
    assert.equal(failing.ok, true);
    if (!failing.ok) return;
    const failEvents = await collectEvents(failing.events);
    assert.ok(
      failEvents.some(
        (e) => e.scope === 'turn' && e.type === 'error' && e.code === 'network' && e.disposition === 'transient',
      ),
    );
    assert.ok(failEvents.some((e) => e.scope === 'turn' && e.type === 'done' && e.outcome === 'failed'));

    await impl.release('s-ctrl', 'done');
  });

  it('tears down Host-managed child processes via ctx.spawn on session release', async () => {
    let spawnedPid: number | undefined;
    let exitedPromise: Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }> | null = null;

    const adapter: OpenAgentAdapter = {
      id: 'custom.spawn-cleanup',
      title: 'Spawn Cleanup Test',
      applies: { tools: 'restart', prompt: 'new-session', model: 'restart', options: 'restart' },
      open(ctx) {
        return {
          async start() {
            const proc = ctx.spawn(process.execPath, ['-e', 'setInterval(() => {}, 10_000)']);
            spawnedPid = proc.pid;
            exitedPromise = proc.exited;
            return 'native-spawn-1';
          },
          send(turn) {
            ctx.emit({ type: 'turn_end', turn: turn.turnId, outcome: 'completed' });
          },
          async interrupt() {},
          async stop() {
            // Intentionally do not kill proc manually; Host spawner must still reap it on release.
          },
        };
      },
    };

    const impl = bridgeOpenAgentAdapter(adapter);
    await impl.openSession(
      { sessionId: 's-spawn', cwd: process.cwd(), instructions: '' },
      new AbortController().signal,
    );
    assert.ok(spawnedPid && spawnedPid > 0);

    await impl.release('s-spawn', 'cleanup');
    const exitInfo = await exitedPromise;
    assert.ok(exitInfo !== null);
  });
});
