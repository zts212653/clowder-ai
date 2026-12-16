import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderElementsText } from '../dist/domains/messaging/envelope.js';

test('plugin rich blocks render their human copy, never a debug placeholder', () => {
  const text = renderElementsText([
    { elementId: 'el-text', kind: 'text', payload: { text: '凭证已签发。' } },
    {
      elementId: 'sample-card-1',
      kind: 'rich_block',
      payload: {
        id: 'sample-card-1',
        kind: 'card',
        v: 1,
        title: '示例凭证',
        bodyMarkdown: 'SAMPLE-2026-99153A4C',
        fields: [{ label: '状态', value: '已签发' }],
      },
    },
  ]);
  assert.match(text, /凭证已签发/);
  assert.match(text, /示例凭证/);
  assert.match(text, /PW-2026-99153A4C/);
  assert.match(text, /状态：已签发/);
  assert.doesNotMatch(text, /\[rich_block:/);
});

test('a plugin rich block without copy contributes no placeholder or blank line', () => {
  const text = renderElementsText([
    { elementId: 'el-text', kind: 'text', payload: { text: '正文' } },
    { elementId: 'media', kind: 'rich_block', payload: { id: 'media', kind: 'media_gallery', v: 1, items: [] } },
  ]);
  assert.equal(text, '正文');
});
