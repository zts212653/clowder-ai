// @vitest-environment node
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { runInContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import {
  CHAT_THREAD_ROUTE_EVENT,
  getThreadIdFromPathname,
  pushThreadRouteWithHistory,
} from '@/components/ThreadSidebar/thread-navigation';
import type { ApiSessionIdentity } from '@/utils/api-session-identity';
import { chatModels } from '../chat-models';
import { scriptSources } from '../runtime';
import type { ChatPort } from '../types';
import { builtinThemes, defaultThemePdl } from './builtin-theme';
import { fixtureData, fixtureInput, fixtureSidebar, fixtureUi } from './chat-fixture';

const { JSDOM, VirtualConsole } = createRequire(import.meta.url)('jsdom');

async function bootTheme() {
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
    '/api/config/console-themes': { themes: { active: 'sys:1', customs: [] } },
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

  const portData = fixtureInput(data);
  const port = {
    get threadId() {
      return data.threadId;
    },
    exportReady: Promise.resolve(),
    state: ui,
    needed: vi.fn(),
    sidebarData: sidebar,
    data: portData,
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

  return { w, evalIn, triggerResize, port, data };
}

describe('returning from settings to the conversation space', () => {
  it.each([
    'kept',
    'logout',
    'switched',
    'reauthenticated',
    'deleted',
    'removed',
    'new',
  ])('respects the current route and owner (%s)', async (scenario) => {
    const { w, evalIn, data, port } = await bootTheme();
    const id = data.threadId;
    const path = `/thread/${id}#chat-${id}`;
    let identity: ApiSessionIdentity = { ownerUserId: 'test-owner', generation: 1 };
    port.themeReadScope = { snapshot: () => identity, ensure: async () => {}, subscribe: () => () => {} };
    const thread = vi.fn((next: string) =>
      pushThreadRouteWithHistory(next, {
        history: w.history,
        location: w.location,
        dispatchEvent: (event) => w.dispatchEvent(new w.Event(event.type)),
      }),
    );
    port.action = async (name, args) => {
      if (name === 'thread') thread(args.id);
    };
    w.history.replaceState({}, '', path);
    w.addEventListener(CHAT_THREAD_ROUTE_EVENT, () => {
      data.threadId = getThreadIdFromPathname(w.location.pathname);
      port.data = fixtureInput(data);
      port.sidebarData = fixtureSidebar(data);
      w.clowderChat.update(port);
    });
    try {
      evalIn("spaceOpen('settings'); go('appearance');");
      expect(data.threadId).toBe('default');
      expect(w.location.hash).toBe('#appearance');
      const owners: Record<string, string | null> = {
        logout: null,
        switched: 'other-owner',
        reauthenticated: 'test-owner',
      };
      if (scenario in owners) identity = { ownerUserId: owners[scenario], generation: 2 };
      if (scenario === 'deleted' || scenario === 'removed') {
        data.threads = scenario === 'removed' ? [] : [{ ...data.threads[0], deletedAt: Date.now() }];
        port.sidebarData = fixtureSidebar(data);
        w.clowderChat.update(port);
      }
      if (scenario === 'new') await evalIn('A.newConversation()');
      else evalIn("spaceOpen('cafe')");
      await w.__settled();
      const kept = scenario === 'kept';
      expect(thread).toHaveBeenCalledTimes(kept ? 1 : 0);
      expect(data.threadId).toBe(kept ? id : 'default');
      expect(w.location.pathname + w.location.hash).toBe(kept ? path : '/#home');
    } finally {
      w.close();
    }
  });
});

describe('generic page: full layout contract across all PDL containers', () => {
  it('paints late first history in small batches without deferring older pages or an explicit jump', async () => {
    const { w, evalIn, data, port } = await bootTheme();
    try {
      const publish = (messages: typeof data.messages) => {
        data.messages = messages;
        port.data = fixtureInput(data);
        port.sidebarData = fixtureSidebar(data);
        w.clowderChat.update(port);
      };
      const history = Array.from({ length: 32 }, (_, i) => ({
        ...data.messages[0],
        id: 'late-' + i,
        content: 'Late history ' + i,
        timestamp: data.messages[0].timestamp + i,
      }));
      data.threadId = 'late';
      data.threads = [{ ...data.threads[0], id: data.threadId }];
      publish([]);
      await w.__settled();
      evalIn(`
        window.sizes = [];
        onRender(() => window.sizes.push(document.querySelectorAll('#stream .cafe-m[data-mid]').length));
      `);
      publish(history);
      await w.__settled();
      expect(w.sizes).toEqual([6, 18, 30, 32]);
      const stream = w.document.getElementById('stream');
      expect(stream.querySelector('[data-mid="late-0"]')).toBeTruthy();
      const older = history
        .slice(0, 16)
        .map((row) => ({ ...row, id: 'older-' + row.id, timestamp: row.timestamp - 32 }));
      w.sizes = [];
      publish([...older, ...history]);
      await w.__settled();
      expect(w.sizes).toEqual([32, 48]);
      expect(w.document.getElementById('stream') === stream).toBe(true);
      data.threadId = 'jump';
      data.threads = [{ ...data.threads[0], id: data.threadId }];
      publish([]);
      await w.__settled();
      publish(history.map((row) => ({ ...row, id: 'jump-' + row.id })));
      await new Promise((resolve) => w.requestAnimationFrame(resolve));
      expect(w.document.querySelectorAll('#stream .cafe-m[data-mid]')).toHaveLength(6);
      evalIn("scrollToMessage('jump-late-0', () => {})");
      expect(w.clowderChat.messageJumpPending).toBe(true);
      expect(w.document.querySelectorAll('#stream .cafe-m[data-mid]')).toHaveLength(32);
      await w.__settled();
      expect(w.clowderChat.messageJumpTarget).toBe('jump-late-0');
    } finally {
      w.close();
    }
  });

  it('skips floating toolbar layout reads on ordinary chat renders without a full page', async () => {
    const { w, evalIn } = await bootTheme();
    expect(w.document.querySelector('.vw-page-full.page')).toBeNull();
    const styles = vi.spyOn(w, 'getComputedStyle');
    evalIn('restoreFullFloatPos()');
    expect(styles).not.toHaveBeenCalled();
    w.close();
  });

  it('keeps the natural edge of a reused scroll pane without forcing layout and restores off-edge positions', async () => {
    const { w, evalIn } = await bootTheme();
    const scroll = w.document.querySelector('#cafe-nav-scroll.scroll');
    expect(scroll).toBeTruthy();
    let top = 0;
    const read = vi.fn(() => top);
    const write = vi.fn((value: number) => {
      top = value;
    });
    Object.defineProperty(scroll, 'scrollTop', { configurable: true, get: read, set: write });
    evalIn('anchorKeep(document.getElementById("cafe-nav-scroll"), new Set())');
    expect(read).not.toHaveBeenCalled();
    evalIn('STATE_SNAP = null; render(true)');
    expect(w.document.querySelector('#cafe-nav-scroll')).toBe(scroll);
    expect(write).not.toHaveBeenCalled();
    evalIn('anchorPin(document.querySelector("#cafe-nav-scroll [data-id]")); STATE_SNAP = null; render(true)');
    expect(write).toHaveBeenCalledWith(0);
    top = 32;
    evalIn('STATE_SNAP = null; render(true)');
    expect(write).toHaveBeenCalledWith(32);
    w.close();
  });

  it('declares universal edge-to-edge flex fill for .vw-page-full while preserving #2170 v2 dialog sizing', () => {
    const pub = path.join(process.cwd(), 'public', 'pdl');
    const workbenchCss = readFileSync(path.join(pub, 'library/css/workbench.css'), 'utf8');
    const blocksCss = readFileSync(path.join(pub, 'library/css/blocks.css'), 'utf8');
    const pageCss = readFileSync(path.join(pub, 'library/css/page.css'), 'utf8');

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
    expect(blocksCss).toContain('top: calc(var(--float-edge-y, var(--page-gap)) + var(--float-stack-y, 0px));');
    expect(blocksCss).toContain('left: calc(var(--float-edge-x, var(--page-gap)) + var(--float-stack-x, 0px));');
    expect(blocksCss).toContain('max-width: calc(100% - 2 * var(--float-edge-x, var(--page-gap)));');
    expect(blocksCss).toContain(
      'max-height: var(--float-max-h, calc(100% - 2 * var(--float-edge-y, var(--page-gap))));',
    );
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
  });

  for (const themeId of ['default'] as const) {
    it(`mounts a page: full view across workbench, main window, cover, float, and dialog (${themeId})`, async () => {
      const { w, evalIn } = await bootTheme();
      const frameSel = 'iframe.vw-widget';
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
      const { w, evalIn, triggerResize } = await bootTheme();
      const frameSel = 'iframe.vw-widget';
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
        reopened.getBoundingClientRect = () => {
          const left = 12 + Number.parseFloat(reopened.style.getPropertyValue('--drag-x'));
          const top = 12 + Number.parseFloat(reopened.style.getPropertyValue('--drag-y'));
          return {
            left,
            top,
            right: left + 80,
            bottom: top + 32,
            width: 80,
            height: 32,
            x: left,
            y: top,
            toJSON() {},
          } as DOMRect;
        };
        triggerResize(vwFull);
        expect(reopened.style.getPropertyValue('--drag-x')).toBe('170px');
        await new Promise<void>((resolve) => w.requestAnimationFrame(() => resolve()));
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
      const { w, evalIn } = await bootTheme();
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
      expect(second.style.getPropertyValue('--drag-y')).toBe('80px');

      // Re-render preserves both independent saved offsets
      evalIn(`render(true);`);
      const after = Array.from(
        w.document.querySelectorAll('aside.panel .vw-page-full.page > .chat-head'),
      ) as HTMLElement[];
      expect(after[0]?.style.getPropertyValue('--drag-x')).toBe('40px');
      expect(after[0]?.style.getPropertyValue('--drag-y')).toBe('15px');
      expect(after[1]?.style.getPropertyValue('--drag-x')).toBe('90px');
      expect(after[1]?.style.getPropertyValue('--drag-y')).toBe('80px');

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
      const { w, evalIn } = await bootTheme();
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

    it(`preserves stable per-toolbar persisted positions across conditional removal via clowderChat.update (${themeId})`, async () => {
      const { w, evalIn, port, data } = await bootTheme();
      const pushVote = async (active: boolean) => {
        const project = (port.data.project ?? {}) as Record<string, unknown>;
        port.data = {
          ...port.data,
          project: {
            ...project,
            chatOwners: {
              vote: active
                ? { threadId: data.threadId, value: { question: 'Poll?', status: 'active', votes: {} } }
                : { threadId: data.threadId, value: null },
            },
          },
        };
        w.clowderChat.update(port);
        await new Promise((resolve) => setTimeout(resolve, 40));
      };

      evalIn(`
        VM.testCondMulti = () => ({ voting: !!VM.chatPage().vote });
        PDL_VIEWS['test.wb.condMulti'] = {
          vm: 'testCondMulti',
          page: 'full',
          blocks: [
            { type: 'toolbar', variant: 'head', id: 'barA', when: '$.voting', items: [{ type: 'button', label: 'A', act: 'noop' }] },
            { type: 'toolbar', variant: 'head', id: 'barB', items: [{ type: 'button', label: 'B', act: 'noop' }] },
            { type: 'frame', key: 'wb-cond-multi', title: 'Cond Multi', src: 'https://example.invalid/app', tall: true },
          ],
        };
        const origView = REGION_TABS.panel.view.bind(REGION_TABS.panel);
        REGION_TABS.panel.view = (k) => (k === 'board' ? pdlView('test.wb.condMulti') : origView(k));
        ENGINE_PARTS.openTab('panel', 'board');
        render(true);
      `);
      await pushVote(true);

      const barA = w.document.getElementById('barA') as HTMLElement | null;
      const barB = w.document.getElementById('barB') as HTMLElement | null;
      expect(barA).not.toBeNull();
      expect(barB).not.toBeNull();

      // Drag A to (50, 30) and B to (110, 80)
      barA?.dispatchEvent(new w.MouseEvent('mousedown', { bubbles: true, button: 0, clientX: 10, clientY: 10 }));
      w.document.dispatchEvent(new w.MouseEvent('mousemove', { bubbles: true, clientX: 60, clientY: 40 }));
      w.document.dispatchEvent(new w.MouseEvent('mouseup', { bubbles: true, clientX: 60, clientY: 40 }));

      barB?.dispatchEvent(new w.MouseEvent('mousedown', { bubbles: true, button: 0, clientX: 10, clientY: 10 }));
      w.document.dispatchEvent(new w.MouseEvent('mousemove', { bubbles: true, clientX: 120, clientY: 90 }));
      w.document.dispatchEvent(new w.MouseEvent('mouseup', { bubbles: true, clientX: 120, clientY: 90 }));

      expect(barA?.style.getPropertyValue('--drag-x')).toBe('50px');
      expect(barA?.style.getPropertyValue('--drag-y')).toBe('30px');
      expect(barB?.style.getPropertyValue('--drag-x')).toBe('110px');
      expect(barB?.style.getPropertyValue('--drag-y')).toBe('80px');

      // Remove conditional bar A via official clowderChat.update(port): B must keep (110, 80)
      await pushVote(false);
      expect(w.document.getElementById('barA')).toBeNull();
      const barBOnly = w.document.getElementById('barB') as HTMLElement | null;
      expect(barBOnly?.style.getPropertyValue('--drag-x')).toBe('110px');
      expect(barBOnly?.style.getPropertyValue('--drag-y')).toBe('80px');

      // Drag B by (+20, +10) and restore A: A must stay (50, 30), B must become (130, 90)
      barBOnly?.dispatchEvent(new w.MouseEvent('mousedown', { bubbles: true, button: 0, clientX: 10, clientY: 10 }));
      w.document.dispatchEvent(new w.MouseEvent('mousemove', { bubbles: true, clientX: 30, clientY: 20 }));
      w.document.dispatchEvent(new w.MouseEvent('mouseup', { bubbles: true, clientX: 30, clientY: 20 }));

      await pushVote(true);
      const barARestored = w.document.getElementById('barA') as HTMLElement | null;
      const barBRestored = w.document.getElementById('barB') as HTMLElement | null;
      expect(barARestored?.style.getPropertyValue('--drag-x')).toBe('50px');
      expect(barARestored?.style.getPropertyValue('--drag-y')).toBe('30px');
      expect(barBRestored?.style.getPropertyValue('--drag-x')).toBe('130px');
      expect(barBRestored?.style.getPropertyValue('--drag-y')).toBe('90px');

      const saved = JSON.parse(evalIn(`JSON.stringify(store.get('fullFloatPos', {}))`) as string);
      expect(saved['test.wb.condMulti#barA']).toEqual({ x: 50, y: 30 });
      expect(saved['test.wb.condMulti#barB']).toEqual({ x: 130, y: 90 });
    });

    it.each([
      'cover',
      'main and cover',
    ])(`keeps the drag on the foreground .back-head when all toolbars disappear (mounted in %s, ${themeId})`, async (mounts) => {
      const { w, evalIn, port, data } = await bootTheme();
      const pushVote = async (active: boolean) => {
        const project = (port.data.project ?? {}) as Record<string, unknown>;
        port.data = {
          ...port.data,
          project: {
            ...project,
            chatOwners: {
              vote: active
                ? { threadId: data.threadId, value: { question: 'Poll?', status: 'active', votes: {} } }
                : { threadId: data.threadId, value: null },
            },
          },
        };
        w.clowderChat.update(port);
        await new Promise((resolve) => setTimeout(resolve, 40));
      };

      evalIn(`
        VM.testCondAllOff = () => ({ voting: !!VM.chatPage().vote });
        PDL_VIEWS['test.wb.condAllOff'] = {
          vm: 'testCondAllOff',
          page: 'full',
          blocks: [
            { type: 'toolbar', variant: 'head', id: 'multiA', when: '$.voting', items: [{ type: 'button', label: 'A', act: 'noop' }] },
            { type: 'toolbar', variant: 'head', id: 'multiB', when: '$.voting', items: [{ type: 'button', label: 'B', act: 'noop' }] },
            { type: 'frame', key: 'wb-cond-all-off', title: 'Cond All Off', src: 'https://example.invalid/app', tall: true },
          ],
        };
      `);
      await pushVote(true);
      if (mounts === 'main and cover') {
        evalIn(`navOpen({ f: 'node:test.wb.condAllOff', into: 'main', push: true, backLabel: true });`);
      }
      evalIn(`navOpen({ f: 'node:test.wb.condAllOff', into: 'shell', push: true, backLabel: true });`);
      const coveredPrimary = w.document.querySelector(
        '.layer-covered [data-view="test.wb.condAllOff"] > .chat-head',
      ) as HTMLElement | null;
      if (mounts === 'main and cover') expect(coveredPrimary).not.toBeNull();

      const barA = w.document.querySelector('.cover-in #multiA') as HTMLElement | null;
      const barB = w.document.querySelector('.cover-in #multiB') as HTMLElement | null;
      expect(barA).not.toBeNull();
      expect(barB).not.toBeNull();

      // Give barB its own saved offset first so we can verify it stays intact
      barB?.dispatchEvent(new w.MouseEvent('mousedown', { bubbles: true, button: 0, clientX: 10, clientY: 10 }));
      w.document.dispatchEvent(new w.MouseEvent('mousemove', { bubbles: true, clientX: 90, clientY: 55 }));
      w.document.dispatchEvent(new w.MouseEvent('mouseup', { bubbles: true, clientX: 90, clientY: 55 }));

      // Start dragging primary toolbar barA to (30, 20), then end vote so both toolbars disappear and .back-head mounts
      barA?.dispatchEvent(new w.MouseEvent('mousedown', { bubbles: true, button: 0, clientX: 10, clientY: 10 }));
      w.document.dispatchEvent(new w.MouseEvent('mousemove', { bubbles: true, clientX: 40, clientY: 30 }));
      expect(barA?.style.getPropertyValue('--drag-x')).toBe('30px');
      expect(barA?.style.getPropertyValue('--drag-y')).toBe('20px');

      await pushVote(false);
      expect(w.document.querySelector('.cover-in #multiA')).toBeNull();
      expect(w.document.querySelector('.cover-in #multiB')).toBeNull();
      const backHead = w.document.querySelector('.cover-in > .back-head') as HTMLElement | null;
      expect(backHead).not.toBeNull();
      expect(backHead?.style.getPropertyValue('--drag-x')).toBe('30px');
      expect(backHead?.style.getPropertyValue('--drag-y')).toBe('20px');

      // Continue dragging to (110, 80) and release: .back-head follows and persists under view key while multiA/multiB records remain intact
      w.document.dispatchEvent(new w.MouseEvent('mousemove', { bubbles: true, clientX: 120, clientY: 90 }));
      w.document.dispatchEvent(new w.MouseEvent('mouseup', { bubbles: true, clientX: 120, clientY: 90 }));
      expect(backHead?.style.getPropertyValue('--drag-x')).toBe('110px');
      expect(backHead?.style.getPropertyValue('--drag-y')).toBe('80px');

      if (coveredPrimary) {
        expect(coveredPrimary.isConnected).toBe(true);
        expect([
          coveredPrimary.style.getPropertyValue('--drag-x'),
          coveredPrimary.style.getPropertyValue('--drag-y'),
        ]).not.toEqual(['110px', '80px']);
      }

      const saved = JSON.parse(evalIn(`JSON.stringify(store.get('fullFloatPos', {}))`) as string);
      expect(saved['test.wb.condAllOff']).toEqual({ x: 110, y: 80 });
      expect(saved['test.wb.condAllOff#multiA']).toEqual({ x: 30, y: 20 });
      expect(saved['test.wb.condAllOff#multiB']).toEqual({ x: 80, y: 45 });
    });

    it(`ignores untrusted declaration props for data-head-slot and never splices raw attributes into toolbar HTML (${themeId})`, async () => {
      const { w, evalIn } = await bootTheme();
      const html = evalIn(`
        VM.testSlotInject = () => ({});
        PDL_VIEWS['test.wb.slotInject'] = {
          vm: 'testSlotInject',
          page: 'full',
          blocks: [
            ${''}
            { type: 'toolbar', variant: 'head', id: 'declHead', _headSlotAttr: ' data-injected="2" onmouseover="evil()"', _headSlot: 5, items: [{ type: 'button', label: 'Decl', act: 'noop' }] },
          ],
        };
        pdlView('test.wb.slotInject');
      `) as string;

      expect(html).not.toContain('data-injected');
      expect(html).not.toContain('onclick="evil()"');
      expect(html).not.toContain('onmouseover="evil()"');
      expect(html).not.toContain('data-head-slot=');

      const container = w.document.createElement('div');
      container.innerHTML = html;
      const declEl = container.querySelector('#declHead');
      expect(declEl).not.toBeNull();
      expect(declEl?.hasAttribute('data-injected')).toBe(false);
      expect(declEl?.hasAttribute('data-head-slot')).toBe(false);
    });

    it(`scrolls stacked full-page head toolbars as a group when multiple rows exceed a short container (${themeId})`, async () => {
      const { w, evalIn } = await bootTheme();
      evalIn(`
        VM.testStackScroll = () => ({});
        PDL_VIEWS['test.wb.stackScroll'] = {
          vm: 'testStackScroll',
          page: 'full',
          blocks: [
            { type: 'toolbar', variant: 'head', items: [{ type: 'button', label: 'Row 1', act: 'noop' }] },
            { type: 'toolbar', variant: 'head', items: [{ type: 'button', label: 'Row 2', act: 'noop' }] },
            { type: 'toolbar', variant: 'head', items: [{ type: 'button', label: 'Row 3', act: 'noop' }] },
            { type: 'toolbar', variant: 'head', items: [{ type: 'button', label: 'Row 4', act: 'noop' }] },
            { type: 'frame', key: 'wb-stack-scroll', title: 'Stack Scroll', src: 'https://example.invalid/app', tall: true },
          ],
        };
        const origView = REGION_TABS.panel.view.bind(REGION_TABS.panel);
        REGION_TABS.panel.view = (k) => (k === 'board' ? pdlView('test.wb.stackScroll') : origView(k));
        ENGINE_PARTS.openTab('panel', 'board');
        render(true);
      `);

      const vw = w.document.querySelector('aside.panel .vw-page-full.page') as HTMLElement | null;
      const heads = Array.from(vw?.querySelectorAll(':scope > .chat-head') ?? []) as HTMLElement[];
      expect(heads).toHaveLength(4);
      if (vw) {
        vw.getBoundingClientRect = () =>
          ({ left: 0, top: 0, right: 240, bottom: 110, width: 240, height: 110, x: 0, y: 0, toJSON() {} }) as DOMRect;
        for (const hEl of heads) {
          hEl.getBoundingClientRect = () =>
            ({ left: 8, top: 4, right: 228, bottom: 40, width: 220, height: 36, x: 8, y: 4, toJSON() {} }) as DOMRect;
        }
        evalIn(`restoreFullFloatPos();`);
        // 4 full-width rows (36*4 + 4*3 = 156px) in 102px available height -> maxScroll = 54px
        expect(heads[3]?.style.getPropertyValue('--float-stack-y')).toBe('120px');
        const wheelEvt = new w.WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 80 });
        heads[0]?.dispatchEvent(wheelEvt);
        expect(wheelEvt.defaultPrevented).toBe(true);
        // After scrolling down by maxScroll (54px), row 4 moves up to 120 - 54 = 66px (bottom 66+36+4 = 106 <= 110)
        expect(heads[3]?.style.getPropertyValue('--float-stack-y')).toBe('66px');
      }
    });
  }

  it('renders one launcher row per target and opens that target', async () => {
    const { w, evalIn } = await bootTheme();
    try {
      evalIn(`
        const kids = PDL_SLOTS['panel.tools'].kids;
        const git = kids.find((k) => k.id === 'ws.git');
        const terminal = kids.find((k) => k.id === 'ws.terminal');
        kids.push({ ...git, id: 'ws.git.copy' }, { ...terminal, id: 'ws.terminal.copy' });
        kids.push(
          { id: 'ws.mem.a', title: 'Memory session', icon: 'memory', open: { page: 'memory' } },
          { id: 'ws.mem.b', title: 'Memory session', icon: 'memory', open: { page: 'memory' } },
        );
        PANEL_VIEWS['pg.ws.mem.a'] = ['Memory session', 'memory', '', 'mine', ''];
        PANEL_VIEWS['pg.ws.mem.b'] = ['Memory session', 'memory', '', 'mine', ''];
        S.rtMenu.panel = { off: false, pins: ['git', 'git'], recent: [] };
        pdlEntryReset();
        S.ws.pop = 'launcher';
        render(true);
      `);

      const launcher = w.document.querySelector('.ws-launcher');
      expect(launcher).not.toBeNull();
      const rows = (key: string) => launcher?.querySelectorAll(`[data-act="wsTool"][data-k="${key}"]`) ?? [];
      expect(rows('git')).toHaveLength(1);
      expect(rows('terminal')).toHaveLength(1);
      expect(rows('pg.ws.mem.a')).toHaveLength(1);
      expect(rows('pg.ws.mem.b')).toHaveLength(1);

      const keys = evalIn("rtMenuItems('panel')") as string[];
      expect(keys.filter((key) => key === 'git')).toHaveLength(1);
      expect(keys.filter((key) => key === 'terminal')).toHaveLength(1);
      expect(keys[0]).toBe('git');
      expect(keys.filter((key) => key.startsWith('pg.ws.mem.'))).toHaveLength(2);

      rows('git')[0]?.dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
      await w.__settled();
      expect(evalIn("navTabCur('panel')")).toBe('git');
      expect(w.document.querySelector('aside.panel.ws .panel-body')?.getAttribute('data-lc')).toBe(
        evalIn("navTabKey('panel', 'git')"),
      );
      expect(w.document.querySelector('aside.panel.ws .ws-chip[aria-selected="true"]')?.getAttribute('data-okey')).toBe(
        'git',
      );

      evalIn("ENGINE_PARTS.openTab('panel', 'pg.ws.mem.a')");
      expect(evalIn("navTabCur('panel')")).toBe('pg.ws.mem.a');
      evalIn("ENGINE_PARTS.openTab('panel', 'pg.ws.mem.b')");
      expect(evalIn("navTabCur('panel')")).toBe('pg.ws.mem.b');
      const openKeys = evalIn("navTabs('panel').list.map(function (t) { return t.k; })") as string[];
      expect(openKeys).toEqual(expect.arrayContaining(['pg.ws.mem.a', 'pg.ws.mem.b']));
    } finally {
      w.close();
    }
  });

  it('draws one home-recent row per target from stale duplicate records and one actionable identity per open tab', async () => {
    const { w, evalIn } = await bootTheme();
    try {
      evalIn(`
        S.rtMenu.panel = { off: false, pins: ['git'], recent: ['git', 'git', 'terminal', 'git'] };
        pdlEntryReset();
        const host = document.createElement('div');
        host.className = 'r7-recent-host';
        host.innerHTML = rtHomeRecent('panel');
        document.body.appendChild(host);
      `);
      // Shipped theme markup: stale duplicate recent records still draw one visit button per key.
      const themeRows = (key: string) =>
        w.document.querySelectorAll(`.r7-recent-host [data-act="open"][data-k="${key}"]`);
      expect(themeRows('git')).toHaveLength(1);
      expect(themeRows('terminal')).toHaveLength(1);

      // A frozen/imported revision can wrap the host hooks, so the host renderer is the fallback path.
      evalIn('VM.ynTools = function () { return {}; };');
      const box = w.document.createElement('div');
      box.className = 'r7-fallback';
      box.innerHTML = evalIn("rtHomeRecent('panel')") as string;
      w.document.body.appendChild(box);
      const recentRows = (key: string) => box.querySelectorAll(`[data-act="wsTool"][data-k="${key}"]`);
      expect(recentRows('git')).toHaveLength(1);
      expect(recentRows('terminal')).toHaveLength(1);
      // The row container carries data-k for tool dragging and the pin is a directional (data-op) auxiliary;
      // only the head keeps the main data-act + data-k open protocol.
      const row = recentRows('git')[0]?.closest('.lr');
      expect(row?.querySelectorAll('[data-act="wsTool"][data-k="git"]')).toHaveLength(1);
      expect(row?.querySelectorAll('[data-op="itemPin"][data-k="git"]')).toHaveLength(1);
      expect(row?.querySelectorAll('[data-act]:not([data-op])[data-k="git"]')).toHaveLength(1);
      recentRows('git')[0]?.dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
      await w.__settled();
      expect(evalIn("navTabCur('panel')")).toBe('git');

      const chip = w.document.querySelector('.ws-chip[data-okey="git"]');
      expect(chip).not.toBeNull();
      expect(chip?.hasAttribute('data-k')).toBe(false);
      const shows = chip?.querySelectorAll('[data-act="tab"][data-op="show"][data-k="git"]') ?? [];
      expect(shows).toHaveLength(1);
      expect(chip?.querySelectorAll('[data-op="pin"][data-k="git"]')).toHaveLength(1);
      expect(chip?.querySelectorAll('[data-op="close"][data-k="git"]')).toHaveLength(1);
      (shows[0] as HTMLElement | undefined)?.dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
      await w.__settled();
      expect(evalIn("navTabCur('panel')")).toBe('git');
    } finally {
      w.close();
    }
  });
});
