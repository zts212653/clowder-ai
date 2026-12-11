import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

const shellSource = readFileSync('public/pdl/library/shell.js', 'utf8');
const sidebarSource = readFileSync('public/pdl-app/sidebar.js', 'utf8');

function button(label: string, o: Record<string, unknown> = {}) {
  return `<button class="${o.cls ?? ''}" data-act="${o.act ?? ''}"${o.data ?? ''} aria-label="${
    o.aria ?? label
  }">${o.icon ? `<i data-icon="${o.icon}"></i>` : ''}${o.iconOnly ? '' : label}</button>`;
}

function shellContext(options: { navExpanded?: boolean; hiddenPlugin?: boolean } = {}) {
  const memoryPage = function memoryPage() {};
  const entry = (id: string) => {
    if (String(id).startsWith('plugin:'))
      return { id, plugin: 'official.memory', title: 'Memory Plugin', open: { page: 'memoryPlugin' } };
    return { id, title: '记忆', open: { page: 'memory', node: 'mem', anchor: 'panel', as: 'beside' } };
  };
  const ctx: Record<string, unknown> = {
    document,
    window,
    CSS,
    Node,
    MutationObserver,
    ResizeObserver: class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
    IntersectionObserver: class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
    requestAnimationFrame: (fn: FrameRequestCallback) => setTimeout(fn, 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    performance,
    getComputedStyle: window.getComputedStyle.bind(window),
    onStart() {},
    onRender() {},
    beforeRender() {},
    A: {},
    STATE_ROOTS: {},
    S: { navOpen: false, layout: 'three', editLayout: false, popOn: {}, popOrder: [] },
    APP_CLASS: [],
    NAV_RESET: [],
    KEY_FNS: [],
    CT_DRAW: {},
    CT_UP: [],
    CT_SHOWN: {},
    POPUPS: {},
    PAGES: { memory: memoryPage, memoryPlugin: memoryPage },
    NAV_OVERRIDE: {},
    PDL_COMPONENTS: {},
    PDL_SLOTS: { 'nav.cafe': { display: 'row' } },
    LIB_CATALOG: {},
    NAV: { st: {}, kept: {}, tabs: {} },
    RESIZERS: { nav: { width: () => 240, min: 160, max: () => 400 } },
    REGION_TABS: {},
    NAV_HIDDEN_CAP: 2,
    DATA_VER: 0,
    LAYER_DOM: {},
    LAYER_SCROLL: new Map(),
    NAV_CTX: null,
    SETTLE: { n: 0 },
    READ_SCOPES: [],
    READ_OWN: null,
    TRACKED: new Map(),
    RENDER_BEFORE: [],
    RENDER_AFTER: [],
    PAINT_SYNC: [],
    REUSE_SEL: '[data-island], [data-stream] > [data-mid]',
    NODE_HTML: new WeakMap(),
    VM: { pluginEntriesLoad: () => '', cafeNavEarlier: () => null },
    tc: (key: string) => (key === 'common.search' ? '搜索' : key),
    h: (value: unknown) => String(value ?? ''),
    icon: (name: string) => `<i data-icon="${name}"></i>`,
    btn: button,
    regionAttrs: () => '',
    resizeHandle: () => '',
    integratedPanelToggles: () => ({
      shown: true,
      navExpanded: !!options.navExpanded,
      workbenchExpanded: false,
      nav: button('list', { act: 'topbarToggleNav', data: ' data-panel-toggle="nav"' }),
      workbench: '',
    }),
    nodeId: (node: HTMLElement) => node.id,
    pdlLayout: () => ({ panelToggles: 'integrated', order: ['rail', 'nav', 'main'] }),
    pdlNodeHidden: (id: string) => !!options.hiddenPlugin && String(id).startsWith('plugin:'),
    pdlKids: (slot: string) => (slot === 'nav.cafe' ? ['memory', 'plugin:official.memory/workbench'] : []),
    pdlEntry: entry,
    pdlWhen: () => true,
    pdlItem: (id: string) => `<button data-act="open" data-entry="${id}">${id}</button>`,
    pdlHeadLabel: (id: string) => id,
    lrSection: (text: string, actions: string, o: Record<string, string> = {}) =>
      `<div class="lr-section-label"${o.attrs ?? ''}>${text}${actions}</div>`,
    argAttrs: (args: Record<string, string>) =>
      Object.entries(args)
        .map(([key, value]) => ` data-${key}="${value}"`)
        .join(''),
    space: () => 'cafe',
    pdlSlot: () => '',
    listBar: () => '',
    listWrap: (x: string) => x,
    navItem: () => '',
    pdlCells: () => ({}),
    cellsHtml: () => '',
    pvControls: () => '',
    pvBlocks: () => '',
    pv: (x: unknown) => x,
    pvOk: () => true,
    pvControl: () => '',
    ENGINE_PARTS: {
      panelToggles: () => ({
        shown: true,
        navExpanded: !!options.navExpanded,
        workbenchExpanded: false,
        nav: button('list', { act: 'topbarToggleNav', data: ' data-panel-toggle="nav"' }),
        workbench: '',
      }),
    },
    pdlLayoutPanelToggles: null,
  };
  const context = createContext(ctx);
  runInContext(shellSource, context, { filename: 'library/shell.js' });
  return { ctx, context };
}

describe('collapsed sidebar search', () => {
  it('keeps an accessible search entry when the sidebar is collapsed', () => {
    const { context } = shellContext({ navExpanded: false });
    const html = runInContext('collapsedPanelControls()', context) as string;
    expect(html).toContain('data-nav-collapsed-search="1"');
    expect(html).toContain('data-act="searchOpen"');
    expect(html).toContain('aria-label="搜索"');
    expect(html).toContain('aria-keyshortcuts="Control+K Meta+K"');
  });

  it('does not duplicate the search entry while the sidebar is expanded', () => {
    const { context } = shellContext({ navExpanded: true });
    const html = runInContext('collapsedPanelControls()', context) as string;
    expect(html).not.toContain('data-nav-collapsed-search');
  });

  it('expands the sidebar and focuses the search field when the entry is activated', () => {
    const focused: string[] = [];
    const CS = { navHidden: true, navFind: false };
    const anchored: string[] = [];
    const context = createContext({
      document,
      window,
      CS,
      S: {},
      A: {},
      VM: {},
      ENT: { thread: {}, group: {}, grouped: {}, proj: {}, tag: {} },
      MODALS: {},
      INPUTS: {},
      CHANGES: {},
      FORMS: {},
      STATE_ROOTS: {},
      SET_AFTER: {},
      NAV_RESET: [],
      store: { get: (_key: string, fallback: unknown) => fallback, set() {} },
      onRender() {},
      tc: (key: string) => key,
      toast() {},
      space: () => 'cafe',
      chatPort: { threadId: 'thread-1' },
      go() {},
      render() {},
      popAnchorAt: (key: string) => anchored.push(key),
      focusField: (id: string) => {
        focused.push(id);
        const input = document.createElement('input');
        input.id = id;
        document.body.append(input);
        input.focus();
      },
      pathSet: (path: string, value: unknown) => {
        if (path === 'cs.navHidden') CS.navHidden = !!value;
      },
    });
    runInContext(sidebarSource, context, { filename: 'pdl-app/sidebar.js' });
    runInContext('bindSidebar()', context);
    runInContext('A.searchOpen({}, null)', context);
    expect(CS.navHidden).toBe(false);
    expect(CS.navFind).toBe(true);
    expect(focused).toEqual(['nav-q']);
    expect(anchored).toEqual(['navFind']);
    expect(document.activeElement?.id).toBe('nav-q');
  });
});

describe('generic navigation dedupe', () => {
  it('keeps one entry per destination and prefers the plugin-provided entry', () => {
    const { context } = shellContext();
    const html = runInContext("navSlot('nav.cafe')", context) as string;
    expect(html).toContain('data-entry="plugin:official.memory/workbench"');
    expect(html).not.toContain('data-entry="memory"');
  });

  it('keeps the static entry when the plugin entry is not active', () => {
    const { context } = shellContext({ hiddenPlugin: true });
    const html = runInContext("navSlot('nav.cafe')", context) as string;
    expect(html).toContain('data-entry="memory"');
    expect(html).not.toContain('data-entry="plugin:official.memory/workbench"');
  });
});
