import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { expect, it } from 'vitest';

it('keeps home entry DOM identity stable during patchKids and places plugin status after #cafe-nav-scroll', () => {
  const frameSrc = readFileSync('public/pdl/engine/frame.js', 'utf8');
  const shellSrc = readFileSync('public/pdl/library/shell.js', 'utf8');

  expect(shellSrc).toContain(
    `'<div class="nav-scroll scroll"' + (o.scrollId ? ' id="' + o.scrollId + '"' : '') + '>' + o.body + (cafe ? sidebarEarlierControl() : '') + '</div>' + status`,
  );

  let entriesLoad = 'loading';
  const ctx = createContext({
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
    PAGES: {},
    NAV_OVERRIDE: {},
    PDL_COMPONENTS: {},
    PDL_SLOTS: {},
    PDL_VIEWS: {},
    ENGINE_PARTS: {},
    LIB_CATALOG: {},
    NAV: { st: {}, kept: {}, tabs: {} },
    RESIZERS: { nav: { width: () => 280, min: 180, max: () => 440 } },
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
    VM: {
      pluginEntriesLoad: () => entriesLoad,
      cafeNavEarlier: () => null,
    },
    h: (s: unknown) => String(s ?? ''),
    tc: (k: string) => k,
    icon: (name: string) => `<svg data-icon="${name}"></svg>`,
    btn: (label: string) => `<button>${label}</button>`,
    regionAttrs: () => '',
    resizeHandle: () => '',
    integratedPanelToggles: () => null,
    collapsedPanelControls: () => '',
    nodeId: (n: HTMLElement) => n.id || n.dataset?.id || n.dataset?.k || '',
    pdlLayout: () => ({ order: ['rail', 'nav', 'main'] }),
    pdlNodeHidden: () => false,
    pdlKids: () => [],
    pdlEntry: () => null,
    pdlItem: () => '',
    pdlSlot: () => '',
    pvControls: () => '',
    pvBlocks: () => '',
    pv: (x: unknown) => x,
    pvOk: () => true,
    listBar: () => '',
    listWrap: (x: string) => x,
    navItem: () => '',
    pdlCells: () => ({}),
    cellsHtml: () => '',
    space: () => 'cafe',
    root: document.createElement('div'),
    tickless: (x: string) => x,
    scrimSync() {},
    popSnap() {
      return false;
    },
    reuseNodes: () => null,
    reuseApply() {},
    applyTheme() {},
    overlaysRead: () => '',
    bgState: () => ({ planes: {} }),
    pdlTree: () => ({ key: 'root', kids: [] }),
    navStack: () => [{ id: 'L1', f: '@' }],
    navTop: () => ({ id: 'L1', f: '@' }),
    navKeptLayers: () => [],
    navNodeOf: () => null,
    navBackOf: () => null,
    navWith: (_c: string, _l: unknown, fn: () => string) => fn(),
    backIn: (_r: string, _b: unknown, fn: () => string) => fn(),
    navRouteOf: () => null,
    ctGridSync() {},
    ctGridAttr: () => '',
    ctNodes: () => ({}),
    ctNode: () => null,
    ctCoverable: () => false,
    ctPages: () => 'main',
    pdlCtEmpty: () => false,
    panelSpace: () => 'cafe',
  });
  runInContext(frameSrc, ctx);
  runInContext(shellSrc, ctx);

  const liveSlot = document.createElement('div');
  liveSlot.className = 'pdl-slot';
  liveSlot.setAttribute('data-slot', 'nav.cafe');
  const home = document.createElement('button');
  home.type = 'button';
  home.className = 'nav-item';
  home.setAttribute('data-act', 'open');
  home.setAttribute('data-entry', 'home');
  home.textContent = '新对话';
  liveSlot.appendChild(home);

  const nextSlot = document.createElement('div');
  nextSlot.className = 'pdl-slot';
  nextSlot.setAttribute('data-slot', 'nav.cafe');
  nextSlot.innerHTML =
    '<button type="button" class="nav-item" data-act="open" data-entry="plugin:official.memory/workbench">Memory</button>' +
    '<button type="button" class="nav-item" data-act="open" data-entry="home">新对话</button>';

  runInContext('patchKids', ctx)(liveSlot, nextSlot);
  expect(liveSlot.querySelector('[data-entry="home"]')).toBe(home);

  const html = runInContext(
    'navShell({ label: "Nav", title: "My Cafe", scrollId: "cafe-nav-scroll", body: "BODY", foot: "TRASH" })',
    ctx,
  ) as string;
  const wrap = document.createElement('div');
  wrap.innerHTML = html;
  const scroll = wrap.querySelector('#cafe-nav-scroll')!;
  const status = wrap.querySelector('.nav-plugin-status')!;
  const foot = wrap.querySelector('.nav-foot')!;
  expect(scroll.compareDocumentPosition(status) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(status.compareDocumentPosition(foot) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

  entriesLoad = '';
  const htmlReady = runInContext(
    'navShell({ label: "Nav", title: "My Cafe", scrollId: "cafe-nav-scroll", body: "BODY", foot: "TRASH" })',
    ctx,
  ) as string;
  expect(htmlReady).not.toContain('nav-plugin-status');
});
