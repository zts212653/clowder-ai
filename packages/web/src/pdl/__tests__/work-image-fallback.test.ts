import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { expect, it } from 'vitest';

const mediaSource = readFileSync('public/pdl/library/media-viewer.js', 'utf8');

function mediaContext() {
  const context = createContext({
    document,
    window,
    CSS,
    Node,
    S: {},
    A: {},
    INPUTS: {},
    CHANGES: {},
    PDL_COMPONENTS: {},
    PDL_VIEWS: {},
    PDL_BLOCKS: {},
    PLATFORM: { uuid: () => 'test-id' },
    treeMatch() {},
    onRender() {},
    h: (value: unknown) => String(value ?? ''),
    tc: (key: string) => key,
    icon: () => '',
    btn: () => '<button></button>',
    getComputedStyle: window.getComputedStyle.bind(window),
    pdlLoc: (value: unknown) => value,
    pdlView: () => '',
  });
  runInContext(mediaSource, context, { filename: 'library/media-viewer.js' });
  return context;
}

it('renders the neutral image placeholder instead of an img without a source', () => {
  const context = mediaContext();
  const html = runInContext(
    "PDL_COMPONENTS.media({id:'cover',kind:'image',src:'',label:'Cover'},{},{})",
    context,
  ) as string;
  expect(html).toContain('img-fallback');
  expect(html).toContain('aria-label="Cover"');
  expect(html).not.toContain('<img');
});

it('hides a failed card thumbnail and puts a placeholder in its place', () => {
  mediaContext();
  const wrap = document.createElement('div');
  wrap.innerHTML = '<img class="chip-thumb" src="/missing.png" alt="Cover">';
  document.body.append(wrap);
  try {
    const image = wrap.querySelector('img')!;
    image.dispatchEvent(new Event('error'));
    expect(image.hidden).toBe(true);
    expect(image.getAttribute('data-img-fallback')).toBe('broken');
    expect(wrap.querySelector('.img-fallback')).not.toBeNull();
    image.src = 'blob:recovered-icon';
    image.dispatchEvent(new Event('load'));
    expect(image.hidden).toBe(false);
    expect(image.style.display).toBe('');
    expect(image.hasAttribute('data-img-fallback')).toBe(false);
    expect(image.hasAttribute('aria-hidden')).toBe(false);
    expect(wrap.querySelector('.img-fallback')).toBeNull();
  } finally {
    wrap.remove();
  }
});
