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

async function bootImportConsole(options: { delayLocalSessions?: Promise<void> } = {}) {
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
  w.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  w.IntersectionObserver = w.ResizeObserver;
  w.document.getAnimations = () => [];
  w.document.fonts = { ready: Promise.resolve() };
  w.document.documentElement.style.setProperty('--hold-toast', defaultThemePdl().tokens.base['--hold-toast']);
  const origAppend = w.document.head.appendChild.bind(w.document.head);
  w.document.head.appendChild = ((node: Node) => {
    const tag = (node as Element).tagName;
    if (tag === 'STYLE') return node;
    const out = origAppend(node);
    if (tag === 'SCRIPT' && node.textContent) {
      runInContext(node.textContent, ctx);
    }
    return out;
  }) as typeof w.document.head.appendChild;
  for (const source of scriptSources) {
    runInContext(readFileSync(path.join(process.cwd(), 'public', source), 'utf8'), ctx, { filename: source });
  }

  const data = fixtureData();
  data.cats[0].clientId = 'claude-code';
  data.cats[0].identityProtection = undefined;
  data.cats.push({
    ...data.cats[0],
    id: 'cat-2',
    displayName: '第二只猫',
    nickname: '第二只猫',
    clientId: 'codex',
    identityProtection: undefined,
    mentionPatterns: ['@cat2'],
  });
  const ui = fixtureUi();
  const sidebar = fixtureSidebar(data);

  const get = vi.fn(async (name: string) => {
    if (name === '/api/config/console-themes') return { themes: { active: 'sys:1', customs: [] } };
    if (name === '/api/console-themes/packages') return { packages: await builtinThemes.list() };
    if (name.startsWith('/api/console-themes/packages/'))
      return builtinThemes.read(name.slice('/api/console-themes/packages/'.length));
    if (name === '/api/config/chat-background') return { threads: {} };
    if (name === '/api/config/chat-background/images') return { images: [] };
    if (name === '/api/plugin-manager/plugins') return { plugins: [] };
    if (name === '/api/plugin-manager/pdl') return { fragments: {} };
    if (name === '/api/concierge/confirmations') return { confirmations: [] };
    if (name === '/api/concierge/thread') return { threadId: null };
    if (name === '/api/concierge/work/mentions/last-handling') return { receipt: null };
    if (name.startsWith('/api/client-accounts') || name === '/api/accounts')
      return { providers: [], accounts: [], selection: { members: [] } };
    if (name === '/api/local-sessions') {
      if (options.delayLocalSessions) await options.delayLocalSessions;
      return { catIds: [data.cats[0].id, 'cat-2'] };
    }
    if (name.startsWith('/api/local-sessions/')) {
      return {
        sessions: [
          {
            sessionId: 'sess-1',
            firstPrompt: 'Fix import modal',
            projectPath: '/tmp/repo',
            lastActivityAt: Date.now(),
            alreadyBound: false,
          },
        ],
      };
    }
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
    workspaceXlsxPreviews: vi.fn(),
    navResize: { min: 200, max: () => 400, width: () => 260, preview: vi.fn(), commit: vi.fn(), reset: vi.fn() },
  } as unknown as ChatPort;

  await w.clowderChat.start(port, chatModels);
  return { dom, w, evalIn };
}

describe('import session modal unsaved changes guard (#2404)', () => {
  it('closes immediately on cancel when async defaults are populated without user edits', async () => {
    const { dom, w, evalIn } = await bootImportConsole();
    try {
      await evalIn('A.importOpen()');
      await w.__settled();

      const toolSelect = w.document.getElementById('im-tool') as HTMLSelectElement | null;
      const catSelect = w.document.getElementById('im-cat') as HTMLSelectElement | null;
      expect(toolSelect?.value).toBeTruthy();
      expect(catSelect?.value).toBeTruthy();

      evalIn("popClose('chat.modal')");
      await w.__settled();

      expect(evalIn('S.popConfirm')).toBeFalsy();
      expect(evalIn('CS.modal')).toBeNull();
    } finally {
      await w.__settled();
      dom.window.close();
    }
  }, 30_000);

  it('prompts to confirm discard after the user edits any import field', async () => {
    const cases: Array<{ label: string; edit: (w: Window, evalIn: (code: string) => unknown) => Promise<void> | void }> = [
      {
        label: 'title input',
        edit: (w) => {
          const input = w.document.getElementById('im-title') as HTMLInputElement;
          input.value = 'Custom title';
          input.dispatchEvent(new w.Event('input', { bubbles: true }));
        },
      },
      {
        label: 'source tool select',
        edit: async (w) => {
          const select = w.document.getElementById('im-tool') as HTMLSelectElement;
          const next = [...select.options].find((o) => o.value && o.value !== select.value)?.value;
          expect(next).toBeTruthy();
          select.value = next!;
          select.dispatchEvent(new w.Event('change', { bubbles: true }));
          await (w as unknown as { __settled: () => Promise<void> }).__settled();
        },
      },
      {
        label: 'pin toggle switch',
        edit: (_w, evalIn) => {
          evalIn('CS.modal.pin = true; render(true);');
        },
      },
      {
        label: 'selected session row',
        edit: (_w, evalIn) => {
          evalIn("CS.modal.sel = 'sess-1'; render(true);");
        },
      },
    ];

    for (const tc of cases) {
      const { dom, w, evalIn } = await bootImportConsole();
      try {
        await evalIn('A.importOpen()');
        await w.__settled();

        await tc.edit(w, evalIn);
        await w.__settled();

        evalIn("popClose('chat.modal')");
        await w.__settled();

        expect(evalIn('Boolean(S.popConfirm)'), `expected unsaved confirmation for ${tc.label}`).toBe(true);
        expect(evalIn('Boolean(CS.modal)'), `expected modal to stay open for ${tc.label}`).toBe(true);
      } finally {
        await w.__settled();
        dom.window.close();
      }
    }
  }, 60_000);

  it('preserves dirty state when the user edits before local-sessions resolves', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { dom, w, evalIn } = await bootImportConsole({ delayLocalSessions: gate });
    try {
      const opening = evalIn('A.importOpen()') as Promise<void>;
      await w.__settled();

      const input = w.document.getElementById('im-title') as HTMLInputElement;
      input.value = 'Typed while loading';
      input.dispatchEvent(new w.Event('input', { bubbles: true }));

      release();
      await opening;
      await w.__settled();

      evalIn("popClose('chat.modal')");
      await w.__settled();

      expect(evalIn('Boolean(S.popConfirm)')).toBe(true);
      expect(evalIn('Boolean(CS.modal)')).toBe(true);
    } finally {
      await w.__settled();
      dom.window.close();
    }
  }, 30_000);

  it('closes cleanly when an edit made during load is reverted after defaults fill', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { dom, w, evalIn } = await bootImportConsole({ delayLocalSessions: gate });
    try {
      const opening = evalIn('A.importOpen()') as Promise<void>;
      await w.__settled();

      const input = w.document.getElementById('im-title') as HTMLInputElement;
      input.value = 'Temporary title';
      input.dispatchEvent(new w.Event('input', { bubbles: true }));

      release();
      await opening;
      await w.__settled();

      // Revert the user edit back to its original empty value; defaults filled
      // into #im-tool and #im-cat must not cause a false unsaved-changes prompt.
      const currentInput = w.document.getElementById('im-title') as HTMLInputElement;
      currentInput.value = '';
      currentInput.dispatchEvent(new w.Event('input', { bubbles: true }));
      await w.__settled();

      evalIn("popClose('chat.modal')");
      await w.__settled();

      expect(evalIn('S.popConfirm')).toBeFalsy();
      expect(evalIn('CS.modal')).toBeNull();
    } finally {
      await w.__settled();
      dom.window.close();
    }
  }, 30_000);
});
