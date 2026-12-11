import { afterEach, expect, it, vi } from 'vitest';
import loadOrder from '../../../public/pdl/load-order.json';
import { pdlScriptSources } from '../pdl-assets';

const stylePaths = loadOrder.styles.map((path) => `/pdl/${path}`);
const scriptPaths = [...pdlScriptSources];

function renderStyles() {
  for (const path of stylePaths) {
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.dataset.pdlAsset = 'style';
    link.dataset.pdlPath = path;
    document.body.append(link);
  }
}

function renderScripts(paths: readonly string[]) {
  for (const path of paths) {
    const script = document.createElement('script');
    script.defer = true;
    script.dataset.pdlAsset = 'script';
    script.dataset.pdlPath = path;
    document.body.append(script);
  }
}

afterEach(() => {
  document.head.innerHTML = '';
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
  vi.resetModules();
});

it('adopts server-rendered PDL tags instead of loading a second copy', async () => {
  renderStyles();
  renderScripts(scriptPaths);
  const start = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('clowderChat', { start });

  const { mountChat } = await import('../runtime');
  const mounted = mountChat({} as never);
  if (document.readyState === 'loading') document.dispatchEvent(new Event('DOMContentLoaded'));
  await mounted;

  expect(start).toHaveBeenCalledTimes(1);
  expect(document.querySelectorAll('link[data-pdl-asset="style"]')).toHaveLength(stylePaths.length);
  expect(document.querySelectorAll('script[data-pdl-asset="script"]')).toHaveLength(scriptPaths.length);
});

it('creates styles and scripts together rather than waiting for styles first', async () => {
  const start = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('clowderChat', { start });
  const { mountChat } = await import('../runtime');
  const mounted = mountChat({} as never);
  if (document.readyState === 'loading') document.dispatchEvent(new Event('DOMContentLoaded'));
  await vi.waitFor(() => {
    expect(document.querySelector('link[data-pdl-asset="style"]')).not.toBeNull();
    expect(document.querySelector('script[data-pdl-asset="script"]')).not.toBeNull();
  });
  expect(start).not.toHaveBeenCalled();
  document
    .querySelectorAll('link[data-pdl-asset="style"]')
    .forEach((link) => link.dispatchEvent(new Event('load')));
  document
    .querySelectorAll('script[data-pdl-asset="script"]')
    .forEach((script) => script.dispatchEvent(new Event('load')));
  await mounted;
  expect(start).toHaveBeenCalledTimes(1);
});
