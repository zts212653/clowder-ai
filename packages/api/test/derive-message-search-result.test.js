/**
 * `search_evidence` with resultUnit=message returns bare JSON on purpose (the MCP
 * contract keeps it parseable, so no `<recall-meta>` can be appended). The ledger
 * therefore read it as "no recall-meta" and stored `parser_miss` for every
 * Codex / AGY message search (40-54% / 14-25% of their searches).
 *
 * The result summary has to understand this JSON itself, as it really arrives:
 * the Codex transformer prefixes the body with `mcp:server/tool (completed)`.
 * And it has to offer targets a later read can consume. A bare "counted, no
 * targets" turns each search into one nobody could ever have read, and a target
 * coarser than the hit (the whole thread) credits reads that never touched it.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

const { deriveToolEventResultSummary } = await import(
  '../dist/domains/cats/services/tool-usage/derive-result-summary.js'
);
const { RecallEventCorrelator } = await import('../dist/domains/memory/RecallEventCorrelator.js');
const { transformCodexEvent } = await import('../dist/domains/cats/services/agents/providers/codex-event-transform.js');
const { recallEventsFor } = await import('./helpers/recall-ledger-harness.js');
const { mapCodexAppServerNotification } = await import(
  '../dist/domains/cats/services/agents/providers/CodexAppServerEventMapper.js'
);

function hit(threadId, messageId) {
  return {
    readRef: { kind: 'message', threadId, messageId, expectedRevision: `rev-${messageId}` },
    threadId,
    messageId,
    threadTitle: `title of ${threadId}`,
    speaker: 'user',
    timestamp: 1,
    timelineOrderAt: 1,
    snippet: { text: 'piano lessons on Sunday', start: 0, end: 5, source: 'body' },
    highlights: [{ start: 0, end: 5 }],
    match: 'hybrid',
    contentRevision: `rev-${messageId}`,
    publiclyQuotable: true,
  };
}

function body(results, meta = {}) {
  return {
    searchId: 'search-ref',
    query: 'piano',
    results,
    meta: {
      scope: 'global',
      sort: 'relevance',
      requestedMode: 'hybrid',
      effectiveMode: 'hybrid',
      degraded: false,
      partial: true,
      hasMore: false,
      candidateLimit: 2000,
      semanticCandidatesLimited: false,
      sourceCoverage: 'unknown',
      freshness: 'unknown',
      response: { budgetChars: 24000, serializedChars: 0, truncated: false, continuation: 'unavailable' },
      ...meta,
    },
  };
}

const SEARCH_INPUT = { query: 'piano', resultUnit: 'message' };

/** Raw text, as AGY hands it over. */
const deriveRaw = (value) =>
  deriveToolEventResultSummary('search_evidence', {
    content: typeof value === 'string' ? value : JSON.stringify(value),
    toolInput: SEARCH_INPUT,
    toolResultStatus: 'ok',
  });

/** The real Codex path: app-server notification → mapper → transformer, which adds the transport label. */
function codexResult(text, status = 'completed') {
  const mapped = mapCodexAppServerNotification({
    method: 'item/completed',
    params: {
      threadId: 'native-thread',
      item: {
        type: 'mcpToolCall',
        id: 'call-1',
        server: 'cat-cafe-memory',
        tool: 'cat_cafe_search_evidence',
        status,
        arguments: SEARCH_INPUT,
        result: { content: [{ type: 'text', text }] },
      },
    },
  });
  const message = transformCodexEvent(mapped, 'codex');
  assert.equal(message.type, 'tool_result');
  assert.match(message.content, /^mcp:cat-cafe-memory\/cat_cafe_search_evidence \(/, 'the transport label is real');
  return message;
}

const deriveViaCodex = (value) => {
  const message = codexResult(typeof value === 'string' ? value : JSON.stringify(value));
  return deriveToolEventResultSummary('search_evidence', { ...message, toolInput: SEARCH_INPUT });
};

describe('message search JSON in the recall ledger', () => {
  it('reads a real Codex result: label stripped, hits counted, targets per message with their original rank', () => {
    const summary = deriveViaCodex(body([hit('A', 'a1'), hit('A', 'a2'), hit('A', 'a3'), hit('B', 'b1')]));

    assert.equal(summary.resultStatus, 'counted');
    assert.equal(summary.resultCount, 4);
    assert.deepEqual(
      summary._f200Candidates.map(({ anchor, rank, threadId, messageId }) => ({ anchor, rank, threadId, messageId })),
      [
        { anchor: 'message:A:a1', rank: 0, threadId: 'A', messageId: 'a1' },
        { anchor: 'message:A:a2', rank: 1, threadId: 'A', messageId: 'a2' },
        { anchor: 'message:A:a3', rank: 2, threadId: 'A', messageId: 'a3' },
        { anchor: 'message:B:b1', rank: 3, threadId: 'B', messageId: 'b1' },
      ],
    );
  });

  it('a real Codex zero-hit message search is no_results', () => {
    const summary = deriveViaCodex(body([]));
    assert.equal(summary.resultStatus, 'no_results');
    assert.equal(summary.resultCount, 0);
    assert.equal(summary._f200Candidates, undefined);
  });

  it('a failed real Codex call keeps its explicit error, even with JSON-looking text', () => {
    const message = codexResult(JSON.stringify(body([hit('A', 'a1')])), 'failed');
    const summary = deriveToolEventResultSummary('search_evidence', {
      ...message,
      toolInput: SEARCH_INPUT,
      toolResultStatus: 'error',
    });
    assert.equal(summary.resultStatus, 'error');
    assert.equal(summary.resultCount, null);
  });

  it('reads the unwrapped JSON a channel without the Codex label hands over', () => {
    const summary = deriveRaw(body([hit('A', 'a1')]));
    assert.equal(summary.resultStatus, 'counted');
    assert.equal(summary._f200Candidates[0].anchor, 'message:A:a1');
  });

  it('keeps the degraded flag the API reported', () => {
    const summary = deriveRaw(body([hit('A', 'a1')], { degraded: true, degradeReason: 'message_search_timeout' }));
    assert.equal(summary.resultStatus, 'counted');
    assert.equal(summary.degraded, true);
    assert.equal(summary.degradeReason, 'message_search_timeout');
  });

  it('the older anchored callback shape is counted and offers its anchors by original rank', () => {
    const summary = deriveRaw({
      results: [
        { title: 'F200', anchor: 'F200', rank: 1 },
        { title: 'F192', anchor: 'F192', rank: 2 },
      ],
      degraded: false,
    });
    assert.equal(summary.resultStatus, 'counted');
    assert.deepEqual(
      summary._f200Candidates.map(({ anchor, rank }) => ({ anchor, rank })),
      [
        { anchor: 'F200', rank: 0 },
        { anchor: 'F192', rank: 1 },
      ],
    );
  });

  it('a minimal empty list without searchId stays a zero-hit search', () => {
    assert.equal(deriveRaw({ results: [] }).resultStatus, 'no_results');
  });

  it('a non-empty list is only counted when every result names a message or an anchor', () => {
    for (const results of [[[]], [{}], [1, 2], [{ title: 'no identity' }], [{ threadId: 'A' }]]) {
      assert.equal(deriveRaw({ results }).resultStatus, 'parser_miss', JSON.stringify(results));
    }
    // One good hit does not vouch for an unreadable neighbour.
    assert.equal(deriveRaw({ results: [hit('A', 'a1'), {}] }).resultStatus, 'parser_miss');
    assert.equal(deriveRaw({ results: [] }).resultStatus, 'no_results');
  });

  it('JSON without a result list, or broken JSON, is still reported unreadable', () => {
    assert.equal(deriveRaw('{"searchId":"x","results":"not-a-list"}').resultStatus, 'parser_miss');
    assert.equal(deriveRaw({ items: [] }).resultStatus, 'parser_miss');
    assert.equal(deriveRaw('{ truncated json').resultStatus, 'parser_miss');
  });
});

describe('reading a message-search hit is consumption of that hit only', () => {
  const search = {
    invocationId: 'inv',
    sessionId: 'sess',
    threadId: 'here',
    catId: 'codex',
    toolName: 'search_evidence',
    timestamp: 1000,
    turnIndex: 0,
    status: 'success',
    summary: {
      query: 'piano',
      _resultMerged: true,
      ...deriveViaCodex(body([hit('A', 'a1'), hit('A', 'a2'), hit('A', 'a3'), hit('B', 'b1')])),
    },
  };
  const later = (toolName, summary) => ({ ...search, toolName, timestamp: 2000, turnIndex: 1, summary });
  const correlate = (read) => {
    const correlator = new RecallEventCorrelator({ prepare: () => ({}) });
    return correlator.correlateWindow(read ? [search, read] : [search])[0];
  };

  it('opening the hit by its own readRef with read_memory is a read, at the hit’s original rank', () => {
    const event = correlate(
      later('read_memory', { ref: { kind: 'message', threadId: 'B', messageId: 'b1', expectedRevision: 'rev-b1' } }),
    );
    assert.equal(event.abandoned, false);
    assert.deepEqual(
      event.consumed.map(({ anchor, rank, method }) => ({ anchor, rank, method })),
      [{ anchor: 'message:B:b1', rank: 3, method: 'read_memory' }],
    );
  });

  it('get_thread_context around the very same message is a read', () => {
    const event = correlate(later('get_thread_context', { threadId: 'B', messageId: 'b1', before: 0, after: 0 }));
    assert.deepEqual(
      event.consumed.map((entry) => entry.anchor),
      ['message:B:b1'],
    );
  });

  it('a pinpoint read of another message of the same thread is not a read of the hit', () => {
    const event = correlate(
      later('get_thread_context', {
        threadId: 'B',
        messageId: 'b-other',
        before: 0,
        after: 0,
        responseMode: 'full',
      }),
    );
    assert.deepEqual(event.consumed, []);
    assert.equal(event.abandoned, true);
  });

  it('reading some other thread, or a thread without naming a message, does not credit any hit', () => {
    assert.equal(correlate(later('get_thread_context', { threadId: 'B' })).consumed.length, 0);
    assert.equal(correlate(later('get_thread_context', { threadId: 'Z', messageId: 'b1' })).consumed.length, 0);
  });

  it('read_memory of something that is not a message hit credits nothing', () => {
    assert.equal(correlate(later('read_memory', { ref: { kind: 'file', path: '/docs/F1.md' } })).consumed.length, 0);
    assert.equal(
      correlate(later('read_memory', { ref: { kind: 'message', threadId: 'B', messageId: 'b9' } })).consumed.length,
      0,
    );
  });

  it('get_thread_context without a threadId reads the CURRENT thread, so it cannot open a hit of another thread', () => {
    // The search ran in thread 'here'; the hit lives in B. The API would look for m in 'here' and 404.
    const event = correlate(
      later('get_thread_context', { messageId: 'b1', before: 0, after: 0, responseMode: 'full' }),
    );
    assert.deepEqual(event.consumed, []);
    assert.equal(event.abandoned, true);
  });

  it('get_thread_context without a threadId does open a hit that lives in the current thread', () => {
    const inCurrent = {
      ...search,
      threadId: 'B',
      summary: { query: 'piano', _resultMerged: true, ...deriveViaCodex(body([hit('B', 'b1'), hit('B', 'b2')])) },
    };
    const read = {
      ...inCurrent,
      toolName: 'get_thread_context',
      timestamp: 2000,
      turnIndex: 1,
      summary: { messageId: 'b2' },
    };
    const [event] = new RecallEventCorrelator({ prepare: () => ({}) }).correlateWindow([inCurrent, read]);
    assert.deepEqual(
      event.consumed.map(({ anchor, rank }) => ({ anchor, rank })),
      [{ anchor: 'message:B:b2', rank: 1 }],
    );
  });

  it('an unknown current thread is not guessed', () => {
    const read = { ...later('get_thread_context', { messageId: 'b1' }), threadId: undefined };
    const [event] = new RecallEventCorrelator({ prepare: () => ({}) }).correlateWindow([search, read]);
    assert.deepEqual(event.consumed, []);
  });

  it('read_memory addresses a message by its id alone, so omitting ref.threadId still opens the hit', () => {
    const event = correlate(later('read_memory', { ref: { kind: 'message', messageId: 'b1' } }));
    assert.deepEqual(
      event.consumed.map((entry) => entry.anchor),
      ['message:B:b1'],
    );
  });

  it('with no read at all the search is genuinely abandoned', () => {
    const event = correlate();
    assert.equal(event.resultStatus, 'counted');
    assert.equal(event.abandoned, true);
  });
});

describe('a real Codex message search, through the real route into recall_events', () => {
  const toolUse = (id, tool, args) =>
    transformCodexEvent(
      { type: 'item.started', item: { type: 'mcp_tool_call', id, server: 'cat-cafe-memory', tool, arguments: args } },
      'codex',
    );
  const searchResult = () => {
    const message = codexResult(JSON.stringify(body([hit('A', 'a1'), hit('A', 'a2'), hit('A', 'a3'), hit('B', 'b1')])));
    return { ...message, toolUseId: 'call-search' };
  };
  const search = () => toolUse('call-search', 'cat_cafe_search_evidence', SEARCH_INPUT);

  for (const [name, routeModule, routeExport] of [
    ['serial', 'route-serial', 'routeSerial'],
    ['parallel', 'route-parallel', 'routeParallel'],
  ]) {
    it(`${name}: counted with its hit count, and read through the hit's own readRef`, async () => {
      const read = toolUse('call-read', 'cat_cafe_read_memory', {
        ref: { kind: 'message', threadId: 'B', messageId: 'b1', expectedRevision: 'rev-b1' },
      });
      const [row] = await recallEventsFor(routeModule, routeExport, [search(), searchResult(), read]);

      assert.equal(row.result_status, 'counted');
      assert.equal(row.result_count, 4);
      assert.equal(row.abandoned, 0);
      assert.deepEqual(
        JSON.parse(row.consumed_json).map(({ anchor, rank }) => ({ anchor, rank })),
        [{ anchor: 'message:B:b1', rank: 3 }],
      );
    });

    it(`${name}: a threadId-less get_thread_context reads the route's own thread, not the hit's`, async () => {
      const otherThreadHit = toolUse('call-ctx', 'cat_cafe_get_thread_context', {
        messageId: 'b1',
        before: 0,
        after: 0,
      });
      const [row] = await recallEventsFor(routeModule, routeExport, [search(), searchResult(), otherThreadHit]);
      assert.equal(row.result_status, 'counted');
      assert.equal(row.abandoned, 1);
      assert.deepEqual(JSON.parse(row.consumed_json), []);
    });

    it(`${name}: ...but it does open a hit that lives in the route's own thread`, async () => {
      const own = codexResult(JSON.stringify(body([hit('thread1', 'c1'), hit('thread1', 'c2')])));
      const ownResult = { ...own, toolUseId: 'call-search' };
      const read = toolUse('call-ctx', 'cat_cafe_get_thread_context', { messageId: 'c2', before: 0, after: 0 });
      const [row] = await recallEventsFor(routeModule, routeExport, [search(), ownResult, read]);
      assert.equal(row.abandoned, 0);
      assert.deepEqual(
        JSON.parse(row.consumed_json).map(({ anchor, rank }) => ({ anchor, rank })),
        [{ anchor: 'message:thread1:c2', rank: 1 }],
      );
    });

    it(`${name}: counted and abandoned when nothing opened any hit`, async () => {
      const otherRead = toolUse('call-ctx', 'cat_cafe_get_thread_context', {
        threadId: 'B',
        messageId: 'b-other',
        before: 0,
        after: 0,
      });
      const [row] = await recallEventsFor(routeModule, routeExport, [search(), searchResult(), otherRead]);

      assert.equal(row.result_status, 'counted');
      assert.equal(row.abandoned, 1);
      assert.deepEqual(JSON.parse(row.consumed_json), []);
    });
  }
});
