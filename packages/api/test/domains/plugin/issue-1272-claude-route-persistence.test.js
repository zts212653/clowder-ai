import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RegisteredSessionAgentService } from '../../../dist/domains/cats/services/agents/session-contract/registered-session-agent-service.js';
import { setupBundledOfficialAgentRuntime } from '../../helpers/bundled-official-agent-runtime.js';

const CAT = 'opus';

async function createClaudeEventService(t) {
  const ref = { pluginId: 'official.agent-claude-code', contributionId: 'claude-code' };
  const nativeSessionId = '7c606b22-27ee-4f43-a580-704e7316403f';
  const { registry, projectRoot } = await setupBundledOfficialAgentRuntime(t, [ref.pluginId], {
    grantAgentAdapterNativeRuntime(request) {
      if (request.action === 'openSession') return { prepare: async () => ({ agentFile: 'fixture-role.md' }) };
      if (request.action !== 'startTurn') return;
      return {
        async *run() {
          for (const value of [
            { type: 'system', subtype: 'init', session_id: nativeSessionId },
            { type: 'stream_event', event: { type: 'message_start', message: { id: 'msg-1272-route' } } },
            {
              type: 'stream_event',
              event: {
                type: 'content_block_delta',
                index: 0,
                delta: { type: 'input_json_delta', partial_json: 'ignored' },
              },
            },
            {
              type: 'stream_event',
              event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '持久化正文。' } },
            },
            {
              type: 'assistant',
              message: { id: 'msg-1272-route', content: [{ type: 'thinking', thinking: 'private' }] },
            },
            { type: 'assistant', message: { id: 'msg-1272-route', content: [{ type: 'text', text: '持久化正文。' }] } },
            { type: 'stream_event', event: { type: 'message_stop' } },
            {
              type: 'result',
              subtype: 'success',
              usage: { cache_creation: { ephemeral_1h_input_tokens: 70, ephemeral_5m_input_tokens: 0 } },
            },
          ])
            yield { kind: 'record', value };
          yield { kind: 'exit', code: 0 };
        },
      };
    },
  });
  const service = new RegisteredSessionAgentService({
    catId: CAT,
    ref,
    registry,
    metadata: { provider: 'anthropic', model: 'fixture' },
    resolveInstructions: async () => 'fixture instructions',
  });
  t.after(() => service.releaseAll('fixture-close'));
  return {
    invoke(prompt, options) {
      return service.invoke(prompt, {
        ...options,
        hostSessionId: 'fixture-1272-session',
        workingDirectory: projectRoot,
      });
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
        create: () => ({ invocationId: 'inv-1272-claude', callbackToken: 'tok-1272-claude' }),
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

test('#1272: Claude live final text and refreshed persisted message contain one streamed body', async (t) => {
  const { routeSerial } = await import('../../../dist/domains/cats/services/agents/routing/route-serial.js');
  const appendCalls = [];
  const deps = createMockDeps(await createClaudeEventService(t), appendCalls);

  const yielded = [];
  for await (const msg of routeSerial(deps, [CAT], '排查重复回复', 'user-1272', 'thread-1272')) {
    yielded.push(msg);
  }

  assert.equal(appendCalls.length, 1, 'route persists one cat message');
  assert.equal(appendCalls[0].content, '持久化正文。');

  const liveText = yielded
    .filter((msg) => msg.type === 'text' && msg.catId === CAT)
    .map((msg) => msg.content)
    .join('');
  assert.equal(liveText, '持久化正文。', 'live accumulated text contains no final-snapshot replay');

  const refreshed = await deps.messageStore.getById('msg-1');
  assert.equal(refreshed?.content, '持久化正文。', 'F5/read path returns the persisted Worker output');
});
