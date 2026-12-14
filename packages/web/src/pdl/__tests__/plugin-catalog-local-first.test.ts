// @vitest-environment node
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { expect, it } from 'vitest';

const script = readFileSync('public/pdl-app/plugins.js', 'utf8').split('function bindPluginRequests()')[0];

type Row = Record<string, unknown>;
type CatalogProjection = { status: string; refreshedAt: number | null; message?: string };

const installed: Row = {
  pluginId: 'fixture.installed',
  pluginInstanceId: null,
  displayName: 'Installed fixture',
  category: 'core',
  bundled: true,
  source: { kind: 'catalog', catalogId: 'fixture.installed', packageName: '@fixture/installed', trust: 'official' },
  availableVersion: '1.0.0',
  installedVersion: '1.0.0',
  packageDigest: 'digest-installed',
  platformSupported: true,
  artifact: 'installed',
  config: 'ready',
  auth: 'not-required',
  intent: 'enabled',
  live: 'running',
  consolePdl: 'none',
  lifecycleRevision: 3,
  capabilitySummary: [],
  actions: { install: false, setEnabled: true, uninstall: true, blockingReasons: [] },
};

const available: Row = {
  ...installed,
  pluginId: 'fixture.available',
  displayName: 'Available fixture',
  artifact: 'absent',
  intent: 'disabled',
  installedVersion: null,
  packageDigest: null,
  lifecycleRevision: null,
  consolePdl: undefined,
  actions: { install: true, setEnabled: false, uninstall: false, blockingReasons: [] },
};

function fixture(
  discovery: (call: number) => Promise<'rows' | 'offline' | 'budget' | 'empty'> = async () => 'rows',
  options: { localEmpty?: boolean } = {},
) {
  const owner = {
    plugins: {
      plugins: [] as Row[],
      catalog: { status: 'loading', refreshedAt: null } as CatalogProjection,
    },
    pluginDetails: {},
    pluginLibraries: {},
    pluginTools: {},
    pluginDocumentation: {},
  };
  const phases = new Map<string, () => unknown>();
  const events = new Map<string, Array<() => void>>();
  const renders: Array<() => void> = [];
  const reads: string[] = [];
  let repaints = 0;
  const holds: Promise<unknown>[] = [];
  const actions: Record<string, (...args: unknown[]) => unknown> = {};
  const vm: Record<string, () => unknown> = {};
  const context = createContext({
    AbortController,
    S: { route: 'chat', plugins: {} },
    A: actions,
    VM: vm,
    CHANGES: {},
    PAGES: {},
    INPUTS: {},
    ENT: {},
    ENGINE_PARTS: {},
    PDL_VIEWS: {},
    SET_AFTER: {},
    PDL_PLUGINS: [],
    PDL_REPLACES: {},
    PDL_SLOT_ITEMS: {},
    PDL_SLOT_REJECTS: {},
    PDL_INSERT_SKIPS: {},
    projectionNeeded: new Set<string>(),
    pdlReads: () => ({}),
    placementData: () => owner,
    plugOn: (id: string) =>
      owner.plugins.plugins.some((plugin) => plugin.pluginId === id && plugin.intent === 'enabled'),
    navArg: () => null,
    tc: (key: string) => key,
    tcOf: (key: string) => key,
    tcOr: (key: string) => key,
    chatPort: {
      async action(name: string, args: { local?: string }) {
        if (name !== 'settingsPluginsRead') return;
        const local = args.local === 'true';
        reads.push(local ? 'local' : 'full');
        if (local) {
          // listLocal may still carry a previously fresh snapshot; only the full read may claim freshness.
          owner.plugins = {
            plugins: options.localEmpty ? [] : [{ ...installed }],
            catalog: { status: 'fresh', refreshedAt: 1 },
          };
          return { plugins: owner.plugins.plugins };
        }
        const outcome = await discovery(reads.filter((read) => read === 'full').length);
        if (outcome === 'offline') {
          throw new Error('offline');
        }
        owner.plugins = {
          plugins:
            outcome === 'budget' || outcome === 'empty' ? [{ ...installed }] : [{ ...installed }, { ...available }],
          catalog:
            outcome === 'budget'
              ? { status: 'loading', refreshedAt: null, message: 'Online plugin discovery is still running' }
              : { status: 'fresh', refreshedAt: 2 },
        };
        return { plugins: owner.plugins.plugins };
      },
    },
    api: {
      on(name: string, handler: () => void) {
        events.set(name, [...(events.get(name) ?? []), handler]);
      },
      async get(url: string) {
        if (url === '/api/plugin-manager/initial-setup') return { status: 'complete', completed: 0 };
        return { results: [], sources: [] };
      },
      async post() {
        return {};
      },
    },
    onRender: (hook: () => void) => renders.push(hook),
    onStart: (phase: string, callback: () => unknown) => phases.set(phase, callback),
    settleHold: (promise: Promise<unknown>) => {
      holds.push(promise);
      return promise;
    },
    chatDataRender: async () => {
      repaints += 1;
    },
    render: () => {},
    navStale: () => {},
    pdlRegister: () => {},
    pdlUnregister: () => {},
    clearTimeout,
    setTimeout,
  });
  runInContext(`${script}\nbindPluginSpaces();`, context);
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
  const drain = async (turns = 50) => {
    for (let turn = 0; turn < turns; turn++) await Promise.resolve();
  };
  const start = () => phases.get('theme')?.();
  return {
    owner,
    reads,
    actions,
    start,
    activate: () => phases.get('pdl')?.(),
    repaints: () => repaints,
    async visit(route: string) {
      context.S.route = route;
      for (const render of renders) render();
      await flush();
    },
    async settledOnceNow() {
      let settled = false;
      void Promise.all([...holds]).then(() => {
        settled = true;
      });
      await drain();
      return settled;
    },
    async flush() {
      await flush();
      await drain();
    },
    emit(name: string) {
      for (const handler of events.get(name) ?? []) handler();
    },
    ext: () =>
      runInContext('VM.ext()', context) as {
        load: string;
        catalogStale: boolean;
        counts: { installed: number; available: number };
        browserGroups: Array<{ kind: string; items: Array<{ key: string }> }>;
      },
  };
}

it('paints the startup inventory without waiting for the online catalog and keeps discovery unheld', async () => {
  const gate = Promise.withResolvers<void>();
  const f = fixture(async () => {
    await gate.promise;
    return 'rows';
  });
  f.start();
  // Enter the catalog while the startup (local) inventory read is still in flight.
  await f.visit('ext');
  expect(f.reads).toEqual(['local', 'full']);
  expect(f.ext().load).toBe('');
  expect(f.ext().browserGroups[1].items.map((item) => item.key)).toEqual(['fixture.installed']);
  // The page is settled from the local rows: discovery is not part of the settle signal.
  expect(await f.settledOnceNow()).toBe(true);

  gate.resolve();
  await f.flush();
  expect(f.ext().counts.available).toBe(1);
  expect(f.ext().browserGroups[2].items.map((item) => item.key)).toEqual(['fixture.available']);
});

it('does not queue another serial discovery for an invalidation during the online pass', async () => {
  const gate = Promise.withResolvers<void>();
  const f = fixture(async () => {
    await gate.promise;
    return 'rows';
  });
  f.start();
  await f.visit('ext');
  f.emit('cat-cafe:plugin-operation-changed');
  await f.flush();
  expect(f.reads.filter((read) => read === 'full')).toHaveLength(1);

  gate.resolve();
  await f.flush();
  await f.flush();
  expect(f.reads.filter((read) => read === 'full')).toHaveLength(1);
});

it('keeps the local catalog on a failed discovery and retries it on the next catalog entry', async () => {
  let online = false;
  const f = fixture(async () => {
    if (!online) return 'offline';
    return 'rows';
  });
  f.start();
  await f.visit('ext');
  expect(f.ext().load).toBe('');
  expect(f.ext().counts.installed).toBe(1);
  expect(f.ext().counts.available).toBe(0);

  await f.visit('chat');
  online = true;
  await f.visit('ext');
  await f.flush();
  expect(f.ext().counts.available).toBe(1);
});

it('keeps a usable local catalog on a failed discovery without claiming the last read failed', async () => {
  let online = false;
  const f = fixture(async () => (online ? 'rows' : 'offline'));
  f.start();
  await f.visit('ext');
  await f.flush();
  // Offline discovery degrades to the built-in/local directory: the rows stay usable and the page
  // must not show the "latest read failed" notice for a directory it actually has.
  expect(f.ext().load).toBe('');
  expect(f.ext().counts.installed).toBe(1);
  expect(f.ext().catalogStale).toBe(false);

  const failures = f.reads.filter((read) => read === 'full').length;
  await f.actions.pluginsCatalogRetry();
  await f.flush();
  expect(f.reads.filter((read) => read === 'full').length).toBe(failures + 1);
  expect(f.ext().catalogStale).toBe(false);

  online = true;
  await f.actions.pluginsCatalogRetry();
  await f.flush();
  expect(f.ext().catalogStale).toBe(false);
  expect(f.ext().counts.available).toBe(1);
});

it('still announces a failed read when no usable local directory exists', async () => {
  const f = fixture(async () => 'offline', { localEmpty: true });
  f.start();
  await f.visit('ext');
  await f.flush();
  expect(f.ext().counts.installed).toBe(0);
  expect(f.ext().catalogStale).toBe(true);
});

it('does not treat an over-budget local projection as fresh and rediscovers on the next entry', async () => {
  let online = false;
  const f = fixture(async () => (online ? 'rows' : 'budget'));
  f.start();
  await f.visit('ext');
  await f.flush();
  expect(f.reads.filter((read) => read === 'full')).toHaveLength(1);
  expect(f.owner.plugins.catalog.status).toBe('loading');
  expect(f.ext().counts.installed).toBe(1);
  expect(f.ext().counts.available).toBe(0);
  expect(f.ext().catalogStale).toBe(false);

  await f.visit('chat');
  online = true;
  await f.visit('ext');
  await f.flush();
  expect(f.reads.filter((read) => read === 'full')).toHaveLength(2);
  expect(f.owner.plugins.catalog.status).toBe('fresh');
  expect(f.ext().counts.available).toBe(1);

  await f.visit('chat');
  await f.visit('ext');
  await f.flush();
  expect(f.reads.filter((read) => read === 'full')).toHaveLength(2);
});

it('rediscovers on the next entry after a local refresh replaces a fresh online pass', async () => {
  const f = fixture();
  f.start();
  await f.visit('ext');
  await f.flush();
  expect(f.ext().counts.available).toBe(1);
  expect(f.reads.filter((read) => read === 'full')).toHaveLength(1);

  f.emit('cat-cafe:plugin-operation-changed');
  await f.flush();
  expect(f.ext().counts.available).toBe(0);

  await f.visit('chat');
  await f.visit('ext');
  await f.flush();
  expect(f.reads.filter((read) => read === 'full')).toHaveLength(2);
  expect(f.ext().counts.available).toBe(1);
});

it('keeps an explicit marketplace refresh waiting for one fresh discovery pass', async () => {
  const f = fixture();
  f.start();
  await f.visit('ext');
  await f.flush();
  expect(f.reads.filter((read) => read === 'full')).toHaveLength(1);

  await f.visit('chat');
  await f.visit('ext');
  expect(f.reads.filter((read) => read === 'full')).toHaveLength(1);

  await f.actions.mkRefresh();
  await f.flush();
  expect(f.reads.filter((read) => read === 'full')).toHaveLength(2);
});

it('does not announce a stale catalog when discovery degrades to the local directory', async () => {
  const f = fixture(async () => 'budget');
  f.start();
  await f.flush();
  f.activate();
  await f.visit('ext');
  await f.flush();
  // Every local row is identical to the projection; a degraded online state with usable rows is
  // not a failed read and must not raise the stale notice.
  expect(f.ext().counts.installed).toBe(1);
  expect(f.ext().catalogStale).toBe(false);
});

it('a retry repaints when the online directory recovers and adds rows', async () => {
  let online = false;
  const f = fixture(async () => (online ? 'rows' : 'offline'));
  f.start();
  await f.flush();
  f.activate();
  await f.visit('ext');
  await f.flush();
  expect(f.ext().catalogStale).toBe(false);
  const local = f.repaints();

  online = true;
  await f.actions.pluginsCatalogRetry();
  await f.flush();
  expect(f.ext().catalogStale).toBe(false);
  expect(f.ext().counts.installed).toBe(1);
  expect(f.ext().counts.available).toBe(1);
  expect(f.repaints()).toBeGreaterThan(local);
});

it('does not repaint for a fresh discovery whose rows are already on screen', async () => {
  const f = fixture(async () => 'empty');
  f.start();
  await f.flush();
  f.activate();
  await f.visit('ext');
  await f.flush();
  expect(f.ext().catalogStale).toBe(false);
  const settled = f.repaints();

  await f.visit('chat');
  await f.visit('ext');
  await f.flush();
  // The same local rows settle the page again: no load, no stale change, no repaint.
  expect(f.repaints()).toBe(settled);
});

it('does not repaint the catalog it no longer shows when discovery settles', async () => {
  const gate = Promise.withResolvers<void>();
  const f = fixture(async () => {
    await gate.promise;
    return 'budget';
  });
  f.start();
  await f.flush();
  f.activate();
  await f.visit('ext');
  await f.visit('chat');
  const closed = f.repaints();

  gate.resolve();
  await f.flush();
  expect(f.ext().catalogStale).toBe(false);
  expect(f.repaints()).toBe(closed);
});
