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
  themes: { active: string; customs: { id: string; theme: string }[] } | null = selected,
  list: (options: { signal: AbortSignal }) => Promise<unknown[]> = waitingCatalog,
  read = vi.fn(async () => pack(dsh)),
  readScope?: ThemeReadScope,
) {
  const start = { boot: [] as Array<() => void>, doc: [] as Array<() => void> };
  const write = vi.fn();
  const context = createContext({
    A: {},
    AbortController,
    ASSETS: {},
    ENT: {},
    START: start,
    THEME_SRC: { packs: () => [] },
    clearTimeout,
    onStart: (phase: 'doc' | 'boot', hook: () => void) => start[phase].push(hook),
    pdlBaseTake: () => {},
    pdlClone: structuredClone,
    pdlStart: async () => {},
    pdlThemeLoad: () => {},
    render: () => {},
    setTimeout,
    themeDefault: () => 'default',
    window: new EventTarget(),
    preference: { read: async () => themes, write },
    packages: { list, read, readScope, readDefault: async () => pack('default') },
  });
  runInContext(engine, context);
  runInContext("PDL_SYS_THEMES.push({ id: 'sys:1' }); THEME_DOCS = preference; THEME_PACKS = packages;", context);
  return {
    boot: () => runInContext('pdlPackBoot()', context) as Promise<void>,
    loaded: () => runInContext('PACK_LOADED', context),
    active: () => runInContext('pdlThemes().active', context),
    catalog: () => runInContext('PACK_LIST.map((p) => p.id)', context),
    recovery: () => start.boot.at(-1)?.(),
    read,
    write,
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

it('selects a built-in defaultSelected package when the owner has no saved preference', async () => {
  const builtinDefault = { ...pack(dsh), builtin: true, defaultSelected: true };
  const theme = bootTheme(
    null,
    async () => [pack('default'), builtinDefault],
    vi.fn(async () => builtinDefault),
  );
  await theme.boot();

  expect(theme.read).toHaveBeenCalledWith(dsh, expect.objectContaining({ notifyFailure: false }));
  expect(theme.loaded()).toBe(dsh);
  expect(theme.active()).toBe(`pkg:${dsh}`);
  expect(theme.write).not.toHaveBeenCalled();
});

it('ignores defaultSelected on non-builtin packages when the owner has no saved preference', async () => {
  const customPack = { ...pack('custom-try'), builtin: false, defaultSelected: true };
  const read = vi.fn(async () => customPack);
  const theme = bootTheme(null, async () => [pack('default'), customPack], read);
  await theme.boot();

  expect(read).not.toHaveBeenCalled();
  expect(theme.loaded()).toBeNull();
  expect(theme.active()).toBe('sys:1');
  expect(theme.write).not.toHaveBeenCalled();
});

it('keeps explicit sys:1 choice even when a built-in defaultSelected package exists', async () => {
  const builtinDefault = { ...pack(dsh), builtin: true, defaultSelected: true };
  const read = vi.fn(async () => builtinDefault);
  const theme = bootTheme(
    { active: 'sys:1', customs: [] },
    async () => [pack('default'), builtinDefault],
    read,
  );
  await theme.boot();

  expect(read).not.toHaveBeenCalled();
  expect(theme.loaded()).toBeNull();
  expect(theme.active()).toBe('sys:1');
  expect(theme.write).not.toHaveBeenCalled();
});
