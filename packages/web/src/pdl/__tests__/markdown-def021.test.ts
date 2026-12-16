// @vitest-environment jsdom
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

const PDL_DIR = path.resolve(process.cwd(), 'public/pdl');

function bootPdlLibrary() {
  const loadOrder = JSON.parse(readFileSync(path.join(PDL_DIR, 'load-order.json'), 'utf8')) as {
    scripts: string[];
  };
  const sandbox: Record<string, unknown> = {
    window,
    document,
    NodeFilter: window.NodeFilter,
    Element: window.Element,
    HTMLElement: window.HTMLElement,
    Node: window.Node,
    URL,
    localStorage,
    console,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0),
    cancelAnimationFrame: clearTimeout,
    ResizeObserver: window.ResizeObserver,
    MutationObserver: window.MutationObserver,
    getComputedStyle: window.getComputedStyle.bind(window),
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  };
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  const ctx = vm.createContext(sandbox);
  for (const script of loadOrder.scripts) {
    const full = path.join(PDL_DIR, script);
    vm.runInContext(readFileSync(full, 'utf8'), ctx, { filename: full });
  }
  return ctx;
}

describe('chat Markdown defects (DEF-021)', () => {
  // The library installs delegated click handlers on the shared document.
  const ctx = bootPdlLibrary();

  it('renders GFM strikethrough but keeps single and numeric ranges literal', () => {
    const host = document.createElement('div');
    host.innerHTML = vm.runInContext(`mdLite('删除线 ~~strike~~ 与区间 10~20、600~900，单个 ~ 不动。')`, ctx) as string;
    const del = Array.from(host.querySelectorAll('del'));
    expect(del.map((node) => node.textContent)).toEqual(['strike']);
    const text = host.textContent ?? '';
    expect(text).toContain('10~20');
    expect(text).toContain('600~900');
    expect(text).toContain('单个 ~ 不动');
  });

  it('opens same-origin plugin pages in the workbench page preview instead of a new window', () => {
    const host = document.createElement('div');
    host.innerHTML = vm.runInContext(
      `mdLite('可打开右侧工作台预览，或直接打开 [HTML 凭证](/api/plugins/official.paas-easter-egg/credential/v1?threadId=t1)。')`,
      ctx,
    ) as string;
    const button = host.querySelector<HTMLButtonElement>('button[data-act="previewUrl"]');
    expect(button?.dataset.v).toBe('/api/plugins/official.paas-easter-egg/credential/v1?threadId=t1');
    expect(host.querySelector('a.md-ext')).toBeNull();
    expect(host.querySelector('button[data-act="fileOpen"]')).toBeNull();
    // External pages keep opening outside the app, and other same-origin API routes
    // (which may be JSON) stay ordinary navigation links.
    const externalHost = document.createElement('div');
    externalHost.innerHTML = vm.runInContext(`mdLite('[docs](https://example.com/docs)')`, ctx) as string;
    const external = externalHost.querySelector<HTMLAnchorElement>('a.md-ext');
    expect(external?.getAttribute('href')).toBe('https://example.com/docs');
    expect(external?.getAttribute('target')).toBe('_blank');
    const apiHost = document.createElement('div');
    apiHost.innerHTML = vm.runInContext(`mdLite('[status](/api/health)')`, ctx) as string;
    expect(apiHost.querySelector<HTMLAnchorElement>('a.md-ext')?.getAttribute('href')).toBe('/api/health');
    // Actual workspace paths still use the file-open action.
    const fileHost = document.createElement('div');
    fileHost.innerHTML = vm.runInContext(`mdLite('[sample](/workspace/docs/sample.md)')`, ctx) as string;
    expect(fileHost.querySelector('button[data-act="fileOpen"]')).not.toBeNull();
  });

  it.each([
    'fulfilled',
    'rejected',
  ])('puts an accessible copy button on a code block and copies the raw code text (%s)', async (outcome) => {
    const write = Promise.withResolvers<void>();
    const writeText = vi.fn<(text: string) => Promise<void>>(() => write.promise);
    ctx.navigator = { clipboard: { writeText } };
    const copy = vi.spyOn(ctx, 'copyText');
    const host = document.createElement('div');
    document.body.appendChild(host);
    try {
      host.innerHTML = vm.runInContext(
        'mdLite(\'```js\\nconst UAT_OK = 1;\\nconsole.log("markdown block");\\n```\')',
        ctx,
      ) as string;
      const code = host.querySelector('.md > pre code');
      const button = host.querySelector<HTMLButtonElement>('.md > pre button[data-act="copyCode"]');
      expect(code?.textContent).toBe('const UAT_OK = 1;\nconsole.log("markdown block");');
      assert(button instanceof HTMLButtonElement);
      expect(host.querySelector('.md > pre button[data-act="copyCode"]')).toBe(button);
      expect(button.getAttribute('aria-label')).toBeTruthy();

      button.click();
      expect(writeText).toHaveBeenCalledExactlyOnceWith(code?.textContent);
      expect(copy).toHaveBeenCalledTimes(1);
      expect(button.hasAttribute('data-copied')).toBe(false);
      const completion = copy.mock.results[0].value;
      if (outcome === 'fulfilled') {
        write.resolve();
        await expect(completion).resolves.toBe(true);
        expect(button.hasAttribute('data-copied')).toBe(true);
      } else {
        write.reject(new Error('Clipboard access denied'));
        await expect(completion).resolves.toBe(false);
        expect(button.hasAttribute('data-copied')).toBe(false);
        expect(vm.runInContext('S.toast', ctx)).toBe(vm.runInContext("tc('platform.clipboardFailed')", ctx));
        expect(vm.runInContext('S.toastTone', ctx)).toBe('danger');
      }
    } finally {
      copy.mockRestore();
      delete ctx.navigator;
      host.remove();
    }
  });

  it('normalizes Windows file:// links and carries their line fragment into the path', () => {
    const host = document.createElement('div');
    host.innerHTML = vm.runInContext(
      `mdLite('[readme](file:///G:/AIwork/clowder-ai/docs/README.md#L12-L14) [encoded](file:///G:/AIwork/My%20File.md#L3) [plain](file:///G:/AIwork/clowder-ai/docs/README.md)')`,
      ctx,
    ) as string;
    const links = Array.from(host.querySelectorAll<HTMLButtonElement>('button[data-act="fileOpen"]'));
    expect(links.map((link) => link.dataset.v)).toEqual([
      '/G:/AIwork/clowder-ai/docs/README.md:12-14',
      '/G:/AIwork/My File.md:3',
      '/G:/AIwork/clowder-ai/docs/README.md',
    ]);
  });
});
