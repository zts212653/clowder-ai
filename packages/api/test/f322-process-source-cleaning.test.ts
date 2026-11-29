import assert from 'node:assert/strict';
import { test } from 'node:test';
import { settleResponseFromDraft } from '../src/domains/cats/services/agents/invocation/response-draft-settlement.js';
import { transformClaudeEvent } from '../src/domains/cats/services/agents/providers/claude-ndjson-parser.js';
import {
  draftOutputFields,
  outputLayoutExtra,
  RoutingMessageOutputProjection,
} from '../src/domains/cats/services/agents/routing/message-output-projection.js';
import { prepareResponseText } from '../src/domains/cats/services/agents/routing/response-text.js';
import { toStoredToolEvent } from '../src/domains/cats/services/agents/routing/route-helpers.js';
import { InMemoryTurnExecutionStore } from '../src/domains/cats/services/stores/memory/InMemoryTurnExecutionStore.js';
import { type DraftRecord, DraftStore } from '../src/domains/cats/services/stores/ports/DraftStore.js';
import { MessageStore } from '../src/domains/cats/services/stores/ports/MessageStore.js';
import type { AgentMessage } from '../src/domains/cats/services/types.js';
import { appendTestLifecycleResponseSource } from './helpers/message-from-fixtures.js';

const owner = { threadId: 'controlled-thread', catId: 'opus', turnInvocationId: 'controlled-turn' };
function replay({
  compact = false,
  summary = '我先核对原件🐾。\n\n',
  firstBody = false,
  answer = '原件已经核对，完整结论在这里。\n\n',
  sameMessage = false,
  tailSummary = '',
  leadingWhitespace = '',
  middleWhitespace = '',
} = {}) {
  const state = { currentMessageId: undefined, partialTextMessageIds: new Set<string>(), thinkingBuffer: '' };
  const projection = new RoutingMessageOutputProjection(owner);
  const raw = [
    ...(leadingWhitespace
      ? [
          {
            type: 'assistant',
            message: {
              id: 'leading-whitespace',
              content: [{ type: 'text', text: leadingWhitespace }],
            },
          },
        ]
      : []),
    ...(firstBody
      ? [{ type: 'assistant', message: { id: 'first-body', content: [{ type: 'text', text: '前一段正文。\n\n' }] } }]
      : []),
    {
      type: 'assistant',
      narration_block_indexes: [0],
      message: {
        id: 'purpose',
        content: [{ type: 'thinking', thinking: summary, signature: 'opaque' }],
      },
    },
    ...(middleWhitespace
      ? [
          {
            type: 'assistant',
            narration_block_indexes: [1],
            message: {
              id: 'purpose',
              content: [
                { type: 'text', text: middleWhitespace },
                { type: 'thinking', thinking: '继续分析。', signature: 'opaque' },
              ],
            },
          },
        ]
      : []),
    {
      type: 'assistant',
      message: { id: 'purpose', content: [{ type: 'tool_use', id: 'read', name: 'Read', input: {} }] },
    },
    ...(compact ? [{ type: 'system', subtype: 'compact_boundary', compact_metadata: { pre_tokens: 1000 } }] : []),
    {
      type: 'assistant',
      message: { id: sameMessage ? 'purpose' : 'answer', content: [{ type: 'text', text: answer }] },
    },
    ...(tailSummary
      ? [
          {
            type: 'assistant',
            narration_block_indexes: [0],
            message: {
              id: sameMessage ? 'purpose' : 'answer',
              content: [{ type: 'thinking', thinking: tailSummary, signature: 'opaque' }],
            },
          },
        ]
      : []),
  ];
  const frames = raw.flatMap((event) => {
    const mapped = transformClaudeEvent(event, 'opus' as AgentMessage['catId'], state);
    return Array.isArray(mapped) ? mapped : mapped ? [mapped] : [];
  });
  for (const frame of frames) {
    if (frame.type === 'text') projection.text(frame);
    if (frame.type === 'tool_use' || frame.type === 'tool_result') {
      const tool = toStoredToolEvent(frame);
      if (tool) projection.tool({ ...tool, executionRef: owner.turnInvocationId });
    }
  }
  return { projection, frames };
}

for (const compact of [false, true]) {
  test(`narration remains separate across Claude compaction (compact=${compact})`, () => {
    const summary = '我先核对原件🐾。\n\n';
    const { projection } = replay({ compact, summary });
    projection.settle({ succeeded: true, nativePhases: false });
    const prepared = prepareResponseText(projection.snapshot().content, projection, false);
    assert.equal(prepared.content, '原件已经核对，完整结论在这里。');
    assert.equal(outputLayoutExtra(projection).providerSummary?.content, summary);
    const final = projection.snapshot(prepared.content);
    assert.equal(final.layout.status, 'available');
    if (final.layout.status !== 'available') return;
    const answer = final.layout.runs.find((run) => run.channel === 'final');
    assert.ok(answer);
    assert.equal(final.content.slice(answer.start + answer.gluePrefixLength, answer.end), prepared.content);
    assert.equal(projection.snapshot(prepared.content.replace('完整结论', '另一结论')).layout.status, 'unavailable');
  });
}

test('summary command syntax stays literal while real authored rich blocks still work', () => {
  const card = (id: string) =>
    '```cc_rich\n' + JSON.stringify({ v: 1, blocks: [{ v: 1, kind: 'card', id, title: id }] }) + '\n```';
  const summary = '@codex61-sol\n[VOTE:yes]\n' + card('summary-card');
  const { projection } = replay({ summary, answer: '    ## 核对结果\n\n正文\n\n' + card('real-card') });
  const prepared = prepareResponseText(projection.snapshot().content, projection, false);
  assert.equal(prepared.content, '## 核对结果\n\n正文');
  assert.ok(!prepared.authoredContent.includes('@codex61-sol'));
  assert.deepEqual(
    prepared.blocks.map((block) => block.id),
    ['real-card'],
  );
  assert.equal(projection.providerSummary()?.content, summary);
});

async function recover(
  projection: RoutingMessageOutputProjection,
  draftSnapshot: ReturnType<RoutingMessageOutputProjection['snapshot']>,
) {
  const messages = new MessageStore();
  const response = await appendTestLifecycleResponseSource(messages, {
    ...owner,
    invocationId: owner.turnInvocationId,
    userId: 'owner',
    timestamp: 1,
  });
  const drafts = new DraftStore();
  drafts.upsert({
    userId: 'owner',
    threadId: owner.threadId,
    catId: owner.catId as DraftRecord['catId'],
    invocationId: owner.turnInvocationId,
    content: draftSnapshot.content,
    ...draftOutputFields(projection, draftSnapshot.content),
    updatedAt: 2,
  });
  const turns = new InMemoryTurnExecutionStore();
  await turns.createRunning({
    invocationId: owner.turnInvocationId,
    parentInvocationId: 'controlled-parent',
    threadId: owner.threadId,
    userId: 'owner',
    catId: owner.catId as DraftRecord['catId'],
    executionKind: 'ordinary',
    outputFence: 'open',
    startedAt: 1,
  });
  await settleResponseFromDraft(
    { messageStore: messages, draftStore: drafts, turnStore: turns },
    {
      userId: 'owner',
      threadId: owner.threadId,
      invocationId: owner.turnInvocationId,
      status: 'interrupted',
      reason: 'process_restart',
      endedAt: 3,
    },
  );
  return messages.getById(response.id);
}

for (const succeeded of [undefined, false, true]) {
  test(`literal indented narration and authored cleanup agree after real recovery (${succeeded})`, async () => {
    const summary = '    const safe = 1;\n    const value = safe;';
    const { projection } = replay({ summary, answer: '    ## 结论\n\n正文' });
    const draftSnapshot = projection.snapshot();
    if (succeeded !== undefined) projection.settle({ succeeded, nativePhases: false });
    const formal = prepareResponseText(projection.snapshot().content, projection, false);
    const recovered = await recover(projection, draftSnapshot);
    assert.equal(formal.content, '## 结论\n\n正文');
    assert.equal(recovered?.content, formal.content);
    assert.equal(recovered?.extra?.providerSummary?.content, summary);
    assert.equal(recovered?.lifecycle?.kind === 'response' && recovered.lifecycle.status, 'interrupted');
  });
}

for (const position of ['first', 'middle']) {
  for (const whitespace of ['\n\n', ' \n\t\n ']) {
    test(`authored whitespace around a separate summary survives recovery (${position}:${JSON.stringify(whitespace)})`, async () => {
      const { projection } = replay({
        summary: '先核实。',
        answer: '结论。',
        ...(position === 'first' ? { leadingWhitespace: whitespace } : { middleWhitespace: whitespace }),
      });
      const snapshot = projection.snapshot();
      const formal = prepareResponseText(snapshot.content, projection, false);
      const recovered = await recover(projection, snapshot);
      assert.equal(formal.content, '结论。');
      assert.equal(recovered?.content, formal.content);
      assert.equal(recovered?.extra?.providerSummary?.content, projection.providerSummary()?.content);
    });
  }
}

test('an answer on either side of narration stays two authored paragraphs', () => {
  const { projection } = replay({ firstBody: true, summary: '@codex61-sol', answer: '后一段正文。' });
  const prepared = prepareResponseText(projection.snapshot().content, projection, false);
  assert.equal(prepared.content, '前一段正文。\n\n后一段正文。');
  assert.equal(projection.providerSummary()?.content.trim(), '@codex61-sol');
});
