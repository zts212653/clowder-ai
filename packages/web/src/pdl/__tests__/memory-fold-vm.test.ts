// @vitest-environment node
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { runInContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { scriptSources } from '../runtime';

const { JSDOM, VirtualConsole } = createRequire(import.meta.url)('jsdom');

async function bootApp() {
  const dom = new JSDOM('<!doctype html><div id="app"></div>', {
    url: 'http://console.test/',
    runScripts: 'outside-only',
    pretendToBeVisual: true,
    virtualConsole: new VirtualConsole(),
  });
  const w = dom.window;
  const evaluate = (source: string) => runInContext(source, dom.getInternalVMContext());
  await new Promise<void>((resolve) => w.document.addEventListener('DOMContentLoaded', resolve, { once: true }));
  w.matchMedia = () => ({ matches: false, addEventListener() {} });
  w.CSS = { supports: () => true, escape: (value: string) => value };
  w.requestAnimationFrame = () => 0;
  w.document.timeline = { currentTime: 0 };
  w.document.fonts = { ready: Promise.resolve() };
  w.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  w.IntersectionObserver = w.ResizeObserver;
  for (const script of scriptSources) evaluate(readFileSync(path.join('public', script), 'utf8'));
  return { dom, evaluate };
}

const card = (mid: string, rows: unknown[]) => ({
  id: mid,
  type: 'assistant',
  catId: 'opus55',
  content: '这次提交的 1 项记忆',
  extra: {
    rich: {
      v: 1,
      blocks: [
        {
          kind: 'card',
          v: 1,
          id: `remember_${mid}`,
          title: '这次记忆提交结果',
          meta: { kind: 'memory_group', memoryGroup: { v: 1, groupId: `remember_${mid}`, rows } },
        },
      ],
    },
  },
});
const writeRef = (revision: number, operation: string) => ({
  actorKey: 'cat:opus55',
  requestId: `r${revision}`,
  operation,
  revision,
});
const PAGE = 'F320 账号选择契约';
// 11-26 晚 18:25 那一轮的形状：同一个条目编号先失败一次，再追加、改说明各写进一次（第 5、6 版）。
const messages = [
  { id: 'reply', type: 'assistant', catId: 'opus55', content: '回你的话' },
  card('m1', [{ itemId: 'f320', target: 'matter', statusCode: 400, error: 'invalid_source' }]),
  card('m2', [
    { itemId: 'f320', target: 'matter', statusCode: 200, resultRef: 'matter_1', matterWriteRef: writeRef(5, 'append') },
  ]),
  card('m3', [
    { itemId: 'desc', target: 'matter', statusCode: 200, resultRef: 'matter_1', matterWriteRef: writeRef(6, 'edit') },
  ]),
];
const snapshot = (revision: number, operation: string) => ({
  operation,
  matter: { matterId: 'matter_1', title: PAGE, revision },
  recordedAt: revision,
  entries: [],
});
const read = (mid: string, row: unknown, extra: Record<string, unknown> = {}) => [
  `${mid}:remember_${mid}`,
  { rows: [{ row, ...extra }] },
];
const refs = ['m1', 'm2', 'm3'].map((mid) => ({ mid, blockId: `remember_${mid}`, key: `${mid}:remember_${mid}` }));

describe('memoryFoldVM (You 11-27, option A)', () => {
  it('counts writes and failures from the receipts and names the first page once it is read', async () => {
    const { dom, evaluate } = await bootApp();
    try {
      evaluate(`
        chatDataSnapshot = { chat: { threadId: 't' } };
        chatMessageIndex = new Map(${JSON.stringify(messages)}.map((m) => [m.id, m]));
        globalThis.__records = {};
        projectData = (owner) => (owner === 'sources' ? { records: { memoryGroups: globalThis.__records } } : null);
      `);
      const fold = (refList: unknown) => evaluate(`memoryFoldVM(${JSON.stringify(refList)}, 'reply')`);

      // before anything is read: the counts are already right, the page name waits
      expect(fold(refs)).toMatchObject({
        key: 'memo:reply',
        inPlace: false,
        written: 2,
        failed: 1,
        page: '',
        more: 0,
        load: 'loading',
      });

      const rows = messages
        .slice(1)
        .map((m) => (m as ReturnType<typeof card>).extra.rich.blocks[0].meta.memoryGroup.rows[0]);
      // only the second receipt read so far: the page comes from that receipt, not from a shifted index
      evaluate(
        `globalThis.__records = ${JSON.stringify(Object.fromEntries([read('m2', rows[1], { write: snapshot(5, 'append') })]))}`,
      );
      expect(fold(refs)).toMatchObject({ page: PAGE, load: 'loading' });
      evaluate(
        `globalThis.__records = ${JSON.stringify(
          Object.fromEntries([
            read('m1', rows[0]),
            read('m2', rows[1], { write: snapshot(5, 'append') }),
            read('m3', rows[2], { write: snapshot(6, 'edit') }),
          ]),
        )}`,
      );
      const opened = fold(refs) as { page: string; load: string; rows: { key: string; title: string }[] };
      expect(opened).toMatchObject({ page: PAGE, load: '', more: 0 });
      // keys stay unique although every receipt may number its item the same way
      expect(new Set(opened.rows.map((r) => r.key)).size).toBe(3);
      expect(opened.rows.map((r) => r.title)).toEqual(['', PAGE, PAGE]);

      // 小团团审 #7494：按业务结果分类——状态码 200 但被忽略（stale_ignored）的不算写进；同一个人的两条更正是同一页。
      evaluate(`
        chatMessageIndex.set('stale', ${JSON.stringify(
          card('stale', [{ itemId: 'p', target: 'profile', statusCode: 200, status: 'stale_ignored' }]),
        )});
        chatMessageIndex.set('people', ${JSON.stringify(
          card('people', [
            {
              itemId: 'a',
              target: 'person_revision',
              statusCode: 200,
              status: 'applied',
              personId: 'person_1',
              resultRef: 'claim_1',
            },
            {
              itemId: 'b',
              target: 'person_revision',
              statusCode: 200,
              status: 'applied',
              personId: 'person_1',
              resultRef: 'claim_2',
            },
          ]),
        )});
      `);
      // 守望猫：人物更正被别的更正取代后，HTTP 200 也会回 not_available / conflict，都没写进——按「写进了」的白名单判
      evaluate(`
        chatMessageIndex.set('people-lost', ${JSON.stringify(
          card('people-lost', [
            { itemId: 'gone', target: 'person_revision', statusCode: 200, status: 'not_available' },
            { itemId: 'raced', target: 'person_revision', statusCode: 200, status: 'conflict' },
            { itemId: 'again', target: 'person_revision', statusCode: 200, status: 'replayed', personId: 'person_1' },
          ]),
        )});
        globalThis.__records['people-lost:remember_people-lost'] = { rows: ${JSON.stringify([
          { row: { itemId: 'gone', target: 'person_revision', statusCode: 200, status: 'not_available' } },
          { row: { itemId: 'raced', target: 'person_revision', statusCode: 200, status: 'conflict' } },
        ])} };
      `);
      const ref = (mid: string) => ({ mid, blockId: `remember_${mid}`, key: `${mid}:remember_${mid}` });
      const lost = evaluate(`memoryFoldVM(${JSON.stringify([ref('people-lost')])}, 'reply')`) as {
        written: number;
        failed: number;
        rows: { state: string; error: string }[];
      };
      expect(lost).toMatchObject({ written: 1, failed: 2 });
      // the expanded rows say the same as the line: not written, and why
      expect(lost.rows.map((r) => [r.state, r.error])).toEqual([
        ['refused', 'not_available'],
        ['refused', 'conflict'],
      ]);
      expect(evaluate(`memoryFoldVM(${JSON.stringify([ref('stale')])}, 'reply')`)).toMatchObject({
        written: 0,
        failed: 1,
      });
      expect(evaluate(`memoryFoldVM(${JSON.stringify([ref('people')])}, 'reply')`)).toMatchObject({
        written: 2,
        more: 0,
      });

      // 小团团审 #7494：跳到被收进去的回执时，落到收着它的那一条（回复，或原地那一行的第一张）
      const items = [
        { mid: 'reply', memo: [{ mid: 'm1' }, { mid: 'm2' }], memoFold: { key: 'memo:reply' } },
        { mid: 'm3', memo: [{ mid: 'm3' }, { mid: 'm4' }], memoFold: { key: 'memo:m3' } },
        { mid: 'other' },
      ];
      const carrier = (mid: string) =>
        evaluate(`(memoCarrierOf(${JSON.stringify(items)}, '${mid}') || {}).mid || null`);
      expect(['m2', 'm4', 'm3', 'other', 'missing'].map(carrier)).toEqual(['reply', 'm3', 'm3', null, null]);

      // a receipt that sits in place carries itself first
      expect(evaluate(`memoryFoldVM(${JSON.stringify([refs[0]])}, 'm1')`)).toMatchObject({
        inPlace: true,
        written: 0,
        failed: 1,
      });
    } finally {
      dom.window.close();
    }
  });
});
