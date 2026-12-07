import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const engine = readFileSync('public/pdl/engine/pdl-doc.js', 'utf8');
const dsh = 'dsh-system';
const pack = (id: string) => ({ id, name: id, components: {}, i18n: {}, assets: {}, pdl: {} });
const selected: { active: string; customs: { id: string; theme: string }[] } = { active: `pkg:${dsh}`, customs: [] };
const waitingCatalog = () => new Promise<never>(() => {});

function bootTheme(
  themes = selected,
  list: () => Promise<unknown[]> = waitingCatalog,
  read = vi.fn(async () => pack(dsh)),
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
    packages: { list, read, readDefault: async () => pack('default') },
  });
  runInContext(engine, context);
  runInContext("PDL_SYS_THEMES.push({ id: 'sys:1' }); THEME_DOCS = preference; THEME_PACKS = packages;", context);
  return {
    boot: () => runInContext('pdlPackBoot()', context) as Promise<void>,
    loaded: () => runInContext('PACK_LOADED', context),
    active: () => runInContext('pdlThemes().active', context),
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
