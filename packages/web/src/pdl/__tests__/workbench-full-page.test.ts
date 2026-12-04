// @vitest-environment node
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { runInContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { chatModels } from '../chat-models';
import { scriptSources } from '../runtime';
import type { ChatPort } from '../types';
import { builtinThemes, defaultThemePdl } from './builtin-theme';
import { fixtureData, fixtureInput, fixtureSidebar, fixtureUi } from './chat-fixture';

const { JSDOM, VirtualConsole } = createRequire(import.meta.url)('jsdom');

async function bootTheme(themeId: 'default' | 'v2') {
  const dom = new JSDOM('<!doctype html><div id="app"></div>', {
    url: 'https://pdl.test/',
    runScripts: 'outside-only',
    pretendToBeVisual: true,
    virtualConsole: new VirtualConsole(),
  });
  const w = dom.window;
  const ctx = dom.getInternalVMContext();
  const evalIn = (code: string) => runInContext(code, ctx);
  await new Promise<void>((resolve) => w.document.addEventListener('DOMContentLoaded', resolve, { once: true }));
  w.document.timeline = { currentTime: 0 };
  w.matchMedia = () => ({ matches: false, addEventListener() {} });
  w.CSS = { escape: (s: string) => s, supports: () => true };
  w.HTMLElement.prototype.getAnimations = () => [];
  w.HTMLElement.prototype.showPopover = () => {};
  w.HTMLElement.prototype.hidePopover = () => {};
  w.HTMLElement.prototype.scrollIntoView = () => {};
  const resizeObservers: Array<{ targets: Set<Element>; cb: ResizeObserverCallback }> = [];
  w.ResizeObserver = class {
    #entry: { targets: Set<Element>; cb: ResizeObserverCallback };
    constructor(cb: ResizeObserverCallback) {
      this.#entry = { targets: new Set<Element>(), cb };
      resizeObservers.push(this.#entry);
    }
    observe(target: Element) {
      this.#entry.targets.add(target);
    }
    unobserve(target: Element) {
      this.#entry.targets.delete(target);
    }
    disconnect() {
      this.#entry.targets.clear();
    }
  } as unknown as typeof ResizeObserver;
  w.IntersectionObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof IntersectionObserver;
  const triggerResize = (target: Element) => {
    for (const obs of resizeObservers) {
      if (obs.targets.has(target)) {
        obs.cb([{ target } as ResizeObserverEntry], {} as ResizeObserver);
      }
    }
  };
  w.document.getAnimations = () => [];
  w.document.fonts = { ready: Promise.resolve() };
  w.document.documentElement.style.setProperty('--hold-toast', defaultThemePdl().tokens.base['--hold-toast']);
  const origAppend = w.document.head.appendChild.bind(w.document.head);
  w.document.head.appendChild = ((node: Node) => {
    const tag = (node as Element).tagName;
    if (tag === 'STYLE') return node;
    const out = origAppend(node);
    if (tag === 'SCRIPT' && node.textContent) runInContext(node.textContent, ctx);
    return out;
  }) as typeof w.document.head.appendChild;
  for (const source of scriptSources) {
    runInContext(readFileSync(path.join(process.cwd(), 'public', source), 'utf8'), ctx, { filename: source });
  }

  const data = fixtureData();
  const ui = fixtureUi();
  const sidebar = fixtureSidebar(data);
  const staticGet: Record<string, unknown> = {
    '/api/config/console-themes': { themes: { active: themeId === 'v2' ? 'pkg:v2' : 'sys:1', customs: [] } },
    '/api/config/chat-background': { threads: {} },
    '/api/config/chat-background/images': { images: [] },
    '/api/plugin-manager/plugins': { plugins: [] },
    '/api/plugin-manager/pdl': { fragments: {} },
    '/api/accounts': { providers: [], accounts: [], selection: { members: [] } },
  };
  const get = vi.fn(async (name: string) => {
    if (name in staticGet) return staticGet[name];
    if (name === '/api/console-themes/packages') return { packages: await builtinThemes.list() };
    if (name.startsWith('/api/console-themes/packages/'))
      return builtinThemes.read(name.slice('/api/console-themes/packages/'.length));
    if (name.startsWith('/api/client-accounts')) return { providers: [], accounts: [], selection: { members: [] } };
    return {};
  });

  const port = {
    get threadId() {
      return data.threadId;
    },
    exportReady: Promise.resolve(),
    state: ui,
    needed: vi.fn(),
    get sidebarData() {
      return sidebar;
    },
    get data() {
      return fixtureInput(data);
    },
    get,
    post: vi.fn(async () => ({})),
    file: (p: string) => `/api/file/${p}`,
    attach: vi.fn(),
    action: vi.fn(async () => ({})),
    richRender: vi.fn(),
    terminal: vi.fn(),
    navResize: { min: 200, max: () => 400, width: () => 260, preview: vi.fn(), commit: vi.fn(), reset: vi.fn() },
  } as unknown as ChatPort;

  await w.clowderChat.start(port, chatModels);
  return { w, evalIn, triggerResize };
}

describe('generic page: full layout contract across all PDL containers', () => {
  it('declares universal edge-to-edge flex fill for .vw-page-full while preserving #2170 v2 dialog sizing', () => {
    const pub = path.join(process.cwd(), 'public', 'pdl');
    const workbenchCss = readFileSync(path.join(pub, 'library/css/workbench.css'), 'utf8');
    const blocksCss = readFileSync(path.join(pub, 'library/css/blocks.css'), 'utf8');
    const pageCss = readFileSync(path.join(pub, 'library/css/page.css'), 'utf8');
    const v2Css = readFileSync(path.join(pub, 'themes/v2/components/v2/v2.css'), 'utf8');
    const v2bCss = readFileSync(path.join(pub, 'themes/v2/components/v2/v2b.css'), 'utf8');

    expect(workbenchCss).toContain('.split.wide .panel-body > :not(.vw-page-split, .vw-page-full,');
    expect(workbenchCss).toContain('.pdl-inpanel:has(> .vw-page-full))');
    expect(pageCss).toContain('.page:not(.vw-page-split, .vw-page-full,');

    expect(blocksCss).toContain(
      ':is(.cover-in, .panel-body, .main-col, .main, .float-body, .plugin-float > .scroll, .dialog-body):not(.layer-covered):has(> .vw-page-full.page, > :is(.pdl-inpanel, .page) > .vw-page-full.page, > .layer:not(.layer-covered) > .vw-page-full.page, > .layer:not(.layer-covered) > :is(.pdl-inpanel, .page) > .vw-page-full.page, > .layer:not(.layer-covered) > .layer:not(.layer-covered) > .vw-page-full.page, > .layer:not(.layer-covered) > .layer:not(.layer-covered) > :is(.pdl-inpanel, .page) > .vw-page-full.page) { display: flex; flex-direction: column; position: relative; padding: 0; gap: 0; overflow: hidden; }',
    );
    expect(blocksCss).toContain(
      '.vw-page-full.page { position: relative; flex: 1 1 0; min-block-size: 0; block-size: 100%; inline-size: 100%; max-inline-size: none; margin: 0; padding: 0; gap: 0; display: flex; flex-direction: column; }',
    );
    expect(blocksCss).toContain('.vw-page-full.page > .chat-head { position: absolute; z-index: var(--z-raised);');
    expect(blocksCss).toContain('top: calc(var(--page-gap) + var(--float-stack-y, 0px));');
    expect(blocksCss).toContain('max-width: calc(100% - 2 * var(--page-gap));');
    expect(blocksCss).toContain('max-height: calc(100% - 2 * var(--page-gap));');
    expect(blocksCss).toContain('flex-wrap: wrap; overflow-y: auto; overscroll-behavior: contain; }');
    expect(blocksCss).toContain('.vw-page-full.page > .chat-head > .grow { display: none; }');
    expect(blocksCss).toContain(
      ':is(.back-head, .vw-page-full.page > .chat-head)[data-dragged] { translate: var(--drag-x) var(--drag-y); }',
    );
    expect(blocksCss).toContain(
      ':is(.float-body, .plugin-float > .scroll, .dialog:not(.dialog-viewport, .dialog-fill) > .dialog-body) > .vw-page-full.page { flex: 1 1 auto; block-size: calc(var(--row-h-1) * 14); min-block-size: 0; max-block-size: 100%; }',
    );
    expect(blocksCss).toContain(
      '.vw-page-full.page :is(.vw-widget, .frame.tall) { flex: 1 1 0; min-height: 0; height: auto; border-radius: 0; }',
    );

    expect(v2Css).toContain('.v2-shell .split.wide > .v2-workbench { position:absolute; inset:0; border-left:0; }');
    expect(v2Css).toContain(
      ':root[data-shell="v2"] .vw-page-full.page .v2-frame { flex:1 1 0; min-height:0; height:auto; width:100%; border-radius:0; }',
    );
    expect(v2Css).toContain(':root[data-shell="v2"] .layer-covered { display:block; position:absolute; inset:0; }');

    // Preserve #2170 v2 fill/full/viewport dialog sizing and narrow-screen preview guard
    expect(v2bCss).toContain(
      '[data-shell="v2"] .v2-confirm-dialog.v2-dialog-fill, [data-shell="v2"] .v2-confirm-dialog.v2-dialog-full { display:flex; flex-direction:column; width:calc(100vw - 48px);',
    );
    expect(v2bCss).toContain('@media (min-width: 1024px)');
    expect(v2bCss).toContain(
      '[data-shell="v2"] .v2-confirm-dialog:has(> .v2-dialog-body > .vw-page-full.page) { display:flex; flex-direction:column; padding-bottom:0; }',
    );
    expect(v2bCss).not.toMatch(/:has\(> \.v2-dialog-body > \.vw-page-full\.page\)\s*\{[^}]*(?:width|height)\s*:/);
  });

  for (const themeId of ['default', 'v2'] as const) {
    it(`mounts a page: full view across workbench, main window, cover, float, and dialog (${themeId})`, async () => {
      const { w, evalIn } = await bootTheme(themeId);
      const frameSel = themeId === 'v2' ? 'iframe.v2-frame' : 'iframe.vw-widget';
      evalIn(`
        VM.testFullTab = () => ({});
        PDL_VIEWS['test.wb.full'] = {
          vm: 'testFullTab',
          page: 'full',
          blocks: [
            { type: 'frame', key: 'wb-full', title: 'Full Tab', src: 'https://example.invalid/app', tall: true },
          ],
        };
        const origView = REGION_TABS.panel.view.bind(REGION_TABS.panel);
        REGION_TABS.panel.view = (k) => (k === 'board' ? pdlView('test.wb.full') : origView(k));
        S.panelWide = false;
        ENGINE_PARTS.openTab('panel', 'board');
        render(true);
      `);

      // 1. Workbench side & wide modes
      const panel = w.document.querySelector('aside.panel');
      expect(panel).not.toBeNull();
      expect(panel?.querySelector('.panel-head, [data-testid="v2-workspace-chrome"]')).not.toBeNull();
      expect(panel?.querySelector(`.panel-body > .vw-view.page.vw-page-full ${frameSel}`)).not.toBeNull();

      evalIn(`S.panelWide = true; render(true);`);
      expect(w.document.querySelector('.split.wide > aside.panel')).not.toBeNull();
      expect(
        w.document.querySelector(`.split.wide > aside.panel > .panel-body > .vw-view.page.vw-page-full ${frameSel}`),
      ).not.toBeNull();

      // 2. Main window inside cafe space (.main-col > .layer:not(.layer-covered) > .vw-page-full.page)
      evalIn(`S.panelWide = false; S.panel = null; navOpen({ f: 'node:test.wb.full', into: 'main', push: true });`);
      expect(
        w.document.querySelector(`.main-col > .layer:not(.layer-covered) > .vw-view.page.vw-page-full ${frameSel}`),
      ).not.toBeNull();
      expect(w.document.querySelector('.main-col > .layer:not(.layer-covered) > .back-head')).not.toBeNull();

      // 3. Cover overlay on shell (.cover-in > .vw-page-full.page)
      evalIn(`navBack('main'); navOpen({ f: 'node:test.wb.full', into: 'shell', push: true });`);
      expect(w.document.querySelector(`.cover-in > .vw-view.page.vw-page-full ${frameSel}`)).not.toBeNull();
      expect(w.document.querySelector('.cover-in > .back-head')).not.toBeNull();

      // 4. Floating window (.plugin-float > .scroll > .vw-page-full.page)
      evalIn(`
        navBack('shell');
        PDL_POPUPS['test.float'] = { at: 'corner', exit: ['x'], title: 'Float Full', close: 'close', closeArgs: { path: 's.popOn.testFloat' } };
        POPUPS['test.float'] = () => (S.popOn.testFloat ? floatPanel({ cls: 'plugin-float', title: 'Float Full', pop: 'test.float', body: pdlView('test.wb.full') }) : '');
        S.popOn.testFloat = true;
        render(true);
      `);
      expect(
        w.document.querySelector(`.plugin-float > .scroll > .vw-view.page.vw-page-full ${frameSel}`),
      ).not.toBeNull();

      // 5. Dialogs: fill, viewport without span, and viewport with explicit span: 'full'
      evalIn(`
        S.popOn.testFloat = false;
        PDL_POPUPS['test.dlgFill'] = { at: 'fill', exit: ['x'], focus: true, close: 'close', closeArgs: { path: 's.popOn.testDlgFill' } };
        POPUPS['test.dlgFill'] = () => (S.popOn.testDlgFill ? dialogHtml({ key: 'test.dlgFill', title: 'Fill Dialog', layout: 'fill', body: pdlView('test.wb.full') }) : '');
        PDL_POPUPS['test.dlgVp'] = { at: 'center', exit: ['x'], focus: true, close: 'close', closeArgs: { path: 's.popOn.testDlgVp' } };
        POPUPS['test.dlgVp'] = () => (S.popOn.testDlgVp ? dialogHtml({ key: 'test.dlgVp', title: 'Viewport Dialog', layout: 'viewport', body: pdlView('test.wb.full') }) : '');
        PDL_POPUPS['test.dlgVpFull'] = { at: 'center', exit: ['x'], focus: true, close: 'close', closeArgs: { path: 's.popOn.testDlgVpFull' } };
        POPUPS['test.dlgVpFull'] = () => (S.popOn.testDlgVpFull ? dialogHtml({ key: 'test.dlgVpFull', title: 'Viewport Span Full', layout: 'viewport', span: 'full', body: pdlView('test.wb.full') }) : '');
        S.popOn.testDlgFill = true;
        render(true);
      `);
      expect(
        w.document.querySelector(
          `.dialog:is(.dialog-fill, .v2-dialog-fill) > .dialog-body > .vw-view.page.vw-page-full ${frameSel}`,
        ),
      ).not.toBeNull();

      evalIn(`S.popOn.testDlgFill = false; S.popOn.testDlgVp = true; render(true);`);
      const vpDlg = w.document.querySelector('.dialog:is(.dialog-viewport, .v2-dialog-viewport)');
      expect(vpDlg).not.toBeNull();
      expect(vpDlg?.matches('.dialog-full, .v2-dialog-full')).toBe(false);
      expect(vpDlg?.querySelector(`.dialog-body > .vw-view.page.vw-page-full ${frameSel}`)).not.toBeNull();

      evalIn(`S.popOn.testDlgVp = false; S.popOn.testDlgVpFull = true; render(true);`);
      const vpFullDlg = w.document.querySelector('.dialog:is(.dialog-viewport, .v2-dialog-viewport)');
      expect(vpFullDlg).not.toBeNull();
      expect(vpFullDlg?.matches('.dialog-full, .v2-dialog-full')).toBe(true);
      expect(vpFullDlg?.querySelector(`.dialog-body > .vw-view.page.vw-page-full ${frameSel}`)).not.toBeNull();
    });

    it(`unifies page: full head toolbar and back-head into a draggable floating capsule with persisted position (${themeId})`, async () => {
      const { w, evalIn, triggerResize } = await bootTheme(themeId);
      const frameSel = themeId === 'v2' ? 'iframe.v2-frame' : 'iframe.vw-widget';
      evalIn(`
        VM.testFullFloat = () => ({});
        PDL_VIEWS['test.wb.fullHead'] = {
          vm: 'testFullFloat',
          page: 'full',
          blocks: [
            { type: 'toolbar', variant: 'head', right: [{ type: 'button', icon: 'refresh', iconOnly: true, label: 'Refresh', act: 'noop' }] },
            { type: 'frame', key: 'wb-full-head', title: 'Full Head', src: 'https://example.invalid/app', tall: true },
          ],
        };
        PDL_VIEWS['test.wb.fullHiddenHead'] = {
          vm: 'testFullFloat',
          page: 'full',
          blocks: [
            { type: 'toolbar', variant: 'head', id: 'hidden-head', hidden: true, right: [{ type: 'button', icon: 'refresh', iconOnly: true, label: 'Refresh', act: 'noop' }] },
            { type: 'frame', key: 'wb-full-hidden', title: 'Full Hidden Head', src: 'https://example.invalid/app', tall: true },
          ],
        };
        PDL_VIEWS['test.wb.fullCanvas'] = {
          vm: 'testFullFloat',
          page: 'full',
          blocks: [
            { type: 'frame', key: 'wb-full-canvas', title: 'Full Canvas', src: 'https://example.invalid/app', tall: true },
          ],
        };
      `);

      // 1. page: full with toolbar variant: head folds back + action into .chat-head without floating .back-head
      evalIn(`navOpen({ f: 'node:test.wb.fullHead', into: 'shell', push: true, backLabel: true });`);
      const cover = w.document.querySelector('.cover-in');
      expect(cover).not.toBeNull();
      expect(cover?.querySelector(':scope > .back-head')).toBeNull();
      const capsule = cover?.querySelector('.vw-page-full.page > .chat-head') as HTMLElement | null;
      expect(capsule).not.toBeNull();
      expect(capsule?.querySelector('[data-act="back"]')).not.toBeNull();
      expect(capsule?.querySelector('[data-act="noop"]')).not.toBeNull();
      expect(cover?.querySelector(`.vw-page-full.page ${frameSel}`)).not.toBeNull();

      // 2. Dragging via shared EDGE_DRAG updates --drag-x/--drag-y and persists per-view position across reopen
      capsule?.dispatchEvent(new w.MouseEvent('mousedown', { bubbles: true, button: 0, clientX: 40, clientY: 40 }));
      w.document.dispatchEvent(new w.MouseEvent('mousemove', { bubbles: true, clientX: 160, clientY: 90 }));
      w.document.dispatchEvent(new w.MouseEvent('mouseup', { bubbles: true, clientX: 160, clientY: 90 }));
      expect(capsule?.hasAttribute('data-dragged')).toBe(true);
      expect(capsule?.style.getPropertyValue('--drag-x')).toBe('120px');
      expect(capsule?.style.getPropertyValue('--drag-y')).toBe('50px');

      // 2a. An unrelated render mid-drag must preserve the live offset instead of snapping back to the previously saved one
      capsule?.dispatchEvent(new w.MouseEvent('mousedown', { bubbles: true, button: 0, clientX: 160, clientY: 90 }));
      w.document.dispatchEvent(new w.MouseEvent('mousemove', { bubbles: true, clientX: 210, clientY: 130 }));
      expect(capsule?.style.getPropertyValue('--drag-x')).toBe('170px');
      expect(capsule?.style.getPropertyValue('--drag-y')).toBe('90px');
      evalIn(`render(true);`);
      const midDrag = w.document.querySelector('.cover-in .vw-page-full.page > .chat-head') as HTMLElement | null;
      expect(midDrag?.style.getPropertyValue('--drag-x')).toBe('170px');
      expect(midDrag?.style.getPropertyValue('--drag-y')).toBe('90px');
      w.document.dispatchEvent(new w.MouseEvent('mouseup', { bubbles: true, clientX: 210, clientY: 130 }));
      expect(midDrag?.style.getPropertyValue('--drag-x')).toBe('170px');
      expect(midDrag?.style.getPropertyValue('--drag-y')).toBe('90px');

      evalIn(`navBack('shell'); navOpen({ f: 'node:test.wb.fullHead', into: 'shell', push: true, backLabel: true });`);
      const reopened = w.document.querySelector('.cover-in .vw-page-full.page > .chat-head') as HTMLElement | null;
      expect(reopened?.hasAttribute('data-dragged')).toBe(true);
      expect(reopened?.style.getPropertyValue('--drag-x')).toBe('170px');
      expect(reopened?.style.getPropertyValue('--drag-y')).toBe('90px');

      // 2b. Editable controls inside a full-page head capsule must not be claimed by EDGE_DRAG
      const input = w.document.createElement('input');
      input.type = 'search';
      reopened?.appendChild(input);
      const downEvt = new w.MouseEvent('mousedown', {
        bubbles: true,
        cancelable: true,
        button: 0,
        clientX: 20,
        clientY: 20,
      });
      input.dispatchEvent(downEvt);
      w.document.dispatchEvent(new w.MouseEvent('mousemove', { bubbles: true, clientX: 90, clientY: 80 }));
      w.document.dispatchEvent(new w.MouseEvent('mouseup', { bubbles: true, clientX: 90, clientY: 80 }));
      expect(downEvt.defaultPrevented).toBe(false);
      expect(reopened?.style.getPropertyValue('--drag-x')).toBe('170px');
      expect(reopened?.style.getPropertyValue('--drag-y')).toBe('90px');

      // 2c. Shrinking the full-page container without render() or window resize re-clamps the capsule via ResizeObserver
      const vwFull = w.document.querySelector('.cover-in .vw-page-full.page') as HTMLElement | null;
      expect(vwFull).not.toBeNull();
      if (reopened && vwFull) {
        Object.defineProperty(reopened, 'offsetParent', { configurable: true, get: () => vwFull });
        vwFull.getBoundingClientRect = () =>
          ({ left: 0, top: 0, right: 200, bottom: 400, width: 200, height: 400, x: 0, y: 0, toJSON() {} }) as DOMRect;
        reopened.getBoundingClientRect = () =>
          ({
            left: 12 + 170,
            top: 12 + 90,
            right: 12 + 170 + 80,
            bottom: 12 + 90 + 32,
            width: 80,
            height: 32,
            x: 182,
            y: 102,
            toJSON() {},
          }) as DOMRect;
        triggerResize(vwFull);
        expect(reopened.style.getPropertyValue('--drag-x')).toBe('104px');
        expect(reopened.style.getPropertyValue('--drag-y')).toBe('90px');
      }

      // 2d. A hidden variant: head toolbar must leave BACK.page unconsumed so the visible .back-head fallback renders
      evalIn(
        `navBack('shell'); navOpen({ f: 'node:test.wb.fullHiddenHead', into: 'shell', push: true, backLabel: true });`,
      );
      const hiddenCover = w.document.querySelector('.cover-in');
      expect(hiddenCover?.querySelector(':scope > .back-head [data-act="back"]')).not.toBeNull();
      const hiddenHead = hiddenCover?.querySelector('#hidden-head') as HTMLElement | null;
      expect(hiddenHead?.hidden).toBe(true);
      expect(hiddenHead?.querySelector('[data-act="back"]')).toBeNull();

      // 3. Canvas-only page: full keeps .back-head and shares the exact same EDGE_DRAG + persistence
      evalIn(
        `navBack('shell'); navOpen({ f: 'node:test.wb.fullCanvas', into: 'shell', push: true, backLabel: true });`,
      );
      const backHead = w.document.querySelector('.cover-in > .back-head') as HTMLElement | null;
      expect(backHead).not.toBeNull();
      backHead?.dispatchEvent(new w.MouseEvent('mousedown', { bubbles: true, button: 0, clientX: 30, clientY: 30 }));
      w.document.dispatchEvent(new w.MouseEvent('mousemove', { bubbles: true, clientX: 110, clientY: 70 }));
      w.document.dispatchEvent(new w.MouseEvent('mouseup', { bubbles: true, clientX: 110, clientY: 70 }));
      expect(backHead?.hasAttribute('data-dragged')).toBe(true);
      expect(backHead?.style.getPropertyValue('--drag-x')).toBe('80px');
      expect(backHead?.style.getPropertyValue('--drag-y')).toBe('40px');
    });

    it(`stacks multiple visible head toolbars with independent persisted keys and keeps scrollbar clicks unblocked (${themeId})`, async () => {
      const { w, evalIn } = await bootTheme(themeId);
      evalIn(`
        VM.testMultiHead = () => ({});
        PDL_VIEWS['test.wb.multiHead'] = {
          vm: 'testMultiHead',
          page: 'full',
          blocks: [
            { type: 'toolbar', variant: 'head', items: [{ type: 'button', label: 'First', act: 'noop' }] },
            { type: 'toolbar', variant: 'head', items: [{ type: 'button', label: 'Second', act: 'noop' }] },
            { type: 'frame', key: 'wb-multi-head', title: 'Multi Head', src: 'https://example.invalid/app', tall: true },
          ],
        };
        const origView = REGION_TABS.panel.view.bind(REGION_TABS.panel);
        REGION_TABS.panel.view = (k) => (k === 'board' ? pdlView('test.wb.multiHead') : origView(k));
        ENGINE_PARTS.openTab('panel', 'board');
        render(true);
      `);

      const heads = Array.from(
        w.document.querySelectorAll('aside.panel .vw-page-full.page > .chat-head'),
      ) as HTMLElement[];
      expect(heads).toHaveLength(2);
      const [first, second] = heads;
      first.getBoundingClientRect = () =>
        ({ left: 12, top: 12, right: 92, bottom: 48, width: 80, height: 36, x: 12, y: 12, toJSON() {} }) as DOMRect;
      evalIn(`restoreFullFloatPos();`);
      expect(first.style.getPropertyValue('--float-stack-y')).toBe('');
      expect(second.style.getPropertyValue('--float-stack-y')).toBe('40px');

      // Drag first and second independently; keys must not collide
      first.dispatchEvent(new w.MouseEvent('mousedown', { bubbles: true, button: 0, clientX: 20, clientY: 20 }));
      w.document.dispatchEvent(new w.MouseEvent('mousemove', { bubbles: true, clientX: 60, clientY: 35 }));
      w.document.dispatchEvent(new w.MouseEvent('mouseup', { bubbles: true, clientX: 60, clientY: 35 }));

      second.dispatchEvent(new w.MouseEvent('mousedown', { bubbles: true, button: 0, clientX: 20, clientY: 60 }));
      w.document.dispatchEvent(new w.MouseEvent('mousemove', { bubbles: true, clientX: 110, clientY: 100 }));
      w.document.dispatchEvent(new w.MouseEvent('mouseup', { bubbles: true, clientX: 110, clientY: 100 }));

      expect(first.style.getPropertyValue('--drag-x')).toBe('40px');
      expect(first.style.getPropertyValue('--drag-y')).toBe('15px');
      expect(second.style.getPropertyValue('--drag-x')).toBe('90px');
      expect(second.style.getPropertyValue('--drag-y')).toBe('40px');

      // Re-render preserves both independent saved offsets
      evalIn(`render(true);`);
      const after = Array.from(
        w.document.querySelectorAll('aside.panel .vw-page-full.page > .chat-head'),
      ) as HTMLElement[];
      expect(after[0]?.style.getPropertyValue('--drag-x')).toBe('40px');
      expect(after[0]?.style.getPropertyValue('--drag-y')).toBe('15px');
      expect(after[1]?.style.getPropertyValue('--drag-x')).toBe('90px');
      expect(after[1]?.style.getPropertyValue('--drag-y')).toBe('40px');

      // Clicking the vertical scrollbar track of an overflowing capsule must not start EDGE_DRAG
      const bar = after[0];
      if (bar) {
        Object.defineProperty(bar, 'scrollHeight', { configurable: true, get: () => 242 });
        Object.defineProperty(bar, 'clientHeight', { configurable: true, get: () => 130 });
        Object.defineProperty(bar, 'clientWidth', { configurable: true, get: () => 100 });
        Object.defineProperty(bar, 'clientLeft', { configurable: true, get: () => 0 });
        bar.getBoundingClientRect = () =>
          ({
            left: 10,
            top: 10,
            right: 126,
            bottom: 140,
            width: 116,
            height: 130,
            x: 10,
            y: 10,
            toJSON() {},
          }) as DOMRect;
        const sbEvt = new w.MouseEvent('mousedown', {
          bubbles: true,
          cancelable: true,
          button: 0,
          clientX: 120,
          clientY: 50,
        });
        bar.dispatchEvent(sbEvt);
        expect(sbEvt.defaultPrevented).toBe(false);
      }
    });

    it(`hands off an active drag when a conditional head toolbar is replaced by .back-head (${themeId})`, async () => {
      const { w, evalIn } = await bootTheme(themeId);
      evalIn(`
        S.testCondHeadVisible = true;
        VM.testCondHead = () => ({ showHead: S.testCondHeadVisible });
        PDL_VIEWS['test.wb.condHead'] = {
          vm: 'testCondHead',
          page: 'full',
          blocks: [
            { type: 'toolbar', variant: 'head', when: '$.showHead', right: [{ type: 'button', icon: 'refresh', iconOnly: true, label: 'Refresh', act: 'noop' }] },
            { type: 'frame', key: 'wb-cond-head', title: 'Cond Head', src: 'https://example.invalid/app', tall: true },
          ],
        };
        navOpen({ f: 'node:test.wb.condHead', into: 'shell', push: true, backLabel: true });
      `);

      const capsule = w.document.querySelector('.cover-in .vw-page-full.page > .chat-head') as HTMLElement | null;
      expect(capsule).not.toBeNull();
      capsule?.dispatchEvent(new w.MouseEvent('mousedown', { bubbles: true, button: 0, clientX: 10, clientY: 10 }));
      w.document.dispatchEvent(new w.MouseEvent('mousemove', { bubbles: true, clientX: 40, clientY: 30 }));
      expect(capsule?.style.getPropertyValue('--drag-x')).toBe('30px');
      expect(capsule?.style.getPropertyValue('--drag-y')).toBe('20px');

      // Hide conditional toolbar mid-drag: runtime replaces it with .back-head
      evalIn(`S.testCondHeadVisible = false; render(true);`);
      expect(w.document.querySelector('.cover-in .vw-page-full.page > .chat-head')).toBeNull();
      const replacement = w.document.querySelector('.cover-in > .back-head') as HTMLElement | null;
      expect(replacement).not.toBeNull();
      expect(replacement?.style.getPropertyValue('--drag-x')).toBe('30px');
      expect(replacement?.style.getPropertyValue('--drag-y')).toBe('20px');

      // Continuing the drag to (110, 80) and releasing must move the live .back-head and persist matching coordinates
      w.document.dispatchEvent(new w.MouseEvent('mousemove', { bubbles: true, clientX: 120, clientY: 90 }));
      w.document.dispatchEvent(new w.MouseEvent('mouseup', { bubbles: true, clientX: 120, clientY: 90 }));
      expect(replacement?.style.getPropertyValue('--drag-x')).toBe('110px');
      expect(replacement?.style.getPropertyValue('--drag-y')).toBe('80px');

      evalIn(`navBack('shell'); navOpen({ f: 'node:test.wb.condHead', into: 'shell', push: true, backLabel: true });`);
      const reopenedBack = w.document.querySelector('.cover-in > .back-head') as HTMLElement | null;
      expect(reopenedBack?.style.getPropertyValue('--drag-x')).toBe('110px');
      expect(reopenedBack?.style.getPropertyValue('--drag-y')).toBe('80px');
    });

    it(`wires the packaged builtin.starry view to full-page floating .back-head drag (${themeId})`, async () => {
      const { w, evalIn } = await bootTheme(themeId);
      evalIn(`
        VM.starryFrame = () => ({ src: '/frames/starry' });
        navOpen({ f: 'node:builtin.starry', into: 'shell', push: true, backLabel: true });
      `);

      const cover = w.document.querySelector('.cover-in');
      const vw = cover?.querySelector('.vw-page-full.page[data-view="builtin.starry"]');
      expect(vw).not.toBeNull();
      if (themeId === 'v2') {
        expect(vw?.querySelector('.v2-starry-page > iframe.v2-frame')).not.toBeNull();
      } else {
        expect(vw?.querySelector('iframe.vw-widget')).not.toBeNull();
      }
      const backHead = cover?.querySelector(':scope > .back-head') as HTMLElement | null;
      expect(backHead).not.toBeNull();
      backHead?.dispatchEvent(new w.MouseEvent('mousedown', { bubbles: true, button: 0, clientX: 25, clientY: 25 }));
      w.document.dispatchEvent(new w.MouseEvent('mousemove', { bubbles: true, clientX: 95, clientY: 65 }));
      w.document.dispatchEvent(new w.MouseEvent('mouseup', { bubbles: true, clientX: 95, clientY: 65 }));
      expect(backHead?.hasAttribute('data-dragged')).toBe(true);
      expect(backHead?.style.getPropertyValue('--drag-x')).toBe('70px');
      expect(backHead?.style.getPropertyValue('--drag-y')).toBe('40px');
    });
  }
});
