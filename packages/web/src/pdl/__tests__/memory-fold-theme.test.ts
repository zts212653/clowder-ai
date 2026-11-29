// @vitest-environment node
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { runInContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { scriptSources } from '../runtime';
import { builtinThemes } from './builtin-theme';

const { JSDOM, VirtualConsole } = createRequire(import.meta.url)('jsdom');

async function bootTheme(themeId: 'default' | 'v2') {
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
  w.document.getAnimations = () => [];
  w.HTMLElement.prototype.getAnimations = () => [];
  w.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  w.IntersectionObserver = w.ResizeObserver;
  for (const script of scriptSources.filter((url) => url.startsWith('/pdl/'))) {
    evaluate(readFileSync(path.join('public', script), 'utf8'));
  }
  evaluate(`pdlPackApply(${JSON.stringify(await builtinThemes.read('default'))})`);
  if (themeId !== 'default') {
    const pack = (await builtinThemes.read(themeId)) as { components: Record<string, { js: string[] }> };
    evaluate(`pdlPackApply(${JSON.stringify(pack)})`);
    for (const comp of Object.values(pack.components)) for (const js of comp.js) evaluate(js);
  }
  return { dom, w, evaluate };
}

const PAGE = 'F320 账号选择契约（#7473，11-26）';
const row = (itemId: string, extra: Record<string, unknown>) => ({
  key: `m:${itemId}`,
  groupKey: `m-${itemId}:remember_${itemId}`,
  itemId,
  target: 'matter',
  canOpen: true,
  open: { target: 'matter', id: 'matter_1', thread: 't' },
  sources: [],
  ...extra,
});
// 11-26 晚真实的一轮：同一页先失败一次，再追加、改说明各写进一次。
const fold = {
  key: 'memo:reply',
  inPlace: false,
  written: 2,
  failed: 1,
  page: PAGE,
  more: 0,
  load: '',
  rows: [
    row('a', { title: '', state: 'refused', error: 'invalid_source', canOpen: false }),
    row('b', { title: PAGE, state: 'applied', write: { op: 'append', revision: 5, at: 1 } }),
    row('c', {
      title: PAGE,
      state: 'applied',
      write: {
        op: 'edit',
        revision: 6,
        at: 2,
        description: {
          mode: 'unified',
          hunks: [
            [
              '',
              [
                ['-', '截至 11-26 09:55 PST 还没加载'],
                ['+', '已加载、已验收'],
              ],
            ],
          ],
        },
        previous: [],
      },
    }),
  ],
};
// 带一项待批的回执留在原处，照旧是一张卡；v2 也要画出它的每一行。
const pendingCard = {
  key: 'held:remember_h',
  blockId: 'remember_h',
  rich: {
    type: 'card.memory_group',
    rk: 'card',
    title: '这次记忆提交结果',
    group: {
      key: 'held:remember_h',
      load: '',
      rows: [row('h', { title: '回复里只放给人的回答', target: 'taste', state: 'pending', canOpen: false })],
    },
  },
};
// 同一晚另一轮：三次都没写进去（not_available / invalid_source），没有回复可挂，原地收着。
const onlyFailed = {
  key: 'memo:stopped',
  inPlace: true,
  written: 0,
  failed: 3,
  page: '',
  more: 0,
  load: '',
  rows: ['x', 'y', 'z'].map((id) =>
    row(id, { title: '', state: 'refused', error: id === 'x' ? 'invalid_source' : 'not_available', canOpen: false }),
  ),
};

describe('memory receipts folded under the reply (You 11-27, option A)', () => {
  for (const themeId of ['default', 'v2'] as const) {
    it(`draws one closed line that names the page and the failure, and lists receipts only when opened (${themeId})`, async () => {
      const { dom, w, evaluate } = await bootTheme(themeId);
      try {
        evaluate(`
          WHO_DATA.member = (id) => ({ id, name: '宪宪', handle: '@opus55', color: '#b4694f' });
          VM.chatStream = () => ({
            items: [
              { kind: 'cat', mid: 'reply', from: 'opus55', html: '<p>两个数我刚现查过。</p>', time: '00:31', memoFold: ${JSON.stringify(fold)} },
              { kind: 'memo', mid: 'stopped', from: 'opus55', html: '', time: '00:33', memoFold: ${JSON.stringify(onlyFailed)} },
              { kind: 'cat', mid: 'held', from: 'opus55', html: '<p>这次提交的 1 项记忆</p>', time: '00:34', embeds: [${JSON.stringify(pendingCard)}] },
            ],
          });
        `);
        const app = w.document.getElementById('app')!;
        const draw = () => {
          app.innerHTML = evaluate('pdlView("chat.stream")');
          return app.textContent ?? '';
        };

        let text = draw();
        expect(text).toContain('两个数我刚现查过');
        expect(text).toContain('记了 2 条');
        expect(text).toContain(PAGE);
        expect(text).toContain('1 次未写入');
        expect(text).toContain('3 次记忆未写入');
        expect(app.querySelectorAll('.dot[data-tone="danger"]').length).toBe(2);
        // closed: the receipts themselves are not drawn
        expect(text).not.toContain('invalid_source');
        expect(text).not.toContain('not_available');
        expect(app.querySelector('[data-act="memoryGroupOpen"]')).toBeNull();

        evaluate(`S.folds['memo:reply'] = true`);
        text = draw();
        expect(text).toContain('invalid_source');
        const opens = [...app.querySelectorAll('[data-act="memoryGroupOpen"]')];
        expect(opens).toHaveLength(2);
        // only the opened fold lists its receipts
        expect(text).not.toContain('not_available');
        // what this write changed is readable in the conversation; an empty "before the correction" list draws nothing
        if (themeId === 'default') evaluate(`S.folds['row:memo:reply'] = 'm:c'`);
        text = draw();
        expect(text).toContain('已加载、已验收');
        expect(text).not.toContain('更正前的内容');
        // a receipt kept in place for a pending approval still lists its rows
        expect(text).toContain('回复里只放给人的回答');

        evaluate(`S.lang = 'en'; S.folds['memo:reply'] = false`);
        text = draw();
        expect(text).toContain('Saved 2');
        expect(text).toContain('1 not saved');
        expect(text).toContain('3 memory writes not saved');
      } finally {
        dom.window.close();
      }
    });
  }
});
