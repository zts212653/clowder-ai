import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const engine = readFileSync('public/pdl/engine/pdl-doc.js', 'utf8');
const dsh = 'dsh-system';
const pack = (id: string) => ({ id, name: id, components: {}, i18n: {}, assets: {}, pdl: {} });
const selected: { active: string; customs: { id: string; theme: string }[] } = { active: `pkg:${dsh}`, customs: [] };
const waitingCatalog = () => new Promise<never>(() => {});

interface ThemeReadScope {
  ensure(): Promise<void>;
  snapshot(): { ownerUserId: string };
  subscribe(listener: () => void): () => void;
}

function bootTheme(
  themes = selected,
  list: (options: { signal: AbortSignal }) => Promise<unknown[]> = waitingCatalog,
  read = vi.fn(async () => pack(dsh)),
  readScope?: ThemeReadScope,
  overrides?: Record<string, unknown>,
) {
  const start = { boot: [] as Array<() => void>, doc: [] as Array<() => void> };
  const write = vi.fn();
  const reload = vi.fn();
  const context = createContext({
    A: {},
    AbortController,
    ASSETS: {},
    ENT: {},
    PDL_THEME_SYNC: [],
    S: { tweaks: { skin: 'default' } },
    START: start,
    THEME_SRC: { packs: () => [] },
    clearTimeout,
    location: { reload },
    onStart: (phase: 'doc' | 'boot', hook: () => void) => start[phase].push(hook),
    pdlBaseTake: () => {},
    pdlClone: structuredClone,
    pdlStart: async () => {},
    pdlThemeLoad: () => {},
    render: () => {},
    setTimeout,
    store: { get: () => null, set: () => {} },
    themeDefault: () => 'default',
    window: new EventTarget(),
    preference: { read: async () => themes, write },
    packages: { list, read, readScope, readDefault: async () => pack('default') },
    ...overrides,
  });
  runInContext(engine, context);
  runInContext(
    "PDL_SYS_THEMES.push({ id: 'sys:1', skin: 'default', palette: 'default' }); THEME_DOCS = preference; THEME_PACKS = packages;",
    context,
  );
  return {
    boot: () => runInContext('pdlPackBoot()', context) as Promise<void>,
    sync: () => runInContext('pdlThemeSync()', context),
    useTheme: (id: string) => runInContext(`A.pdlThemeUse({ id: ${JSON.stringify(id)} })`, context),
    loaded: () => runInContext('PACK_LOADED', context),
    failed: () => runInContext('PACK_FAILED', context),
    degraded: () => runInContext('THEME_DEGRADED', context),
    active: () => runInContext('pdlThemes().active', context),
    catalog: () => runInContext('PACK_LIST.map((p) => p.id)', context),
    recovery: () => start.boot.at(-1)?.(),
    read,
    write,
    reload,
  };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

it.each([
  selected,
  { active: 'my-dsh', customs: [{ id: 'my-dsh', theme: dsh }] },
])('applies $active within the startup budget while the catalog is pending', async (themes) => {
  const theme = bootTheme(themes);
  const booted = theme.boot();
  await vi.advanceTimersByTimeAsync(1_500);
  await booted;

  expect(theme.read).toHaveBeenCalledWith(dsh, expect.objectContaining({ notifyFailure: false }));
  expect(theme.loaded()).toBe(dsh);
  expect(theme.active()).toBe(themes.active);
  expect(theme.write).not.toHaveBeenCalled();
});

it('falls back on a 404 even when the catalog still lists the selected package', async () => {
  const read = vi.fn().mockRejectedValue(Object.assign(new Error('missing theme'), { status: 404 }));
  const theme = bootTheme(selected, async () => [pack(dsh)], read);
  await theme.boot();

  expect(theme.loaded()).toBeNull();
  expect(theme.active()).toBe('sys:1');
  expect(theme.write).toHaveBeenCalledOnce();
});

it('retries a timed-out package without an HTTP recovery event', async () => {
  const read = vi
    .fn()
    .mockRejectedValueOnce(Object.assign(new Error('timeout'), { name: 'TimeoutError' }))
    .mockResolvedValueOnce(pack(dsh));
  const theme = bootTheme(selected, async () => [pack(dsh)], read);
  const booted = theme.boot();
  await vi.advanceTimersByTimeAsync(1_500);
  await booted;
  theme.recovery();
  expect(theme.loaded()).toBeNull();
  await vi.advanceTimersByTimeAsync(500);

  expect(read).toHaveBeenCalledTimes(2);
  expect(theme.loaded()).toBe(dsh);
  expect(theme.write).not.toHaveBeenCalled();
});

it('fills the catalog after a 503 without delaying the selected package', async () => {
  const list = vi
    .fn()
    .mockRejectedValueOnce(Object.assign(new Error('catalog unavailable'), { status: 503 }))
    .mockResolvedValueOnce([pack('default'), pack(dsh), pack('another-theme')]);
  const theme = bootTheme(selected, list);
  await theme.boot();

  expect(theme.loaded()).toBe(dsh);
  expect(theme.catalog()).toEqual([dsh]);
  expect(list).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(2_000);

  expect(list).toHaveBeenCalledTimes(2);
  expect(theme.catalog()).toEqual([dsh, 'another-theme']);
  expect(theme.write).not.toHaveBeenCalled();
});

it('aborts the background catalog when the owner changes after the selected package loads', async () => {
  let identity = { ownerUserId: 'owner-one' };
  const listeners = new Set<() => void>();
  const scope: ThemeReadScope = {
    ensure: async () => {},
    snapshot: () => identity,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const late = Promise.withResolvers<unknown[]>();
  const list = vi.fn<(options: { signal: AbortSignal }) => Promise<unknown[]>>(() => late.promise);
  const theme = bootTheme(selected, list, undefined, scope);
  await theme.boot();
  const [options] = list.mock.calls[0];

  identity = { ownerUserId: 'owner-two' };
  for (const listener of listeners) listener();
  expect(options.signal.aborted).toBe(true);
  late.resolve([pack('stale-catalog')]);
  await vi.advanceTimersByTimeAsync(0);

  expect(theme.catalog()).not.toContain('stale-catalog');
  expect(list).toHaveBeenCalledTimes(1);
});

it.each([
  {
    name: 'an invalid package HTTP 422',
    setup: () => ({
      read: vi
        .fn()
        .mockRejectedValue(
          Object.assign(new Error('Unknown PDL fragment "X" in theme package "dsh-system"'), { status: 422 }),
        ),
      overrides: undefined,
    }),
  },
  {
    name: 'a runtime failure during pdlPackApply',
    setup: () => ({
      read: vi.fn(async () => pack(dsh)),
      overrides: {
        pdlThemeLoad: (_pdl: unknown, manifest: { id: string }) => {
          if (manifest.id === dsh) throw new Error('Unknown PDL fragment "X" in theme package "dsh-system"');
        },
      },
    }),
  },
])('falls back to the default theme on $name without blocking theme switching', async ({ setup }) => {
  const { read, overrides } = setup();
  const theme = bootTheme(selected, async () => [pack(dsh)], read, undefined, overrides);
  await theme.boot();
  await vi.advanceTimersByTimeAsync(0);

  expect(theme.loaded()).toBeNull();
  expect(theme.failed()).toBe(dsh);
  expect(theme.degraded()).toBe(false);

  // Syncing with the failed package active must not reload-loop.
  theme.sync();
  await vi.advanceTimersByTimeAsync(0);
  expect(theme.reload).not.toHaveBeenCalled();

  // The user can still switch back to the system default theme in Settings.
  theme.useTheme('sys:1');
  await vi.advanceTimersByTimeAsync(0);
  expect(theme.write).toHaveBeenCalledWith(expect.objectContaining({ active: 'sys:1' }));
  expect(theme.reload).toHaveBeenCalledOnce();
});
