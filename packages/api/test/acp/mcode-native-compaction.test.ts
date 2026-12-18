import assert from 'node:assert/strict';
import { test } from 'node:test';
import { requestMcodeCompaction } from '../../src/domains/cats/services/agents/providers/acp/mcode-native-compaction.js';

function fixture(text = 'Compaction completed.\nMessages: 20 → 4\nTokens: 10,000 → 2,000', stopReason = 'end_turn') {
  const calls: unknown[] = [];
  const client = {
    async loadSession(id: string, cwd: string) {
      calls.push(['load', id, cwd]);
      return { sessionId: id };
    },
    async *promptStream(id: string, prompt: string) {
      calls.push(['prompt', id, prompt]);
      yield { sessionId: id, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } };
      yield { sessionId: id, update: { sessionUpdate: 'usage_update', used: 2000, size: 128000 } };
      return stopReason;
    },
    async cancelSession(id: string) {
      calls.push(['cancel', id]);
    },
  };
  return {
    calls,
    client,
    input: {
      client,
      sessionId: 'native-1',
      workingDirectory: '/isolated/project',
      invocationId: 'compact-1',
      timeoutMs: 1000,
    },
  };
}

test('mcode compact targets the same loaded session and observes an actual native reduction', async () => {
  const f = fixture();
  const result = await requestMcodeCompaction(f.input);
  assert.equal('outcome' in result, false);
  assert.equal(result.runtimeSessionId, 'native-1');
  assert.deepEqual(result.contextUsage, { usedTokens: 2000, windowTokens: 128000 });
  assert.deepEqual(f.calls, [
    ['load', 'native-1', '/isolated/project'],
    ['prompt', 'native-1', '/compact'],
  ]);
});

test('no compaction needed never becomes a fake compaction event', async () => {
  const f = fixture('No compaction is needed for this conversation yet.');
  assert.deepEqual(await requestMcodeCompaction(f.input), { outcome: 'not_needed' });
  const unchanged = fixture('Compaction completed.\nMessages: 4 → 4\nTokens: 100 → 100');
  assert.equal('outcome' in (await requestMcodeCompaction(unchanged.input)), false);
});

test('mcode compact rejects interrupted, unproven and foreign-session responses', async () => {
  for (const f of [fixture('Compaction completed.'), fixture('looks good'), fixture(undefined, 'cancelled')]) {
    await assert.rejects(requestMcodeCompaction(f.input));
  }
  const f = fixture();
  f.client.loadSession = async () => ({ sessionId: 'different-session' });
  await assert.rejects(requestMcodeCompaction(f.input), /session/);
  assert.equal(f.calls.length, 0);
});

test('mcode compact deadline cancels only the exact session and reports failure', async () => {
  const f = fixture();
  f.client.promptStream = async function* () {
    await new Promise(() => {});
    return 'end_turn';
  };
  await assert.rejects(requestMcodeCompaction({ ...f.input, timeoutMs: 20 }), /timeout/);
  assert.deepEqual(f.calls.at(-1), ['cancel', 'native-1']);
});

test('all four mcode members expose native control while ordinary ACP does not', async () => {
  const { AcpAgentService } = await import('../../src/domains/cats/services/agents/providers/acp/AcpAgentService.js');
  for (const catId of ['mcode-m3', 'mcode-m4', 'mcode-m31-flash', 'mcode-deepseek-flash']) {
    const f = fixture();
    let released = 0;
    const service = new AcpAgentService({
      catId,
      pool: {
        acquire: async () => ({
          client: f.client,
          release() {
            released++;
          },
        }),
      } as never,
      poolKey: {} as never,
      projectRoot: '/project',
      nativeCompaction: 'minimax_code',
    });
    assert.equal(service.contextCapability().nativeCompressionControl, true);
    assert.equal(typeof service.requestNativeCompaction, 'function');
    await service.requestNativeCompaction!({ sessionId: 'native-1', invocationId: 'control', timeoutMs: 1000 });
    assert.equal(released, 1);
  }
  const other = new AcpAgentService({
    catId: 'other',
    pool: {} as never,
    poolKey: {} as never,
    projectRoot: '/project',
  });
  assert.equal(other.requestNativeCompaction, undefined);
  assert.equal(other.contextCapability().nativeCompressionControl, false);
});

test('native completion is authoritative even when rebuilding instructions increases token count', async () => {
  const f = fixture('Compaction completed.\nMessages: 0 → 1\nTokens: 0 → 14,100');
  assert.equal('outcome' in (await requestMcodeCompaction(f.input)), false);
});

test('missing native usage is reported without an optional prompt or cancellation', async () => {
  const f = fixture();
  const observed: unknown[] = [];
  f.client.promptStream = async function* (id, prompt) {
    f.calls.push(['prompt', id, prompt]);
    assert.equal(prompt, '/compact');
    yield {
      sessionId: id,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: {
          type: 'text',
          text: 'Compaction completed.\nMessages: 10 → 2',
        },
      },
    };
    return 'end_turn';
  };
  const result = await requestMcodeCompaction({
    ...f.input,
    onObserved: async (event) => {
      observed.push(event);
    },
  });
  assert.equal(result.contextUsageStatus, 'unavailable');
  assert.equal(result.runtimeSessionId, 'native-1');
  assert.equal(result.contextUsage, undefined);
  assert.equal(observed.length, 1);
  assert.deepEqual(f.calls, [
    ['load', 'native-1', '/isolated/project'],
    ['prompt', 'native-1', '/compact'],
  ]);
});

test('a late load response after the deadline never starts /compact', async () => {
  const f = fixture();
  let release!: (value: { sessionId: string }) => void;
  f.client.loadSession = () =>
    new Promise((resolve) => {
      release = resolve;
    });
  const pending = requestMcodeCompaction({ ...f.input, timeoutMs: 20 });
  await assert.rejects(pending, /timeout/);
  release({ sessionId: 'native-1' });
  await new Promise(setImmediate);
  assert.equal(
    f.calls.some((call) => Array.isArray(call) && call[0] === 'prompt'),
    false,
  );
});
