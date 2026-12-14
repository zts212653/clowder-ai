import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

function source(path: string) {
  return readFileSync('public/' + path, 'utf8');
}

describe('sidebar history control', () => {
  it.each([
    [
      'default/i18n/zh/library.json',
      '展开其余 <span class="num">175</span> 条更早会话',
      '正在加载更早会话…',
      '展开更早会话',
    ],
    [
      'default/i18n/en/library.json',
      'Show <span class="num">175</span> earlier conversations',
      'Loading earlier conversations…',
      'Show earlier conversations',
    ],
  ])('shows count, loading and completed states with %s', async (localePath, counted, loading, earlier) => {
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
    const { html, shell, open } = runInNewContext(
      [
        source('pdl-app/sidebar.js'),
        source('pdl/library/shell.js'),
        source('pdl/library/buttons.js'),
        'sidebarSnapshot = snapshot; bindSidebar();',
        '({ html: sidebarEarlierControl, shell: () => navShell({ scrollId: "cafe-nav-scroll", body: "LIST", foot: "TRASH" }), open: A.sidebarLoadEarlier });',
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
        icon: (name: string) => '<svg data-icon="' + name + '"></svg>',
        regionAttrs: () => '',
        resizeHandle: () => '',
        RESIZERS: { nav: { width: () => 280, min: 180, max: () => 440 } },
        tc: (key: string, count?: number | string) =>
          (messages[key.split('.')[1]] ?? key).replace('{0}', String(count)),
      },
    ) as { html: () => string; shell: () => string; open: () => Promise<void> };

    expect(html()).toContain(counted);
    expect(html()).toContain('class="nav-earlier"');
    expect(shell()).toMatch(
      /id="cafe-nav-scroll">LIST<button[^>]*class="nav-earlier".*?<\/button><\/div><div class="nav-foot">TRASH<\/div>/,
    );
    snapshot.olderThreadCount = 0;
    expect(html()).toContain(earlier);
    snapshot.olderThreadCount = 175;
    const pending = open();
    expect(chatAction).toHaveBeenCalledWith('sidebarLoadEarlier');
    expect(html()).toContain(loading);
    expect(html()).toContain('disabled');
    expect(html()).toContain('aria-busy="true"');
    expect(html()).toContain('data-icon="refresh"');
    await pending;
    expect(html()).toBe('');
  });
});
