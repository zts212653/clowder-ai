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

function shellContext(options: { navExpanded?: boolean; hiddenPlugin?: boolean; route?: string } = {}) {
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
    S: {
      navOpen: false,
      layout: 'three',
      editLayout: false,
      popOn: {},
      popOrder: [],
      ...(options.route ? { route: options.route } : {}),
    },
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
      workbench: button('workbench', {
        iconOnly: true,
        icon: 'panelRight',
        act: 'topbarToggleWorkbench',
        data: ' data-panel-toggle="workbench"',
      }),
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
        workbench: button('workbench', {
          iconOnly: true,
          icon: 'panelRight',
          act: 'topbarToggleWorkbench',
          data: ' data-panel-toggle="workbench"',
        }),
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

  it('puts the collapsed nav and search directly in the chat head with the workbench switch at the right', () => {
    const { context } = shellContext({ navExpanded: false, route: 'chat' });
    const controls = runInContext('integratedChatHeadControls()', context) as {
      left: string[];
      right: string[];
    };
    expect(controls.left).toHaveLength(2);
    expect(controls.left[0]).toContain('data-panel-toggle="nav"');
    expect(controls.left[1]).toContain('data-nav-collapsed-search="1"');
    expect(controls.left[1]).toContain('data-act="searchOpen"');
    expect(controls.left[1]).toContain('aria-label="搜索"');
    expect(controls.left[1]).toContain('aria-keyshortcuts="Control+K Meta+K"');
    expect(controls.right).toHaveLength(1);
    expect(controls.right[0]).toContain('data-panel-toggle="workbench"');
    expect(controls.right[0]).toContain('data-act="topbarToggleWorkbench"');
  });

  it('does not add a second controls row to chat and home, and keeps one fallback row elsewhere', () => {
    for (const route of ['chat', 'home']) {
      const { context } = shellContext({ navExpanded: false, route });
      expect(runInContext('collapsedPanelControls()', context)).toBe('');
    }
    const { context } = shellContext({ navExpanded: false, route: 'works' });
    const html = runInContext('collapsedPanelControls()', context) as string;
    expect(html.match(/data-panel-toggle="nav"/g)).toHaveLength(1);
    expect(html.match(/data-nav-collapsed-search/g)).toHaveLength(1);
    expect(html.match(/data-panel-toggle="workbench"/g)).toHaveLength(1);
  });

  it('moves the nav switch to the expanded sidebar head without a duplicate search entry', () => {
    const { context } = shellContext({ navExpanded: true, route: 'chat' });
    const controls = runInContext('integratedChatHeadControls()', context) as {
      left: string[];
      right: string[];
    };
    expect(controls.left).toEqual([]);
    expect(controls.right).toHaveLength(1);
    expect(controls.right[0]).toContain('data-panel-toggle="workbench"');
    expect(runInContext('collapsedPanelControls()', context)).toBe('');
  });

  it('does not duplicate the search entry while the sidebar is expanded', () => {
    const { context } = shellContext({ navExpanded: true });
    const html = runInContext('collapsedPanelControls()', context) as string;
    expect(html).not.toContain('data-nav-collapsed-search');
  });

  it.each(['button', 'shortcut'])('expands and anchors sidebar search before focusing via %s', (trigger) => {
    document.body.replaceChildren();
    const shell = shellContext({ navExpanded: false, route: 'works' });
    const collapsedHtml = runInContext('collapsedPanelControls()', shell.context) as string;
    expect(collapsedHtml).toContain('data-nav-collapsed-search="1"');
    const head = document.createElement('div');
    head.className = 'main-col';
    head.innerHTML = collapsedHtml;
    const collapsedEntry = head.querySelector<HTMLButtonElement>('[data-nav-collapsed-search]');
    expect(collapsedEntry).not.toBeNull();
    const nav = document.createElement('div');
    nav.className = 'nav';
    document.body.append(head, nav);

    const CS = { navHidden: true, navFind: false };
    const events: string[] = [];
    const anchors: {
      key: string;
      selector: string;
      target: Element | null;
      collapsedGone: boolean;
    }[] = [];
    let expandedSearch: HTMLButtonElement | null = null;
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
      render() {
        events.push('render');
        if (expandedSearch) return;
        collapsedEntry?.remove();
        expandedSearch = document.createElement('button');
        expandedSearch.dataset.act = 'searchOpen';
        expandedSearch.setAttribute('aria-label', '搜索');
        nav.append(expandedSearch);
      },
      popAnchorAt: (key: string, selector: string) => {
        events.push('anchor');
        anchors.push({
          key,
          selector,
          target: document.querySelector(selector),
          collapsedGone: !document.body.contains(collapsedEntry),
        });
      },
      focusField: (id: string) => {
        events.push('focus');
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
    if (trigger === 'button') collapsedEntry?.focus();
    context.__entry = trigger === 'button' ? collapsedEntry : null;
    runInContext('A.searchOpen({}, __entry)', context);

    expect(CS.navHidden).toBe(false);
    expect(CS.navFind).toBe(true);
    expect(events).toEqual(['render', 'anchor', 'render', 'focus']);
    expect(anchors).toHaveLength(1);
    expect(anchors[0].key).toBe('navFind');
    expect(anchors[0].selector).toBe('.nav [data-act="searchOpen"]');
    expect(anchors[0].target).toBe(expandedSearch);
    expect(anchors[0].collapsedGone).toBe(true);
    expect(collapsedEntry?.isConnected).toBe(false);
    expect(document.activeElement?.id).toBe('nav-q');
    document.body.replaceChildren();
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
