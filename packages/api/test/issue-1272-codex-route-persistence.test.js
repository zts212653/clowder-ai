import assert from 'node:assert/strict';
import { test } from 'node:test';
import { finalizedSignature } from './helpers/f322-output-fixture.mjs';

const CAT = 'codex';
const SIGNATURE_SAMPLE = '请使用签名示例：`[砚砚/example-model🐾]`';

function createOutputService(canonical = true) {
  return {
    async *invoke() {
      if (!canonical) yield { type: 'text', catId: CAT, content: SIGNATURE_SAMPLE, timestamp: 1 };
      for (let index = 0; index < 16; index++) {
        const content = `${index || !canonical ? '\n\n' : ''}第 ${index + 1} 段不同进度。`;
        yield { type: 'text', catId: CAT, content, timestamp: 2 };
      }
      yield finalizedSignature({
        text: '[砚砚/gpt-5.6-sol🐾]',
        basis: canonical ? 'runtime_canonical' : 'provider_observed_fallback',
      });
      yield { type: 'done', catId: CAT, timestamp: Date.now() };
    },
  };
}

function createMockDeps(service, appendCalls) {
  let messageSeq = 0;
  const storedById = new Map();
  return {
    services: { [CAT]: service },
    invocationDeps: {
      registry: {
        create: () => ({ invocationId: 'inv-1272-codex', callbackToken: 'tok-1272-codex' }),
        verify: async () => ({ ok: false, reason: 'unknown_invocation' }),
      },
      sessionManager: {
        get: async () => null,
        getOrCreate: async () => ({}),
        resolveWorkingDirectory: () => '/tmp/test',
      },
      threadStore: null,
      apiUrl: 'http://127.0.0.1:3004',
    },
    messageStore: {
      append: async (input) => {
        const stored = { id: `msg-${++messageSeq}`, ...input, threadId: input.threadId ?? 'thread-1272' };
        appendCalls.push(input);
        storedById.set(stored.id, stored);
        return stored;
      },
      getById: async (id) => storedById.get(id) ?? null,
      getRecent: () => [],
      getMentionsFor: () => [],
      getRecentMentionsFor: () => [],
    },
  };
}

test('#1272: Codex live final text and refreshed persisted message contain one signature', async () => {
  const { routeSerial } = await import('../dist/domains/cats/services/agents/routing/route-serial.js');
  const appendCalls = [];
  const deps = createMockDeps(createOutputService(), appendCalls);

  const yielded = [];
  for await (const msg of routeSerial(deps, [CAT], '排查重复回复', 'user-1272', 'thread-1272')) {
    yielded.push(msg);
  }

  assert.equal(appendCalls.length, 1, 'route persists one cat message');
  const expected = `${Array.from({ length: 16 }, (_, index) => `第 ${index + 1} 段不同进度。`).join(
    '\n\n',
  )}\n\n[砚砚/gpt-5.6-sol🐾]`;
  assert.equal(appendCalls[0].content, expected);

  const liveText = yielded
    .filter((msg) => msg.type === 'text' && msg.catId === CAT)
    .map((msg) => msg.content)
    .join('');
  assert.equal(liveText, expected, 'live accumulated content matches the finalized message');

  const refreshed = await deps.messageStore.getById('msg-1');
  assert.equal(refreshed?.content, expected, 'F5/read path returns exactly the stored finalized content');
});

test('#1795: inherited model retains one observed signature in live text and persisted readback', async () => {
  const { routeSerial } = await import('../dist/domains/cats/services/agents/routing/route-serial.js');
  const appendCalls = [];
  const service = createOutputService(false);
  const deps = createMockDeps(service, appendCalls);
  const yielded = [];
  for await (const message of routeSerial(deps, [CAT], '只保留一个签名', 'user-1795', 'thread-1795')) {
    yielded.push(message);
  }
  const expected = `${SIGNATURE_SAMPLE}\n\n${Array.from(
    { length: 16 },
    (_, index) => `第 ${index + 1} 段不同进度。`,
  ).join('\n\n')}\n\n[砚砚/gpt-5.6-sol🐾]`;
  assert.equal(appendCalls.length, 1);
  assert.equal(appendCalls[0].content, expected);
  assert.equal(
    yielded
      .filter((message) => message.type === 'text' && message.catId === CAT)
      .map((message) => message.content)
      .join(''),
    expected,
  );
  assert.equal((await deps.messageStore.getById('msg-1'))?.content, expected);
});
