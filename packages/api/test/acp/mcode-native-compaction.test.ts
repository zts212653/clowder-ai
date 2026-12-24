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

test('all four mcode members expose native control while ordinary ACP launches do not', async () => {
  const { createMcodeNativeCompaction, isMcodeAcpLaunch } = await import(
    '../../src/domains/cats/services/agents/providers/acp/mcode-native-compaction.js'
  );
  const official = '/isolated/node_modules/@minimax-ai/code/cli.js';
  assert.equal(isMcodeAcpLaunch({ command: 'node', startupArgs: [official, 'acp'] }), true);
  assert.equal(isMcodeAcpLaunch({ command: 'mcode', startupArgs: ['acp'] }), true);
  assert.equal(isMcodeAcpLaunch({ command: 'C:\\Tools\\mcode.cmd', startupArgs: ['acp'] }), true);
  for (const acpConfig of [
    { command: 'node', startupArgs: ['acp'] },
    { command: 'node', startupArgs: [official.replace('@minimax-ai', '@another-ai'), 'acp'] },
    { command: 'node', startupArgs: [official.replace('cli.js', 'mcode-tools.js'), 'acp'] },
    { command: 'node', startupArgs: [official, '--version'] },
    { command: 'node', startupArgs: ['--eval', official, 'acp'] },
    { command: 'python3', startupArgs: [official, 'acp'] },
    { command: 'mcode-wrapper', startupArgs: ['acp'] },
  ])
    assert.equal(isMcodeAcpLaunch(acpConfig), false, JSON.stringify(acpConfig));
  for (const catId of ['mcode-m3', 'mcode-m4', 'mcode-m31-flash', 'mcode-deepseek-flash']) {
    const f = fixture();
    let released = 0;
    const requestNativeCompaction = createMcodeNativeCompaction({
      pool: {
        acquire: async () => ({
          client: f.client,
          resumeAvailable: true,
          remember() {},
          release: async () => {
            released++;
            return false;
          },
        }),
      },
      lifetime: new AbortController().signal,
      projectRoot: '/project',
      assertCurrent() {},
    });
    assert.equal(typeof requestNativeCompaction, 'function', catId);
    await requestNativeCompaction({ sessionId: 'native-1', invocationId: 'control', timeoutMs: 1000 });
    assert.equal(released, 1, 'the real settle releases the lease');
  }
});

test('custody refuses a sealed session before any native load and releases once', async () => {
  const { createMcodeNativeCompaction } = await import(
    '../../src/domains/cats/services/agents/providers/acp/mcode-native-compaction.js'
  );
  const f = fixture();
  let released = 0;
  const requestNativeCompaction = createMcodeNativeCompaction({
    pool: {
      acquire: async () => ({
        client: f.client,
        resumeAvailable: false,
        remember() {
          assert.fail('a sealed session must not bind a carrier');
        },
        release: async () => {
          released++;
          return false;
        },
      }),
    },
    lifetime: new AbortController().signal,
    projectRoot: '/project',
    assertCurrent() {},
  });
  await assert.rejects(
    requestNativeCompaction({ sessionId: 'native-1', invocationId: 'control', timeoutMs: 1000 }),
    /mcode_native_session_owner_unavailable/,
  );
  assert.equal(released, 1);
  assert.deepEqual(f.calls, []);
});

test('custody binds the exact session and loads it in the requested native directory', async () => {
  const { createMcodeNativeCompaction } = await import(
    '../../src/domains/cats/services/agents/providers/acp/mcode-native-compaction.js'
  );
  for (const [workingDirectory, expected] of [
    [undefined, '/project'],
    ['/exact/native/dir', '/exact/native/dir'],
  ]) {
    const f = fixture();
    const bound: string[] = [];
    const requestNativeCompaction = createMcodeNativeCompaction({
      pool: {
        acquire: async (id) => {
          assert.equal(id, 'native-1');
          return {
            client: f.client,
            resumeAvailable: true,
            remember: (id) => bound.push(id),
            release: async () => false,
          };
        },
      },
      lifetime: new AbortController().signal,
      projectRoot: '/project',
      assertCurrent() {},
    });
    const result = await requestNativeCompaction({
      sessionId: 'native-1',
      invocationId: 'control',
      timeoutMs: 1000,
      ...(workingDirectory ? { workingDirectory } : {}),
    });
    assert.equal(result.runtimeSessionId, 'native-1');
    assert.deepEqual(bound, ['native-1']);
    assert.deepEqual(f.calls[0], ['load', 'native-1', expected]);
  }
});

test('custody outlives a deadline until the late native load settles', async () => {
  const { createMcodeNativeCompaction } = await import(
    '../../src/domains/cats/services/agents/providers/acp/mcode-native-compaction.js'
  );
  const f = fixture();
  let release!: (value: { sessionId: string }) => void;
  f.client.loadSession = () =>
    new Promise((resolve) => {
      release = resolve;
    });
  let released = 0;
  const requestNativeCompaction = createMcodeNativeCompaction({
    pool: {
      acquire: async () => ({
        client: f.client,
        resumeAvailable: true,
        remember() {},
        release: async () => {
          released++;
          return false;
        },
      }),
    },
    lifetime: new AbortController().signal,
    projectRoot: '/project',
    assertCurrent() {},
  });
  await assert.rejects(
    requestNativeCompaction({ sessionId: 'native-1', invocationId: 'control', timeoutMs: 20 }),
    /timeout/,
  );
  assert.equal(released, 0, 'the late load still owns the session');
  release({ sessionId: 'native-1' });
  await new Promise(setImmediate);
  assert.equal(released, 1);
  assert.equal(
    f.calls.some((call) => Array.isArray(call) && call[0] === 'prompt'),
    false,
  );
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
