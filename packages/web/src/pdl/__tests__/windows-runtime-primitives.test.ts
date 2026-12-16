// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

const library = (path: string) => readFileSync('public/pdl/library/' + path, 'utf8');

function setup() {
  const afterRender: Array<() => void> = [];
  const host = document.createElement('div');
  const drawer = { open: true };
  const context = createContext({
    document: { addEventListener() {}, querySelectorAll: host.querySelectorAll.bind(host) },
    window: { addEventListener() {} },
    A: {},
    S: { folds: {} },
    INPUTS: {},
    LIB_CATALOG: {},
    PDL_COMPONENTS: {},
    POPUPS: {},
    TAB_OPS: {},
    RT_CLOSED: [],
    EDGE_DRAG: [],
    ENGINE_PARTS: {},
    CT_DRAW: { panel: { open: () => drawer.open, closed: () => !drawer.open } },
    REGION_TABS: { panel: { menu: () => ['tool'], title: () => 'Tool', icon: () => 'file', badge: () => false } },
    rtCfg: () => ({ stripe: { label: 'Tools', itemAct: 'open' }, tools: 'workspace' }),
    PANEL_VIEWS: { tool: ['Tool', 'file', '', 'tools'] },
    WS_GROUPS: [['tools', 'Tools']],
    pdlEntry: () => ({ open: { node: 'tool' } }),
    pdlKids: () => ['workspace-tool'],
    argAttrs: () => '',
    OWN: {},
    treeIn() {},
    STATE_ROOTS: {},
    LOCAL_NORM: [],
    treeMatch() {},
    store: { get: (_key: string, fallback: unknown) => fallback },
    pdlTrack: (value: unknown) => value,
    nearView() {},
    ioOn() {},
    VIEWPORT: {},
    space: () => 'cafe',
    panelSpace: () => 'cafe',
    pvOk: () => true,
    onRender: (callback: () => void) => afterRender.push(callback),
    h: (value: unknown) => String(value).replaceAll('<', '&lt;').replaceAll('>', '&gt;'),
    tc: (key: string, value?: string) => (key === 'fold.moreHtml' ? value + ' more' : key),
    icon: (name: string) => '<svg data-icon="' + name + '"></svg>',
  });
  for (const file of ['rows.js', 'fold.js', 'tabs.js']) runInContext(library(file), context, { filename: file });
  return {
    host,
    drawer,
    draw: (expression: string) => runInContext(expression, context) as string,
    rendered: () =>
      afterRender.forEach((callback) => {
        callback();
      }),
  };
}

describe('Windows PDL primitives', () => {
  it('marks only the current menu item with a decorative check', () => {
    const context = createContext({
      PDL_COMPONENTS: {},
      ENGINE_PARTS: {},
      h: String,
      actAttrs: () => '',
      scrollRows: () => '',
      toastHtml() {},
      undoBar() {},
      copyFlash() {},
      engineBack() {},
      mdLite() {},
    });
    for (const file of ['icons.js', 'overlays.js']) runInContext(library(file), context, { filename: file });
    const host = document.createElement('div');
    host.innerHTML = runInContext(
      "menuHtml({ items: [{ label: 'Current project', sub: '/project', cur: true }, { label: 'Other folder' }] })",
      context,
    );
    const [current, other] = [...host.querySelectorAll('[role="menuitem"]')];
    expect(current.getAttribute('aria-current')).toBe('true');
    expect(current.querySelector('.menu-current[data-i="check"][aria-hidden="true"]')).not.toBeNull();
    expect(other.querySelector('.menu-current')).toBeNull();
  });

  it('keeps the mention outside the time and row actions swap while retaining the second row', () => {
    const { host, draw } = setup();
    host.innerHTML = draw(
      "lrow({ layout:'item', title:'Current conversation', sub:'Replied', aside:['13:15', '@co-creator'], actsHtml:'<button>More</button>', swap:true })",
    );

    expect(host.querySelector('.lr-sub')?.textContent).toBe('Replied');
    expect(host.querySelector('.lr-aside > .lr-aside-b')?.textContent).toBe('@co-creator');
    expect(host.querySelector('.lr-aside-swap > .lr-aside-t.swap-d')?.textContent).toBe('13:15');
    expect(host.querySelector('.lr-aside-swap > .lr-acts')?.textContent).toBe('More');
    const style = document.createElement('style');
    style.textContent = library('css/rows.css');
    document.head.append(style);
    document.body.append(host);
    try {
      expect(getComputedStyle(host.querySelector('.lr-aside-swap > .swap-d')!).pointerEvents).toBe('none');
      expect(getComputedStyle(host.querySelector('.lr-aside-swap > .lr-acts')!).zIndex).toBe('1');
    } finally {
      host.remove();
      style.remove();
    }
  });

  it('preserves the visual number styles and exposes a plain collapse label and tooltip', () => {
    const { host, draw } = setup();
    host.innerHTML = draw("secMoreTg('group', false, 12)");
    const button = host.querySelector('button');

    expect(button?.querySelector('.num')?.textContent).toBe('12');
    expect(button?.getAttribute('aria-label')).toBe('12 more');
    expect(button?.dataset.tip).toBe('12 more');
    host.innerHTML = draw("secMoreTg('group', true, 12)");
    expect(host.querySelector('button')?.getAttribute('aria-label')).toBe('common.collapse');
  });

  it('reveals the active tab on mount, activation and reopening without jumping on unrelated renders', () => {
    const { host, rendered } = setup();
    host.innerHTML =
      '<div class="ws-strip" data-ocontainer="tabs.panel">' +
      '<div class="ws-chip" data-okey="one" aria-selected="true"></div>' +
      '<div class="ws-chip" data-okey="two" aria-selected="false"></div></div>';
    const [first, next] = [...host.querySelectorAll<HTMLElement>('.ws-chip')];
    first.scrollIntoView = vi.fn();
    next.scrollIntoView = vi.fn();

    rendered();
    rendered();
    expect(first.scrollIntoView).toHaveBeenCalledTimes(1);
    expect(first.scrollIntoView).toHaveBeenCalledWith({ block: 'nearest', inline: 'nearest' });
    first.setAttribute('aria-selected', 'false');
    next.setAttribute('aria-selected', 'true');
    rendered();
    expect(next.scrollIntoView).toHaveBeenCalledTimes(1);

    const strip = host.children[0];
    strip.remove();
    rendered();
    host.append(strip);
    rendered();
    expect(next.scrollIntoView).toHaveBeenCalledTimes(2);
  });

  it('never emits a floating tool stripe while the workspace drawer is open', () => {
    const { drawer, draw } = setup();
    expect(draw("rtStripe('panel')")).toBe('');
    drawer.open = false;
    expect(draw("rtStripe('panel')")).toContain('class="rt-stripe"');
  });

  it('keeps the app-wide toggles above both fixed-width and narrow drawer layouts', () => {
    const shell = library('css/shell.css');
    const responsive = library('css/responsive.css');
    expect(shell).toMatch(/\.app:has\(> \.app-topbar\)\s*\{[^}]*grid-template-rows:\s*auto minmax\(0,\s*1fr\)/);
    expect(shell).toMatch(/\.app-topbar\s*\{[^}]*grid-column:\s*1\s*\/\s*-1/);
    expect(responsive).toMatch(
      /\.app:has\(> \.app-topbar\)[^{}]*\.nav[^{}]*\.panel[^{}]*\{[^{}]*top:\s*var\(--app-topbar-h\)/,
    );
  });

  it('shows an inset focus outline on the earlier conversations button', () => {
    expect(library('css/shell.css')).toMatch(
      /\.nav-earlier:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--focus\)[^}]*outline-offset:\s*-2px/,
    );
  });

  it('only enables standard scrollbar theming where WebKit scrollbars cannot be styled', () => {
    for (const content of [library('css/stream.css'), readFileSync('src/app/console-shell.css', 'utf8')]) {
      expect(content).toMatch(
        /@supports not selector\(::-webkit-scrollbar\)\s*\{\s*[^{}]+\{[^{}]+scrollbar-width:\s*thin/,
      );
      expect(content.match(/scrollbar-width:\s*thin/g)).toHaveLength(1);
      expect(content).toMatch(/::-webkit-scrollbar\s*\{\s*width:\s*6px;\s*height:\s*6px;/);
      expect(content).toMatch(/::-webkit-scrollbar-button\s*\{\s*display:\s*none;/);
    }
  });
});
