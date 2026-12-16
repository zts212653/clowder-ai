import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { HostInventoryControlPlane, MemoryPluginInventoryStore } from '../dist/domains/plugin/index.js';
import { prepareInitialPluginInstallation } from '../dist/domains/plugin/manager/initial-plugin-installation.js';
import { createInitialPluginSetup } from '../dist/domains/plugin/manager/initial-plugin-setup.js';
import { manifest } from './plugin-official-package-installer.fixture.js';

async function fixture() {
  const inventory = new MemoryPluginInventoryStore();
  let count = 0;
  const control = new HostInventoryControlPlane(inventory, { createInstanceId: () => `pi_${++count}`, now: () => 100 });
  const installed = [],
    activated = [],
    errors = [];
  const entries = ['first', 'second'].map((id) => ({
    catalogId: id,
    pluginId: `test.${id}`,
    version: '0.1.0-alpha.1',
    packageDigest: `sha512-${Buffer.alloc(64, id.length).toString('base64')}`,
  }));
  const install = async (id, release) => {
    const e = entries.find((entry) => entry.catalogId === id);
    assert.deepEqual(release, { version: e.version, packageDigest: e.packageDigest });
    installed.push(id);
    return control.installPackage({
      manifest: manifest({ pluginId: e.pluginId, signals: undefined }),
      computedPackageDigest: e.packageDigest,
      expectedPackageDigest: e.packageDigest,
      packagePluginId: e.pluginId,
    });
  };
  const options = {
    statePath: join(await mkdtemp(join(tmpdir(), 'c1-initial-install-')), 'initial.json'),
    inventory,
    catalog: { snapshot: async () => ({ entries, status: 'fresh', checkedAt: 100 }) },
    loadSelection: async () => ({
      schemaVersion: 1,
      plugins: entries.map((e) => ({ pluginId: e.pluginId, enabled: true })),
    }),
    installer: {
      install,
      installFromSnapshot: async (snapshot, id, release) => {
        assert.ok(snapshot.entries.some((entry) => entry.catalogId === id));
        return install(id, release);
      },
    },
    activate: async (id, instance) => {
      activated.push([id, instance]);
    },
    onFailure: (id, error) => errors.push([id, String(error)]),
  };
  return { options, inventory, control, installed, activated, errors, entries };
}

const memoryRelease = {
  catalogId: 'official.memory',
  pluginId: 'official.memory',
  packageName: '@clowder-ai/memory-plugin',
  version: '0.1.0-alpha.1',
  packageDigest: `sha512-${Buffer.alloc(64, 7).toString('base64')}`,
};

test('first start installs the explicit selection at exact releases, activation waits until Host is listening', async () => {
  const f = await fixture();
  const ready = await prepareInitialPluginInstallation(f.options);
  assert.deepEqual(f.errors, []);
  assert.deepEqual(f.installed, ['first', 'second']);
  assert.equal(f.activated.length, 0);
  await ready.activate();
  assert.equal(f.activated.length, 2);
  const journal = JSON.parse(await readFile(f.options.statePath, 'utf8'));
  assert.ok(journal.plugins.every((p) => p.done));
});

test('partial installation retries only the failed package after restart', async () => {
  const f = await fixture();
  const install = f.options.installer.install;
  const installFromSnapshot = f.options.installer.installFromSnapshot;
  let fail = true;
  f.options.installer.install = async (id, release) => {
    if (id === 'second' && fail) throw Error('offline');
    return install(id, release);
  };
  f.options.installer.installFromSnapshot = async (snapshot, id, release) => {
    if (id === 'second' && fail) throw Error('offline');
    return installFromSnapshot(snapshot, id, release);
  };
  await (await prepareInitialPluginInstallation(f.options)).activate();
  assert.equal(f.errors.length, 1);
  assert.deepEqual(f.installed, ['first']);
  fail = false;
  await (await prepareInitialPluginInstallation(f.options)).activate();
  assert.deepEqual(f.installed, ['first', 'second']);
  assert.equal(f.activated.length, 2);
});

test('first start installs the release captured by its catalog snapshot when discovery advances', async () => {
  const f = await fixture();
  const install = f.options.installer.install;
  let ordinaryInstalls = 0;
  f.options.installer = {
    install: async () => {
      ordinaryInstalls += 1;
      throw new Error('the live catalog advanced');
    },
    installFromSnapshot: async (snapshot, catalogId, release) => {
      const entry = snapshot.entries.find((candidate) => candidate.catalogId === catalogId);
      assert.ok(entry);
      assert.equal(entry.version, release.version);
      assert.equal(entry.packageDigest, release.packageDigest);
      return install(entry.catalogId, release);
    },
  };

  await (await prepareInitialPluginInstallation(f.options)).activate();

  assert.equal(ordinaryInstalls, 0);
  assert.deepEqual(f.installed, ['first', 'second']);
  assert.equal(f.activated.length, 2);
});

test('uninstall history and completed first start prevent automatic reinstallation', async () => {
  const f = await fixture();
  await (await prepareInitialPluginInstallation(f.options)).activate();
  await f.inventory.transaction((tx) => {
    for (const p of tx.instances.list()) tx.instances.put({ ...p, lifecycleState: 'retired', retiredAt: 100 });
  });
  await (await prepareInitialPluginInstallation(f.options)).activate();
  assert.deepEqual(f.installed, ['first', 'second']);
  const other = await fixture();
  // Existing inventory protects that instance while allowing new defaults.
  await other.options.installer.install('first', {
    version: '0.1.0-alpha.1',
    packageDigest: (await other.options.catalog.snapshot()).entries[0].packageDigest,
  });
  await (await prepareInitialPluginInstallation(other.options)).activate();
  assert.deepEqual(other.installed, ['first', 'second']);
  assert.deepEqual(
    other.activated.map(([id]) => id),
    ['test.second'],
  );
});

test('bundled defaults marked defaultEnabled:false install once but stay disabled until the owner enables them', async () => {
  const f = await fixture();
  const [disabledEntry, enabledEntry] = (await f.options.catalog.snapshot()).entries;
  f.options.bundledDefaults = [
    { ...disabledEntry, distribution: 'bundled', defaultEnabled: false },
    { ...enabledEntry, distribution: 'bundled', defaultEnabled: true },
  ];
  f.options.loadSelection = async () => ({ schemaVersion: 1, plugins: [] });

  await (await prepareInitialPluginInstallation(f.options)).activate();

  assert.deepEqual(f.errors, []);
  assert.deepEqual(f.installed.sort(), ['first', 'second']);
  assert.deepEqual(
    f.activated.map(([id]) => id),
    ['test.second'],
  );
  const journal = JSON.parse(await readFile(f.options.statePath, 'utf8'));
  assert.deepEqual(
    journal.plugins.map(({ pluginId, enabled, done }) => ({ pluginId, enabled, done })),
    [
      { pluginId: 'test.first', enabled: false, done: true },
      { pluginId: 'test.second', enabled: true, done: true },
    ],
  );

  // A restart keeps the distribution intent: no second install and no automatic activation.
  await (await prepareInitialPluginInstallation(f.options)).activate();
  assert.deepEqual(f.installed.sort(), ['first', 'second']);
  assert.deepEqual(
    f.activated.map(([id]) => id),
    ['test.second'],
  );
});

test('a default-disabled policy does not change an existing enabled installation', async () => {
  const f = await fixture();
  const online = await f.options.catalog.snapshot();
  const entry = { ...online.entries[0], distribution: 'bundled' };
  f.options.bundledDefaults = [entry];
  f.options.loadSelection = async () => ({ schemaVersion: 1, plugins: [] });
  await (await prepareInitialPluginInstallation(f.options)).activate();
  assert.deepEqual(
    f.activated.map(([id]) => id),
    ['test.first'],
  );
  const before = await readFile(f.options.statePath, 'utf8');

  // An upgrade that introduces the default-disabled policy leaves the owner's installation alone.
  f.options.bundledDefaults = [{ ...entry, defaultEnabled: false }];
  await (await prepareInitialPluginInstallation(f.options)).activate();

  assert.deepEqual(f.installed.sort(), ['first']);
  assert.deepEqual(
    f.activated.map(([id]) => id),
    ['test.first'],
  );
  assert.equal(await readFile(f.options.statePath, 'utf8'), before);
});

for (const legacyJournal of [false, true]) {
  test(`a newly selected default reaches existing inventory once (journal=${legacyJournal})`, async () => {
    const f = await fixture();
    const release = f.entries[0];
    if (legacyJournal) {
      await (await prepareInitialPluginInstallation(f.options)).activate();
    } else {
      await f.options.installer.install(release.catalogId, {
        version: release.version,
        packageDigest: release.packageDigest,
      });
    }
    await (await prepareInitialPluginInstallation(f.options)).activate();
    assert.ok(!f.installed.includes('official.memory'));

    f.entries.push(memoryRelease);
    const prepared = await prepareInitialPluginInstallation(f.options);
    assert.deepEqual(f.errors, []);
    assert.ok(f.installed.includes('official.memory'));
    assert.ok(!f.activated.some(([id]) => id === 'official.memory'));
    await prepared.activate();
    const [memory] = await f.inventory.read.instances.list('official.memory');
    await f.inventory.transaction((tx) => tx.instances.put({ ...memory, lifecycleState: 'retired', retiredAt: 101 }));

    await (await prepareInitialPluginInstallation(f.options)).activate();
    assert.deepEqual(
      f.activated.filter(([id]) => id === 'official.memory'),
      [['official.memory', memory.pluginInstanceId]],
    );
    assert.equal(f.installed.filter((id) => id === 'official.memory').length, 1);
  });
}

test('an owner change between admission and activation wins over the default', async () => {
  const f = await fixture();
  const ready = await prepareInitialPluginInstallation(f.options);
  await f.inventory.transaction((tx) => {
    const first = tx.instances.list()[0];
    tx.instances.put({ ...first, lifecycleRevision: first.lifecycleRevision + 1 });
  });
  await ready.activate();
  assert.deepEqual(
    f.activated.map((a) => a[0]),
    ['test.second'],
  );
  await (await prepareInitialPluginInstallation(f.options)).activate();
  assert.equal(f.activated.length, 1);
});

test('missing releases and unavailable discovery do not record a completed first start', async () => {
  const f = await fixture();
  const snapshot = f.options.catalog.snapshot;
  f.options.catalog.snapshot = async () => ({ entries: [], status: 'unavailable' });
  await assert.rejects(prepareInitialPluginInstallation(f.options), /current catalog/);
  await assert.rejects(readFile(f.options.statePath), { code: 'ENOENT' });
  f.options.catalog.snapshot = async () => ({ entries: [], status: 'fresh' });
  await (await prepareInitialPluginInstallation(f.options)).activate();
  assert.equal(f.errors.length, 2);
  assert.equal(f.installed.length, 0);
  f.options.catalog.snapshot = snapshot;
  await (await prepareInitialPluginInstallation(f.options)).activate();
  assert.equal(f.activated.length, 2);
});

for (const requiresConfig of [false, true])
  test(`production first start preserves lifecycle and uninstall (requiresConfig=${requiresConfig})`, async () => {
    const { prepareHostInitialPlugins } = await import('../dist/domains/plugin/manager/initial-plugin-installation.js');
    const { createDormantPluginRuntimeComposition, createPluginManagerRuntimeComposition } = await import(
      '../dist/domains/plugin/index.js'
    );
    const { MessageStore } = await import('../dist/domains/cats/services/stores/ports/MessageStore.js');
    const { packageArchive, catalogEntry } = await import('./plugin-official-package-installer.fixture.js');
    const pluginManifest = manifest({
      ...(requiresConfig
        ? { configuration: [{ key: 'apiKey', label: 'API key', kind: 'secret', required: true }] }
        : {}),
      signals: undefined,
      features: [{ id: 'core', name: 'Core', resources: [], capabilities: [] }],
      runtime: { transport: 'builtin', entrypoint: 'dist/entrypoint.js' },
    });
    const archive = await packageArchive({
      packageManifest: pluginManifest,
      extraFiles: {
        'dist/entrypoint.js': 'export default {create(){return {async start(){return {actions:{},async stop(){}}}}}};',
      },
    });
    const entry = catalogEntry(archive.integrity, {});
    let catalogReads = 0;
    const catalog = {
      snapshot: async () => {
        catalogReads += 1;
        return { entries: [entry], status: 'fresh', checkedAt: 100 };
      },
    };
    const projectRoot = await mkdtemp(join(tmpdir(), 'c1-initial-production-'));
    let fetches = 0;
    const make = () => {
      const runtime = createDormantPluginRuntimeComposition({ projectRoot, messageStore: new MessageStore() });
      const managerRuntime = createPluginManagerRuntimeComposition({
        runtime,
        catalogProvider: catalog,
        catalogManifests: [],
        fetchOfficialArchive: async () => {
          fetches++;
          return archive.bytes;
        },
      });
      return {
        runtime,
        managerRuntime,
        catalog,
        hostListening: Promise.resolve(),
        signal: new AbortController().signal,
        loadSelection: async () => ({ schemaVersion: 1, plugins: [{ pluginId: entry.pluginId, enabled: true }] }),
        onFailure: (_id, error) => {
          throw error;
        },
      };
    };
    let host = make();
    try {
      const ready = await prepareHostInitialPlugins(host);
      assert.equal((await host.managerRuntime.manager.get(entry.pluginId)).plugin.intent, 'disabled');
      await host.runtime.recoverAfterRestart();
      const readsBeforeActivation = catalogReads;
      await ready.activate();
      if (!requiresConfig) {
        assert.equal(
          catalogReads,
          readsBeforeActivation,
          'first-start activation must reuse the operation catalog snapshot',
        );
      }
      let p = (await host.managerRuntime.manager.get(entry.pluginId)).plugin;
      if (requiresConfig) {
        assert.equal(p.intent, 'disabled');
        assert.equal((await host.runtime.inventoryStore.snapshot()).instances[0].configReadiness, 'incomplete');
        const before = await host.runtime.inventoryStore.snapshot();
        await assert.rejects(host.runtime.supervisor.start(p.pluginInstanceId), { code: 'INSTANCE_NOT_RUNNABLE' });
        await assert.rejects(host.runtime.supervisor.invoke(p.pluginInstanceId, 'probe', {}));
        assert.deepEqual(await host.runtime.inventoryStore.snapshot(), before);
      } else {
        assert.equal(p.intent, 'enabled');
        assert.equal(p.live, 'running');
        await host.managerRuntime.manager.setEnabled(entry.pluginId, {
          enabled: false,
          expectedRevision: p.lifecycleRevision,
        });
      }
      p = (await host.managerRuntime.manager.get(entry.pluginId)).plugin;
      await host.managerRuntime.manager.uninstall(entry.pluginId, { expectedRevision: p.lifecycleRevision });
    } finally {
      await host.runtime.shutdown('test');
    }
    host = make();
    try {
      await (await prepareHostInitialPlugins(host)).activate();
      assert.equal(fetches, 1);
      assert.equal((await host.runtime.inventoryStore.snapshot()).instances[0].lifecycleState, 'retired');
    } finally {
      await host.runtime.shutdown('test');
    }
  });

test('the zero-capability GenOffice default remains discoverable in the official catalog', async () => {
  const { MachineOfficialPluginCatalog } = await import('../dist/domains/plugin/manager/machine-catalog-provider.js');
  const catalog = new MachineOfficialPluginCatalog({
    validateCatalog: (value) => ({ valid: true, catalog: value }),
    loadCatalog: async () => ({
      plugins: [
        {
          pluginId: 'dev.clowder.genoffice-docx',
          name: 'GenOffice',
          publisher: { name: 'Clowder AI' },
          versions: [
            {
              version: '0.1.0-alpha.2',
              artifact: {
                packageName: '@clowder-ai/genoffice-docx',
                tarballUrl: 'https://registry.npmjs.org/fixture.tgz',
                integrity: `sha512-${Buffer.alloc(64, 1).toString('base64')}`,
              },
            },
          ],
        },
      ],
    }),
  });
  const entries = (await catalog.snapshot()).entries;
  assert.equal(entries.length, 1);
});

test('a configuration failure after admission retries setup without reinstalling the admitted instance', async () => {
  const f = await fixture();
  let fail = true;
  f.options.reconcile = async () => {
    if (fail) throw Error('configuration unavailable');
  };
  const first = await prepareInitialPluginInstallation(f.options);
  await first.activate();
  assert.equal(f.activated.length, 0);
  assert.equal(f.errors.length, 2);
  fail = false;
  await (await prepareInitialPluginInstallation(f.options)).activate();
  assert.deepEqual(f.installed, ['first', 'second']);
  assert.equal(f.activated.length, 2);
});

test('a withdrawn default retires only the initial instance and leaves an independent install intact', async () => {
  for (const independent of [false, true]) {
    const f = await fixture();
    f.entries[0].catalogId = f.entries[0].pluginId;
    const entry = { ...f.entries[0], distribution: 'bundled' };
    f.options.bundledDefaults = [entry];
    if (independent) {
      await f.options.installer.install(entry.catalogId, {
        version: entry.version,
        packageDigest: entry.packageDigest,
      });
    }
    await (await prepareInitialPluginInstallation(f.options)).activate();
    const [original] = await f.inventory.read.instances.list(entry.pluginId);
    const retired = [];
    f.options.bundledDefaults = [{ ...f.entries[1], distribution: 'bundled' }];
    f.options.withdrawnDefaults = new Map([[entry.pluginId, entry.version]]);
    f.options.retireDefault = async (id, revision) => {
      assert.equal(revision, original.lifecycleRevision);
      retired.push(id);
      await f.inventory.transaction((tx) =>
        tx.instances.put({ ...original, lifecycleState: 'retired', retiredAt: 101 }),
      );
    };
    await (await prepareInitialPluginInstallation(f.options)).activate();
    await (await prepareInitialPluginInstallation(f.options)).activate();
    assert.deepEqual(retired, independent ? [] : [original.pluginInstanceId]);
    assert.deepEqual(f.errors, []);
  }
});

test('bundled defaults activate before remote selection and downloads start', async () => {
  const f = await fixture();
  const online = await f.options.catalog.snapshot();
  f.options.bundledDefaults = [{ ...online.entries[0], distribution: 'bundled' }];
  const load = f.options.loadSelection;
  let selectionReads = 0;
  f.options.loadSelection = async () => {
    selectionReads += 1;
    assert.equal(f.activated[0]?.[0], 'test.first');
    assert.equal(JSON.parse(await readFile(f.options.statePath, 'utf8')).plugins[0].pluginId, 'test.first');
    return load();
  };
  const ready = await prepareInitialPluginInstallation(f.options);
  assert.deepEqual(f.installed, ['first']);
  assert.equal(f.activated.length, 0);
  await ready.activate();
  await ready.activate();
  await (await prepareInitialPluginInstallation(f.options)).activate();
  assert.equal(selectionReads, 3);
  assert.deepEqual(f.errors, []);
  assert.deepEqual(f.installed, ['first', 'second']);
  assert.deepEqual(
    f.activated.map(([id]) => id),
    ['test.first', 'test.second'],
  );
});

for (const legacyJournal of [false, true]) {
  test(`bundled activation precedes remote setup discovery (journal=${legacyJournal})`, async () => {
    const f = await fixture();
    if (legacyJournal) await writeFile(f.options.statePath, JSON.stringify({ schemaVersion: 1, plugins: [] }));
    f.options.bundledDefaults = [{ ...f.entries[0], distribution: 'bundled' }];
    f.entries.push(memoryRelease);
    f.options.loadSelection = async () => ({
      schemaVersion: 1,
      plugins: [{ pluginId: memoryRelease.pluginId, enabled: true }],
    });
    const snapshot = f.options.catalog.snapshot;
    let reads = 0;
    f.options.catalog.snapshot = async () => {
      reads += 1;
      assert.deepEqual(
        f.activated.map(([id]) => id),
        ['test.first'],
      );
      return snapshot();
    };

    const ready = await prepareInitialPluginInstallation(f.options);
    assert.deepEqual(f.installed, ['first']);
    assert.equal(reads, 0);
    await ready.activate();
    await (await prepareInitialPluginInstallation(f.options)).activate();
    assert.deepEqual(f.errors, []);
    assert.deepEqual(f.installed, ['first', 'official.memory']);
    assert.deepEqual(
      f.activated.map(([id]) => id),
      ['test.first', 'official.memory'],
    );
    assert.equal(reads, 1);
  });
}

async function runSetup(f) {
  const setup = createInitialPluginSetup({
    signal: new AbortController().signal,
    retryDelays: [],
    run: async (progress) => (await prepareInitialPluginInstallation({ ...f.options, progress })).activate(),
    onFailure: (error) => f.errors.push(['setup', String(error)]),
  });
  setup.retry();
  await setup.waitForActive();
  return setup;
}

for (const [label, failure] of [
  ['offline', new Error('offline')],
  ['proxy 407', Object.assign(new TypeError('proxy authentication required'), { status: 407 })],
  ['TLS certificate', new TypeError('fetch failed', { cause: { code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' } })],
  ['timeout', new DOMException('timed out', 'TimeoutError')],
  ['stale catalog', null],
]) {
  test(`bundled startup completes with local catalog on ${label} and does not queue a retry`, async () => {
    const f = await fixture();
    f.options.bundledDefaults = [{ ...f.entries[0], distribution: 'bundled' }];
    if (failure)
      f.options.loadSelection = async () => {
        throw failure;
      };
    else f.options.catalog.snapshot = async () => ({ status: 'stale', entries: [], checkedAt: null });
    const setup = await runSetup(f);
    assert.deepEqual(f.errors, []);
    assert.deepEqual(
      f.activated.map(([id]) => id),
      ['test.first'],
    );
    const state = setup.snapshot();
    assert.equal(state.status, 'complete');
    assert.equal(state.usingBundledCatalog, true);
    assert.equal(state.pending, 0);
    assert.deepEqual(state.failed, []);
    assert.equal(setup.retry().status, 'complete');
    // A subsequent offline start with receipts already on disk is also ready.
    assert.equal((await runSetup(f)).snapshot().status, 'complete');
    assert.deepEqual(f.installed, ['first']);
  });
}

for (const stage of ['install', 'activation']) {
  test(`retry runs only the failed bundled ${stage} without a catalog request`, async () => {
    const f = await fixture();
    f.options.bundledDefaults = f.entries.map((entry) => ({ ...entry, distribution: 'bundled' }));
    f.options.priorityBundledIds = new Set(['test.first']);
    let remoteReads = 0;
    f.options.loadSelection = async () => {
      remoteReads++;
      throw new Error('offline');
    };
    const install = f.options.installer.installFromSnapshot;
    const activate = f.options.activate;
    let failing = true;
    let failures = 0;
    f.options.installer.installFromSnapshot = async (snapshot, id, release) => {
      if (stage === 'install' && id === 'second' && failing) {
        failures++;
        throw new Error('unreadable archive');
      }
      return install(snapshot, id, release);
    };
    f.options.activate = async (id, instance) => {
      if (stage === 'activation' && id === 'test.second' && failing) {
        failures++;
        throw new Error('startup failed');
      }
      return activate(id, instance);
    };
    const setup = await runSetup(f);
    assert.equal(setup.snapshot().status, 'partial');
    assert.deepEqual(setup.snapshot().failed, [{ pluginId: 'test.second', reason: stage + '-failed' }]);
    assert.equal(failures, 1);
    failing = false;
    assert.equal(setup.retry().status, 'running');
    await setup.waitForActive();
    assert.equal(setup.snapshot().status, 'complete');
    assert.equal(setup.snapshot().completed, 2);
    assert.deepEqual(setup.snapshot().failed, []);
    assert.equal(remoteReads, 0);
    assert.deepEqual(f.installed, ['first', 'second']);
    assert.deepEqual(
      f.activated.map(([id]) => id),
      ['test.first', 'test.second'],
    );
  });
}

test('a failed selection still blocks a remote-only setup', async () => {
  const f = await fixture();
  f.options.loadSelection = async () => {
    throw new Error('offline');
  };
  assert.equal((await runSetup(f)).snapshot().status, 'failed');
});

test('distribution defaults activate offline and an offline startup leaves remote selection retryable', async () => {
  const f = await fixture();
  const online = await f.options.catalog.snapshot();
  f.options.bundledDefaults = [{ ...online.entries[0], distribution: 'bundled' }];
  const load = f.options.loadSelection;
  f.options.loadSelection = async () => {
    throw new Error('offline');
  };
  const ready = await prepareInitialPluginInstallation(f.options);
  await ready.activate();
  assert.deepEqual(f.installed, ['first']);
  assert.deepEqual(
    f.activated.map(([id]) => id),
    ['test.first'],
  );
  assert.ok(JSON.parse(await readFile(f.options.statePath, 'utf8')).plugins[0].done);
  f.options.loadSelection = load;
  await (await prepareInitialPluginInstallation(f.options)).activate();
  assert.deepEqual(f.installed, ['first', 'second']);
  assert.deepEqual(
    f.activated.map(([id]) => id),
    ['test.first', 'test.second'],
  );
});

test('distribution defaults are appended to an old journal and an uninstall still wins', async () => {
  const f = await fixture();
  const online = await f.options.catalog.snapshot();
  f.options.loadSelection = async () => ({ schemaVersion: 1, plugins: [] });
  await (await prepareInitialPluginInstallation(f.options)).activate();
  f.options.bundledDefaults = [{ ...online.entries[0], distribution: 'bundled' }];
  f.options.catalog.snapshot = async () => {
    throw new Error('offline');
  };
  await (await prepareInitialPluginInstallation(f.options)).activate();
  assert.deepEqual(f.installed, ['first']);
  await f.inventory.transaction((tx) => {
    for (const instance of tx.instances.list())
      tx.instances.put({ ...instance, lifecycleState: 'retired', retiredAt: 100 });
  });
  await (await prepareInitialPluginInstallation(f.options)).activate();
  assert.deepEqual(f.installed, ['first']);
  assert.equal(f.activated.length, 1);
});

const promotedPackageName = '@clowder-ai/first';
const matchingCatalog = { kind: 'catalog', catalogId: 'first', packageName: promotedPackageName };
for (const scenario of [
  { title: 'older local archive', source: { kind: 'local-archive', packageName: promotedPackageName }, promote: true },
  { title: 'older catalog archive (disabled)', source: matchingCatalog, promote: true },
  { title: 'older catalog archive (enabled)', source: matchingCatalog, enabled: true, promote: true },
  { title: 'other catalog', source: { ...matchingCatalog, catalogId: 'other' } },
  { title: 'other package', source: { ...matchingCatalog, packageName: '@other/first' } },
  { title: 'same version', source: matchingCatalog, version: '0.2.0-alpha.1' },
  { title: 'newer version', source: matchingCatalog, version: '0.2.0-alpha.2' },
  {
    title: 'Git install',
    source: { kind: 'git', url: 'https://example.invalid/first', packageName: promotedPackageName },
  },
]) {
  test(`bundled promotion preserves owner intent for ${scenario.title}`, async () => {
    const f = await fixture();
    const prior = f.entries[0];
    const older = await f.control.installPackage({
      manifest: manifest({ pluginId: prior.pluginId, version: scenario.version ?? prior.version, signals: undefined }),
      computedPackageDigest: prior.packageDigest,
      expectedPackageDigest: prior.packageDigest,
      packagePluginId: prior.pluginId,
      provenance: scenario.source,
    });
    if (scenario.enabled) {
      const instance = await f.inventory.read.instances.get(older.pluginInstanceId);
      await f.inventory.transaction((tx) => tx.instances.put({ ...instance, activationState: 'enabled' }));
    }
    const bundled = {
      ...prior,
      packageName: promotedPackageName,
      distribution: 'bundled',
      bundledFormat: 'archive',
      version: '0.2.0-alpha.1',
      packageDigest: `sha512-${Buffer.alloc(64, 19).toString('base64')}`,
    };
    f.options.bundledDefaults = [bundled];
    f.options.loadSelection = async () => ({ schemaVersion: 1, plugins: [] });
    f.options.bundledLocalArchiveMigrations = new Set([bundled.pluginId]);
    let replacements = 0;
    f.options.replaceBundledLocalArchive = async (release, snapshot) => {
      assert.deepEqual(release, bundled);
      const [instance] = snapshot.instances;
      assert.equal(instance.pluginInstanceId, older.pluginInstanceId);
      replacements += 1;
      await f.control.upgradePackage({
        manifest: manifest({ pluginId: release.pluginId, version: release.version, signals: undefined }),
        packagePluginId: release.pluginId,
        computedPackageDigest: release.packageDigest,
        expectedPackageDigest: release.packageDigest,
        pluginInstanceId: instance.pluginInstanceId,
        expectedLifecycleRevision: instance.lifecycleRevision,
        provenance: matchingCatalog,
      });
    };

    await (await prepareInitialPluginInstallation(f.options)).activate();
    await (await prepareInitialPluginInstallation(f.options)).activate();

    assert.deepEqual(f.errors, []);
    assert.equal(replacements, scenario.promote ? 1 : 0);
    assert.deepEqual(f.installed, []);
    assert.deepEqual(f.activated, []);
    const updated = await f.inventory.read.instances.get(older.pluginInstanceId);
    assert.equal(updated.packageDigest, scenario.promote ? bundled.packageDigest : prior.packageDigest);
    assert.equal(updated.activationState, scenario.enabled ? 'enabled' : 'disabled');
  });
}

for (const oldReceipt of [false, true]) {
  test(`a ready bundled upgrade settles independently of a stalled upgrade (journal=${oldReceipt})`, async () => {
    const f = await fixture();
    const [slow, fast] = f.entries;
    const releases = f.entries.map((entry, i) => ({
      ...entry,
      distribution: 'bundled',
      packageName: `@clowder-ai/${entry.catalogId}`,
      version: '0.2.0-alpha.1',
      packageDigest: `sha512-${Buffer.alloc(64, 31 + i).toString('base64')}`,
    }));
    for (const prior of f.entries) {
      await f.control.installPackage({
        manifest: manifest({ pluginId: prior.pluginId, version: prior.version, signals: undefined }),
        computedPackageDigest: prior.packageDigest,
        expectedPackageDigest: prior.packageDigest,
        packagePluginId: prior.pluginId,
        provenance: { kind: 'local-archive', packageName: `@clowder-ai/${prior.catalogId}` },
      });
    }
    if (oldReceipt) {
      const plugins = f.entries.map((entry) => ({ ...entry, enabled: true, done: true }));
      await writeFile(f.options.statePath, JSON.stringify({ schemaVersion: 1, plugins }));
    }
    const started = Promise.withResolvers();
    const releaseSlow = Promise.withResolvers();
    const options = {
      ...f.options,
      bundledDefaults: releases,
      priorityBundledIds: new Set(['test.agent']),
      bundledLocalArchiveMigrations: new Set(f.entries.map((entry) => entry.pluginId)),
      async replaceBundledLocalArchive(entry, snapshot) {
        if (entry.pluginId === slow.pluginId) {
          await releaseSlow.promise;
          if (oldReceipt) throw new Error('restart failed');
        }
        const [instance] = snapshot.instances;
        await f.control.upgradePackage({
          manifest: manifest({ pluginId: entry.pluginId, version: entry.version, signals: undefined }),
          packagePluginId: entry.pluginId,
          computedPackageDigest: entry.packageDigest,
          expectedPackageDigest: entry.packageDigest,
          pluginInstanceId: instance.pluginInstanceId,
          expectedLifecycleRevision: instance.lifecycleRevision,
          provenance: { kind: 'catalog', catalogId: entry.catalogId, packageName: entry.packageName },
        });
      },
    };
    const setup = createInitialPluginSetup({
      signal: new AbortController().signal,
      retryDelays: [],
      onFailure: (error) => assert.fail(String(error)),
      async run(progress) {
        const prepared = await prepareInitialPluginInstallation({ ...options, progress });
        started.resolve();
        await prepared.activate();
      },
    });
    setup.retry();
    try {
      await Promise.race([started.promise, setup.waitForActive()]);
      assert.equal(setup.isPluginPending(fast.pluginId), true);
      await setup.waitForPlugin(fast.pluginId, 2_000);
      assert.equal(setup.isPluginPending(fast.pluginId), false);
      assert.equal(setup.isPluginPending(slow.pluginId), true);
    } finally {
      releaseSlow.resolve();
      await setup.waitForActive();
    }
    assert.equal(setup.isPluginPending(slow.pluginId), false);
    assert.deepEqual(
      setup.snapshot().failed,
      oldReceipt ? [{ pluginId: slow.pluginId, reason: 'install-failed' }] : [],
    );
    assert.deepEqual(f.errors, oldReceipt ? [[slow.pluginId, 'Error: restart failed']] : []);
    assert.equal((await f.inventory.read.instances.getCurrent(fast.pluginId)).packageDigest, releases[1].packageDigest);
    assert.equal(
      (await f.inventory.read.instances.getCurrent(slow.pluginId)).packageDigest,
      oldReceipt ? slow.packageDigest : releases[0].packageDigest,
    );
  });
}

test('an old journal receipt outside the current selection never reactivates', async () => {
  const f = await fixture();
  const pluginId = 'official.agent-access';
  const { packageDigest } = f.entries[0];
  const imported = await f.control.installPackage({
    manifest: manifest({ pluginId, signals: undefined }),
    computedPackageDigest: packageDigest,
    expectedPackageDigest: packageDigest,
    packagePluginId: pluginId,
  });
  const previous = await f.inventory.read.instances.get(imported.pluginInstanceId);
  await writeFile(
    f.options.statePath,
    JSON.stringify({
      schemaVersion: 1,
      plugins: [
        {
          pluginId,
          catalogId: 'agent-access',
          version: '0.1.0-alpha.1',
          packageDigest,
          instanceId: previous.pluginInstanceId,
          revision: previous.lifecycleRevision,
          enabled: true,
          prepared: true,
          done: false,
        },
      ],
    }),
  );
  f.options.bundledDefaults = [{ ...f.entries[1], distribution: 'bundled' }];
  f.options.loadSelection = async () => ({ schemaVersion: 1, plugins: [] });
  const activate = f.options.activate;
  f.options.activate = async (id, instanceId) => {
    if (id === pluginId) throw new Error('Legacy Agent Access runtime is retired');
    await activate(id, instanceId);
  };

  await (await prepareInitialPluginInstallation(f.options)).activate();
  await (await prepareInitialPluginInstallation(f.options)).activate();

  assert.deepEqual(f.errors, []);
  assert.deepEqual(
    f.activated.map(([id]) => id),
    ['test.second'],
  );
  const [record] = JSON.parse(await readFile(f.options.statePath, 'utf8')).plugins;
  assert.equal(record.done, false);
  assert.equal(record.instanceId, previous.pluginInstanceId);
  assert.deepEqual(await f.inventory.read.instances.get(previous.pluginInstanceId), previous);
});

test('settles priority bundled plugins before deferred bundled plugins and remote selection', async () => {
  const f = await fixture();
  const events = [];
  const priorityEntry = {
    catalogId: 'priority-agent',
    pluginId: 'test.priority-agent',
    version: '0.1.0-alpha.1',
    packageDigest: `sha512-${Buffer.alloc(64, 31).toString('base64')}`,
    distribution: 'bundled',
  };
  const deferredEntry = {
    catalogId: 'deferred-feature',
    pluginId: 'test.deferred-feature',
    version: '0.1.0-alpha.1',
    packageDigest: `sha512-${Buffer.alloc(64, 32).toString('base64')}`,
    distribution: 'bundled',
  };
  f.options.bundledDefaults = [priorityEntry, deferredEntry];
  f.options.priorityBundledIds = new Set([priorityEntry.pluginId]);
  const install = async (id, release) => {
    const e = [priorityEntry, deferredEntry].find((item) => item.catalogId === id);
    events.push(`install:${e.pluginId}`);
    return f.control.installPackage({
      manifest: manifest({ pluginId: e.pluginId, signals: undefined }),
      computedPackageDigest: release.packageDigest,
      expectedPackageDigest: release.packageDigest,
      packagePluginId: e.pluginId,
    });
  };
  f.options.installer = {
    install,
    installFromSnapshot: async (_snapshot, id, release) => install(id, release),
  };
  f.options.activate = async (pluginId) => {
    events.push(`activate:${pluginId}`);
  };
  f.options.loadSelection = async () => {
    events.push('loadSelection');
    throw new Error('offline GitHub');
  };
  let settledDuringActivate = null;
  f.options.onPriorityBundledSettled = (outcome) => {
    settledDuringActivate = outcome;
    events.push(`settled:${outcome}`);
    // Deferred bundled feature plugins and remote selection must not have run yet.
    assert.deepEqual(events, ['install:test.priority-agent', 'activate:test.priority-agent', 'settled:ready']);
  };

  const prepared = await prepareInitialPluginInstallation(f.options);
  assert.equal(settledDuringActivate, null);
  await prepared.activate();
  assert.equal(settledDuringActivate, 'ready');
  assert.deepEqual(events, [
    'install:test.priority-agent',
    'activate:test.priority-agent',
    'settled:ready',
    'install:test.deferred-feature',
    'activate:test.deferred-feature',
    'loadSelection',
  ]);
});

test('reports failed priority settlement only when a priority bundled plugin fails', async () => {
  const f = await fixture();
  const priorityEntry = {
    catalogId: 'priority-agent',
    pluginId: 'test.priority-agent',
    version: '0.1.0-alpha.1',
    packageDigest: `sha512-${Buffer.alloc(64, 41).toString('base64')}`,
    distribution: 'bundled',
  };
  const deferredEntry = {
    catalogId: 'deferred-feature',
    pluginId: 'test.deferred-feature',
    version: '0.1.0-alpha.1',
    packageDigest: `sha512-${Buffer.alloc(64, 42).toString('base64')}`,
    distribution: 'bundled',
  };
  f.options.bundledDefaults = [priorityEntry, deferredEntry];
  f.options.priorityBundledIds = new Set([priorityEntry.pluginId]);
  f.options.loadSelection = async () => ({ schemaVersion: 1, plugins: [] });
  f.options.installer = {
    install: async () => {
      throw new Error('priority failure');
    },
    installFromSnapshot: async (_snapshot, catalogId, release) => {
      if (catalogId === priorityEntry.catalogId) throw new Error('priority failure');
      return f.control.installPackage({
        manifest: manifest({ pluginId: deferredEntry.pluginId, signals: undefined }),
        computedPackageDigest: release.packageDigest,
        expectedPackageDigest: release.packageDigest,
        packagePluginId: deferredEntry.pluginId,
      });
    },
  };
  const outcomes = [];
  f.options.onPriorityBundledSettled = (outcome) => outcomes.push(outcome);

  const prepared = await prepareInitialPluginInstallation(f.options);
  await prepared.activate();
  assert.deepEqual(outcomes, ['failed']);
});
