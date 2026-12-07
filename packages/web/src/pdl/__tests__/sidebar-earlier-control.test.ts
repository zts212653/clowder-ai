import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

function source(path: string) {
  return readFileSync('public/' + path, 'utf8');
}

describe('sidebar history control', () => {
  it.each([
    ['default/i18n/zh/library.json', '还有 175 条更早会话未展开', '展开全部历史', '正在加载…', '展开更早会话'],
    [
      'default/i18n/en/library.json',
      '175 earlier conversations are hidden',
      'Expand all history',
      'Loading…',
      'Expand earlier conversations',
    ],
  ])('shows count, loading and completed states with %s', async (localePath, hint, expand, loading, earlier) => {
    const messages = JSON.parse(source('pdl/themes/' + localePath)).sidebarHistory;
    const snapshot = { hasOlderThreads: true, olderThreadCount: 175, loadingEarlier: false };
    const chatAction = vi.fn(() => {
      snapshot.loadingEarlier = true;
      return Promise.resolve().then(() => {
        snapshot.loadingEarlier = false;
        snapshot.hasOlderThreads = false;
        snapshot.olderThreadCount = 0;
        return true;
      });
    });
    const { html, open } = runInNewContext(
      [
        source('pdl-app/sidebar.js'),
        source('pdl/library/shell.js'),
        source('pdl/library/buttons.js'),
        'sidebarSnapshot = snapshot; bindSidebar();',
        '({ html: sidebarEarlierControl, open: A.sidebarLoadEarlier });',
      ].join('\n'),
      {
        snapshot,
        chatAction,
        S: {},
        CS: {},
        A: {},
        VM: {},
        APP_CLASS: [],
        NAV_RESET: [],
        CT_DRAW: {},
        SET_AFTER: {},
        ENT: { thread: {}, proj: {} },
        FORMS: {},
        INPUTS: {},
        MODALS: {},
        STATE_ROOTS: {},
        CHANGES: {},
        document: { addEventListener() {} },
        onStart() {},
        onRender() {},
        PDL_COMPONENTS: {},
        POPUPS: {},
        ENGINE_PARTS: {},
        LIB_CATALOG: {},
        store: { get: (_key: string, fallback: unknown) => fallback },
        projectionNeeded: null,
        h: String,
        tc: (key: string, count?: number) => (messages[key.split('.')[1]] ?? key).replace('{0}', String(count)),
      },
    ) as { html: () => string; open: () => Promise<void> };

    expect(html()).toContain(hint);
    expect(html()).toContain(expand);
    snapshot.olderThreadCount = 0;
    expect(html()).toContain(earlier);
    snapshot.olderThreadCount = 175;
    const pending = open();
    expect(chatAction).toHaveBeenCalledWith('sidebarLoadEarlier');
    expect(html()).toContain(loading);
    expect(html()).toContain('disabled');
    await pending;
    expect(html()).toBe('');
  });
});
