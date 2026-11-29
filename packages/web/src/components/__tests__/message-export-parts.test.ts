import type { ResolvedMessageSelectionItem, RichCardBlock, RichHtmlWidgetBlock } from '@cat-cafe/shared';
import { expect, it } from 'vitest';
import type { ChatMessage } from '@/stores/chat-types';
import { projectMessagePartsForImage } from '../message-export-parts';

const message: ChatMessage = {
  id: 'source',
  type: 'assistant',
  catId: 'codex61-sol',
  timestamp: 1,
  content: '两件都弄好了：',
  extra: {
    stream: { cliStdout: 'private stdout' },
    rich: {
      v: 1,
      blocks: [
        { id: 'result', kind: 'card', v: 1, title: '审批卡统一结果行' },
        { id: 'quota', kind: 'card', v: 1, title: '额度表 · 本周' },
      ],
    },
  },
};
const base = {
  status: 'available' as const,
  messageId: 'source',
  sourceThreadId: 'test',
  from: { kind: 'agent' as const, catId: 'codex61-sol' },
  timestamp: 1,
};
const card: ResolvedMessageSelectionItem = {
  ...base,
  kind: 'rich_block',
  readableContent: '审批卡统一结果行',
  richBlock: message.extra!.rich!.blocks[0],
};
it('filters a partial image to the resolved body and selected cards without mutating live messages', () => {
  const image = projectMessagePartsForImage(message, [
    { ...base, kind: 'quote', readableContent: '两件都弄好了：' },
    card,
  ]);
  expect(image.extra?.rich?.blocks.map((block) => block.id)).toEqual(['result']);
  expect(image.content).toBe('两件都弄好了：');
  expect(message.extra?.rich?.blocks).toHaveLength(2);
});
it('does not revive body, attachments or CLI for a card-only image', () => {
  const image = projectMessagePartsForImage(message, [card]);
  expect(image.content).toBe('');
  expect(image.contentBlocks).toEqual([]);
  expect(image.extra?.stream).toBeUndefined();
  expect(image.extra?.rich?.blocks.map((block) => block.id)).toEqual(['result']);
});

it('restores the HTML of just the selected widget', () => {
  const selected: RichHtmlWidgetBlock = { id: 'widget-2', kind: 'html_widget', v: 1, html: '<p>已选卡片</p>' };
  const unselected: RichHtmlWidgetBlock = { ...selected, id: 'widget-1', html: '<p>未选卡片</p>' };
  const source: ChatMessage = { ...message, extra: { rich: { v: 1, blocks: [unselected, selected] } } };
  const image = projectMessagePartsForImage(source, [
    {
      ...base,
      kind: 'rich_block',
      readableContent: '已选卡片',
      richBlock: { id: selected.id, kind: 'card', v: 1, title: '已选卡片' },
    },
  ]);
  expect(image.extra?.rich?.blocks).toEqual([selected]);
});

it('uses the resolved read-only projections for actionable cards and interactive choices', () => {
  const passiveCard: RichCardBlock = { id: 'action', kind: 'card', v: 1, title: '状态' };
  const passiveChoice: RichCardBlock = { id: 'choice', kind: 'card', v: 1, title: '操作选择' };
  const source: ChatMessage = {
    ...message,
    extra: {
      rich: {
        v: 1,
        blocks: [
          { ...passiveCard, actions: [{ label: '重试', action: 'retry' }], meta: { kind: 'status' } },
          {
            id: passiveChoice.id,
            kind: 'interactive',
            v: 1,
            interactiveType: 'confirm',
            options: [{ id: 'yes', label: '确认' }],
          },
        ],
      },
    },
  };
  const image = projectMessagePartsForImage(
    source,
    [passiveCard, passiveChoice].map((richBlock) => ({
      ...base,
      kind: 'rich_block',
      readableContent: richBlock.title,
      richBlock,
    })),
  );
  expect(image.extra?.rich?.blocks).toEqual([passiveCard, passiveChoice]);
});
