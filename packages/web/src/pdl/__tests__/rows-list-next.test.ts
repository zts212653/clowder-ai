// @vitest-environment node
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

/* 「全部作品」按已知文件名查找：检索词存在时，data-list-next 尾标不许在视口附近自动扫页
   （输入只筛已加载页，零匹配时尾标一直可见，nearView + 滚轮会让它把目录一路读下去），
   ⋯ 手点继续入口保留。auto 字段由 listNextTail 存进 LIST_NEXT，listNextRead 单独看它。 */
function rowsContext() {
  const fired: unknown[] = [];
  const sandbox = createContext({
    LIB_CATALOG: {},
    STREAM_OLDER: {},
    pdlTrack: (o: unknown) => o,
    A: {},
    INPUTS: {},
    S: { folds: {} },
    ioOn: () => {},
    store: { get: () => ({}), set: () => {} },
    PDL_COMPONENTS: {},
    window: { addEventListener: () => {} },
    document: { addEventListener: () => {} },
    h: (s: unknown) => String(s),
    tc: (k: string) => k,
    btn: () => '<button data-act="listNextGo"></button>',
    /* 与 pdl-view.js 的 pvOk 同约：null→true、数组→every、! 前缀取反、数组需非空 */
    pvOk: (w: unknown) => {
      if (w == null) return true;
      const one = (v: unknown) => {
        if (typeof v === 'string' && v[0] === '!') return v !== '!$.q';
        return v !== '$.false';
      };
      return Array.isArray(w) ? w.length > 0 && w.every(one) : one(w);
    },
    pv: (v: unknown) => (typeof v === 'string' && v[0] === '$' ? null : v),
    pvArgsObj: (v?: Record<string, unknown>) => v ?? {},
    actFn: (act: string) => (args: unknown, el?: unknown) => fired.push({ act, args, el }),
    nearView: () => {},
  });
  runInContext(readFileSync('public/pdl/library/rows.js', 'utf8'), sandbox);
  const ctx = sandbox as {
    listNextHtml(declaration: Record<string, unknown>): string;
    listNextTail(key: string, options: Record<string, unknown>): string;
    listNextRead(element: { dataset: { listNext: string }; checkVisibility(): boolean }, near: boolean): void;
    A: { listNextGo(data: { k: string }): void };
  };
  return { ctx, fired };
}

describe('list-next tail auto-advance', () => {
  it('suppresses the near-view read while a filename search is active', () => {
    const { ctx, fired } = rowsContext();
    const el = { dataset: { listNext: 'works-panel' }, checkVisibility: () => true };
    ctx.listNextHtml({
      key: 'works-panel',
      act: 'worksMore',
      when: ['$.hasMore'],
      busy: '$.loadingMore',
      auto: '!$.q',
    });
    ctx.listNextRead(el, true);
    expect(fired).toEqual([]);
  });

  it('keeps near-view read when auto is absent and fires the act for visible enabled tails', () => {
    const { ctx, fired } = rowsContext();
    const el = { dataset: { listNext: 'works-panel' }, checkVisibility: () => true };
    ctx.listNextHtml({ key: 'works-panel', act: 'worksMore', when: ['$.hasMore'] });
    ctx.listNextRead(el, true);
    expect(fired).toEqual([{ act: 'worksMore', args: {}, el }]);
  });

  it('still fires the manual ⋯ continue while auto is suppressed', () => {
    const { ctx, fired } = rowsContext();
    ctx.listNextHtml({ key: 'works-panel', act: 'worksMore', when: ['$.hasMore'], auto: '!$.q' });
    ctx.A.listNextGo({ k: 'works-panel' });
    expect(fired).toEqual([{ act: 'worksMore', args: {}, el: undefined }]);
  });

  it('marks the tail auto-off without disabling the ⋯ button while searching', () => {
    const { ctx, fired } = rowsContext();
    ctx.listNextTail('works-panel', { act: 'worksMore', args: {}, enabled: true, busy: false, auto: false });
    const el = { dataset: { listNext: 'works-panel' }, checkVisibility: () => true };
    ctx.listNextRead(el, true);
    expect(fired).toEqual([]);
    ctx.A.listNextGo({ k: 'works-panel' });
    expect(fired).toHaveLength(1);
  });
});
