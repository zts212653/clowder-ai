// F296: Claude Agent SDK pre-prompt continuity seam.
//
// Probe facts (Claude Code 2.1.328 + agent SDK 0.3.285, offline fake API,
// docs/features/evidence/F296/claude-sdk-continuity-probe.md):
//   * with a startup|resume SessionStart hook registered, the CLI emits
//     `system/hook_started` with hook_name `SessionStart:startup|resume` and the
//     session_id strictly before it reads the first stdin user message;
//   * a resume of a missing / empty / corrupt transcript ends with
//     `result error_during_execution` and never emits SessionStart:resume;
//   * `disableAllHooks` suppresses the event, so the seam must fail closed.
//   * the SDK's initialize response arrives after that announcement and also
//     arrives when nothing is announced, without waiting for stdin. It is the
//     stdin-independent boundary; it rejects when the launch failed.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { type SDKUserMessage, query as sdkQuery } from '@anthropic-ai/claude-agent-sdk';
import { createCatId } from '@cat-cafe/shared';
import { createStudySdkSendGuard } from '../../../docs/research/2026-11-18-f338-haiku-sdk/study-sdk-send-guard.mjs';
import { ClaudeSdkAgentService } from '../src/domains/cats/services/agents/providers/ClaudeSdkAgentService.js';
import { installClaudeSdkSendGuard } from '../src/domains/cats/services/agents/providers/claude-sdk-query.js';
import type {
  AgentServiceOptions,
  ClaudeCompactionHooks,
  ProviderContinuityEvidence,
  ProviderContinuityPreflight,
} from '../src/domains/cats/services/types.js';
import { watcherPanelToolPolicy } from '../src/domains/concierge/watcher/panel/watcher-panel-policy.js';
import { claudeSdkRuntimeFixture } from './helpers/claude-sdk-runtime-fixture.js';

const hookStarted = (source: 'startup' | 'resume' | 'compact', sessionId: string) => ({
  type: 'system',
  subtype: 'hook_started',
  hook_id: `hook-${source}`,
  hook_name: `SessionStart:${source}`,
  hook_event: 'SessionStart',
  session_id: sessionId,
});
const idle = { type: 'system', subtype: 'session_state_changed', state: 'idle' };

function preflightRecorder(prompt = 'settled prompt bytes') {
  const settled: ProviderContinuityEvidence[] = [];
  const preflight = (requestedRuntimeSessionId?: string): ProviderContinuityPreflight => ({
    ...(requestedRuntimeSessionId ? { requestedRuntimeSessionId } : {}),
    settle: async ({ evidence }) => {
      settled.push(evidence);
      return { prompt, promptGenerationId: 'sha256:test' };
    },
  });
  return { settled, preflight };
}

// The seam is only hot-eligible where authoritative compaction is observable.
const compactionHooks: ClaudeCompactionHooks = {
  preCompact: async () => {},
  postCompactContext: async () => undefined,
};
const seam = (extra: AgentServiceOptions = {}): AgentServiceOptions => ({
  workingDirectory: '/tmp',
  claudeCompactionHooks: compactionHooks,
  ...extra,
});

type Script = (input: AsyncIterator<SDKUserMessage>, settings: string | undefined) => AsyncGenerator<unknown>;

/**
 * `initialized` models the SDK initialize response. Default: it resolves once
 * the CLI is ready, independent of stdin, like the real SDK.
 */
function service(script: Script, initialized: () => Promise<unknown> = async () => ({})) {
  const sent: SDKUserMessage[] = [];
  const launches: Array<{ settings: string | undefined }> = [];
  const svc = new ClaudeSdkAgentService({
    runtimeResolver: claudeSdkRuntimeFixture,
    catId: createCatId('opus'),
    model: 'claude-opus-4-6',
    mcpServerPath: '',
    l0CompilerFn: async () => 'identity',
    rawArchive: { append: async () => {} },
    queryFn: ({ prompt, options }) => {
      const settings = typeof options.settings === 'string' ? options.settings : undefined;
      launches.push({ settings });
      const input = prompt[Symbol.asyncIterator]();
      const recording: AsyncIterator<SDKUserMessage> = {
        next: async () => {
          const next = await input.next();
          if (!next.done) sent.push(next.value);
          return next;
        },
      };
      const events = script(recording, settings);
      return {
        close() {},
        initializationResult: initialized,
        [Symbol.asyncIterator]: () => events,
      };
    },
  });
  return { svc, sent, launches };
}

async function drain(iterable: AsyncIterable<unknown>) {
  const events: unknown[] = [];
  for await (const event of iterable) events.push(event);
  return events;
}

const text = (message: SDKUserMessage) =>
  (message.message.content as Array<{ type: string; text?: string }>).map((block) => block.text ?? '').join('');

test('resume: the verdict is minted from SessionStart:resume before any prompt byte is sent', async () => {
  const { settled, preflight } = preflightRecorder();
  let sentBeforeHook = -1;
  const { svc, sent } = service(async function* (input) {
    sentBeforeHook = sent.length;
    yield hookStarted('resume', 'prior-session');
    const first = (await input.next()).value as SDKUserMessage;
    yield { type: 'system', subtype: 'init', session_id: 'prior-session' };
    yield { type: 'result', subtype: 'success', session_id: 'prior-session', user_message_uuids: [first.uuid] };
    yield idle;
  });
  await drain(svc.invokeWithContinuityPreflight(preflight('prior-session'), seam({ sessionId: 'prior-session' })));
  assert.equal(sentBeforeHook, 0, 'nothing may reach stdin before the provider spoke');
  assert.deepEqual(settled, [
    { kind: 'resumed', requestedRuntimeSessionId: 'prior-session', runtimeSessionId: 'prior-session' },
  ]);
  assert.equal(sent.length, 1);
  assert.equal(text(sent[0]!), 'settled prompt bytes');
});

test('fresh: SessionStart:startup mints `started` with the provider-assigned id', async () => {
  const { settled, preflight } = preflightRecorder();
  const { svc } = service(async function* (input) {
    yield hookStarted('startup', 'new-session');
    const first = (await input.next()).value as SDKUserMessage;
    yield { type: 'result', subtype: 'success', session_id: 'new-session', user_message_uuids: [first.uuid] };
    yield idle;
  });
  await drain(svc.invokeWithContinuityPreflight(preflight(), seam()));
  assert.deepEqual(settled, [{ kind: 'started', runtimeSessionId: 'new-session' }]);
});

test('a resume that lands on another id is never coerced into `resumed`', async () => {
  const { settled, preflight } = preflightRecorder();
  const { svc } = service(async function* (input) {
    yield hookStarted('resume', 'someone-else');
    const first = (await input.next()).value as SDKUserMessage;
    yield { type: 'result', subtype: 'success', session_id: 'someone-else', user_message_uuids: [first.uuid] };
    yield idle;
  });
  await drain(svc.invokeWithContinuityPreflight(preflight('prior-session'), seam({ sessionId: 'prior-session' })));
  assert.deepEqual(settled, [
    { kind: 'mismatched', requestedRuntimeSessionId: 'prior-session', runtimeSessionId: 'someone-else' },
  ]);
});

test('a startup event on a resume request is not a resume', async () => {
  const { settled, preflight } = preflightRecorder();
  const { svc } = service(async function* (input) {
    yield hookStarted('startup', 'prior-session');
    const first = (await input.next()).value as SDKUserMessage;
    yield { type: 'result', subtype: 'success', session_id: 'prior-session', user_message_uuids: [first.uuid] };
    yield idle;
  });
  await drain(svc.invokeWithContinuityPreflight(preflight('prior-session'), seam({ sessionId: 'prior-session' })));
  assert.equal(settled.length, 1);
  assert.notEqual(settled[0]!.kind, 'resumed');
});

test('missing transcript: the provider error surfaces, nothing is settled and nothing is sent', async () => {
  const { settled, preflight } = preflightRecorder();
  const { svc, sent } = service(
    async function* () {
      await new Promise((resolve) => setTimeout(resolve, 5));
      yield {
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        session_id: 'prior-session',
        errors: ['No conversation found with session ID: prior-session'],
      };
    },
    async () => {
      throw new Error('No conversation found with session ID: prior-session');
    },
  );
  const events = (await drain(
    svc.invokeWithContinuityPreflight(preflight('prior-session'), seam({ sessionId: 'prior-session' })),
  )) as Array<{ type: string; error?: string }>;
  assert.equal(settled.length, 0);
  assert.equal(sent.length, 0);
  assert.ok(events.some((event) => event.type === 'error'));
});

test('a provider that never announces SessionStart fails closed instead of guessing', async () => {
  const { settled, preflight } = preflightRecorder();
  const { svc, sent } = service(async function* (input) {
    // disableAllHooks or an older CLI: the stream starts without the event.
    yield { type: 'system', subtype: 'init', session_id: 'prior-session' };
    const first = (await input.next()).value as SDKUserMessage;
    yield { type: 'result', subtype: 'success', session_id: 'prior-session', user_message_uuids: [first.uuid] };
    yield idle;
  });
  await drain(svc.invokeWithContinuityPreflight(preflight('prior-session'), seam({ sessionId: 'prior-session' })));
  assert.deepEqual(settled, [{ kind: 'unavailable', reason: 'signal_unavailable' }]);
  assert.equal(sent.length, 1, 'the unavailable verdict still builds one cold generation');
});

test('the managed settings register a SessionStart startup|resume marker hook that survives operator settings', async () => {
  const { svc } = service(async function* (input, settings) {
    const doc = JSON.parse(settings ?? '{}');
    assert.equal(doc.disableAllHooks, false);
    const matchers = (doc.hooks?.SessionStart ?? []).map((entry: { matcher?: string }) => entry.matcher);
    assert.ok(matchers.includes('startup|resume'), `managed marker missing: ${JSON.stringify(matchers)}`);
    yield hookStarted('startup', 'new-session');
    const first = (await input.next()).value as SDKUserMessage;
    yield { type: 'result', subtype: 'success', session_id: 'new-session', user_message_uuids: [first.uuid] };
    yield idle;
  });
  const { preflight } = preflightRecorder();
  await drain(
    svc.invokeWithContinuityPreflight(preflight(), seam({ cliConfigArgs: ['--settings', '{"disableAllHooks":true}'] })),
  );
});

test('a client that waits for stdin before its first frame still gets one cold generation (P1-2)', async () => {
  // No announcement and no frame until input arrives: the initialize response
  // is the only thing that can end the wait. Waiting on a stream frame deadlocks.
  const { settled, preflight } = preflightRecorder();
  const { svc, sent } = service(async function* (input) {
    const first = (await input.next()).value as SDKUserMessage;
    yield { type: 'system', subtype: 'init', session_id: 'prior-session' };
    yield { type: 'result', subtype: 'success', session_id: 'prior-session', user_message_uuids: [first.uuid] };
    yield idle;
  });
  const events = (await drain(
    svc.invokeWithContinuityPreflight(preflight('prior-session'), seam({ sessionId: 'prior-session' })),
  )) as Array<{ type: string }>;
  assert.deepEqual(settled, [{ kind: 'unavailable', reason: 'signal_unavailable' }]);
  assert.equal(sent.length, 1);
  assert.ok(!events.some((event) => event.type === 'error'), JSON.stringify(events));
});

function sendPermit(t: TestContext, sessionId: string, open = true) {
  const root = mkdtempSync(join(tmpdir(), 'f296-seam-permit-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  if (open) {
    writeFileSync(
      join(root, 'sdk-send-window.json'),
      JSON.stringify({ stage: 'source', catId: 'opus', model: 'claude-opus-4-6', sessionId, permitId: randomUUID() }),
    );
  }
  t.after(installClaudeSdkSendGuard(createStudySdkSendGuard(root)));
  return { permits: () => readdirSync(root).filter((name) => name.startsWith('sdk-send-permit-')) };
}

test('the one-shot send permit is consumed once, right before the hot primary is queued (P1-1)', async (t) => {
  // The initialize response settles before the queued announcement reaches the
  // iterator. The verdict must still come from that announcement.
  const permit = sendPermit(t, 'prior-session');
  const { settled, preflight } = preflightRecorder();
  let permitsBeforeAnnouncement = -1;
  const { svc, sent } = service(async function* (input) {
    for (let tick = 0; tick < 25; tick++) await Promise.resolve();
    permitsBeforeAnnouncement = permit.permits().length;
    yield hookStarted('resume', 'prior-session');
    const first = (await input.next()).value as SDKUserMessage;
    yield { type: 'result', subtype: 'success', session_id: 'prior-session', user_message_uuids: [first.uuid] };
    yield idle;
  });
  const events = (await drain(
    svc.invokeWithContinuityPreflight(preflight('prior-session'), seam({ sessionId: 'prior-session' })),
  )) as Array<{ type: string; error?: string }>;
  assert.ok(!events.some((event) => event.type === 'error'), JSON.stringify(events));
  assert.equal(permitsBeforeAnnouncement, 0, 'launching the CLI does not spend the permit');
  assert.deepEqual(settled, [
    { kind: 'resumed', requestedRuntimeSessionId: 'prior-session', runtimeSessionId: 'prior-session' },
  ]);
  assert.equal(sent.length, 1);
  assert.equal(permit.permits().length, 1);
});

test('a refused send permit leaves stdin empty on the seam path', async (t) => {
  sendPermit(t, 'prior-session', false);
  const { preflight } = preflightRecorder();
  const { svc, sent } = service(async function* (input) {
    yield hookStarted('resume', 'prior-session');
    await input.next();
  });
  const events = (await drain(
    svc.invokeWithContinuityPreflight(preflight('prior-session'), seam({ sessionId: 'prior-session' })),
  )) as Array<{ type: string; error?: string }>;
  assert.equal(sent.length, 0);
  assert.ok(events.some((event) => event.type === 'error' && /window_closed/.test(event.error ?? '')));
});

test('an announcement followed by a rejected initialize settles nothing and sends nothing', async (t) => {
  // The CLI announced the resumed session, then its launch failed before the
  // initialize response. The announcement alone is not a completed launch.
  const permit = sendPermit(t, 'prior-session');
  const { settled, preflight } = preflightRecorder();
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const { svc, sent } = service(
    async function* (input) {
      yield hookStarted('resume', 'prior-session');
      await sleep(30);
      // Record anything that was queued meanwhile, without blocking on stdin.
      await Promise.race([input.next(), sleep(5)]);
      yield {
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        session_id: 'prior-session',
        errors: ['initialize failed'],
      };
    },
    () => sleep(10).then(() => Promise.reject(new Error('initialize failed'))),
  );
  const events = (await drain(
    svc.invokeWithContinuityPreflight(preflight('prior-session'), seam({ sessionId: 'prior-session' })),
  )) as Array<{ type: string }>;
  assert.equal(settled.length, 0, 'no verdict without a completed initialize');
  assert.equal(permit.permits().length, 0, 'the send guard is never reached');
  assert.equal(sent.length, 0);
  assert.ok(events.some((event) => event.type === 'error'));
});

test('a rejected initialize outranks an early non-announcement frame (no silent unavailable fallback)', async (t) => {
  const permit = sendPermit(t, 'prior-session');
  const { settled, preflight } = preflightRecorder();
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const { svc, sent } = service(
    async function* (input) {
      yield { type: 'system', subtype: 'ui_invalidate' };
      await Promise.race([input.next(), sleep(20)]);
      yield {
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        session_id: 'prior-session',
        errors: ['initialize failed'],
      };
    },
    async () => {
      throw new Error('initialize failed');
    },
  );
  await drain(svc.invokeWithContinuityPreflight(preflight('prior-session'), seam({ sessionId: 'prior-session' })));
  assert.equal(settled.length, 0);
  assert.equal(permit.permits().length, 0);
  assert.equal(sent.length, 0);
});

test('a cancellation during beforeProviderLaunch leaves the permit unspent and stdin empty', async (t) => {
  const permit = sendPermit(t, 'prior-session');
  const { preflight } = preflightRecorder();
  const controller = new AbortController();
  const { svc, sent } = service(async function* (input) {
    yield hookStarted('resume', 'prior-session');
    await input.next();
  });
  await drain(
    svc.invokeWithContinuityPreflight(
      preflight('prior-session'),
      seam({
        sessionId: 'prior-session',
        signal: controller.signal,
        beforeProviderLaunch: async () => {
          await Promise.resolve();
          controller.abort('cancelled while recording the request');
          return undefined;
        },
      }),
    ),
  );
  assert.equal(permit.permits().length, 0, 'no permit is spent after the cancellation');
  assert.equal(sent.length, 0);
});

test('a launch read that rejects first keeps the original provider error (session recovery stays classifiable)', async (t) => {
  // The SDK rejects its first read with the CLI's own error, then initialize
  // rejects. The original text is what the Host matches to recover a missing
  // session; it must surface verbatim, with nothing sent and no permit spent.
  const permit = sendPermit(t, 'prior-session');
  const { settled, preflight } = preflightRecorder();
  const missing = 'No conversation found with session ID: prior-session';
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const { svc, sent } = service(
    // biome-ignore lint/correctness/useYield: the stream fails before any frame
    async function* () {
      throw new Error(missing);
    },
    () => sleep(10).then(() => Promise.reject(new Error('initialize failed'))),
  );
  const events = (await drain(
    svc.invokeWithContinuityPreflight(preflight('prior-session'), seam({ sessionId: 'prior-session' })),
  )) as Array<{ type: string; error?: string }>;
  assert.equal(settled.length, 0);
  assert.equal(sent.length, 0);
  assert.equal(permit.permits().length, 0);
  const errors = events.filter((event) => event.type === 'error').map((event) => event.error);
  assert.ok(
    errors.some((error) => error?.includes(missing)),
    `original provider error surfaces: ${JSON.stringify(errors)}`,
  );
});

test('a rejected initialize with stdout left open returns the initialize error instead of hanging', async (t) => {
  // SDK 0.3.285 rejects initializationResult() without ending the message
  // stream. With no further frame, the seam must hand the launch error back
  // well before the Host's own timeout.
  const permit = sendPermit(t, 'prior-session');
  const { settled, preflight } = preflightRecorder();
  const { svc, sent } = service(
    async function* () {
      await new Promise(() => {});
    },
    async () => {
      throw new Error('Synthetic SDK initialize rejected');
    },
  );
  const started = Date.now();
  const events = (await drain(
    svc.invokeWithContinuityPreflight(preflight('prior-session'), seam({ sessionId: 'prior-session' })),
  )) as Array<{ type: string; error?: string }>;
  assert.ok(Date.now() - started < 5_000, 'bounded, not the Host timeout');
  assert.equal(settled.length, 0);
  assert.equal(sent.length, 0);
  assert.equal(permit.permits().length, 0);
  assert.ok(
    events.some((event) => event.type === 'error' && event.error?.includes('Synthetic SDK initialize rejected')),
    JSON.stringify(events),
  );
});

test('real SDK 0.3.285: a refused initialize with the pipe left open surfaces the refusal promptly', async (t) => {
  // The real SDK talks to a local process that refuses `initialize` and then
  // keeps stdout open. No model, no account, no network.
  const permit = sendPermit(t, 'prior-session');
  const { settled, preflight } = preflightRecorder();
  const refusal = 'offline initialize control request refused';
  const fakeCli = `
    const lines = require('node:readline').createInterface({ input: process.stdin });
    lines.on('line', (line) => {
      const request = JSON.parse(line);
      if (request.type !== 'control_request' || request.request?.subtype !== 'initialize') return;
      process.stdout.write(JSON.stringify({ type: 'control_response', response: {
        subtype: 'error', request_id: request.request_id, error: ${JSON.stringify(refusal)} } }) + '\\n');
    });`;
  const children: Array<ReturnType<typeof spawn>> = [];
  t.after(() => {
    for (const child of children) if (child.exitCode === null) child.kill();
  });
  let inputs = 0;
  const svc = new ClaudeSdkAgentService({
    runtimeResolver: claudeSdkRuntimeFixture,
    catId: createCatId('opus'),
    model: 'claude-opus-4-6',
    mcpServerPath: '',
    l0CompilerFn: async () => 'identity',
    rawArchive: { append: async () => {} },
    queryFn: ({ prompt, options }) =>
      sdkQuery({
        prompt: (async function* () {
          for await (const entry of prompt) {
            inputs++;
            yield entry;
          }
        })(),
        options: {
          ...options,
          spawnClaudeCodeProcess: () => {
            const child = spawn(process.execPath, ['-e', fakeCli], { stdio: ['pipe', 'pipe', 'pipe'] });
            children.push(child);
            return child as never;
          },
        },
      }),
  });
  const started = Date.now();
  const events = (await drain(
    svc.invokeWithContinuityPreflight(preflight('prior-session'), seam({ sessionId: 'prior-session' })),
  )) as Array<{ type: string; error?: string }>;
  assert.ok(Date.now() - started < 3_000, `bounded: ${Date.now() - started}ms`);
  assert.equal(settled.length, 0);
  assert.equal(inputs, 0);
  assert.equal(permit.permits().length, 0);
  assert.ok(
    events.some((event) => event.type === 'error' && event.error === refusal),
    JSON.stringify(events),
  );
});

test('without authoritative compaction hooks the seam settles cold before launch, with no marker (P1-3)', async () => {
  const { settled, preflight } = preflightRecorder('cold bytes');
  const { svc, sent, launches } = service(async function* (input) {
    const first = (await input.next()).value as SDKUserMessage;
    yield { type: 'result', subtype: 'success', session_id: 'prior-session', user_message_uuids: [first.uuid] };
    yield idle;
  });
  await drain(
    svc.invokeWithContinuityPreflight(preflight('prior-session'), {
      workingDirectory: '/tmp',
      sessionId: 'prior-session',
    }),
  );
  assert.deepEqual(settled, [{ kind: 'unavailable', reason: 'carrier_unsupported' }]);
  assert.equal(text(sent[0]!), 'cold bytes');
  const matchers = (JSON.parse(launches[0]!.settings ?? '{}').hooks?.SessionStart ?? []).map(
    (entry: { matcher?: string }) => entry.matcher,
  );
  assert.ok(!matchers.includes('startup|resume'));
});

test('a read-only watcher keeps its isolated settings and stays cold even when hooks were offered (P1-3)', async () => {
  const { settled, preflight } = preflightRecorder('watcher cold bytes');
  const { svc, sent, launches } = service(async function* (input) {
    yield hookStarted('resume', 'watcher-native-session');
    const first = (await input.next()).value as SDKUserMessage;
    yield {
      type: 'result',
      subtype: 'success',
      session_id: 'watcher-native-session',
      user_message_uuids: [first.uuid],
    };
    yield idle;
  });
  await drain(
    svc.invokeWithContinuityPreflight(
      preflight('watcher-native-session'),
      seam({
        sessionId: 'watcher-native-session',
        toolExecutionPolicy: watcherPanelToolPolicy(),
        callbackEnv: { CAT_CAFE_MCP_TRANSPORT: 'stdio' },
      }),
    ),
  );
  assert.deepEqual(settled, [{ kind: 'unavailable', reason: 'carrier_unsupported' }]);
  assert.equal(text(sent[0]!), 'watcher cold bytes');
  const settings = JSON.parse(launches[0]!.settings ?? '{}');
  assert.equal(settings.disableAllHooks, true, 'watcher hooks stay disabled');
  assert.equal(settings.hooks, undefined);
});

test('ordinary invoke keeps sending immediately (no seam, no extra hook dependency)', async () => {
  const { svc, sent } = service(async function* (input) {
    const first = (await input.next()).value as SDKUserMessage;
    yield { type: 'result', subtype: 'success', session_id: 's', user_message_uuids: [first.uuid] };
    yield idle;
  });
  await drain(svc.invoke('plain prompt', { workingDirectory: '/tmp' }));
  assert.equal(text(sent[0]!), 'plain prompt');
});
