import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { RedisClient } from '@cat-cafe/shared/utils';
import { readResponseDraftOutput } from '../src/domains/cats/services/agents/invocation/response-draft-output.js';
import { projectAuthoredTextParts } from '../src/domains/cats/services/agents/message-output-authored-text.js';
import { transformClaudeEvent } from '../src/domains/cats/services/agents/providers/claude-ndjson-parser.js';
import {
  draftOutputFields,
  outputLayoutExtra,
  RoutingMessageOutputProjection,
} from '../src/domains/cats/services/agents/routing/message-output-projection.js';
import { prepareResponseText } from '../src/domains/cats/services/agents/routing/response-text.js';
import { formatMessage } from '../src/domains/cats/services/context/ContextAssembler.js';
import { MessageStore } from '../src/domains/cats/services/stores/ports/MessageStore.js';
import { RedisDraftStore } from '../src/domains/cats/services/stores/redis/RedisDraftStore.js';
import { safeParseExtra, serializeExtra } from '../src/domains/cats/services/stores/redis/redis-message-parsers.js';
import { ResponseStreamRecords } from '../src/infrastructure/websocket/ResponseStreamRecords.js';
import { projectCallbackMessageBody } from '../src/routes/callback-message-body.js';
import { HashRedis } from './helpers/f322-draft-redis.mjs';
import { canonicalTestMessageInput } from './helpers/message-from-fixtures.js';

const owner = { threadId: 'thread', catId: 'opus', turnInvocationId: 'turn' };

test('removing narration cannot assemble executable fragments after draft recovery', async () => {
  const projection = new RoutingMessageOutputProjection(owner);
  for (const event of [
    { content: '```cc_rich\n{"v":1,"blocks":[{"v":1,"kind":"card",' },
    { content: '摘要隔开了两个独立片段。', textSource: 'provider_summary' as const },
    { content: '"id":"joined-card","title":"never execute"}]}\n```' },
  ])
    projection.text({ type: 'text', timestamp: 1, ...event });
  const content = projection.snapshot().content;
  assert.deepEqual(prepareResponseText(content, projection, false).blocks, []);
  const redis = new HashRedis();
  await new RedisDraftStore(redis as unknown as RedisClient).upsert({
    userId: 'owner',
    threadId: owner.threadId,
    catId: owner.catId as 'opus',
    invocationId: owner.turnInvocationId,
    content,
    updatedAt: 1,
    ...draftOutputFields(projection, content),
  });
  const [draft] = await new RedisDraftStore(redis as unknown as RedisClient).getByThread('owner', owner.threadId);
  const restored = readResponseDraftOutput(draft, owner);
  const recovered = prepareResponseText(
    content,
    {
      projectAuthoredText: (transform) => projectAuthoredTextParts(restored.parts, transform),
    },
    false,
  );
  assert.deepEqual(recovered.blocks, [], 'recovery preserves the authored source boundaries');
  assert.ok(draft.textProvenance && !('status' in draft.textProvenance) && draft.textProvenance.v === 2);
  for (const textProvenance of [
    { ...draft.textProvenance, owner: { ...owner, turnInvocationId: 'foreign-turn' } },
    { ...draft.textProvenance, authoredBreaks: [content.length + 1] },
  ]) {
    const passive = readResponseDraftOutput({ ...draft, textProvenance }, owner);
    assert.equal(passive.content, '');
    assert.ok(passive.providerSummary?.content.includes(content), 'invalid provenance retains all readable bytes');
    assert.ok(passive.providerSummary?.content.includes('摘要隔开了两个独立片段。'));
  }
});

for (const answer of ['', '这是真正的回答。']) {
  test(`provider narration has its own durable source and never enters the body (answer=${Boolean(answer)})`, () => {
    const summary = '@codex61-sol\n车票是用来预览主画面的。\n' + "I'll check the original source.\n".repeat(12000);
    const state = { currentMessageId: undefined, partialTextMessageIds: new Set<string>(), thinkingBuffer: '' };
    const projection = new RoutingMessageOutputProjection(owner);
    const frames = [
      {
        type: 'assistant',
        narration_block_indexes: [0],
        message: {
          id: 'summary',
          content: [{ type: 'thinking', thinking: summary }],
        },
      },
      ...(answer ? [{ type: 'assistant', message: { id: 'answer', content: [{ type: 'text', text: answer }] } }] : []),
    ];
    for (const frame of frames) {
      const mapped = transformClaudeEvent(frame, 'opus' as Parameters<typeof transformClaudeEvent>[1], state);
      for (const event of Array.isArray(mapped) ? mapped : mapped ? [mapped] : []) {
        if (event.type !== 'text') continue;
        const live = projection.text(event);
        assert.ok(!live.content?.includes('车票'), 'streamed body must exclude narration too');
        assert.equal(
          live.extra?.providerSummary?.content,
          event.textSource === 'provider_summary' ? summary : undefined,
        );
      }
    }
    const snapshot = projection.snapshot();
    const prepared = prepareResponseText(snapshot.content, projection, false);
    assert.equal(prepared.content, answer);
    assert.equal(prepared.authoredContent.trim(), answer);
    assert.deepEqual(prepared.blocks, []);
    const extra = outputLayoutExtra(projection, prepared.content);
    assert.deepEqual(extra.providerSummary, { v: 1, owner, content: summary });
    const draft = draftOutputFields(projection, snapshot.content);
    assert.deepEqual(JSON.parse(JSON.stringify(draft.extra)).providerSummary, extra.providerSummary);
    assert.equal('textProvenance' in draft, false, 'new drafts never index a second combined body');
  });
}

test('formal Redis hydration keeps the summary, while thread context and callback handoff readers omit it', () => {
  const projection = new RoutingMessageOutputProjection(owner);
  projection.text({ type: 'text', content: 'provider-only sentinel', textSource: 'provider_summary', timestamp: 1 });
  projection.text({ type: 'text', content: '真实正文。', timestamp: 2 });
  const content = prepareResponseText(projection.snapshot().content, projection, false).content;
  const extra = safeParseExtra(serializeExtra(outputLayoutExtra(projection, content)));
  assert.equal(extra?.providerSummary?.content, 'provider-only sentinel');
  const message = new MessageStore().append(
    canonicalTestMessageInput({
      from: { kind: 'agent', catId: 'opus' },
      userId: 'owner',
      threadId: owner.threadId,
      content,
      mentions: [],
      timestamp: 1,
      extra,
    }),
  );
  assert.ok(formatMessage(message).includes('真实正文。'));
  assert.ok(!formatMessage(message).includes('provider-only sentinel'));
  assert.ok(!JSON.stringify(projectCallbackMessageBody(message)).includes('provider-only sentinel'));
});

test('body increments do not resend an unchanged large summary or exhaust reconnect records', () => {
  const projection = new RoutingMessageOutputProjection(owner);
  const response = new MessageStore().append(
    canonicalTestMessageInput({
      from: { kind: 'agent', catId: 'opus' },
      userId: 'owner',
      threadId: owner.threadId,
      content: '',
      mentions: [],
      timestamp: 1,
    }),
  );
  const records = new ResponseStreamRecords();
  records.open(response);
  const summary = 's'.repeat(270000);
  let copies = 0;
  for (const input of [
    { content: summary, textSource: 'provider_summary' as const },
    ...Array.from({ length: 515 }, () => ({ content: '字' })),
  ]) {
    const event = projection.text({ type: 'text', catId: 'opus', timestamp: 1, ...input });
    if (event.extra?.providerSummary) copies++;
    records.record({ ...event, messageId: response.id }, owner.threadId);
  }
  assert.equal(copies, 1, 'only a changed summary gets a full stream snapshot');
  const replay = records.forThread(owner.threadId)[0];
  assert.equal(replay.complete, true, 'one large summary plus normal text fits the existing reconnect record');
  assert.equal(replay.nextIndex, 516);
  assert.equal(
    outputLayoutExtra(projection).providerSummary?.content,
    summary,
    'cold snapshots retain the complete summary',
  );
});

for (const summary of ['摘要第一行\n摘要第二行\n摘要第三行', '\n\n    intentional indentation\nlast line']) {
  test(`a summary after authored text keeps only its own leading bytes (${JSON.stringify(summary.slice(0, 12))})`, () => {
    const projection = new RoutingMessageOutputProjection(owner);
    const state = { currentMessageId: undefined, partialTextMessageIds: new Set<string>(), thinkingBuffer: '' };
    for (const raw of [
      { type: 'assistant', message: { id: 'body', content: [{ type: 'text', text: '真实正文。' }] } },
      {
        type: 'assistant',
        narration_block_indexes: [0],
        message: { id: 'summary', content: [{ type: 'thinking', thinking: summary }] },
      },
    ]) {
      const mapped = transformClaudeEvent(raw, 'opus', state);
      for (const event of Array.isArray(mapped) ? mapped : mapped ? [mapped] : [])
        if (event.type === 'text') projection.text(event);
    }
    assert.equal(projection.providerSummary()?.content, summary);
    assert.equal(prepareResponseText(projection.snapshot().content, projection, false).content, '真实正文。');
  });
}
