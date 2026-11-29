/**
 * F200 HW-4 根因① — route-parallel per-cat pending FIFO for result-merge.
 *
 * SYNTHETIC: these scenarios hand the route a tool_result with no result-side
 * toolName / toolUseId / mcp label and check the per-cat FIFO fallback that
 * pairs it with its tool_use (route-serial has the same fallback).
 *
 * They do NOT describe the Claude channel. The original audit assumed Claude
 * results arrive nameless; in fact the Claude parser dropped every result
 * (no `user` branch), so the ledger saw none, and these hand-made nameless
 * results stayed green while all real Claude searches were `result_unmerged`.
 * Claude is now covered by the real raw stream in
 * claude-recall-real-stream.test.js / f318-claude-sdk-recall-tool-result.test.ts.
 *
 * Scenario A (AC-HW4-5): a nameless tool_result still merges via per-cat FIFO.
 * Scenario B (queue drift, 砚砚 review): an exact-match (toolName-bearing)
 *   result must SPLICE its name out of the FIFO, not just shift the head,
 *   else a later nameless result mis-pairs.
 * Scenario C: same-name repeat splices by toolUseId, not first same-name.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { formatRecallMeta } from '@cat-cafe/shared';
import Database from 'better-sqlite3';
import { FakeRedis } from './helpers/fake-redis.js';

function createMockService(catId, messages) {
  return {
    async *invoke() {
      for (const m of messages) {
        yield { ...m, catId, timestamp: Date.now() };
      }
      yield { type: 'done', catId, timestamp: Date.now() };
    },
  };
}

function createMockDeps(services, toolEventLog) {
  let invocationSeq = 0;
  let messageSeq = 0;
  const storedById = new Map();
  return {
    services,
    toolEventLog,
    invocationDeps: {
      registry: {
        create: () => ({ invocationId: `inner-inv-${++invocationSeq}`, callbackToken: `tok-${invocationSeq}` }),
        verify: () => ({ ok: false, reason: 'unknown_invocation' }),
      },
      sessionManager: {
        get: async () => null,
        getOrCreate: async () => ({}),
        resolveWorkingDirectory: () => '/tmp/test',
      },
      threadStore: {
        get: async () => null,
        getParticipantsWithActivity: async () => [],
        updateParticipantActivity: async () => {},
        consumeMentionRoutingFeedback: async () => undefined,
      },
      apiUrl: 'http://127.0.0.1:3004',
    },
    messageStore: {
      append: async (msg) => {
        const stored = { id: `msg-${++messageSeq}`, ...msg, threadId: msg.threadId ?? 'default' };
        storedById.set(stored.id, stored);
        return stored;
      },
      getById: async (id) => storedById.get(id) ?? null,
      getRecent: () => [],
      getMentionsFor: () => [],
      getRecentMentionsFor: () => [],
      getBefore: () => [],
      getByThread: () => [],
      getByThreadAfter: () => [],
      getByThreadBefore: () => [],
    },
    draftStore: { delete: () => Promise.resolve(), touch: () => Promise.resolve(), upsert: () => Promise.resolve() },
    socketManager: { broadcastToRoom: () => {} },
  };
}

const SEARCH_RESULT_TEXT = [
  'Found 5 result(s) for "harness eval":',
  '',
  '[high] F200 memory recall eval',
  '  anchor: F200',
  '  type: feature',
  '',
  '[mid] socio-technical harness',
  '  anchor: F192',
  '  type: feature',
].join('\n');

describe('F200 HW-4 根因①: route-parallel per-cat pending FIFO (synthetic nameless results)', () => {
  it('Scenario A: nameless tool_result still merges _f200Candidates via per-cat FIFO', async () => {
    const { routeParallel } = await import('../dist/domains/cats/services/agents/routing/route-parallel.js');
    const updateSummaryCalls = [];
    const toolEventLog = {
      append: async () => {},
      updateSummary: async (threadId, matcher, summary) => {
        updateSummaryCalls.push({ threadId, matcher, summary });
      },
    };
    const services = {
      opus: createMockService('opus', [
        { type: 'tool_use', toolName: 'search_evidence', toolInput: { query: 'harness eval' }, toolUseId: 'tu-A1' },
        // result-side carries NO toolName / toolUseId / mcp label (synthetic; no real channel sends this)
        { type: 'tool_result', content: SEARCH_RESULT_TEXT },
      ]),
    };
    const deps = createMockDeps(services, toolEventLog);

    for await (const _m of routeParallel(deps, ['opus'], 'hello', 'user1', 'thread1', {})) {
      // drain
    }

    assert.equal(
      updateSummaryCalls.length,
      1,
      'updateSummary must be called once for the nameless search_evidence result (FIFO-resolved)',
    );
    const { summary } = updateSummaryCalls[0];
    assert.equal(summary.resultCount, 5, 'resultCount parsed from result text');
    assert.ok(
      Array.isArray(summary._f200Candidates) && summary._f200Candidates.length >= 1,
      '_f200Candidates extracted',
    );
    assert.equal(summary._f200Candidates[0].anchor, 'F200', 'first candidate anchor = F200');
  });

  it('Scenario B: exact-match result splices its name out of FIFO, nameless follower pairs the right tool', async () => {
    const { routeParallel } = await import('../dist/domains/cats/services/agents/routing/route-parallel.js');
    const updateSummaryCalls = [];
    const toolEventLog = {
      append: async () => {},
      updateSummary: async (threadId, matcher, summary) => {
        updateSummaryCalls.push({ threadId, matcher, summary });
      },
    };
    const GRAPH_RESULT_TEXT = 'Graph for "F167": 3 nodes, 2 edges (depth=1)\nF167 -[related_to]-> F200';
    const services = {
      opus: createMockService('opus', [
        { type: 'tool_use', toolName: 'search_evidence', toolInput: { query: 'q1' }, toolUseId: 'tu-B1' },
        { type: 'tool_use', toolName: 'graph_resolve', toolInput: { query: 'F167' }, toolUseId: 'tu-B2' },
        // exact-match result FIRST (carries toolName) — must remove graph_resolve from FIFO
        { type: 'tool_result', toolName: 'graph_resolve', content: GRAPH_RESULT_TEXT },
        // nameless result SECOND — must pair to the remaining FIFO entry (search_evidence), NOT graph_resolve
        { type: 'tool_result', content: SEARCH_RESULT_TEXT },
      ]),
    };
    const deps = createMockDeps(services, toolEventLog);

    for await (const _m of routeParallel(deps, ['opus'], 'hello', 'user1', 'thread1', {})) {
      // drain
    }

    assert.equal(updateSummaryCalls.length, 2, 'both results merge (graph_resolve exact + search_evidence FIFO)');
    const searchCall = updateSummaryCalls.find(
      (c) => c.summary._f200Candidates?.[0]?.anchor === 'F200' && c.summary.resultCount === 5,
    );
    assert.ok(
      searchCall,
      'the nameless result must be paired to search_evidence (resultCount=5 / anchor F200), not mis-attributed to graph_resolve',
    );
  });

  it('Scenario C: same-name repeat — exact result splices by toolUseId, not first same-name (砚砚 R1-2)', async () => {
    const { routeParallel } = await import('../dist/domains/cats/services/agents/routing/route-parallel.js');
    const updateSummaryCalls = [];
    const toolEventLog = {
      append: async () => {},
      updateSummary: async (threadId, matcher, summary) => {
        updateSummaryCalls.push({ threadId, matcher, summary });
      },
    };
    const SEARCH2 = ['Found 9 result(s) for "q3":', '', '[high] X feature', '  anchor: F9', '  type: feature'].join(
      '\n',
    );
    const services = {
      opus: createMockService('opus', [
        { type: 'tool_use', toolName: 'search_evidence', toolInput: { query: 'q1' }, toolUseId: 'tu-C1' },
        { type: 'tool_use', toolName: 'graph_resolve', toolInput: { query: 'F1' }, toolUseId: 'tu-C2' },
        { type: 'tool_use', toolName: 'search_evidence', toolInput: { query: 'q3' }, toolUseId: 'tu-C3' },
        // exact result for the THIRD tool_use (tu-C3) returns FIRST — must splice
        // the tu-C3 entry, NOT the first same-name (tu-C1).
        { type: 'tool_result', toolName: 'search_evidence', toolUseId: 'tu-C3', content: SEARCH_RESULT_TEXT },
        // nameless result — FIFO must give it tu-C1 search (resultCount 9),
        // not mis-pair to graph_resolve (tu-C2) which yields no summary.
        { type: 'tool_result', content: SEARCH2 },
      ]),
    };
    const deps = createMockDeps(services, toolEventLog);
    for await (const _m of routeParallel(deps, ['opus'], 'hi', 'user1', 'thread1', {})) {
      // drain
    }

    assert.equal(
      updateSummaryCalls.length,
      2,
      'both results merge (exact tu-C3 + nameless FIFO→tu-C1 search); bug splices tu-C1 then nameless mis-pairs to graph (no summary)',
    );
    const nameless = updateSummaryCalls.find((c) => c.summary.resultCount === 9);
    assert.ok(
      nameless,
      'nameless result must pair to search_evidence (resultCount=9), not graph_resolve (which would yield no summary)',
    );
  });
});

for (const [name, moduleName, exportName] of [
  ['serial', 'route-serial', 'routeSerial'],
  ['parallel', 'route-parallel', 'routeParallel'],
]) {
  it(`${name} records finalized recall input and explicit failure on the original call`, async () => {
    const { [exportName]: route } = await import(`../dist/domains/cats/services/agents/routing/${moduleName}.js`);
    const { createAcpSessionState, transformAcpEvent } = await import(
      '../dist/domains/cats/services/agents/providers/acp/acp-event-transformer.js'
    );
    const state = createAcpSessionState();
    const messages = [
      { sessionUpdate: 'tool_call', toolCallId: 'call-1', title: 'cat_cafe_search_evidence', status: 'pending' },
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call-1',
        status: 'in_progress',
        rawInput: { query: 'late query', privateFixture: 'do not copy' },
      },
      { sessionUpdate: 'tool_call_update', toolCallId: 'call-1', status: 'failed' },
    ].flatMap((update) => transformAcpEvent({ sessionId: 'test', update }, 'opus', {}, state) ?? []);
    const appends = [];
    const merges = [];
    const deps = createMockDeps(
      { opus: createMockService('opus', messages) },
      {
        append: async (event) => appends.push(event),
        updateRecallInput: async () => true,
        updateSummary: async (_threadId, matcher, summary) => merges.push({ matcher, summary }),
      },
    );

    for await (const _ of route(deps, ['opus'], 'hello', 'user1', 'thread1', {})) {
      // Drain the actual route.
    }

    assert.equal(appends.length, 1);
    assert.equal(appends[0].summary._toolUseId, 'call-1');
    assert.equal(merges.length, 1);
    assert.equal(merges[0].matcher.toolUseId, 'call-1');
    assert.equal(merges[0].summary.query, 'late query');
    assert.equal(merges[0].summary.resultStatus, 'error');
    assert.equal(merges[0].summary.resultCount, null);
    assert.equal(Object.hasOwn(merges[0].summary, 'privateFixture'), false);
  });
}

class RecallTestRedis extends FakeRedis {
  async expire() {}

  async zrange(key, start, _stop, withScores) {
    const rows = (this.sortedSets.get(key) ?? []).slice(start);
    return withScores === 'WITHSCORES'
      ? rows.flatMap(({ member, score }) => [member, String(score)])
      : rows.map(({ member }) => member);
  }
}

for (const [name, moduleName, exportName, bridged] of [
  ['serial', 'route-serial', 'routeSerial', false],
  ['parallel', 'route-parallel', 'routeParallel', false],
  ['serial registered ACP', 'route-serial', 'routeSerial', true],
  ['parallel registered ACP', 'route-parallel', 'routeParallel', true],
]) {
  for (const terminal of ['result_unmerged', 'cancelled', 'timeout']) {
    it(`${name} persists late ACP input independently of the result (${terminal})`, async () => {
      const { [exportName]: route } = await import(`../dist/domains/cats/services/agents/routing/${moduleName}.js`);
      const { createAcpSessionState, transformAcpEvent } = await import(
        '../dist/domains/cats/services/agents/providers/acp/acp-event-transformer.js'
      );
      const { ToolEventLog } = await import('../dist/domains/cats/services/tool-usage/ToolEventLog.js');
      const { SCHEMA_V1, applyMigrations } = await import('../dist/domains/memory/schema.js');
      const { triggerRecallCorrelation } = await import('../dist/domains/memory/recall-correlation-hook.js');
      const state = createAcpSessionState();
      const observations = [
        { sessionUpdate: 'tool_call', toolCallId: 'call-1', title: 'cat_cafe_search_evidence', status: 'pending' },
        {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call-1',
          status: 'in_progress',
          rawInput: { query: 'known late query', mode: 'lexical', privateFixture: 'do not copy' },
        },
        { sessionUpdate: 'tool_call_update', toolCallId: 'call-1', status: 'in_progress' },
      ];
      const controller = new AbortController();
      const services = {
        opus: {
          async *invoke() {
            for (const update of observations) {
              const output = transformAcpEvent({ sessionId: 'test', update }, 'opus', {}, state);
              if (output) yield* Array.isArray(output) ? output : [output];
            }
            if (terminal === 'cancelled') {
              await new Promise(setImmediate);
              controller.abort('user_cancel');
            }
            if (terminal === 'timeout') {
              // Verify the input survives even if the terminal result itself supplies no input.
              yield {
                type: 'tool_result',
                catId: 'opus',
                toolUseId: 'call-1',
                toolName: 'search_evidence',
                toolResultStatus: 'error',
                content: formatRecallMeta({ resultStatus: 'timeout', resultCount: null }),
                timestamp: Date.now(),
              };
            }
            yield { type: 'done', catId: 'opus', timestamp: Date.now() };
          },
        },
      };
      const log = new ToolEventLog(new RecallTestRedis());
      const unrelated = ['earlier-invocation', 'inner-inv-1'].map((invocationId, index) => ({
        invocationId,
        sessionId: invocationId,
        threadId: 'thread1',
        catId: index === 0 ? 'opus' : 'codex',
        toolName: 'search_evidence',
        timestamp: index + 1,
        turnIndex: 0,
        status: 'success',
        summary: { _toolUseId: 'call-1', query: 'other call' },
      }));
      for (const event of unrelated) await log.append(event);
      if (bridged) {
        const { AcpSessionProvider } = await import(
          '../dist/domains/cats/services/agents/session-contract/acp-session-provider.js'
        );
        const { AgentSessionBridgeService } = await import(
          '../dist/domains/cats/services/agents/session-contract/AgentSessionBridgeService.js'
        );
        services.opus = new AgentSessionBridgeService({
          catId: 'opus',
          provider: new AcpSessionProvider({ catId: 'opus', service: services.opus }),
          resolveHostSession: () => ({ sessionId: 'test-session' }),
          passHostOptions: true,
        });
      }
      const deps = createMockDeps(services, log);
      const forwarded = [];
      for await (const message of route(deps, ['opus'], 'hello', 'user1', 'thread1', {
        signalForCat: () => controller.signal,
      }))
        forwarded.push(message);

      const events = await log.readRecentByThread('thread1', 10);
      assert.equal(events.length, unrelated.length + 1);
      assert.deepEqual(events.slice(0, unrelated.length), unrelated);
      const own = events.at(-1);
      assert.equal(own.summary.query, 'known late query');
      assert.equal(own.summary.mode, 'lexical');
      assert.equal(own.summary.privateFixture, undefined);
      assert.equal(own.summary._resultMerged, terminal === 'result_unmerged' ? undefined : true);
      assert.equal(forwarded.filter((message) => message.type === 'tool_use').length, 1);
      assert.equal(
        forwarded.some((message) => message.type === 'recall_input_update'),
        false,
      );

      const db = new Database(':memory:');
      try {
        db.exec(SCHEMA_V1);
        db.prepare('INSERT INTO schema_version (version, applied_at) VALUES (1, ?)').run(new Date().toISOString());
        applyMigrations(db);
        await triggerRecallCorrelation(db, events, 'inner-inv-1', 'opus');
        assert.deepEqual(db.prepare('SELECT query, result_status, result_count FROM recall_events').all(), [
          { query: 'known late query', result_status: terminal, result_count: null },
        ]);
      } finally {
        db.close();
      }
    });
  }
}
