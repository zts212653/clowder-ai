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

function fixture(discovery: (call: number) => Promise<'rows' | 'offline' | 'budget'> = async () => 'rows') {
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
    plugOn: (id: string) => owner.plugins.plugins.some((plugin) => plugin.pluginId === id && plugin.intent === 'enabled'),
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
          owner.plugins = { plugins: [{ ...installed }], catalog: { status: 'fresh', refreshedAt: 1 } };
          return { plugins: owner.plugins.plugins };
        }
        const outcome = await discovery(reads.filter((read) => read === 'full').length);
        if (outcome === 'offline') {
          throw new Error('offline');
        }
        owner.plugins = {
          plugins: outcome === 'budget' ? [{ ...installed }] : [{ ...installed }, { ...available }],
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
    chatDataRender: async () => {},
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
