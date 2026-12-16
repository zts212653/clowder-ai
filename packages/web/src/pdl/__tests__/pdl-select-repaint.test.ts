// @vitest-environment node
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { runInContext } from 'node:vm';
import { expect, it } from 'vitest';

const { JSDOM } = createRequire(import.meta.url)('jsdom');

// A live <select> keeps its old selectedIndex when an option list shrinks to a single disabled
// placeholder and grows back: inserting options around it drifts the selection to the last item.
// `patchEl` now re-applies the declared `selected` option, so the visible `.select-t` and the hidden
// native value can never disagree after a re-render.
function boot() {
  const dom = new JSDOM(
    '<!doctype html><div id="app"><div class="select-wrap">' +
      '<select class="sr" id="client"><option value="a">A</option><option value="b">B</option>' +
      '<option value="c">C</option><option value="claude" selected>Claude Code</option>' +
      '<option value="e">E</option><option value="a2a">HTTP A2A</option></select>' +
      '<button type="button" class="select"><span class="select-vs"><span class="select-v">' +
      '<span class="select-t">Claude Code</span></span></span></button></div></div>',
    { url: 'https://pdl.test/', runScripts: 'outside-only', pretendToBeVisual: true },
  );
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
  Object.assign(w, {
    PDL_COMPONENTS: {},
    ENGINE_PARTS: {},
    LIB_CATALOG: {},
    PDL_BLOCKS: {},
    PDL_VIEWS: {},
    PV_DRAW: {},
    WHO_DATA: { member: () => ({ name: 'x', handle: '@x' }) },
    WHO: {},
    onRender() {},
    onStart() {},
    PLAY: {},
    SESSIONS: {},
  });
  const context = dom.getInternalVMContext();
  for (const file of ['engine/core.js', 'engine/frame.js', 'library/inputs.js']) {
    const filename = 'public/pdl/' + file;
    runInContext(readFileSync(filename, 'utf8'), context, { filename });
  }
  return { dom, w };
}

function nextSelect(w: Window, options: string) {
  const holder = w.document.createElement('div');
  holder.innerHTML = '<select id="client">' + options + '</select>';
  return holder.firstElementChild as HTMLSelectElement;
}

it('restores a live select to the declared option after a placeholder-only re-render', () => {
  const { dom, w } = boot();
  try {
    const live = w.document.getElementById('client') as HTMLSelectElement;
    expect(live.selectedIndex).toBe(3);
    const patch = (w as unknown as { patchEl: (a: Element, b: Element) => boolean }).patchEl;

    patch(live, nextSelect(w, '<option value="" disabled selected>Choose a client</option>'));
    expect(live.selectedIndex).toBe(0);

    patch(
      live,
      nextSelect(
        w,
        '<option value="a">A</option><option value="b">B</option><option value="c">C</option>' +
          '<option value="claude" selected>Claude Code</option><option value="e">E</option>' +
          '<option value="a2a">HTTP A2A</option>',
      ),
    );
    expect(live.selectedIndex).toBe(3);
    expect(live.value).toBe('claude');
    expect(live.options[live.selectedIndex].textContent).toBe('Claude Code');

    (w as unknown as { selSync: () => void }).selSync();
    expect(w.document.querySelector('.select-t')?.textContent).toBe('Claude Code');
  } finally {
    dom.window.close();
  }
});
