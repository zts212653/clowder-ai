import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RedisMessageStore } from '../../../dist/domains/cats/services/stores/redis/RedisMessageStore.js';
import { createAgentAdapterSessionProvider } from '../../../dist/domains/plugin/declared/agent-adapter-session-provider.js';
import { buildCliDiagnostics, classifyCliError } from '../../../dist/utils/cli-diagnostics.js';

// Error-only witnesses from archive 5f771d02... (2026-10-11), never session bodies.
const HIGH_DEMAND = 'We’re currently experiencing high demand, which may cause temporary errors.';
const REQUEST_ID = '7ab62694-a1b3-4ef6-977e-7edb76b44640';
const PROCESSING_ERROR = `stream disconnected before completion: An error occurred while processing your request. You can retry your request, or contact us through our help center at help.openai.com if the error persists. Please include the request ID ${REQUEST_ID} in your message.`;
const BARE_STREAM_ERROR = 'stream disconnected before completion';
const ref = { command: 'codex app-server', exitCode: null, signal: null };

async function observeTerminal(event, acceptsNativeTurnEvidence = true) {
  const { signal } = new AbortController();
  const provider = createAgentAdapterSessionProvider(
    async (action) => {
      if (action === 'openSession') return { ok: true, binding: { state: 'bound', nativeSessionId: 'root-thread' } };
      assert.equal(action, 'startTurn');
      return (async function* () {
        yield event;
      })();
    },
    signal,
    { acceptsNativeTurnEvidence },
  );
  const opened = await provider.openSession(
    { sessionId: 'host-thread', instructions: 'fixture', cwd: process.cwd() },
    signal,
  );
  assert.equal(opened.ok, true);
  const turn = await provider.startTurn(
    'host-thread',
    { invocation: { invocationId: 'fixture-invocation' }, prompt: { kind: 'frozen', text: 'fixture' } },
    signal,
  );
  assert.equal(turn.ok, true);
  return Array.fromAsync(turn.events);
}

test('classifies witnessed high demand and upstream processing errors independently of the stream wrapper', () => {
  assert.equal(classifyCliError(HIGH_DEMAND), 'server_overloaded');
  assert.equal(classifyCliError(PROCESSING_ERROR), 'upstream_service_error');
  for (const text of ['getaddrinfo ENOTFOUND api.openai.com', 'connect ECONNREFUSED', 'connect ETIMEDOUT']) {
    assert.equal(classifyCliError(`${BARE_STREAM_ERROR}: ${text}`), 'network_error');
  }
  const bare = buildCliDiagnostics({ rawText: BARE_STREAM_ERROR, debugRef: ref });
  assert.equal(bare.reasonCode, 'stream_disconnected');
  assert.match(bare.publicHint, /原因.*未|无法.*确定/);
  assert.doesNotMatch(bare.publicHint, /检查.*VPN|检查.*代理/);
});

test('admitted structured evidence produces and persists a fixed diagnostic without provider text', async () => {
  const [error, done] = await observeTerminal({
    type: 'done',
    outcome: 'failed',
    nativeTurnEvidence: {
      nativeSessionId: 'root-thread',
      failure: { reasonCode: 'upstream_service_error', upstreamRequestId: REQUEST_ID },
    },
  });
  assert.equal(error.type, 'error');
  assert.equal(done.nativeTurnEvidence, undefined);
  const diag = error.cliDiagnostics;
  assert.equal(diag.reasonCode, 'upstream_service_error');
  assert.match(diag.publicSummary, /上游/);
  assert.doesNotMatch(diag.publicHint, /VPN|代理/);
  assert.equal(diag.debugRef.upstreamRequestId, REQUEST_ID);
  assert.equal(diag.safeExcerpt, undefined);

  // Exercise the real durable hash encoder and decoder, with an isolated Redis double.
  let fields;
  const redis = {
    options: {},
    eval: async (...args) => {
      if (args.length === 6) return 0;
      const start = 2 + Number(args[1]);
      const countIndex = start + 9 + Number(args[start + 8]);
      const pairs = args.slice(countIndex + 1, countIndex + 1 + Number(args[countIndex]) * 2);
      fields = Object.fromEntries(Array.from({ length: pairs.length / 2 }, (_, i) => [pairs[i * 2], pairs[i * 2 + 1]]));
      return 1;
    },
    hgetall: async () => fields,
  };
  const store = new RedisMessageStore(redis);
  const stored = await store.append({
    userId: 'fixture-user',
    threadId: 'fixture-thread',
    from: { kind: 'agent', catId: 'codex' },
    content: 'Error: upstream',
    timestamp: Date.now(),
    mentions: [],
    type: 'system',
    variant: 'error',
    metadata: { provider: 'openai', model: 'fixture-model', cliDiagnostics: diag },
  });
  assert.deepEqual((await store.getById(stored.id)).metadata.cliDiagnostics, diag);
});

test('request ID extraction rejects unbounded or malformed values', () => {
  const diag = buildCliDiagnostics({
    rawText: 'An error occurred while processing your request. request ID token-sensitive-value',
    debugRef: ref,
  });
  assert.equal(diag.debugRef.upstreamRequestId, undefined);
});

test('request correlation cannot bypass a caller-restricted public excerpt source', () => {
  const diag = buildCliDiagnostics({ rawText: PROCESSING_ERROR, safeExcerptRawText: '', debugRef: ref });
  assert.equal(diag.debugRef.upstreamRequestId, undefined);
});

test('foreign and unverified evidence does not become a Host terminal diagnostic', async () => {
  for (const [nativeSessionId, trusted] of [
    ['foreign-thread', true],
    ['root-thread', false],
  ]) {
    const events = await observeTerminal(
      {
        type: 'done',
        outcome: 'failed',
        nativeTurnEvidence: {
          nativeSessionId,
          failure: { reasonCode: 'server_overloaded', upstreamRequestId: REQUEST_ID },
        },
      },
      trusted,
    );
    assert.deepEqual(
      events.map(({ type }) => type),
      ['done'],
    );
    assert.doesNotMatch(JSON.stringify(events), /upstreamRequestId|server_overloaded|nativeTurnEvidence/);
  }
});

test('structured failure evidence never accepts raw provider text or a malformed request ID', async () => {
  for (const failure of [{ upstreamRequestId: 'private-provider-token' }, { message: 'private-provider-token' }]) {
    await assert.rejects(
      observeTerminal({
        type: 'done',
        outcome: 'failed',
        nativeTurnEvidence: { nativeSessionId: 'root-thread', failure },
      }),
      (error) => !error.message.includes('private-provider-token'),
    );
  }
});

test('the Host projects a served model only from an admitted completion of the bound session', async () => {
  const servedModel = {
    provider: 'codex',
    carrier: 'app_server',
    eventType: 'response.completed',
    servedModel: 'gpt-5.3-codex',
    servedResponseId: 'resp_exact',
    servedModelSource: 'sse_response_object',
  };
  for (const [nativeSessionId, outcome, expected] of [
    ['root-thread', 'completed', servedModel],
    ['other-thread', 'completed', undefined],
    ['root-thread', 'failed', undefined],
  ]) {
    const events = await observeTerminal({
      type: 'done',
      outcome,
      nativeTurnEvidence: { nativeSessionId, servedModel },
    });
    assert.deepEqual(events.at(-1).nativeServedModel, expected);
    assert.equal(events.at(-1).nativeTurnEvidence, undefined);
  }
});
