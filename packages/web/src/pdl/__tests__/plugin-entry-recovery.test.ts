// @vitest-environment node

import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { expect, it } from 'vitest';

const script = readFileSync('public/pdl-app/plugins.js', 'utf8').split('function bindPluginRequests()')[0];
const timeout = Object.assign(new Error('late index'), { name: 'PdlReadError', cause: { name: 'TimeoutError' } });
const forbidden = Object.assign(new Error('forbidden'), { name: 'PdlReadError', cause: { name: 'Error' } });

function fixture(
  firstInventoryFailures: number,
  indexFailure: (id: string, attempt: number) => Error | undefined,
  disabled: string[] = [],
  options: {
    /** Return the inventory rows from the settings action, as the host's inventory-only read does. */
    returnInventoryRows?: boolean;
    /** Keep the pushed settings projection empty, as a coalesced startup snapshot does before boot. */
    projectionLags?: boolean;
  } = {},
) {
  const plugins = ['late', 'denied', 'healthy', 'later'].map((pluginId) => ({
    pluginId,
    artifact: 'installed',
    intent: disabled.includes(pluginId) ? 'disabled' : 'enabled',
  }));
  const phases = new Map<string, () => void>();
  const timers = new Map<number, { callback: () => void; delay: number }>();
  const calls: Record<string, number> = {};
  const registered: string[] = [];
  const anchors = new Set<string>();
  const views: Record<string, { type: string; route: string }> = {};
  const pages: Record<string, () => unknown> = {};
  const panels: Record<string, () => unknown> = {};
  const details: string[] = [];
  const engine: { pluginLoad?: (id: string) => Promise<unknown> } = {};
  const signals = new Map<string, AbortSignal>();
  const deferred = new Map<string, Promise<void>>();
  const events = new Map<string, Array<(diff: { added: string[] }) => void>>();
  let notFound = 0;
  const actions: Record<string, () => void> = {};
  const vm: Record<string, () => string> = {};
  let inventoryReads = 0;
  const inventories: string[] = [];
  const renderHooks: Array<() => void> = [];
  let nextTimer = 0;
  // What the host pushed for the settings projection. The real binding publishes the rows (and the online
  // catalog status) as its read settles; the coalescing gap is modeled by leaving it behind on demand.
  let pushed = { plugins: [] as typeof plugins, catalog: { status: 'fresh' } };
  const context = createContext({
    S: { route: 'chat' },
    AbortController,
    A: actions,
    VM: vm,
    CHANGES: {},
    PAGES: pages,
    PANELS: panels,
    INPUTS: {},
    ENT: {},
    ENGINE_PARTS: engine,
    PDL_VIEWS: views,
    SET_AFTER: {},
    PDL_PLUGINS: [],
    PDL_REPLACES: {},
    PDL_SLOT_ITEMS: {},
    pdlReads: () => ({}),
    placementData: () => ({ plugins: pushed }),
    plugOn: (id: string) =>
      plugins.some(
        (plugin) => plugin.pluginId === id && plugin.artifact === 'installed' && plugin.intent === 'enabled',
      ),
    chatPort: {
      async action(name: string, args: { id: string; local?: string }) {
        if (name === 'settingsPluginDetailRead') {
          details.push(args.id);
          if (!plugins.some((plugin) => plugin.pluginId === args.id && plugin.artifact === 'installed')) {
            notFound++;
            throw Object.assign(new Error('missing detail'), { status: 404 });
          }
          return;
        }
        inventoryReads++;
        const local = args.local === 'true';
        inventories.push(local ? 'local' : 'full');
        if (inventoryReads <= firstInventoryFailures) throw timeout;
        const rows = options.returnInventoryRows
          ? plugins.map((plugin) =>
              plugin.artifact === 'installed' ? { ...plugin, consolePdl: 'unknown', packageDigest: 'fixture' } : plugin,
            )
          : plugins;
        if (!options.projectionLags)
          pushed = local ? { plugins: rows, catalog: pushed.catalog } : { plugins: rows, catalog: { status: 'fresh' } };
        return options.returnInventoryRows ? rows : undefined;
      },
    },
    api: {
      on(name: string, handle: (diff: { added: string[] }) => void) {
        events.set(name, [...(events.get(name) ?? []), handle]);
      },
      async get(path: string, _params?: unknown, options?: { signal?: AbortSignal }) {
        const id = path.split('/').at(path.endsWith('/index') ? -2 : -1);
        if (!id) throw new Error('Expected a plugin index path');
        calls[id] = (calls[id] ?? 0) + 1;
        const error = indexFailure(id, calls[id]);
        if (error) throw error;
        if (!plugins.some((plugin) => plugin.pluginId === id && plugin.artifact === 'installed')) {
          notFound++;
          throw Object.assign(new Error('missing index'), { status: 404 });
        }
        if (options?.signal) signals.set(id, options.signal);
        await deferred.get(id);
        return { fragment: { views: { [`plugin:${id}/panel`]: { type: 'frame', route: `fixture-${id}` } } } };
      },
    },
    onRender: (hook: () => void) => renderHooks.push(hook),
    onStart: (phase: string, callback: () => void) => phases.set(phase, callback),
    settleHold: (promise: Promise<unknown>) => promise,
    chatDataRender: async () => {},
    navStale: () => {},
    REGION_TABS: {},
    navForgetFrames: () => {},
    navHash: () => {},
    pdlRegister: (fragment: { views: typeof views }, id: string) => {
      registered.push(id);
      anchors.add(id);
      Object.assign(views, fragment.views);
    },
    pdlUnregister(id: string) {
      anchors.delete(id);
      delete views[`plugin:${id}/panel`];
    },
    setTimeout: (callback: () => void, delay: number) => {
      const id = ++nextTimer;
      timers.set(id, { callback, delay });
      return id;
    },
    clearTimeout: (id: number) => timers.delete(id),
  });
  runInContext(`${script}\nbindPluginSpaces();`, context);
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
  return {
    calls,
    inventories,
    async visit(route: string) {
      context.S.route = route;
      for (const render of renderHooks) render();
      await flush();
    },
    fragment: (id: string) => engine.pluginLoad?.(id),
    registered,
    anchors,
    pages,
    panels,
    details,
    signals,
    get notFound() {
      return notFound;
    },
    async detail(id: string) {
      for (const handle of events.get('sources:needed') ?? []) handle({ added: [`pluginDetail:${id}`] });
      await flush();
    },
    async refresh() {
      for (const handle of events.get('cat-cafe:plugin-operation-changed') ?? []) handle({ added: [] });
      await flush();
    },
    transition(id: string, operation: string) {
      const plugin = plugins.find((row) => row.pluginId === id);
      if (!plugin) throw new Error('Missing test plugin');
      if (operation === 'disable') plugin.intent = 'disabled';
      else plugin.artifact = 'absent';
    },
    hold(id: string) {
      const pending = Promise.withResolvers<void>();
      deferred.set(id, pending.promise);
      return pending;
    },
    timers,
    get inventoryReads() {
      return inventoryReads;
    },
    status: () => vm.pluginEntriesLoad(),
    async start(whileThemeLoads?: () => void) {
      const read = phases.get('theme');
      const register = phases.get('pdl');
      if (!read || !register) throw new Error('Plugin startup callbacks are missing');
      expect(read()).toBeUndefined();
      if (whileThemeLoads) {
        await flush();
        whileThemeLoads();
      }
      register();
      await flush();
    },
    async advance() {
      for (const [id, timer] of [...timers]) {
        expect(timer.delay).toBe(30_000);
        timers.delete(id);
        timer.callback();
      }
      await flush();
    },
    async retry() {
      actions.pluginsReadRetry();
      await flush();
    },
  };
}

it('overlaps inventory and index reads with the theme, registering only in the PDL phase', async () => {
  const f = fixture(0, () => undefined);
  await f.start(() => {
    expect(f.inventoryReads).toBe(1);
    expect(f.calls).toEqual({ late: 1, denied: 1, healthy: 1, later: 1 });
    expect(f.registered).toEqual([]);
  });
  expect(f.registered).toEqual(['late', 'denied', 'healthy', 'later']);
  expect(f.inventoryReads).toBe(1);
});

it('registers fragments from the inventory it read while the pushed projection still lags', async () => {
  // The host publishes the settings projection on its own schedule (coalesced startup snapshots), but the
  // inventory-only action already returned these installed rows, including `consolePdl: unknown`. Registration
  // must use those rows instead of dropping every fragment until the projection arrives.
  const f = fixture(0, () => undefined, [], { returnInventoryRows: true, projectionLags: true });
  await f.start();
  expect(f.registered).toEqual(['late', 'denied', 'healthy', 'later']);
  expect(f.inventories).toEqual(['local']);
  expect(f.status()).toBe('');
});

it('uses local inventory for chat and reads the full catalog on entry to the marketplace', async () => {
  const f = fixture(0, () => undefined);
  await f.start();
  await f.visit('chat');
  expect(f.inventories).toEqual(['local']);
  await f.visit('market');
  await f.visit('marketItem');
  await f.visit('chat');
  await f.visit('market');
  expect(f.inventories).toEqual(['local', 'full']);
  expect(f.calls).toEqual({ late: 1, denied: 1, healthy: 1, later: 1 });
});

it('recovers a late startup index without retrying healthy or denied entries', async () => {
  const f = fixture(0, (id, attempt) => {
    if (id === 'late' && attempt < 3) return timeout;
    if (id === 'denied') return forbidden;
  });
  await f.start();
  expect(f.calls).toEqual({ late: 2, denied: 1, healthy: 1, later: 1 });
  expect(f.registered).toEqual(expect.arrayContaining(['healthy', 'later']));
  expect(f.registered).toHaveLength(2);
  expect(f.timers.size).toBe(1);
  expect(f.status()).toBe('error');

  await f.advance();
  expect(f.calls.late).toBe(3);
  expect(f.calls.denied).toBe(1);
  expect(f.registered).toContain('late');
  await f.retry();
  expect(f.calls).toEqual({ late: 3, denied: 2, healthy: 1, later: 1 });
  expect(f.inventoryReads).toBe(1);
});

it('bounds index recovery and lets one manual retry take over a queued timer', async () => {
  const alwaysLate = (id: string) => (id === 'late' ? timeout : undefined);
  const f = fixture(0, alwaysLate);
  await f.start();
  await f.advance();
  await f.advance();
  expect(f.calls.late).toBe(4);
  expect(f.timers.size).toBe(0);

  const manual = fixture(0, alwaysLate);
  await manual.start();
  await manual.retry();
  await manual.advance();
  expect(manual.calls.late).toBe(3);
  expect(manual.timers.size).toBe(0);
});

it('recovers the initial inventory without waiting to start the shell', async () => {
  const f = fixture(2, () => undefined);
  await f.start();
  expect(f.inventoryReads).toBe(2);
  expect(f.timers.size).toBe(1);
  expect(f.registered).toHaveLength(0);
  await f.advance();
  expect(f.inventoryReads).toBe(3);
  expect(f.registered).toHaveLength(4);
  expect(f.status()).toBe('');
});

it('keeps a disabled index failure out of the conversation sidebar', async () => {
  const f = fixture(0, (id) => (id === 'denied' ? timeout : undefined), ['denied']);
  await f.start();
  await f.detail('denied');
  expect(f.calls.denied).toBe(1);
  expect(f.timers.size).toBe(0);
  expect(f.status()).toBe('');
  await f.retry();
  expect(f.calls.denied).toBe(1);
});

it('loads an explicitly opened disabled index without registering its navigation or frame', async () => {
  const f = fixture(0, () => undefined, ['denied']);
  await f.start();
  expect(f.calls.denied).toBeUndefined();
  await f.detail('denied');
  expect(f.details).toContain('denied');
  expect(f.calls.denied).toBe(1);
  expect(f.registered).not.toContain('denied');
  expect(f.anchors.has('denied')).toBe(false);
  expect(f.pages['fixture-denied']).toBeUndefined();
  expect(f.panels['plugin:denied/panel']).toBeUndefined();
});

it.each(['disable', 'uninstall'])('clears indexes, anchors, frames and pending retries after %s', async (operation) => {
  const f = fixture(0, (id) => (id === 'late' ? timeout : undefined));
  const inflight = f.hold('later');
  await f.start();
  expect(f.anchors.has('healthy')).toBe(true);
  expect(f.pages['fixture-healthy']).toBeTypeOf('function');
  expect(f.timers.size).toBe(1);
  const reads = { ...f.calls };
  for (const id of ['healthy', 'late', 'later']) f.transition(id, operation);
  await f.refresh();

  expect(f.anchors.has('healthy')).toBe(false);
  expect(f.pages['fixture-healthy']).toBeUndefined();
  expect(f.panels['plugin:healthy/panel']).toBeUndefined();
  expect(f.timers.size).toBe(0);
  expect(f.signals.get('later')?.aborted).toBe(true);
  inflight.resolve();
  await f.advance();
  await f.refresh();
  if (operation === 'uninstall') await f.detail('later');
  expect(f.anchors.has('later')).toBe(false);
  await expect(f.fragment('later')).resolves.toEqual({});
  expect(f.calls).toEqual(reads);
  expect(f.notFound).toBe(0);
});
