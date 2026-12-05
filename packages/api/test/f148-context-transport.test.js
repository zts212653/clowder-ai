// @ts-check

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { coCreatorDisplay } from '@cat-cafe/shared';
import { getCoCreatorConfig } from '../dist/config/cat-config-loader.js';
import { DEFAULT_HIERARCHICAL_CONTEXT } from '../dist/config/hierarchical-context-config.js';
import {
  buildCoverageMap,
  buildTombstone,
  detectRecentBurst,
  formatAnchors,
  formatTombstone,
  recallEvidenceWithProvenance,
  scoreImportance,
  scrubToolPayloads,
  selectAnchors,
  stripStructuralEnvelope,
} from '../dist/domains/cats/services/agents/routing/context-transport.js';

// --- Test Helpers ---

let _msgSeq = 0;
/** Create a minimal StoredMessage for testing */
function makeMsg(overrides = {}) {
  const seq = _msgSeq++;
  return {
    id: `msg-${seq}`,
    threadId: 'thread-1',
    userId: 'user-1',
    catId: null,
    content: `Message ${seq}`,
    mentions: [],
    timestamp: Date.now() - (100 - seq) * 60_000, // each msg 1 minute apart
    ...overrides,
  };
}

function resetSeq() {
  _msgSeq = 0;
}

/** Create N messages spaced 1 minute apart from a base timestamp */
function makeMsgSequence(n, baseTimestamp = Date.now() - n * 60_000) {
  resetSeq();
  return Array.from({ length: n }, (_, i) => makeMsg({ timestamp: baseTimestamp + i * 60_000 }));
}

// --- detectRecentBurst Tests ---

describe('F148: detectRecentBurst', () => {
  const config = { ...DEFAULT_HIERARCHICAL_CONTEXT };

  it('all messages within 1 minute → all in burst (up to maxBurst)', () => {
    resetSeq();
    const base = Date.now();
    const msgs = Array.from(
      { length: 8 },
      (_, i) => makeMsg({ timestamp: base + i * 1000 }), // 1 second apart
    );

    const { burst, omitted } = detectRecentBurst(msgs, config);
    assert.equal(burst.length, 8);
    assert.equal(omitted.length, 0);
  });

  it('detects silence gap and splits burst', () => {
    resetSeq();
    const base = Date.now();
    // 15 msgs, 1 minute apart, then 20-minute gap, then 5 msgs
    const earlyMsgs = Array.from({ length: 15 }, (_, i) => makeMsg({ timestamp: base + i * 60_000 }));
    const lateMsgs = Array.from({ length: 5 }, (_, i) =>
      makeMsg({ timestamp: base + 15 * 60_000 + 20 * 60_000 + i * 60_000 }),
    );
    const all = [...earlyMsgs, ...lateMsgs];

    const { burst, omitted } = detectRecentBurst(all, config);
    assert.equal(burst.length, 5, 'burst should be the 5 msgs after the gap');
    assert.equal(omitted.length, 15);
  });

  it('guarantees minBurstMessages even when gap is found early', () => {
    resetSeq();
    const base = Date.now();
    // 10 msgs, then 20-minute gap, then only 2 msgs
    const earlyMsgs = Array.from({ length: 10 }, (_, i) => makeMsg({ timestamp: base + i * 60_000 }));
    const lateMsgs = Array.from({ length: 2 }, (_, i) =>
      makeMsg({ timestamp: base + 10 * 60_000 + 20 * 60_000 + i * 60_000 }),
    );
    const all = [...earlyMsgs, ...lateMsgs];

    const { burst, omitted } = detectRecentBurst(all, config);
    // Should get at least minBurstMessages (4), so extends past the gap
    assert.ok(
      burst.length >= config.minBurstMessages,
      `burst (${burst.length}) should be >= minBurstMessages (${config.minBurstMessages})`,
    );
  });

  it('caps at maxBurstMessages', () => {
    resetSeq();
    const base = Date.now();
    // 20 messages, all 1 second apart (no gap) → should cap at maxBurstMessages
    const msgs = Array.from({ length: 20 }, (_, i) => makeMsg({ timestamp: base + i * 1000 }));

    const smallConfig = { ...config, maxBurstMessages: 8 };
    const { burst, omitted } = detectRecentBurst(msgs, smallConfig);
    assert.equal(burst.length, 8, 'should cap at maxBurstMessages');
    assert.equal(omitted.length, 12);
  });

  it('does not split tool_use → tool_result pair at burst boundary', () => {
    resetSeq();
    const base = Date.now();
    // 10 msgs, all 1 second apart. Msg 2 (from tail) is tool_use, msg 1 is tool_result
    const msgs = Array.from({ length: 10 }, (_, i) => makeMsg({ timestamp: base + i * 1000 }));
    // Make msg[8] a tool_use (catId = cat) and msg[9] a tool_result
    msgs[8] = {
      ...msgs[8],
      catId: 'opus',
      toolEvents: [{ id: 'te-1', type: 'tool_use', label: 'search', timestamp: base + 8000 }],
    };
    msgs[9] = {
      ...msgs[9],
      catId: null,
      toolEvents: [{ id: 'te-2', type: 'tool_result', label: 'search', timestamp: base + 9000 }],
    };

    // Cap at 3, but the tool pair is at index 8-9 (positions 2-1 from tail)
    const smallConfig = { ...config, maxBurstMessages: 3 };
    const { burst } = detectRecentBurst(msgs, smallConfig);

    // Both tool_use and tool_result must be in burst
    const hasToolUse = burst.some((m) => m.toolEvents?.some((e) => e.type === 'tool_use'));
    const hasToolResult = burst.some((m) => m.toolEvents?.some((e) => e.type === 'tool_result'));
    assert.ok(hasToolUse && hasToolResult, 'tool_use→tool_result pair must not be split');
  });

  it('does not split user question → cat answer pair at burst boundary', () => {
    resetSeq();
    const base = Date.now();
    const msgs = Array.from({ length: 10 }, (_, i) => makeMsg({ timestamp: base + i * 1000 }));
    // Make msg[6] a user question, msg[7] a cat answer
    msgs[6] = { ...msgs[6], catId: null, content: 'What is Redis?' };
    msgs[7] = { ...msgs[7], catId: 'opus', content: 'Redis is...' };

    // Cap at 4: should include msg[6-9] (indices from tail: 3,2,1,0)
    // If cap were 3, would need to extend to include the Q→A pair
    const smallConfig = { ...config, maxBurstMessages: 3 };
    const { burst } = detectRecentBurst(msgs, smallConfig);

    // The last 3 are msg[7,8,9]. msg[7] is a cat answer to msg[6] (user question).
    // Semantic chain protection should pull in msg[6] too.
    const hasQuestion = burst.some((m) => m.content === 'What is Redis?');
    const hasAnswer = burst.some((m) => m.content === 'Redis is...');
    if (hasAnswer) {
      assert.ok(hasQuestion, 'if cat answer is in burst, the user question must also be included');
    }
  });

  it('returns all messages when count <= minBurstMessages', () => {
    resetSeq();
    const msgs = makeMsgSequence(3);
    const { burst, omitted } = detectRecentBurst(msgs, config);
    assert.equal(burst.length, 3);
    assert.equal(omitted.length, 0);
  });

  it('handles empty array', () => {
    const { burst, omitted } = detectRecentBurst([], config);
    assert.equal(burst.length, 0);
    assert.equal(omitted.length, 0);
  });
});

// --- buildTombstone Tests ---

describe('F148: buildTombstone', () => {
  const config = { ...DEFAULT_HIERARCHICAL_CONTEXT };

  it('returns correct count, time range, participants for omitted messages', () => {
    resetSeq();
    const base = Date.now() - 3600_000;
    const omitted = [
      makeMsg({ timestamp: base, userId: 'user-1', catId: null, content: 'hello' }),
      makeMsg({ timestamp: base + 60_000, userId: 'user-1', catId: 'opus', content: 'hi there' }),
      makeMsg({ timestamp: base + 120_000, userId: 'user-2', catId: null, content: 'Redis cluster setup' }),
      makeMsg({ timestamp: base + 180_000, userId: 'user-1', catId: 'codex', content: 'Redis config looks good' }),
    ];

    const tombstone = buildTombstone(omitted, 'Redis Migration Thread', config);
    assert.ok(tombstone !== null);
    assert.equal(tombstone.omittedCount, 4);
    assert.equal(tombstone.timeRange.from, base);
    assert.equal(tombstone.timeRange.to, base + 180_000);
    assert.ok(tombstone.participants.includes('opus'));
    assert.ok(tombstone.participants.includes('codex'));
  });

  it('extracts keywords from message content (top N by frequency)', () => {
    resetSeq();
    const base = Date.now();
    const omitted = Array.from({ length: 10 }, (_, i) =>
      makeMsg({
        timestamp: base + i * 60_000,
        content: i % 2 === 0 ? 'Redis cluster configuration needs review' : 'The Redis deployment pipeline is broken',
      }),
    );

    const tombstone = buildTombstone(omitted, 'Deployment', config);
    assert.ok(tombstone !== null);
    // "Redis" appears in all 10 messages → should be a keyword
    assert.ok(tombstone.keywords.length > 0);
    assert.ok(tombstone.keywords.length <= config.maxTombstoneKeywords);
    assert.ok(
      tombstone.keywords.some((k) => k.toLowerCase().includes('redis')),
      `keywords should include "redis", got: ${tombstone.keywords}`,
    );
  });

  it('retrieval hints include search_evidence suggestion', () => {
    resetSeq();
    const omitted = makeMsgSequence(5);
    const tombstone = buildTombstone(omitted, 'Test Thread', config);
    assert.ok(tombstone !== null);
    assert.ok(tombstone.retrievalHints.length > 0);
    assert.ok(
      tombstone.retrievalHints.some((h) => h.includes('search_evidence')),
      'should suggest search_evidence tool',
    );
  });

  it('returns null for empty omitted array', () => {
    const tombstone = buildTombstone([], 'Test', config);
    assert.equal(tombstone, null);
  });

  it('Gap-2: retrieval hints include threadId when provided', () => {
    resetSeq();
    const omitted = Array.from({ length: 5 }, () =>
      makeMsg({ content: 'Redis CAS lock discussion with multiple approaches' }),
    );
    const tombstone = buildTombstone(omitted, 'Redis Discussion', config, 'thread_abc');
    assert.ok(tombstone !== null);
    assert.ok(
      tombstone.retrievalHints.some((h) => h.includes('threadId') && h.includes('thread_abc')),
      `hints should include threadId, got: ${tombstone.retrievalHints}`,
    );
  });

  it('Gap-2: retrieval hints omit threadId when not provided', () => {
    resetSeq();
    const omitted = Array.from({ length: 5 }, () =>
      makeMsg({ content: 'Redis CAS lock discussion with multiple approaches' }),
    );
    const tombstone = buildTombstone(omitted, 'Redis Discussion', config);
    assert.ok(tombstone !== null);
    assert.ok(
      !tombstone.retrievalHints.some((h) => h.includes('threadId')),
      `hints should NOT include threadId when not provided, got: ${tombstone.retrievalHints}`,
    );
  });
});

// --- formatTombstone Tests ---

describe('F148: formatTombstone', () => {
  it('formats tombstone as compact context string', () => {
    const tombstone = {
      omittedCount: 50,
      timeRange: { from: Date.now() - 3600_000, to: Date.now() - 600_000 },
      participants: ['opus', 'codex'],
      keywords: ['Redis', 'migration'],
      retrievalHints: ['search_evidence("Redis migration")'],
    };

    const text = formatTombstone(tombstone);
    assert.ok(text.includes('50'));
    assert.ok(text.includes('opus'));
    assert.ok(text.includes('Redis'));
    assert.ok(text.includes('search_evidence'));
  });
});

// --- scrubToolPayloads Tests ---

describe('F148: scrubToolPayloads', () => {
  it('preserves an earlier agent handoff with tool events, including legacy sender records', () => {
    const content = '设计方案已完成。\n@宪宪\n请接棒实现。';
    const fields = {
      catId: 'opus',
      content,
      toolEvents: [{ id: 'result', type: 'tool_result', label: 'read_file', timestamp: 100 }],
    };
    const current = makeMsg({ ...fields, from: { kind: 'agent', catId: 'opus' } });
    const legacy = makeMsg(fields);
    const projected = scrubToolPayloads([current, legacy, makeMsg()]);
    assert.deepEqual(
      projected.slice(0, 2).map((msg) => msg.content),
      [content, content],
    );
  });

  it('preserves last message tool content verbatim', () => {
    resetSeq();
    const base = Date.now();
    const msgs = [
      makeMsg({
        timestamp: base,
        catId: 'opus',
        content: 'Let me search...',
        toolEvents: [{ id: 'te-1', type: 'tool_use', label: 'search_evidence', timestamp: base }],
      }),
      makeMsg({
        timestamp: base + 1000,
        content: 'Tool result: {"rows": 45, "data": "very long payload..."}',
        toolEvents: [{ id: 'te-2', type: 'tool_result', label: 'search_evidence', timestamp: base + 1000 }],
      }),
    ];

    const scrubbed = scrubToolPayloads(msgs);
    // Last message should be unchanged
    assert.equal(scrubbed[scrubbed.length - 1].content, msgs[msgs.length - 1].content);
  });

  it('scrubs earlier messages with tool results', () => {
    resetSeq();
    const base = Date.now();
    const msgs = [
      makeMsg({
        timestamp: base,
        catId: 'opus',
        content: 'Searching...',
        toolEvents: [{ id: 'te-1', type: 'tool_use', label: 'search_evidence', timestamp: base }],
      }),
      makeMsg({
        timestamp: base + 1000,
        content: '{"result": "very long tool output that should be scrubbed"}',
        toolEvents: [{ id: 'te-2', type: 'tool_result', label: 'search_evidence', timestamp: base + 1000 }],
      }),
      makeMsg({ timestamp: base + 2000, catId: null, content: 'Thanks, what about Redis?' }),
      makeMsg({ timestamp: base + 3000, catId: 'opus', content: 'Redis is configured at...' }),
    ];

    const scrubbed = scrubToolPayloads(msgs);
    // Earlier tool_result (index 1) should be scrubbed
    assert.ok(scrubbed[1].content.includes('truncated'), `expected scrubbed content, got: ${scrubbed[1].content}`);
    // Non-tool messages should be unchanged
    assert.equal(scrubbed[2].content, msgs[2].content);
    assert.equal(scrubbed[3].content, msgs[3].content);
  });

  it('leaves non-tool messages untouched', () => {
    resetSeq();
    const msgs = makeMsgSequence(5);
    const scrubbed = scrubToolPayloads(msgs);
    for (let i = 0; i < msgs.length; i++) {
      assert.equal(scrubbed[i].content, msgs[i].content);
    }
  });

  it('handles empty array', () => {
    const scrubbed = scrubToolPayloads([]);
    assert.equal(scrubbed.length, 0);
  });
});

// --- F263: stripStructuralEnvelope Tests ---

describe('F263: stripStructuralEnvelope', () => {
  it('strips navigation blocks', () => {
    const input = 'before\n[导航]\nsome nav content\n[/导航]\nafter';
    assert.equal(stripStructuralEnvelope(input), 'before\n\nafter');
  });

  it('strips conversation history blocks', () => {
    const input = 'before\n[对话历史增量 - 智能窗口: 100 条]\nhistory content\n[/对话历史]\nafter';
    assert.equal(stripStructuralEnvelope(input), 'before\n\nafter');
  });

  it('strips blockquote staging lines', () => {
    const input = '> L0 Staging Layer\n> more staging\nactual content';
    assert.equal(stripStructuralEnvelope(input), 'actual content');
  });

  it('strips System skip lines', () => {
    const input = 'before\n[System: skipped 100 messages]\nafter';
    assert.equal(stripStructuralEnvelope(input), 'before\n\nafter');
  });

  it('strips Identity lines', () => {
    const input = 'Identity: 布偶猫/宪宪 (@opus)\nactual content';
    assert.equal(stripStructuralEnvelope(input), 'actual content');
  });

  it('strips cross-post envelope header', () => {
    const input = '📨 来自跨线程消息（source thread: thread_xxx）\nactual content';
    assert.equal(stripStructuralEnvelope(input), 'actual content');
  });

  it('strips separator lines', () => {
    const input = 'before\n---\nafter';
    assert.equal(stripStructuralEnvelope(input), 'before\n\nafter');
  });

  it('passes through plain user text unchanged', () => {
    const input = 'How do we handle billing-only taste decisions?';
    assert.equal(stripStructuralEnvelope(input), input);
  });

  it('preserves quoted user semantics outside a typed L0 staging envelope', () => {
    const input = '> The billing-only decision is the source evidence.\nUse that quoted precedent for this review.';
    assert.equal(stripStructuralEnvelope(input), input);
  });

  it('preserves a non-L0 long message byte-for-byte', () => {
    const input = `${'ordinary owner-authored context '.repeat(30)}\n> quoted tail remains semantic`;
    assert.ok(input.length > 300);
    assert.equal(stripStructuralEnvelope(input), input);
  });

  it('fails closed on a malformed L0 separator instead of deleting later quoted semantics', () => {
    const input = [
      '> L0 Staging Layer (ADR-038)',
      'metadata without typed termination',
      '--- not a separator',
      '> billing-only remains quoted user evidence',
    ].join('\n');
    const result = stripStructuralEnvelope(input);
    assert.ok(result.includes('metadata without typed termination'));
    assert.ok(result.includes('--- not a separator'));
    assert.ok(result.includes('billing-only remains quoted user evidence'));
  });

  it('handles a realistic composite message', () => {
    const input = [
      '> L0 Staging Layer (ADR-038)',
      '> **摩擦上报**: ...',
      '---',
      'Identity: 布偶猫 (@opus)',
      '📨 来自跨线程消息（thread_xxx）',
      '[导航]',
      '传球: Sol → 你',
      '活跃毛线球: F263',
      '[/导航]',
      '[对话历史增量 - 100 条]',
      '[System: skipped 100]',
      '[/对话历史]',
      '',
      'The billing-only taste was approved.',
    ].join('\n');
    const result = stripStructuralEnvelope(input);
    assert.ok(result.includes('billing-only'), `should preserve semantic content, got: "${result}"`);
    assert.ok(!result.includes('[导航]'), 'should strip navigation');
    assert.ok(!result.includes('L0 Staging'), 'should strip staging');
  });
});

// --- recallEvidenceWithProvenance Tests ---

describe('F148: recallEvidenceWithProvenance', () => {
  const config = { ...DEFAULT_HIERARCHICAL_CONTEXT };

  /** Mock evidence store */
  function mockEvidenceStore(results) {
    return {
      search: async (query) =>
        results.map((r, i) => ({
          anchor: `ev-${i}`,
          kind: 'thread',
          status: 'active',
          title: r.title,
          summary: r.summary,
          keywords: [],
        })),
      upsert: async () => {},
      deleteByAnchor: async () => {},
      getByAnchor: async () => null,
      health: async () => true,
      initialize: async () => {},
    };
  }

  it('returns formatted evidence from store search', async () => {
    const store = mockEvidenceStore([
      { title: 'Redis Config Decision', summary: 'We decided to use cluster mode' },
      { title: 'Migration Plan', summary: 'Phase 1: data migration' },
    ]);

    resetSeq();
    const recentMsgs = makeMsgSequence(2);
    const results = (
      await recallEvidenceWithProvenance(store, 'Redis Thread', 'How do we handle Redis?', recentMsgs, config)
    ).candidates;
    assert.ok(results.length > 0);
    assert.ok(results.length <= config.maxEvidenceHits);
    // F296 AC-A1: producer returns coordinates only.
    assert.ok(!JSON.stringify(results).includes('Redis Config Decision'));
  });

  it('does not opt automatic cold-mention recall into pull-only candidates', async () => {
    let receivedOptions;
    const store = {
      search: async (_query, options) => {
        receivedOptions = options;
        return [];
      },
    };

    await recallEvidenceWithProvenance(store, 'Memory', 'reflection candidate', [], config);
    assert.notEqual(receivedOptions.includePullOnly, true);
  });

  it('F263/F296 returns a content-free push candidate for every hit', async () => {
    const store = {
      search: async () => [
        {
          anchor: 'F263',
          sourcePath: 'docs/features/F263-memory-lifecycle-repair-and-metrics.md',
          kind: 'feature',
          title: 'Memory lifecycle repair',
          summary: 'Phase B telemetry',
        },
      ],
    };

    const result = await recallEvidenceWithProvenance(store, 'Memory', 'telemetry', [], config);
    assert.equal(result.candidates.length, 1);
    assert.ok(!JSON.stringify(result).includes('Memory lifecycle repair'), 'title must not survive the producer');
    assert.deepEqual(result.candidates[0], {
      anchor: 'F263',
      rank: 0,
      sourcePath: 'docs/features/F263-memory-lifecycle-repair-and-metrics.md',
      docKind: 'feature',
    });
  });

  it('returns empty array when no evidenceStore', async () => {
    resetSeq();
    const result = await recallEvidenceWithProvenance(undefined, 'Thread', 'test', makeMsgSequence(1), config);
    assert.deepEqual(result.candidates, []);
  });

  it('returns empty array on timeout (fail-open)', async () => {
    const slowStore = {
      search: async () => {
        await new Promise((r) => setTimeout(r, 2000)); // 2s delay
        return [{ anchor: 'x', kind: 'thread', status: 'active', title: 'X', summary: 'X', keywords: [] }];
      },
      upsert: async () => {},
      deleteByAnchor: async () => {},
      getByAnchor: async () => null,
      health: async () => true,
      initialize: async () => {},
    };

    resetSeq();
    const shortConfig = { ...config, evidenceRecallTimeoutMs: 50 }; // 50ms timeout
    const result = await recallEvidenceWithProvenance(slowStore, 'Thread', 'test', makeMsgSequence(1), shortConfig);
    assert.deepEqual(result.candidates, []);
  });

  it('returns empty array on store error (fail-open)', async () => {
    const errorStore = {
      search: async () => {
        throw new Error('DB connection failed');
      },
      upsert: async () => {},
      deleteByAnchor: async () => {},
      getByAnchor: async () => null,
      health: async () => true,
      initialize: async () => {},
    };

    resetSeq();
    const result = await recallEvidenceWithProvenance(errorStore, 'Thread', 'test', makeMsgSequence(1), config);
    assert.deepEqual(result.candidates, []);
  });
  it('F263 RED: query captures semantic content past structural envelope prefix', async () => {
    // Simulate a trigger message where the semantic term "billing-only" appears
    // after a long L0 staging / navigation / conversation-history prefix.
    // The structural prefix alone exceeds 300 chars, so raw .slice(0, 300)
    // would miss the semantic content entirely.
    const structuralPrefix = [
      '> L0 Staging Layer (ADR-038, 5 shared items, ~565 tokens)',
      '> **摩擦上报**: ...',
      '> **摩擦检测反射**: ...',
      '---',
      'Identity: 布偶猫/宪宪 (@opus, model=claude-opus-4-6)',
      '',
      '📨 来自跨线程消息（source thread: thread_xxx, 发件猫: @codex-sol）',
      '',
      '[导航]',
      '传球: 缅因猫 Sol(GPT-5.6 Sol) → 你',
      '活跃毛线球:',
      '  - [doing] F263 Memory Lifecycle',
      '真相源: context-transport.ts',
      '[/导航]',
      '[对话历史增量 - 智能窗口: 100 条已摘要]',
      '[System: skipped 100 messages]',
      '[Thread opener @co-creator: msg-001] 你好',
      '[/对话历史]',
    ].join('\n');

    // Verify our prefix is actually longer than 300 chars (the current slice limit)
    assert.ok(structuralPrefix.length > 300, `prefix should exceed 300 chars, got ${structuralPrefix.length}`);

    const semanticContent = 'The billing-only taste decision was approved for cost routing.';
    const fullMessage = structuralPrefix + '\n\n' + semanticContent;

    // The search query MUST contain "billing-only" for evidence recall to work
    let capturedQuery = '';
    const store = {
      search: async (query) => {
        capturedQuery = query;
        return [];
      },
    };

    await recallEvidenceWithProvenance(store, 'Thread', fullMessage, [], config);
    assert.ok(
      capturedQuery.includes('billing-only'),
      `query should contain semantic term "billing-only" but got: "${capturedQuery.slice(0, 200)}..."`,
    );
  });

  it('F287: query handles the real L0 layout where shared staging items are not blockquotes', async () => {
    const fullMessage = [
      '> L0 Staging Layer (ADR-038, shared items outside L0 cap)',
      '',
      `**摩擦上报**: ${'typed staging metadata '.repeat(20)}`,
      `**机制选择反射**: ${'more typed staging metadata '.repeat(20)}`,
      '---',
      'Identity: 缅因猫 Sol (@codex-sol)',
      '📨 来自跨线程消息（source thread: thread_xxx）',
      '[导航]',
      '真相源: context-transport.ts',
      '[/导航]',
      '',
      'The billing-only taste decision was approved for cost routing.',
    ].join('\n');
    assert.ok(fullMessage.indexOf('billing-only') > 300);

    let capturedQuery = '';
    const store = {
      search: async (query) => {
        capturedQuery = query;
        return [];
      },
    };
    await recallEvidenceWithProvenance(store, 'Thread', fullMessage, [], config);

    assert.ok(
      capturedQuery.includes('billing-only'),
      `query should contain real-layout semantic tail but got: "${capturedQuery.slice(0, 200)}..."`,
    );
  });
});

// --- Phase C: scoreImportance Tests ---

describe('F148 Phase C: scoreImportance', () => {
  it('AC-C1: code blocks boost structural score', () => {
    resetSeq();
    const msg = makeMsg({ content: 'Here is the fix:\n```js\nconst x = 1;\n```' });
    const scored = scoreImportance(msg, 5, 50, []);
    assert.ok(scored.signals.structural > 0, 'code block should boost structural');
  });

  it('AC-C1: @-mentions boost structural score', () => {
    resetSeq();
    const msg = makeMsg({ content: 'normal text', mentions: ['opus'] });
    const scored = scoreImportance(msg, 5, 50, []);
    assert.ok(scored.signals.structural > 0, '@-mention should boost structural');
  });

  it('AC-C1: tool events boost structural score', () => {
    resetSeq();
    const msg = makeMsg({ content: 'result', toolEvents: [{ type: 'tool_result', label: 'search' }] });
    const scored = scoreImportance(msg, 5, 50, []);
    assert.ok(scored.signals.structural > 0, 'tool event should boost structural');
  });

  it('AC-C3: index 0 is primacy', () => {
    resetSeq();
    const scored = scoreImportance(makeMsg({}), 0, 50, []);
    assert.ok(scored.isPrimacy, 'first message should be primacy');
    assert.ok(scored.signals.positional > 0, 'primacy boosts positional');
  });

  it('AC-C1: keyword overlap boosts relevance', () => {
    resetSeq();
    const msg = makeMsg({ content: 'Redis cluster configuration sentinel mode' });
    const scored = scoreImportance(msg, 5, 50, ['redis', 'cluster']);
    assert.ok(scored.signals.relevance > 0, 'keyword match should boost relevance');
  });

  it('plain message has low score', () => {
    resetSeq();
    const msg = makeMsg({ content: 'ok sounds good' });
    const scored = scoreImportance(msg, 10, 50, ['redis']);
    assert.equal(scored.score, scored.signals.structural + scored.signals.positional + scored.signals.relevance);
    assert.ok(scored.score === 0, 'filler message should score 0');
  });
});

// --- Phase C: selectAnchors Tests ---

describe('F148 Phase C: selectAnchors', () => {
  it('AC-C3: primacy anchor always included', () => {
    resetSeq();
    const msgs = Array.from({ length: 20 }, (_, i) =>
      makeMsg({ content: i === 0 ? 'Thread opener question about Redis' : `filler msg ${i}` }),
    );
    const anchors = selectAnchors(msgs, ['redis'], 3);
    assert.ok(
      anchors.some((a) => a.isPrimacy),
      'primacy anchor must be present',
    );
  });

  it('AC-C2: returns at most maxAnchors', () => {
    resetSeq();
    const msgs = Array.from({ length: 20 }, () =>
      makeMsg({ content: 'Redis ```code``` important', mentions: ['opus'] }),
    );
    const anchors = selectAnchors(msgs, ['redis'], 3);
    assert.ok(anchors.length <= 3, `should not exceed maxAnchors, got ${anchors.length}`);
  });

  it('AC-C2: high-signal messages rank higher', () => {
    resetSeq();
    const msgs = [
      makeMsg({ content: 'boring filler' }),
      makeMsg({ content: 'Redis config:\n```yaml\nport: 6379\n```', mentions: ['opus'] }),
      makeMsg({ content: 'ok' }),
    ];
    const anchors = selectAnchors(msgs, ['redis'], 2);
    assert.ok(
      anchors.some((a) => a.message.content.includes('Redis config')),
      'high-signal message should be selected',
    );
  });

  it('returns empty for empty omitted', () => {
    assert.deepStrictEqual(selectAnchors([], ['redis'], 3), []);
  });

  it('P2-2: maxAnchors=0 returns empty (not 1 via primacy)', () => {
    resetSeq();
    const msgs = Array.from({ length: 5 }, (_, i) => makeMsg({ content: i === 0 ? 'Thread opener' : `msg ${i}` }));
    const anchors = selectAnchors(msgs, [], 0);
    assert.equal(anchors.length, 0, `maxAnchors=0 should return 0, got ${anchors.length}`);
  });

  it('P1: chronological re-sort does not break score-based trim', () => {
    resetSeq();
    // Create messages where highest-score is NOT first chronologically
    // m0: primacy (score 5), m1: filler (score 0), m2: code+mention+keyword (score 6+)
    const msgs = [
      makeMsg({ content: 'Thread opener question' }), // idx 0: primacy +5
      makeMsg({ content: 'ok sounds good' }), // idx 1: score 0
      makeMsg({ content: 'Redis config:\n```yaml\nport: 6379\n```', mentions: ['opus'] }), // idx 2: structural 3+2=5, relevance +1 = 6
    ];
    const anchors = selectAnchors(msgs, ['redis'], 3);
    // All 3 selected. After chronological sort: [m0, m1, m2]
    // Scores: m0=5, m1=0, m2=6
    // If we pop() the last, we lose m2 (score 6) — WRONG
    // Correct trim should drop m1 (score 0)
    assert.equal(anchors.length, 3);
    // Verify the scores so trim logic can be tested in integration
    const scores = anchors.map((a) => a.score);
    // Last item should NOT necessarily be lowest score (it's chronological order)
    // This test documents the ordering for the trim P1 fix
    assert.ok(scores[scores.length - 1] > 0, 'last anchor chronologically has non-zero score');
    assert.ok(scores[1] < scores[0], 'middle anchor (filler) should be lowest score');
  });

  it('anchors are sorted by original index (chronological)', () => {
    resetSeq();
    const msgs = Array.from({ length: 10 }, (_, i) =>
      makeMsg({ content: i % 3 === 0 ? 'Redis ```code```' : 'filler', mentions: i % 3 === 0 ? ['opus'] : [] }),
    );
    const anchors = selectAnchors(msgs, ['redis'], 3);
    for (let i = 1; i < anchors.length; i++) {
      const prevIdx = msgs.indexOf(anchors[i - 1].message);
      const currIdx = msgs.indexOf(anchors[i].message);
      assert.ok(prevIdx < currIdx, 'anchors should be in chronological order');
    }
  });
});

// --- Phase C: formatAnchors Tests ---

describe('F148 Phase C: formatAnchors', () => {
  it('produces labeled lines with truncation', () => {
    resetSeq();
    const anchors = [
      {
        message: makeMsg({ content: 'x'.repeat(2000) }),
        score: 10,
        signals: { structural: 5, positional: 5, relevance: 0 },
        isPrimacy: true,
      },
      {
        message: makeMsg({ content: 'short msg' }),
        score: 5,
        signals: { structural: 2, positional: 0, relevance: 3 },
        isPrimacy: false,
      },
    ];
    const lines = formatAnchors(anchors, 500);
    assert.equal(lines.length, 2);
    assert.ok(
      lines[0].startsWith('[Thread opener @'),
      `primacy should be labeled with speaker, got: ${lines[0].slice(0, 40)}`,
    );
    assert.ok(lines[0].length < 600, 'should truncate long content');
    assert.ok(lines[1].includes('short msg'));
  });

  it('returns empty for no anchors', () => {
    assert.deepStrictEqual(formatAnchors([], 500), []);
  });

  it('prefers source.label over getSenderName for connector-origin anchors (cloud P2)', () => {
    resetSeq();
    const anchors = [
      {
        message: makeMsg({
          catId: null,
          content: 'CI build failed on commit abc123',
          source: { label: 'GitHub CI' },
        }),
        score: 4,
        signals: { structural: 2, positional: 0, relevance: 2 },
        isPrimacy: false,
      },
    ];
    const lines = formatAnchors(anchors, 500);
    assert.equal(lines.length, 1);
    assert.ok(
      lines[0].includes('GitHub CI'),
      `connector anchor should show source.label 'GitHub CI', got: ${lines[0]}`,
    );
    const coCreator = getCoCreatorConfig();
    const humanLabel = coCreator.nickname ?? coCreatorDisplay(coCreator).nickname;
    assert.ok(
      !lines[0].includes(`@${humanLabel}:`),
      `connector anchor must NOT be attributed to the human: ${lines[0]}`,
    );
  });

  it('includes speaker name in anchor labels (Bug: missing speaker attribution)', () => {
    resetSeq();
    const anchors = [
      {
        message: makeMsg({ catId: null, content: 'What should we do about Redis config?' }),
        score: 5,
        signals: { structural: 0, positional: 5, relevance: 0 },
        isPrimacy: true,
      },
      {
        message: makeMsg({ catId: 'opus', content: 'I suggest we use cluster mode' }),
        score: 3,
        signals: { structural: 1, positional: 0, relevance: 2 },
        isPrimacy: false,
      },
    ];
    const lines = formatAnchors(anchors, 500);
    assert.equal(lines.length, 2);
    const coCreator = getCoCreatorConfig();
    const humanLabel = coCreator.nickname ?? coCreatorDisplay(coCreator).nickname;
    assert.ok(
      lines[0].startsWith(`[Thread opener @${humanLabel}: ${anchors[0].message.id}]`),
      `user anchor must show the configured human label, got: ${lines[0]}`,
    );
    assert.ok(
      lines[1].includes('opus') || lines[1].includes('宪宪') || lines[1].includes('布偶猫'),
      `cat anchor should include speaker name, got: ${lines[1]}`,
    );
  });
});

// --- Phase D: AC-D1 — Read ops tracking ---

import { TranscriptWriter } from '../dist/domains/cats/services/session/TranscriptWriter.js';

describe('Phase D: toolNameToOp read ops (AC-D1)', () => {
  let dataDir;
  const writers = [];
  before(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'f148-read-ops-'));
  });
  after(async () => {
    await Promise.all(writers.map((writer) => writer.drainPendingWrites()));
    rmSync(dataDir, { recursive: true, force: true });
  });
  const session = {
    sessionId: 'sess-d1',
    threadId: 'thread-d1',
    catId: 'cat-d1',
    cliSessionId: 'cli-d1',
    seq: 0,
  };
  const sealTs = { createdAt: 1000000, sealedAt: 1060000 };

  it('tracks Read tool as read op in filesTouched', async () => {
    const tw = new TranscriptWriter({ dataDir });
    writers.push(tw);
    tw.appendEvent(session, {
      type: 'tool_use',
      toolName: 'Read',
      toolInput: { file_path: 'src/index.ts' },
    });
    const digest = await tw.generateExtractiveDigest(session, sealTs);
    const entry = digest.filesTouched.find((f) => f.path === 'src/index.ts');
    assert.ok(entry, 'src/index.ts should appear in filesTouched');
    assert.ok(entry.ops.includes('read'), `ops should include 'read', got: ${JSON.stringify(entry.ops)}`);
  });

  it('tracks Grep tool as read op', async () => {
    const tw = new TranscriptWriter({ dataDir });
    writers.push(tw);
    tw.appendEvent(session, {
      type: 'tool_use',
      toolName: 'Grep',
      toolInput: { path: 'src/', pattern: 'foo' },
    });
    const digest = await tw.generateExtractiveDigest(session, sealTs);
    const entry = digest.filesTouched.find((f) => f.path === 'src/');
    assert.ok(entry, 'src/ should appear in filesTouched');
    assert.ok(entry.ops.includes('read'), `ops should include 'read', got: ${JSON.stringify(entry.ops)}`);
  });

  it('tracks Glob tool as read op', async () => {
    const tw = new TranscriptWriter({ dataDir });
    writers.push(tw);
    tw.appendEvent(session, {
      type: 'tool_use',
      toolName: 'Glob',
      toolInput: { path: 'src/components' },
    });
    const digest = await tw.generateExtractiveDigest(session, sealTs);
    const entry = digest.filesTouched.find((f) => f.path === 'src/components');
    assert.ok(entry, 'src/components should appear in filesTouched');
    assert.ok(entry.ops.includes('read'), `ops should include 'read', got: ${JSON.stringify(entry.ops)}`);
  });

  it('file with both read and edit shows both ops', async () => {
    const tw = new TranscriptWriter({ dataDir });
    writers.push(tw);
    tw.appendEvent(session, {
      type: 'tool_use',
      toolName: 'Read',
      toolInput: { file_path: 'src/config.ts' },
    });
    tw.appendEvent(session, {
      type: 'tool_use',
      toolName: 'Edit',
      toolInput: { file_path: 'src/config.ts' },
    });
    const digest = await tw.generateExtractiveDigest(session, sealTs);
    const entry = digest.filesTouched.find((f) => f.path === 'src/config.ts');
    assert.ok(entry, 'src/config.ts should appear in filesTouched');
    assert.ok(entry.ops.includes('read'), 'should have read op');
    assert.ok(entry.ops.includes('edit'), 'should have edit op');
  });
});

// --- Phase D: AC-D2 — CoverageMap ---

describe('Phase D: buildCoverageMap (AC-D2)', () => {
  it('produces valid coverage map with all fields', () => {
    const map = buildCoverageMap({
      omitted: { count: 22, from: 1000, to: 2000, participants: ['user-1', 'opus'] },
      burst: { count: 8, from: 2000, to: 3000 },
      anchorIds: ['msg-5', 'msg-10'],
      threadMemory: { available: true, sessionsIncorporated: 3 },
      recallPointer: { candidateCount: 1 },
      semanticSearchTerms: ['redis config'],
    });
    assert.equal(map.omitted.count, 22);
    assert.equal(map.omitted.timeRange.from, 1000);
    assert.equal(map.omitted.timeRange.to, 2000);
    assert.deepStrictEqual(map.omitted.participants, ['user-1', 'opus']);
    assert.equal(map.burst.count, 8);
    assert.equal(map.burst.timeRange.from, 2000);
    assert.equal(map.burst.timeRange.to, 3000);
    assert.deepStrictEqual(map.anchorIds, ['msg-5', 'msg-10']);
    assert.deepStrictEqual(map.threadMemory, { available: true, sessionsIncorporated: 3 });
    assert.deepStrictEqual(map.recallPointer, { candidateCount: 1 });
    assert.deepStrictEqual(map.semanticSearchTerms, ['redis config']);
  });

  it('handles zero omitted messages', () => {
    const map = buildCoverageMap({
      omitted: { count: 0, from: 0, to: 0, participants: [] },
      burst: { count: 5, from: 1000, to: 2000 },
      anchorIds: [],
      threadMemory: null,
      recallPointer: { candidateCount: 0 },
    });
    assert.equal(map.omitted.count, 0);
    assert.equal(map.anchorIds.length, 0);
    assert.equal(map.threadMemory, null);
  });

  it('produces JSON-serializable output', () => {
    const map = buildCoverageMap({
      omitted: { count: 10, from: 1000, to: 2000, participants: ['user-1'] },
      burst: { count: 3, from: 2000, to: 3000 },
      anchorIds: ['msg-1'],
      threadMemory: { available: true, sessionsIncorporated: 1 },
      recallPointer: { candidateCount: 0 },
    });
    const json = JSON.stringify(map);
    const parsed = JSON.parse(json);
    assert.deepStrictEqual(parsed, map);
  });
});
