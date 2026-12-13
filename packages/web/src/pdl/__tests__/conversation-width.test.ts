// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { expect, it, vi } from 'vitest';

it('keeps measured DSH handles stable across chat patches and follows keyboard and workspace resizing', () => {
  const source = readFileSync('public/pdl/themes/dsh-system/components/dsh-system/conversation-width.js', 'utf8');
  const blocks = {
    chatpage: (block: { key: string }) => `<div class="chat" data-ocontainer="${block.key}"></div>`,
  };
  const store = { get: () => null, set: vi.fn() };
  const root = document.createElement('div');
  let width = 1200;
  let resize = () => {};
  let afterDraw = () => {};
  runInNewContext(source, {
    document: root,
    PDL_BLOCKS: blocks,
    S: { lang: 'zh' },
    h: (text: string) => text,
    store,
    onRender: (draw: () => void) => {
      afterDraw = draw;
    },
    ResizeObserver: class {
      constructor(notify: (entries: { contentRect: { width: number } }[]) => void) {
        resize = () => notify([{ contentRect: { width } }]);
      }
      observe() {}
    },
    cancelAnimationFrame: vi.fn(),
    requestAnimationFrame: (frame: () => void) => frame(),
  });
  const draw = () => blocks.chatpage({ key: 'main.chat' });
  root.innerHTML = draw();
  const surface = root.querySelector('.chat');
  if (!surface) throw new Error('Missing chat surface');
  Object.defineProperty(surface, 'clientWidth', { get: () => width });
  const handles = (node: Element) => Array.from(node.querySelectorAll<HTMLElement>('[data-dsh-width-handle]'));
  const attributes = (node: Element) =>
    handles(node).map((el) => [
      el.dataset.k,
      el.hidden,
      el.getAttribute('aria-valuemax'),
      el.getAttribute('aria-valuenow'),
    ]);
  const checkNext = () => {
    const next = document.createElement('div');
    next.innerHTML = draw();
    expect(attributes(next)).toEqual(attributes(root));
  };
  expect(handles(root).every((el) => el.hidden)).toBe(true);
  afterDraw();
  expect(attributes(root)[1]).toEqual(['dsh-reading-right', false, '1024', '768']);
  checkNext();
  handles(root)[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
  expect(store.set).toHaveBeenCalledWith('dsh-workbench.conversation-width', 784);
  checkNext();
  width = 816;
  resize();
  expect(attributes(root)[0]).toEqual(['dsh-reading-left', true, '640', '640']);
  checkNext();
  width = 817;
  resize();
  expect(attributes(root)[0]).toEqual(['dsh-reading-left', false, '641', '641']);
  checkNext();
  width = 1200;
  resize();
  expect(attributes(root)[1]).toEqual(['dsh-reading-right', false, '1024', '784']);
  checkNext();
});
