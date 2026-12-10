// @vitest-environment node
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { runInContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import bundledAgents from '../../../../api/src/domains/plugin/bundled-agent-archive-inputs.json';
import {
  loadMachinePluginCatalog,
  MachineOfficialPluginCatalog,
} from '../../../../api/src/domains/plugin/manager/machine-catalog-provider';
import fallbackTaxonomy from '../../../../api/src/domains/plugin/official-catalog-taxonomy-fallback.json';
import { projectPluginManagerCatalogCandidate } from '../../../../api/src/domains/plugin/manager/plugin-manager-projection';
import type { PluginManagerListItem } from '@cat-cafe/shared';
import { chatModels } from '../chat-models';
import { scriptSources } from '../runtime';
import type { ChatPort } from '../types';
import { builtinThemes, defaultThemePdl } from './builtin-theme';
import { fixtureData, fixtureInput, fixtureSidebar, fixtureUi } from './chat-fixture';
import { fixtureWorkbenchSource, fixtureWorkspace } from './owner-console';
import { settingsInput } from './owner-fixtures';

const { JSDOM } = createRequire(import.meta.url)('jsdom');

async function boot(
  setupApi?: (port: Pick<ChatPort, 'get' | 'post'>) => void,
  plugins: readonly PluginManagerListItem[] = [],
) {
  const dom = new JSDOM('<!doctype html><div id="app"></div>', {
    url: 'https://pdl.test/',
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  const w = dom.window;
  await new Promise<void>((resolve) => w.document.addEventListener('DOMContentLoaded', resolve, { once: true }));
  w.document.documentElement.style.setProperty('--hold-toast', defaultThemePdl().tokens.base['--hold-toast']);
  w.document.timeline = { currentTime: 0 };
  w.matchMedia = () => ({ matches: false, addEventListener() {} });
  w.CSS = { escape: (s: string) => s, supports: () => true };
  w.HTMLElement.prototype.getAnimations = () => [];
  w.HTMLElement.prototype.showPopover = () => {};
  w.HTMLElement.prototype.hidePopover = () => {};
  w.HTMLElement.prototype.scrollIntoView = () => {};
  w.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  w.IntersectionObserver = w.ResizeObserver;
  w.document.getAnimations = () => [];
  w.document.fonts = { ready: Promise.resolve() };
  const context = dom.getInternalVMContext();
  const appendToHead = w.document.head.appendChild.bind(w.document.head);
  w.document.head.appendChild = (node: Node) => {
    if (node.nodeName === 'STYLE') return node;
    const appended = appendToHead(node);
    if (node.nodeName === 'SCRIPT' && node.textContent) runInContext(node.textContent, context);
    return appended;
  };
  for (const source of scriptSources) {
    runInContext(readFileSync(path.join(process.cwd(), 'public', source), 'utf8'), context, { filename: source });
  }

  const data = fixtureData();
  const ui = fixtureUi();
  const workspace = fixtureWorkspace();
  ui.workspace = { workbench: workspace, preview: {}, reviews: { works: workspace.wk, text: { mode: 'render' } } };
  ui.draft = { 'chat-input': data.input };
  const input = fixtureInput(data);
  const port = {
    needed: vi.fn(),
    threadId: data.threadId,
    exportReady: Promise.resolve(),
    state: ui,
    data: {
      ...input,
      project: {
        ...input.project,
        workbench: fixtureWorkbenchSource(data),
        settings: { ...settingsInput(), plugins: { plugins } },
      },
    },
    sidebarData: fixtureSidebar(data),
    action: vi.fn(async (name: string) => (name === 'settingsPluginsRead' ? { plugins } : undefined)),
    get: vi.fn<ChatPort['get']>(async (url) => {
      if (url === '/api/config/console-themes') return { themes: { active: 'sys:1', customs: [] } };
      if (url === '/api/console-themes/packages') return { packages: await builtinThemes.list() };
      if (url.startsWith('/api/console-themes/packages/')) {
        return builtinThemes.read(url.slice('/api/console-themes/packages/'.length));
      }
      if (url === '/api/plugin-manager/plugins') return { plugins: [] };
      if (url === '/api/plugin-manager/pdl') return { fragments: {} };
      if (url === '/api/concierge/confirmations') return { confirmations: [] };
      if (url === '/api/concierge/thread') return { threadId: null };
      if (url === '/api/concierge/work/mentions/last-handling') return { receipt: null };
      if (url === '/api/concierge/work/decisions') {
        return { status: 'available', items: [], page: { offset: 0, limit: 20, hasMore: false } };
      }
      return undefined;
    }),
    post: vi.fn<ChatPort['post']>(async () => undefined),
    file: (value: string) => (value ? new URL(value, 'https://api.test').href : ''),
    richRender: vi.fn(async () => '<math><mi>x</mi></math>'),
    navResize: { width: () => 240, min: 160, max: () => 400 },
    attach: vi.fn(),
    live: () => '',
  };
  setupApi?.(port);
  try {
    await w.clowderChat.start(port, chatModels);
    await w.__settled();
    return { dom, w, port };
  } catch (error) {
    dom.window.close();
    throw error;
  }
}

describe('plugin marketplace', () => {
  it.each([404, 'offline'])('renders seven Agent engines after taxonomy is %s', async (failure) => {
    const catalog = new MachineOfficialPluginCatalog({
      fallbackTaxonomy,
      bundledEntries: bundledAgents.packages.map(({ pluginId, packageName, version, sri, manifest }) => ({
        catalogId: pluginId,
        pluginId,
        packageName,
        version,
        packageDigest: sri,
        distribution: 'bundled',
        archiveUrl: 'builtin://test',
        presentation: { displayName: manifest.name },
      })),
      loadCatalog: async () => {
        throw new Error('Offline catalog');
      },
      validateCatalog: () => ({ valid: false, errors: [] }),
      loadTaxonomy: () =>
        loadMachinePluginCatalog('https://example.test/taxonomy.json', {
          fetchFn: async () => {
            if (failure === 'offline') throw new Error('Offline taxonomy');
            return new Response(null, { status: failure });
          },
        }),
    });
    const snapshot = await catalog.snapshot();
    expect(snapshot.status).toBe('degraded');
    const plugins = snapshot.entries.map((entry) =>
      projectPluginManagerCatalogCandidate(
        { ...entry, displayName: entry.presentation?.displayName ?? entry.pluginId, ownerAuthRequired: false },
        { schemaVersion: 1, packages: [], instances: [] },
      ),
    );
    const { dom, w } = await boot(undefined, plugins);
    try {
      w.eval("S.lang='zh';go('ext')");
      const page = w.document.querySelector('[data-view="page.ext"]') as HTMLElement;
      const agent = Array.from(page.querySelectorAll('button')).find((button) =>
        button.textContent?.includes('Agent 引擎'),
      );
      expect(agent).toBeDefined();
      agent?.click();
      expect(w.eval('VM.ext().category')).toBe('agent');
      const engines = plugins.filter((plugin) => plugin.category === 'agent');
      expect(engines).toHaveLength(7);
      for (const plugin of engines) {
        expect(w.document.querySelector('[data-view="page.ext"]')?.textContent).toContain(plugin.displayName);
      }
      expect(w.eval('VM.ext().groups.flatMap((group) => group.items).length')).toBe(7);
    } finally {
      dom.window.close();
    }
  });

  it('keeps a plugin search open and commits its query during Chinese IME composition', async () => {
    const { dom, w, port } = await boot();
    try {
      w.eval(`
        ENGINE_PARTS.pluginLoad = null;
        const searchPlugin = 'test-ime-search';
        const fragment = {
          inserts: [{
            id: 'search', anchor: 'chat.composer.tools', at: 'inside',
            node: { title: 'Search', icon: 'bookmark', scope: 'page', open: { node: 'testIme.search', as: 'float' } },
          }],
          popups: { testImeSearch: { at: 'trigger', exit: ['outside', 'esc'] } },
          views: {
            'testIme.search': {
              bare: true, popup: 'testImeSearch', sources: {}, blocks: [{
                type: 'search', id: 'ime-query', placeholder: 'Search', value: '$.state.q',
                input: 'plugSet', args: { k: 'q' },
              }],
            },
          },
        };
        S.plugins[searchPlugin] = { installed: true, on: true };
        pdlRegister(fragment, searchPlugin, S.plugins[searchPlugin]);
        A.open({ ref: 'plugin:test-ime-search/search' });
        render(true);
      `);
      const input = w.document.getElementById('ime-query');
      expect(input?.getAttribute('data-input')).toBe('plugSet');
      expect(input.getAttribute('data-plugin')).toBe('test-ime-search');
      expect(input.getAttribute('data-k')).toBe('q');
      input.focus();
      input.dispatchEvent(new w.CompositionEvent('compositionstart', { bubbles: true }));
      input.value = 'ni';
      input.dispatchEvent(new w.InputEvent('input', { data: 'ni', bubbles: true, isComposing: true }));
      for (const key of ['Enter', 'Escape']) {
        input.dispatchEvent(
          new w.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, isComposing: true }),
        );
      }
      expect(w.document.getElementById('ime-query')).toBe(input);
      expect(input.value).toBe('ni');
      expect(w.eval("S.plug['test-ime-search']?.q")).toBeUndefined();
      expect(port.post).not.toHaveBeenCalled();
      input.value = '你';
      input.dispatchEvent(new w.CompositionEvent('compositionend', { data: '你', bubbles: true }));
      expect(w.document.getElementById('ime-query')).toBe(input);
      input.dispatchEvent(new w.InputEvent('input', { data: '你', bubbles: true, isComposing: false }));
      expect(w.eval("S.plug['test-ime-search']?.q")).toBe('你');
      const committed = w.document.getElementById('ime-query');
      expect(committed.value).toBe('你');
      committed.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      expect(w.document.getElementById('ime-query')).toBeNull();
    } finally {
      dom.window.close();
    }
  });

  it.each([
    ['zh', '正在准备基础插件（已完成 1/3）', '部分基础插件还未准备好', '一键重试'],
    ['en', 'Preparing essential plugins (1/3 completed)', 'Some essential plugins are still missing', 'Retry setup'],
  ])(
    'shows and retries initial plugin setup on the %s catalog page',
    async (language, running, failed, retryLabel) => {
      const path = '/api/plugin-manager/initial-setup';
      const pendingRetry = Promise.withResolvers<void>();
      const statuses = ['idle', 'running', 'partial', 'complete'];
      let step = 0;
      const progress = () => ({ status: statuses[step], total: 3, completed: step === 3 ? 3 : 1 });
      const { dom, w, port } = await boot((owner) => {
        const originalRead = owner.get;
        owner.get = (url, params) => {
          if (url === path) return Promise.resolve(progress());
          return originalRead(url, params);
        };
        vi.mocked(owner.post).mockImplementation(async (url) => {
          expect(url).toBe(path + '/retry');
          await pendingRetry.promise;
          step = 3;
          return progress();
        });
      });
      try {
        w.eval('S.lang=' + JSON.stringify(language) + ";go('ext')");
        const text = () => w.document.querySelector('[data-view="page.ext"]')?.textContent;
        const retry = () => w.document.querySelector<HTMLButtonElement>('[data-act="initialPluginSetupRetry"]');
        await vi.waitFor(() => expect(w.eval('VM.ext().setup?.status')).toBe('idle'));
        expect(text()).not.toContain(running);
        expect(retry()).toBeNull();
        step = 1;
        await vi.waitFor(() => expect(text()).toContain(running), { timeout: 4_000 });
        step = 2;
        await vi.waitFor(() => expect(text()).toContain(failed), { timeout: 4_000 });
        expect(retry()?.textContent).toContain(retryLabel);
        const button = retry();
        button?.click();
        button?.click();
        expect(port.post).toHaveBeenCalledTimes(1);
        pendingRetry.resolve();
        await vi.waitFor(() => expect(w.eval('VM.ext().setup?.status')).toBe('complete'));
        expect(text()).not.toContain(failed);
        expect(retry()).toBeNull();
      } finally {
        pendingRetry.resolve();
        dom.window.close();
      }
    },
    20_000,
  );
});
