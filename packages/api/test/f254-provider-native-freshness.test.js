import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CodexAppServerClient } from '../dist/domains/cats/services/agents/providers/CodexAppServerClient.js';
import { ClaudeNativeToolBoundaryClassifier } from '../dist/domains/cats/services/agents/providers/claude-native-tool-boundary.js';
import {
  classifyCodexProtocolItem,
  classifyCodexSafeBoundary,
} from '../dist/domains/cats/services/agents/providers/codex-app-server-boundary.js';
import { FreshnessAttentionEventLog } from '../dist/domains/cats/services/freshness/FreshnessAttentionEventLog.js';
import { kimiNativeMemberPreparation } from '../dist/domains/plugin/declared/agent-adapter-native/agent-adapter-kimi-native-grant.js';
import { buildTmuxAgentCarrierPaneCommand } from '../dist/domains/terminal/tmux-agent-carrier-session.js';
import { buildProviderNativeFreshnessCoverage } from '../dist/infrastructure/harness-eval/freshness/provider-native-freshness-coverage.js';

class AsyncInbox {
  #values = [];
  #waiters = [];
  #closed = false;

  push(value) {
    const waiter = this.#waiters.shift();
    if (waiter) waiter({ value, done: false });
    else this.#values.push(value);
  }

  close() {
    this.#closed = true;
    for (const waiter of this.#waiters.splice(0)) waiter({ value: undefined, done: true });
  }

  [Symbol.asyncIterator]() {
    return {
      next: () => {
        const value = this.#values.shift();
        if (value !== undefined) return Promise.resolve({ value, done: false });
        if (this.#closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => this.#waiters.push(resolve));
      },
    };
  }
}

class FakeAppServerWire {
  constructor() {
    this.inbox = new AsyncInbox();
    this.writes = [];
  }

  read() {
    return this.inbox;
  }

  async write(message) {
    this.writes.push(message);
    if (message.method === 'initialize') {
      this.inbox.push({
        id: message.id,
        result: { userAgent: 'fake', platformFamily: 'unix', platformOs: 'test', codexHome: '/tmp' },
      });
    } else if (message.method === 'config/read') {
      this.inbox.push({ id: message.id, result: { config: { model_provider: 'openai' } } });
    } else if (message.method === 'configRequirements/read') {
      this.inbox.push({ id: message.id, result: { requirements: null } });
    } else if (message.method === 'account/read') {
      this.inbox.push({ id: message.id, result: { account: { type: 'chatgpt' } } });
    } else if (message.method === 'thread/start') {
      this.inbox.push({ id: message.id, result: { thread: { id: 'thread-1', turns: [] } } });
    } else if (message.method === 'thread/turns/list') {
      this.inbox.push({ id: message.id, result: { data: [], nextCursor: null } });
    } else if (message.method === 'turn/start') {
      this.inbox.push({ id: message.id, result: { turn: { id: 'turn-1', status: 'inProgress', items: [] } } });
    } else if (message.method === 'turn/steer') {
      this.inbox.push({ id: message.id, result: { turnId: 'turn-1' } });
    }
  }

  async close() {
    this.inbox.close();
  }
}

class FakeRedis {
  constructor() {
    this.lists = new Map();
    this.sorted = new Map();
  }
  async rpush(key, value) {
    this.lists.set(key, [...(this.lists.get(key) ?? []), value]);
  }
  async expire() {}
  async lrange(key) {
    return [...(this.lists.get(key) ?? [])];
  }
  async zadd(key, score, member) {
    const entries = (this.sorted.get(key) ?? []).filter((entry) => entry.member !== member);
    entries.push({ score: Number(score), member });
    this.sorted.set(key, entries);
  }
  async zremrangebyscore(key, minimum, maximum) {
    const min = minimum === '-inf' ? -Infinity : Number(minimum);
    const max = maximum === '+inf' ? Infinity : Number(maximum);
    this.sorted.set(
      key,
      (this.sorted.get(key) ?? []).filter((entry) => entry.score < min || entry.score > max),
    );
  }
  async zrangebyscore(key, minimum, maximum) {
    const min = Number(String(minimum).replace(/^\(/, ''));
    const maxExclusive = String(maximum).startsWith('(');
    const max = Number(String(maximum).replace(/^\(/, ''));
    return (this.sorted.get(key) ?? [])
      .filter((entry) => entry.score >= min && (maxExclusive ? entry.score < max : entry.score <= max))
      .sort((left, right) => left.score - right.score)
      .map((entry) => entry.member);
  }
  multi() {
    const operations = [];
    const pipeline = {
      rpush: (...args) => {
        operations.push(() => this.rpush(...args));
        return pipeline;
      },
      expire: (...args) => {
        operations.push(() => this.expire(...args));
        return pipeline;
      },
      zadd: (...args) => {
        operations.push(() => this.zadd(...args));
        return pipeline;
      },
      zremrangebyscore: (...args) => {
        operations.push(() => this.zremrangebyscore(...args));
        return pipeline;
      },
      exec: async () => Promise.all(operations.map(async (operation) => [null, await operation()])),
    };
    return pipeline;
  }
}

describe('F254 D2 provider-native freshness truth', () => {
  it('classifies only completed supported tool surfaces as safe boundaries', () => {
    const completed = (type) => ({
      method: 'item/completed',
      params: { threadId: 'thread-1', turnId: 'turn-1', item: { id: 'item-1', type } },
    });

    assert.deepEqual(classifyCodexSafeBoundary(completed('commandExecution')), {
      threadId: 'thread-1',
      turnId: 'turn-1',
      toolSurface: 'command_execution',
    });
    assert.equal(classifyCodexSafeBoundary(completed('fileChange')).toolSurface, 'file_change');
    assert.equal(classifyCodexSafeBoundary(completed('mcpToolCall')).toolSurface, 'mcp_tool_call');
    assert.equal(classifyCodexSafeBoundary(completed('dynamicToolCall')).toolSurface, 'dynamic_tool_call');
    assert.equal(classifyCodexSafeBoundary(completed('collabAgentToolCall')).toolSurface, 'collab_agent_tool_call');
    assert.equal(
      classifyCodexSafeBoundary({
        ...completed('collabAgentToolCall'),
        params: {
          ...completed('collabAgentToolCall').params,
          item: { id: 'collab-failed', type: 'collabAgentToolCall', status: 'failed' },
        },
      }).toolSurface,
      'collab_agent_tool_call',
    );
    assert.equal(
      classifyCodexSafeBoundary({
        ...completed('collabAgentToolCall'),
        params: {
          ...completed('collabAgentToolCall').params,
          item: { id: 'collab-running', type: 'collabAgentToolCall', status: 'inProgress' },
        },
      }),
      null,
    );
    assert.equal(classifyCodexSafeBoundary({ ...completed('commandExecution'), method: 'item/started' }), null);
    assert.equal(classifyCodexSafeBoundary(completed('agentMessage')), null);
    for (const itemType of ['webSearch', 'imageView', 'imageGeneration', 'sleep', 'subAgentActivity']) {
      assert.equal(classifyCodexSafeBoundary(completed(itemType)), null, `${itemType} must not become a safe boundary`);
      assert.notEqual(classifyCodexProtocolItem(completed(itemType)).classification, 'unknown');
    }
  });

  it('classifies a future ThreadItem as bounded unknown data instead of throwing', () => {
    assert.deepEqual(
      classifyCodexProtocolItem({
        method: 'item/completed',
        params: {
          threadId: 'thread-1',
          turnId: 'turn-1',
          item: { id: 'future-1', type: 'futureTool', status: 'completed' },
        },
      }),
      {
        itemType: 'unknown',
        status: 'completed',
        classification: 'unknown',
        toolSurface: 'unknown',
        boundedUnknownSample: 'futureTool',
      },
    );
  });

  it('projects delivered to seen only after exact Queue read, then handled on same-invocation success', async () => {
    const eventLog = new FreshnessAttentionEventLog(new FakeRedis());
    const delivered = {
      kind: 'provider_notice_delivered',
      threadId: 'thread-1',
      catId: 'codex-sol',
      invocationId: 'inv-1',
      timestamp: 100,
      noticeId: 'notice-1',
      frontier: 'message-2',
      provider: 'openai_codex',
      carrier: 'codex_app_server',
      deliverySemantics: 'exact_active_turn',
      toolSurface: 'command_execution',
      expectedTurnId: 'turn-1',
      acceptedTurnId: 'turn-1',
    };
    await eventLog.append(delivered);
    assert.equal(
      await eventLog.markProviderNoticesSeen({
        invocationId: 'inv-1',
        catId: 'codex-sol',
        exactMessageIds: ['message-1'],
        evidenceKind: 'queue_exact_read',
      }),
      0,
    );
    assert.equal(
      await eventLog.markProviderNoticesSeen({
        invocationId: 'inv-1',
        catId: 'codex-sol',
        exactMessageIds: ['message-1', 'message-2'],
        evidenceKind: 'queue_exact_read',
      }),
      1,
    );
    assert.equal(
      await eventLog.markProviderNoticesHandled({
        invocationId: 'inv-1',
        catId: 'codex-sol',
        queueEntryId: 'queue-1',
        messageIds: ['message-2'],
        evidenceRef: { kind: 'invocation_lineage', invocationId: 'inv-1' },
      }),
      1,
    );
    const events = await eventLog.queryByInvocation('inv-1');
    assert.deepEqual(
      events.map((event) => event.kind),
      ['provider_notice_delivered', 'provider_notice_seen', 'provider_notice_handled'],
    );
  });

  it('keeps MCP-only evidence partial in provider by tool-surface eval', () => {
    const base = {
      threadId: 'thread-1',
      catId: 'codex-sol',
      invocationId: 'inv-1',
      timestamp: 100,
      noticeId: 'notice-1',
      frontier: 'message-1',
      provider: 'anthropic',
      carrier: 'mcp_result_piggyback',
      deliverySemantics: 'mcp_result_piggyback',
      toolSurface: 'mcp_tool_call',
      expectedTurnId: 'turn-1',
    };
    const report = buildProviderNativeFreshnessCoverage([
      { ...base, kind: 'provider_notice_opportunity' },
      { ...base, kind: 'provider_notice_delivered', acceptedTurnId: 'turn-1' },
      { ...base, kind: 'provider_notice_seen', seenMessageIds: ['message-1'], evidenceKind: 'queue_exact_read' },
    ]);
    assert.equal(report.verdict, 'partial');
    assert.equal(report.carriers[0].allToolCoverage, false);
    assert.deepEqual(report.carriers[0].missingSurfaces.sort(), [
      'command_execution',
      'dynamic_tool_call',
      'file_change',
    ]);
  });

  it('puts explicit unsupported and unknown completed items in the coverage denominator', () => {
    const capability = {
      threadId: 'thread-1',
      catId: 'kimi',
      invocationId: 'inv-kimi',
      timestamp: 100,
      kind: 'provider_carrier_capability_declared',
      provider: 'kimi',
      carrier: 'kimi_stream_json',
      deliverySemantics: 'unsupported',
    };
    const unknown = {
      threadId: 'thread-1',
      catId: 'codex-sol',
      invocationId: 'inv-codex',
      timestamp: 101,
      kind: 'provider_protocol_item_observed',
      provider: 'openai_codex',
      carrier: 'codex_app_server',
      deliverySemantics: 'exact_active_turn',
      toolSurface: 'unknown',
      itemType: 'unknown',
      boundedUnknownSample: 'futureTool',
      status: 'completed',
      classification: 'unknown',
    };
    const report = buildProviderNativeFreshnessCoverage([capability, unknown]);

    assert.equal(report.verdict, 'partial');
    assert.equal(report.carriers.find((row) => row.provider === 'kimi').dataStatus, 'no_data');
    assert.equal(report.carriers.find((row) => row.provider === 'kimi').allToolCoverage, false);
    assert.equal(report.carriers.find((row) => row.provider === 'openai_codex').unknownItemCount, 1);
    assert.equal(report.cells.find((cell) => cell.toolSurface === 'unknown').observedCount, 1);
  });

  it('ignores retired freshness hooks at native tool completion without steering', async () => {
    const wire = new FakeAppServerWire();
    const calls = [];
    const client = new CodexAppServerClient({
      wire,
      freshnessController: {
        prepare: async () => {
          calls.push('prepare');
          throw new Error('retired');
        },
        markTurnCompleted: async () => calls.push('completed'),
      },
    });
    const run = (async () => {
      const output = [];
      for await (const event of client.run({ prompt: { kind: 'frozen', prompt: 'work' }, thread: { kind: 'start' } }))
        output.push(event);
      return output;
    })();
    while (!wire.writes.some((write) => write.method === 'turn/start'))
      await new Promise((resolve) => setImmediate(resolve));
    wire.inbox.push({
      method: 'item/completed',
      params: {
        threadId: 'thread-1',
        turnId: 'turn-1',
        item: { id: 'cmd-1', type: 'commandExecution', command: 'echo ok', status: 'completed' },
      },
    });
    wire.inbox.push({
      method: 'turn/completed',
      params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed', items: [] } },
    });
    const output = await run;
    assert.deepEqual(calls, []);
    assert.equal(
      wire.writes.some((write) => write.method === 'turn/steer'),
      false,
    );
    assert.equal(output.filter((event) => event.type === 'turn.completed').length, 1);
  });

  it('fails closed on app-server approval requests while preserving the active turn', async () => {
    const wire = new FakeAppServerWire();
    const client = new CodexAppServerClient({ wire });
    const run = (async () => {
      for await (const _event of client.run({
        prompt: { kind: 'frozen', prompt: 'work' },
        thread: { kind: 'start' },
      })) {
        /* drain */
      }
    })();
    while (!wire.writes.some((write) => write.method === 'turn/start'))
      await new Promise((resolve) => setImmediate(resolve));
    wire.inbox.push({ id: 81, method: 'item/commandExecution/requestApproval', params: {} });
    wire.inbox.push({ id: 82, method: 'unknown/request', params: {} });
    wire.inbox.push({
      id: 83,
      method: 'item/tool/requestUserInput',
      params: {
        questions: [
          {
            id: 'mcp_tool_call_approval_exec-1',
            header: 'Approve GitHub write',
            question: 'Allow GitHub create_pull_request?',
            options: [],
          },
        ],
      },
    });
    while (!wire.writes.some((write) => write.id === 83)) await new Promise((resolve) => setImmediate(resolve));
    wire.inbox.push({
      method: 'turn/completed',
      params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } },
    });
    await run;
    assert.deepEqual(wire.writes.find((write) => write.id === 81).result, { decision: 'decline' });
    assert.equal(wire.writes.find((write) => write.id === 82).error.code, -32601);
    assert.deepEqual(wire.writes.find((write) => write.id === 83).result, {
      answers: {
        'mcp_tool_call_approval_exec-1': { answers: ['__codex_mcp_decline__'] },
      },
    });
  });

  it('resumes only the requested Codex thread id', async () => {
    const wire = new FakeAppServerWire();
    const originalWrite = wire.write.bind(wire);
    wire.write = async (message) => {
      if (message.method === 'thread/resume') {
        wire.writes.push(message);
        wire.inbox.push({ id: message.id, result: { thread: { id: message.params.threadId, turns: [] } } });
        return;
      }
      await originalWrite(message);
      if (message.method === 'turn/start') {
        setImmediate(() =>
          wire.inbox.push({
            method: 'turn/completed',
            params: { threadId: 'thread-existing', turn: { id: 'turn-1', status: 'completed' } },
          }),
        );
      }
    };
    const client = new CodexAppServerClient({ wire });
    for await (const _event of client.run({
      prompt: { kind: 'frozen', prompt: 'continue' },
      thread: { kind: 'resume', threadId: 'thread-existing' },
    })) {
      /* drain */
    }
    const resume = wire.writes.find((write) => write.method === 'thread/resume');
    assert.equal(resume.params.threadId, 'thread-existing');
    assert.equal(
      wire.writes.some((write) => write.method === 'thread/start'),
      false,
    );
  });

  it('reports Kimi CLI capability without extrapolating MCP coverage', () => {
    assert.deepEqual(kimiNativeMemberPreparation('kimi').nativePreparation.freshnessCarrierCapability(), {
      provider: 'kimi',
      carrier: 'kimi_stream_json',
      activeInvocationGuidance: 'unsupported',
      deliverySemantics: 'unsupported',
    });
  });

  it('classifies Claude native tool completion without treating replay echo as delivery proof', () => {
    const classifier = new ClaudeNativeToolBoundaryClassifier();
    assert.deepEqual(
      classifier.observe({
        type: 'assistant',
        message: { content: [{ type: 'tool_use', id: 'tool-1', name: 'Bash' }] },
      }),
      [],
    );
    assert.deepEqual(
      classifier.observe({
        type: 'user',
        message: { content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'ok' }] },
      }),
      ['command_execution'],
    );
    assert.deepEqual(
      classifier.observe({
        type: 'user',
        message: { content: [{ type: 'tool_result', tool_use_id: 'unknown', content: 'echo only' }] },
      }),
      [],
    );
  });

  it(
    'keeps tmux protocol input on a FIFO and never embeds JSON payloads in the pane command',
    { skip: process.platform === 'win32' },
    () => {
      const command = buildTmuxAgentCarrierPaneCommand(
        { command: 'codex', args: ['app-server', '--stdio'], invocationId: 'inv-1' },
        '/tmp/in.fifo',
        '/tmp/out.fifo',
        '/tmp/stderr.log',
        '/tmp/exit-code',
      );
      assert.match(command, /< '\/tmp\/in\.fifo'/);
      assert.match(command, /\/tee' '\/tmp\/out\.fifo'/);
      assert.doesNotMatch(command, /turn\/steer|expectedTurnId|freshness notice/);
    },
  );

  it('records both directions at the App Server envelope boundary', async () => {
    const wire = new FakeAppServerWire();
    const envelopes = [];
    const { promise: accepted, resolve: onTurnAccepted } = Promise.withResolvers();
    const client = new CodexAppServerClient({
      wire,
      onEnvelope: (direction, envelope) => envelopes.push({ direction, envelope }),
      onTurnAccepted,
    });
    const run = Array.fromAsync(client.run({ prompt: { kind: 'frozen', prompt: 'work' }, thread: { kind: 'start' } }));
    await accepted;
    wire.inbox.push({
      method: 'turn/completed',
      params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } },
    });
    await run;
    assert.ok(
      envelopes.some(({ direction, envelope }) => direction === 'outbound' && envelope.method === 'turn/start'),
    );
    assert.ok(
      envelopes.some(({ direction, envelope }) => direction === 'inbound' && envelope.method === 'turn/completed'),
    );
  });
});
