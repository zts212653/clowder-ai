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

function renderScriptPreloads(paths: readonly string[]) {
  for (const path of paths) {
    const link = document.createElement('link');
    link.rel = 'preload';
    link.as = 'script';
    link.dataset.pdlAsset = 'script';
    link.dataset.pdlPath = path;
    document.body.append(link);
  }
}

function settleStyles() {
  document
    .querySelectorAll('link[data-pdl-asset="style"]')
    .forEach((link) => link.dispatchEvent(new Event('load')));
}

function settleScripts() {
  document
    .querySelectorAll('script[data-pdl-asset="script"]')
    .forEach((script) => script.dispatchEvent(new Event('load')));
}

afterEach(() => {
  document.head.innerHTML = '';
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
  vi.resetModules();
});

it(
  'preloaded engine links are fetches only: the runtime injects and awaits the real scripts',
  async () => {
    renderStyles();
    renderScriptPreloads(scriptPaths);
    const start = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('clowderChat', { start });

    const { mountChat } = await import('../runtime');
    const mounted = mountChat({} as never);
    await vi.waitFor(() => {
      expect(document.querySelectorAll('script[data-pdl-asset="script"]')).toHaveLength(scriptPaths.length);
    });

    expect(document.querySelectorAll('link[data-pdl-asset="style"]')).toHaveLength(stylePaths.length);
    expect(document.querySelectorAll('link[data-pdl-asset="script"]')).toHaveLength(scriptPaths.length);
    const scripts = [...document.querySelectorAll<HTMLScriptElement>('script[data-pdl-asset="script"]')];
    expect(scripts.map((script) => new URL(script.src).pathname)).toEqual(scriptPaths);
    expect(scripts.every((script) => script.async === false)).toBe(true);
    // A preload only starts the download; it must never be mistaken for an executed script.
    expect(start).not.toHaveBeenCalled();

    settleStyles();
    settleScripts();
    await mounted;
    expect(start).toHaveBeenCalledTimes(1);
  },
  // The first run pays jsdom's module transform and polls for every injected tag; the default
  // 10s shared with faster tests is tight when the three PDL files run in parallel.
  30_000,
);

it('starts the production engine during shell loading, then waits for that same script before boot', async () => {
  vi.stubEnv('NODE_ENV', 'production');
  const start = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('clowderChat', { start });
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) }));
  try {
    await import('@/components/AppShell');
    const scripts = document.querySelectorAll<HTMLScriptElement>('script[data-pdl-asset="script"]');
    expect(scripts).toHaveLength(1);
    expect(new URL(scripts[0].src).pathname).toBe('/vendor/pdl/console.js');
    const { mountChat } = await import('../runtime');
    const mounted = mountChat({} as never);
    settleStyles();
    expect(document.querySelectorAll('script[data-pdl-asset="script"]')).toHaveLength(1);
    expect(start).not.toHaveBeenCalled();
    scripts[0].dispatchEvent(new Event('load'));
    await mounted;
    expect(start).toHaveBeenCalledTimes(1);
  } finally {
    vi.unstubAllEnvs();
  }
});

it('creates styles and scripts together rather than waiting for styles first', async () => {
  const start = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('clowderChat', { start });
  const { mountChat } = await import('../runtime');
  const mounted = mountChat({} as never);
  await vi.waitFor(() => {
    expect(document.querySelector('link[data-pdl-asset="style"]')).not.toBeNull();
    expect(document.querySelector('script[data-pdl-asset="script"]')).not.toBeNull();
  });
  expect(start).not.toHaveBeenCalled();
  settleStyles();
  settleScripts();
  await mounted;
  expect(start).toHaveBeenCalledTimes(1);
});

it('refuses to start when the engine scripts never defined window.clowderChat.start', async () => {
  delete (window as unknown as { clowderChat?: unknown }).clowderChat;
  const { mountChat } = await import('../runtime');
  const mounted = mountChat({} as never);
  const rejection = expect(mounted).rejects.toThrow(/window\.clowderChat\.start/);
  await vi.waitFor(() => {
    expect(document.querySelectorAll('script[data-pdl-asset="script"]')).toHaveLength(scriptPaths.length);
  });
  settleStyles();
  settleScripts();
  await rejection;
});
