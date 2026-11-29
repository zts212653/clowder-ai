import type { RememberGroup } from '@cat-cafe/shared';
import { describe, expect, it } from 'vitest';
import { foldMemoryReceipts, memoryRowPage, summarizeMemoryReceipts } from '@/lib/memory-receipt-fold';
import type { ChatMessage } from '@/stores/chat-types';

// 11-27 You 选 A：不用人批的记忆回执不再一条一条占对话，收进同一轮的回复里；没有回复可挂时原地收成一行。
const user = (id: string): ChatMessage => ({ id, type: 'user', content: '问一句', timestamp: 1 });
const reply = (id: string, turn: string, catId = 'opus55'): ChatMessage => ({
  id,
  type: 'assistant',
  catId,
  content: '回你的话',
  timestamp: 2,
  lifecycle: { kind: 'response', invocationId: turn } as ChatMessage['lifecycle'],
});
const receipt = (id: string, rows: RememberGroup['rows'], turn?: string, catId = 'opus55'): ChatMessage => ({
  id,
  type: 'assistant',
  catId,
  content: `这次提交的 ${rows.length} 项记忆`,
  timestamp: 3,
  extra: {
    rich: {
      v: 1,
      blocks: [
        {
          kind: 'card',
          v: 1,
          id: `remember_${id}`,
          title: '这次记忆提交结果',
          meta: {
            kind: 'memory_group',
            memoryGroup: { v: 1, groupId: `remember_${id}`, rows, turnInvocationId: turn },
          },
        },
      ],
    },
  },
});
const written = [
  { itemId: 'one', target: 'matter' as const, statusCode: 200, resultRef: 'matter_1', status: 'applied' },
];
const failed = [{ itemId: 'one', target: 'matter' as const, statusCode: 404, error: 'not_available' }];
const awaiting = [
  { itemId: 'one', target: 'taste' as const, statusCode: 200, proposalId: 'taste-1', status: 'pending' },
];
const ids = (rows: ChatMessage[]) => rows.map((m) => m.id);

describe('foldMemoryReceipts', () => {
  it('moves every receipt of a turn into that turn’s reply, even when another cat spoke in between', () => {
    const { rows, folds } = foldMemoryReceipts([
      user('u'),
      reply('r', 'turn-1'),
      receipt('m1', failed, 'turn-1'),
      reply('sol', 'turn-sol', 'codex61-sol'),
      receipt('m2', written, 'turn-1'),
      receipt('m3', written, 'turn-1'),
    ]);
    expect(ids(rows)).toEqual(['u', 'r', 'sol']);
    expect(folds.get('r')).toEqual([
      { mid: 'm1', blockId: 'remember_m1' },
      { mid: 'm2', blockId: 'remember_m2' },
      { mid: 'm3', blockId: 'remember_m3' },
    ]);
  });

  it('keeps a card that is waiting for a person’s decision where it is', () => {
    const { rows, folds } = foldMemoryReceipts([reply('r', 'turn-1'), receipt('ask', awaiting, 'turn-1')]);
    expect(ids(rows)).toEqual(['r', 'ask']);
    expect(folds.size).toBe(0);
  });

  it('folds receipts without a visible reply in place, merging a cat’s consecutive ones into one row', () => {
    const { rows, folds } = foldMemoryReceipts([
      user('u'),
      receipt('old1', written),
      receipt('old2', written),
      reply('sol', 'turn-sol', 'codex61-sol'),
      receipt('old3', written),
      receipt('stopped', written, 'turn-gone'),
    ]);
    expect(ids(rows)).toEqual(['u', 'old1', 'sol', 'old3']);
    expect(folds.get('old1')).toEqual([
      { mid: 'old1', blockId: 'remember_old1' },
      { mid: 'old2', blockId: 'remember_old2' },
    ]);
    expect(folds.get('old3')).toEqual([
      { mid: 'old3', blockId: 'remember_old3' },
      { mid: 'stopped', blockId: 'remember_stopped' },
    ]);
  });

  it('does not merge standalone receipts of different cats', () => {
    const { rows } = foldMemoryReceipts([receipt('a', written), receipt('b', written, undefined, 'codex61-sol')]);
    expect(ids(rows)).toEqual(['a', 'b']);
  });

  // 守望猫 #7494 指出：工具一开始就会建出还没有正文的回复（typing），这时回执要先原地收着，有正文了再收进去。
  it('keeps a turn’s receipts in place until its reply has something to show', () => {
    const typing = reply('r', 'turn-1');
    const steps = [user('u'), typing, receipt('m1', written, 'turn-1'), receipt('m2', written, 'turn-1')];
    const early = foldMemoryReceipts(steps, (m) => m.id !== 'r');
    expect(ids(early.rows)).toEqual(['u', 'r', 'm1']);
    expect(early.folds.get('m1')?.map((ref) => ref.mid)).toEqual(['m1', 'm2']);
    const later = foldMemoryReceipts(steps, () => true);
    expect(ids(later.rows)).toEqual(['u', 'r']);
    expect(later.folds.get('r')?.map((ref) => ref.mid)).toEqual(['m1', 'm2']);
  });

  // 小团团审 #7494：正式回复还没正文时继续原地收着，不先贴到中途发言上再跳进回复。
  it('waits in place for the response even when the cat already said something mid-turn', () => {
    const midTurn: ChatMessage = {
      id: 'post',
      type: 'assistant',
      catId: 'opus55',
      content: '中途说一句',
      timestamp: 2,
      extra: { stream: { invocationId: 'turn-1', turnInvocationId: 'turn-1' } },
    };
    const { rows, folds } = foldMemoryReceipts(
      [midTurn, reply('r', 'turn-1'), receipt('m', written, 'turn-1')],
      (m) => m.id !== 'r',
    );
    expect(ids(rows)).toEqual(['post', 'r', 'm']);
    expect([...folds.keys()]).toEqual(['m']);
  });

  it('without a response, joins the turn’s last message, not its first', () => {
    const said = (id: string): ChatMessage => ({
      id,
      type: 'assistant',
      catId: 'opus55',
      content: id,
      timestamp: 2,
      extra: { stream: { invocationId: 'turn-1', turnInvocationId: 'turn-1' } },
    });
    const { folds } = foldMemoryReceipts([said('first'), said('second'), receipt('m', written, 'turn-1')]);
    expect([...folds.keys()]).toEqual(['second']);
  });

  it('attaches to the turn’s response rather than a message the cat posted mid-turn', () => {
    const midTurn: ChatMessage = {
      id: 'post',
      type: 'assistant',
      catId: 'opus55',
      content: '中途说一句',
      timestamp: 2,
      extra: { stream: { invocationId: 'turn-1', turnInvocationId: 'turn-1' } },
    };
    const { folds } = foldMemoryReceipts([midTurn, reply('r', 'turn-1'), receipt('m', written, 'turn-1')]);
    expect([...folds.keys()]).toEqual(['r']);
  });
});

describe('summarizeMemoryReceipts (the folded line, both shells)', () => {
  it('counts writes by business result: an HTTP 200 that wrote nothing is a failure, and every failure shows', () => {
    const summary = summarizeMemoryReceipts([
      receipt('a', [
        ...written,
        { itemId: 'two', target: 'matter', statusCode: 200, resultRef: 'matter_1', status: 'replayed' },
        { itemId: 'three', target: 'matter', statusCode: 200, resultRef: 'matter_2' },
      ]),
      receipt('b', [
        { itemId: 'one', target: 'person_revision', statusCode: 200, status: 'not_available' },
        { itemId: 'two', target: 'person_revision', statusCode: 200, status: 'conflict' },
        {
          itemId: 'three',
          target: 'person_revision',
          statusCode: 200,
          status: 'applied',
          personId: 'p1',
          resultRef: 'c1',
        },
      ]),
      receipt('c', failed),
    ]);
    expect(summary).toMatchObject({ written: 4, failed: 3, pages: ['matter_1', 'matter_2', 'p1'] });
    // every written read is a candidate for the line's name, in order, so one that cannot be read yields the next
    expect(summary.nameCandidates.map((row) => memoryRowPage(row))).toEqual(['matter_1', 'matter_2', 'p1']);
    expect(summary.nameCandidates[0]?.itemId).toBe('one');
  });

  it('two writes to one page count one page but stay two name candidates (each has its own write receipt)', () => {
    const write = (itemId: string, requestId: string) => ({
      itemId,
      target: 'matter' as const,
      statusCode: 200,
      status: 'applied',
      resultRef: 'matter_1',
      matterWriteRef: { actorKey: 'cat:opus55', requestId, operation: 'append' as const, revision: 1 },
    });
    const summary = summarizeMemoryReceipts([receipt('a', [write('one', 'r1'), write('two', 'r2')])]);
    expect(summary.pages).toEqual(['matter_1']);
    expect(summary.nameCandidates.map((row) => row.itemId)).toEqual(['one', 'two']);
  });

  it('a receipt with only failures has no page and no first write', () => {
    expect(summarizeMemoryReceipts([receipt('c', failed)])).toEqual({
      written: 0,
      failed: 1,
      pages: [],
      nameCandidates: [],
    });
  });
});

it('asks whether a reply can host only for turns that wrote a receipt', () => {
  const asked: string[] = [];
  foldMemoryReceipts([reply('r1', 'turn-1'), reply('r2', 'turn-2'), receipt('m', written, 'turn-2')], (message) => {
    asked.push(message.id);
    return true;
  });
  expect(asked).toEqual(['r2']);
});
