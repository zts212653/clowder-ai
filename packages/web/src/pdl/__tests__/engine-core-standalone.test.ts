// @vitest-environment node
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { runInContext } from 'node:vm';
import { expect, it } from 'vitest';

const { JSDOM } = createRequire(import.meta.url)('jsdom');

// core.js is loaded before frame.js (public/pdl/load-order.json). Evaluating it alone is the
// regression test for DEF-022a: a cross-file POP_SEL read only shows up in that window.
function bootCoreOnly() {
  const dom = new JSDOM('<!doctype html><div id="app"></div>', {
    url: 'https://pdl.test/',
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  const w = dom.window;
  w.CSS = { escape: (value: string) => value, supports: () => true };
  w.matchMedia = () => ({ matches: false, addEventListener() {} }) as unknown as typeof w.matchMedia;
  w.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof w.ResizeObserver;
  w.IntersectionObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof w.IntersectionObserver;
  w.HTMLElement.prototype.getAnimations = () => [];
  w.HTMLElement.prototype.showPopover = () => {};
  w.HTMLElement.prototype.hidePopover = () => {};
  w.document.getAnimations = () => [];
  w.document.fonts = { ready: Promise.resolve() } as unknown as typeof w.document.fonts;
  runInContext(readFileSync('public/pdl/engine/core.js', 'utf8'), dom.getInternalVMContext(), {
    filename: 'engine/core.js',
  });
  return { dom, w };
}

it('evaluates core.js without frame.js and never reads the frame-local POP_SEL', () => {
  const { dom, w } = bootCoreOnly();
  try {
    expect(w.eval('typeof popHostSel')).toBe('function');
    expect(w.eval('popHostSel()')).toBe('.pop-host[data-pop]');
    expect(() => w.eval('popFrameOf(document.body)')).not.toThrow();
    expect(() => w.eval('restoreDragPos()')).not.toThrow();
    w.eval('PLATFORM = { clipboard: function () {} }; ENGINE_PARTS.copied = function () {}');
    expect(() => w.eval("copyText('value', document.body)")).not.toThrow();
  } finally {
    dom.window.close();
  }
});

it('confirms a copy only after the clipboard write and keeps its value out of the receipt', async () => {
  const { dom, w } = bootCoreOnly();
  try {
    w.eval(`
      window.receipts = [];
      window.tc = key => key;
      toast = (text, action, tone) => window.receipts.push([text, tone]);
      ENGINE_PARTS.copied = () => window.receipts.push(['icon']);
      PLATFORM = { clipboard: () => new Promise((resolve, reject) => { window.settle = { resolve, reject }; }) };
    `);
    const copy = () =>
      w.eval("A.copy({ v: 'private-folder/report.md', msg: 'private-folder/report.md' }, document.body)");
    const first = copy();
    expect(w.receipts).toEqual([]);
    w.settle.resolve();
    await first;
    expect(w.receipts).toEqual([['icon'], ['platform.clipboardCopied', 'ok']]);
    w.receipts = [];
    const second = copy();
    w.settle.reject(new Error('permission denied'));
    await second;
    expect(w.receipts).toEqual([['platform.clipboardFailed', 'danger']]);
  } finally {
    dom.window.close();
  }
});
