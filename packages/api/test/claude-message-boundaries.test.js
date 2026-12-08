import assert from 'node:assert/strict';
import { test } from 'node:test';
import './helpers/setup-cat-registry.js';
import { transformClaudeEvent } from '../dist/domains/cats/services/agents/providers/claude-ndjson-parser.js';
import { parseA2AMentions } from '../dist/domains/cats/services/agents/routing/a2a-mentions.js';
import { accumulateTextAggregate } from '../dist/domains/cats/services/agents/text-aggregation.js';

function state() {
  return { currentMessageId: undefined, partialTextMessageIds: new Set(), thinkingBuffer: '' };
}

function collect(events, streamState = state()) {
  let text = '';
  for (const event of events) {
    const output = transformClaudeEvent(event, 'opus', streamState);
    for (const message of Array.isArray(output) ? output : output ? [output] : []) {
      if (message.type === 'text') text = accumulateTextAggregate(text, message.content, message.textMode);
    }
  }
  return text;
}

const start = (id) => ({ type: 'stream_event', event: { type: 'message_start', message: { id } } });
const delta = (text) => ({
  type: 'stream_event',
  event: { type: 'content_block_delta', delta: { type: 'text_delta', text } },
});
const stop = () => ({ type: 'stream_event', event: { type: 'message_stop' } });
const snapshot = (id, content) => ({ type: 'assistant', message: { id, content } });
const textBlock = (text) => ({ type: 'text', text });

test('streamed assistant-message boundary preserves a final line-start handoff', () => {
  const text = collect([start('progress'), delta('等 alpha 就绪：'), stop(), start('final'), delta('@codex\n请处理')]);
  assert.equal(text, '等 alpha 就绪：\n\n@codex\n请处理');
  assert.deepEqual(parseA2AMentions(text, 'opus'), ['codex']);
});

test('token fragments inside one assistant message concatenate without added whitespace', () => {
  const text = collect([start('one'), delta('报告：\n@co'), delta('dex\n请处理')]);
  assert.equal(text, '报告：\n@codex\n请处理');
  assert.deepEqual(parseA2AMentions(text, 'opus'), ['codex']);
});

test('non-streaming snapshots preserve separate messages but not arbitrary block boundaries', () => {
  const text = collect([
    snapshot('progress', [textBlock('进度：')]),
    snapshot('final', [textBlock('@co'), textBlock('dex\n请处理')]),
  ]);
  assert.equal(text, '进度：\n\n@codex\n请处理');
  assert.deepEqual(parseA2AMentions(text, 'opus'), ['codex']);
});

test('a streaming message followed by a non-streaming final message shares the boundary rule', () => {
  const text = collect([start('progress'), delta('进度：'), stop(), snapshot('final', [textBlock('@codex\n请处理')])]);
  assert.equal(text, '进度：\n\n@codex\n请处理');
});

test('final snapshots of already streamed messages neither duplicate text nor add extra paragraphs', () => {
  const text = collect([
    start('progress'),
    delta('进度：'),
    stop(),
    snapshot('progress', [textBlock('进度：')]),
    start('final'),
    delta('@codex\n请处理'),
    stop(),
    snapshot('final', [textBlock('@codex\n请处理')]),
  ]);
  assert.equal(text, '进度：\n\n@codex\n请处理');
});

test('tool-only and thinking-only messages do not produce blank text or a leading paragraph', () => {
  const text = collect([
    snapshot('tool', [{ type: 'tool_use', id: 'tool-1', name: 'bash', input: {} }]),
    snapshot('thinking', [{ type: 'thinking', thinking: '分析' }]),
    snapshot('final', [textBlock('@codex\n请处理')]),
  ]);
  assert.equal(text, '@codex\n请处理');
});

test('an inline mention stays inline; fenced mentions remain non-routable', () => {
  const text = collect([
    snapshot('progress', [textBlock('进度')]),
    snapshot('final', [textBlock('请 @codex 处理\n```\n@codex\n```')]),
  ]);
  assert.deepEqual(parseA2AMentions(text, 'opus'), []);
});

test('known same-message snapshots and legacy id-less text retain their exact text', () => {
  assert.equal(collect([snapshot('one', [textBlock('hel')]), snapshot('one', [textBlock('lo')])]), 'hello');
  assert.equal(collect([snapshot(undefined, [textBlock('hel')]), snapshot(undefined, [textBlock('lo')])]), 'hello');
});

test('suppressed synthetic messages cannot manufacture a new text boundary', () => {
  const text = collect([
    snapshot('one', [textBlock('hel')]),
    {
      type: 'assistant',
      message: { id: 'synthetic', model: '<synthetic>', content: [textBlock('No response requested.')] },
    },
    snapshot('one', [textBlock('lo')]),
  ]);
  assert.equal(text, 'hello');
});

test('id-less legacy events do not invent a boundary from stale known identity', () => {
  assert.equal(
    collect([
      snapshot('first', [textBlock('hel')]),
      snapshot(undefined, [textBlock('lo')]),
      snapshot('last', [textBlock('!')]),
    ]),
    'hello!',
  );
  assert.equal(
    collect([
      snapshot('first', [textBlock('hel')]),
      snapshot('', [textBlock('lo')]),
      snapshot('last', [textBlock('!')]),
    ]),
    'hello!',
  );
});
