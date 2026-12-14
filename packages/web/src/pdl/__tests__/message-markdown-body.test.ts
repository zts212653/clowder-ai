import { readFileSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';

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

describe('PDL message Markdown wrapper classes (#2359)', () => {
  it('keeps prose and vw-md on document markdown blocks but omits them on message content and node bodies', () => {
    const ctx = bootPdlLibrary();
    vm.runInContext(
      `WHO_DATA.member = function () { return { id: 'cat', name: 'Cat', handle: '@cat', tint: 1 }; };
       WHO_DATA.me = function () { return { name: 'You', handle: '@you' }; };`,
      ctx,
    );

    const docHtml = vm.runInContext(`pvMarkdown({ text: 'Doc body' }, {}, {})`, ctx) as string;
    const docClampedHtml = vm.runInContext(`pvMarkdown({ text: 'Doc body', clamp: true }, {}, {})`, ctx) as string;
    const msgContentHtml = vm.runInContext(`pvContent({ text: 'Line one\\n\\nLine two' }, {}, {})`, ctx) as string;
    const msgRawHtml = vm.runInContext(
      `pvContent({ text: 'User bubble line\\n\\nTail', raw: true }, {}, {})`,
      ctx,
    ) as string;
    const userNodeHtml = vm.runInContext(
      `pvNode({ frame: 'msg', who: 'user', body: [{ type: 'content', text: '@md', raw: true }] }, { mid: 'u1', md: 'Short user message' }, {})`,
      ctx,
    ) as string;
    const catNodeHtml = vm.runInContext(
      `pvNode({ frame: 'msg', who: 'cat', body: [{ type: 'content', text: '@md' }] }, { mid: 'c1', md: 'First line\\n\\nSecond line' }, {})`,
      ctx,
    ) as string;
    const inlineNodeHtml = vm.runInContext(
      `pvNode({ frame: 'msg', who: 'cat', markdown: ['Node reply'], body: [] }, { mid: 'm1' }, {})`,
      ctx,
    ) as string;

    const host = document.createElement('div');

    host.innerHTML = docHtml;
    const docOwned = host.querySelector('[data-own="markdown"]');
    expect(docOwned?.classList.contains('prose')).toBe(true);
    expect(docOwned?.classList.contains('vw-md')).toBe(true);

    host.innerHTML = docClampedHtml;
    const docClampedOwned = host.querySelector('[data-own="markdown"]');
    expect(docClampedOwned?.classList.contains('prose')).toBe(true);
    expect(docClampedOwned?.classList.contains('vw-md')).toBe(true);
    expect(docClampedOwned?.classList.contains('clamp')).toBe(true);

    host.innerHTML = msgContentHtml;
    const contentOwned = host.querySelector('.msg-body > [data-own="markdown"]');
    expect(contentOwned).not.toBeNull();
    expect(contentOwned?.classList.contains('prose')).toBe(false);
    expect(contentOwned?.classList.contains('vw-md')).toBe(false);

    host.innerHTML = msgRawHtml;
    const rawOwned = host.querySelector('[data-own="markdown"]');
    expect(rawOwned).not.toBeNull();
    expect(rawOwned?.classList.contains('prose')).toBe(false);
    expect(rawOwned?.classList.contains('vw-md')).toBe(false);

    host.innerHTML = userNodeHtml;
    const userBubbleOwned = host.querySelector('.bubble > [data-own="markdown"]');
    expect(userBubbleOwned).not.toBeNull();
    expect(userBubbleOwned?.classList.contains('prose')).toBe(false);
    expect(userBubbleOwned?.classList.contains('vw-md')).toBe(false);

    host.innerHTML = catNodeHtml;
    const catBubbleOwned = host.querySelector('.cat-bubble > .msg-body > [data-own="markdown"]');
    expect(catBubbleOwned).not.toBeNull();
    expect(catBubbleOwned?.classList.contains('prose')).toBe(false);
    expect(catBubbleOwned?.classList.contains('vw-md')).toBe(false);

    host.innerHTML = inlineNodeHtml;
    const nodeOwned = host.querySelector('.cat-bubble > [data-own="markdown"]');
    expect(nodeOwned).not.toBeNull();
    expect(nodeOwned?.classList.contains('prose')).toBe(false);
    expect(nodeOwned?.classList.contains('vw-md')).toBe(false);

    // Hydrate the message wrapper via OWN.markdown and confirm incremental streaming still works in place.
    const live = rawOwned as HTMLElement;
    vm.runInContext(`ENGINE_PARTS.md = mdLite;`, ctx);
    (ctx as Record<string, unknown>).__live = live;
    vm.runInContext(`OWN.markdown(__live, __live);`, ctx);
    const mdDiv = live.querySelector(':scope > .md');
    const firstParagraph = mdDiv?.querySelector('p');
    expect(firstParagraph?.textContent).toBe('User bubble line');

    const nextHost = document.createElement('div');
    nextHost.innerHTML = vm.runInContext(
      `pvContent({ text: 'User bubble line\\n\\nTail appended', raw: true }, {}, {})`,
      ctx,
    ) as string;
    (ctx as Record<string, unknown>).__next = nextHost.querySelector('[data-own="markdown"]');
    vm.runInContext(`OWN.markdown(__live, __next);`, ctx);
    expect(live.querySelector(':scope > .md')).toBe(mdDiv);
    expect(mdDiv?.querySelector('p')).toBe(firstParagraph);
    expect(Array.from(live.querySelectorAll('.md > p'), (p) => p.textContent)).toEqual([
      'User bubble line',
      'Tail appended',
    ]);
  });
});
