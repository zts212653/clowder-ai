import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import type {
  PluginInventoryStore,
  PluginInventoryTransaction,
} from '../../../src/domains/plugin/host-inventory/ports.js';
import type {
  PluginInstanceRecord,
  PluginInventorySnapshot,
  PluginPackageRecord,
} from '../../../src/domains/plugin/host-inventory/types.js';
import {
  type InitialPluginProgress,
  prepareInitialPluginInstallation,
} from '../../../src/domains/plugin/manager/initial-plugin-installation.js';
import {
  initialPluginJournalWritesSettled,
  saveInitialPluginJournal,
} from '../../../src/domains/plugin/manager/initial-plugin-journal.js';
import type { OfficialPluginCatalogEntry } from '../../../src/domains/plugin/official-catalog.js';

const PLUGIN_COUNT = 7;

/** Minimal inventory authority for the installer/activation orchestration under test. */
class FakeInventoryStore implements PluginInventoryStore {
  private readonly packages = new Map<string, PluginPackageRecord>();
  private readonly instances = new Map<string, PluginInstanceRecord>();

  readonly read: PluginInventoryTransaction = {
    packages: {
      get: async (digest) => this.packages.get(digest),
      list: async () => [...this.packages.values()],
      put: async (record) => {
        this.packages.set(record.packageDigest, record);
      },
    },
    instances: {
      get: async (id) => this.instances.get(id),
      getCurrent: async (pluginId) => [...this.instances.values()].find((row) => row.pluginId === pluginId),
      list: async (pluginId, lifecycleState) =>
        [...this.instances.values()].filter(
          (row) =>
            (!pluginId || row.pluginId === pluginId) && (!lifecycleState || row.lifecycleState === lifecycleState),
        ),
      put: async (record) => {
        this.instances.set(record.pluginInstanceId, record);
      },
    },
  };

  async hasRecords(): Promise<boolean> {
    return this.instances.size > 0 || this.packages.size > 0;
  }
  async readAuthority(pluginInstanceId: string) {
    const instance = this.instances.get(pluginInstanceId);
    return instance ? { instance, packageRecord: this.packages.get(instance.packageDigest) } : undefined;
  }
  async readCurrentAuthority(pluginId: string) {
    const instance = await this.read.instances.getCurrent(pluginId);
    return instance ? { instance, packageRecord: this.packages.get(instance.packageDigest) } : undefined;
  }
  async snapshot(): Promise<PluginInventorySnapshot> {
    return { schemaVersion: 1, packages: [...this.packages.values()], instances: [...this.instances.values()] };
  }
  async transaction<T>(work: (transaction: PluginInventoryTransaction) => Promise<T> | T): Promise<T> {
    return work(this.read);
  }
  putInstance(record: PluginInstanceRecord): void {
    this.instances.set(record.pluginInstanceId, record);
  }
}

function catalogEntry(
  index: number,
  metadata: Partial<Pick<OfficialPluginCatalogEntry, 'sizeBytes' | 'hasConsole' | 'defaultEnabled'>> = {},
): OfficialPluginCatalogEntry {
  const pluginId = `test.priority-${index}`;
  return {
    catalogId: pluginId,
    pluginId,
    packageName: `@test/priority-${index}`,
    version: '1.0.0',
    distribution: 'bundled',
    bundledFormat: 'archive',
    archiveUrl: `https://example.invalid/${pluginId}.tgz`,
    packageDigest: `sha512-priority-${index}`,
    ...metadata,
  };
}

interface HarnessOptions {
  readonly statePath: string;
  readonly entries: readonly OfficialPluginCatalogEntry[];
  readonly installDelayMs: number;
  readonly activateDelayMs: number;
  readonly failInstallFor?: string;
  readonly failActivateFor?: string;
  readonly priorityIds?: readonly string[];
  readonly holdInstall?: { readonly pluginId: string; readonly release: Promise<void> };
  readonly concurrency?: number;
  readonly onProgress?: InitialPluginProgress;
  readonly remoteCatalog?: readonly OfficialPluginCatalogEntry[];
  readonly selection?: readonly { pluginId: string; enabled: boolean }[];
  readonly isSupersededBundledPlugin?: (pluginId: string) => boolean;
}

function createHarness(options: HarnessOptions) {
  const store = new FakeInventoryStore();
  const installs = new Map<string, string>();
  const activations: string[] = [];
  let activeInstalls = 0;
  let activeActivations = 0;
  let maxInstalls = 0;
  let maxActivations = 0;
  let settled: 'ready' | 'failed' | undefined;
  let settledCalls = 0;

  const installer = {
    async installFromSnapshot(
      _snapshot: unknown,
      catalogId: string,
      expectedRelease: { readonly version: string; readonly packageDigest: string },
      _admitVerified?: unknown,
      signal?: AbortSignal,
    ) {
      const entry = [...options.entries, ...(options.remoteCatalog ?? [])].find(
        (candidate) => candidate.catalogId === catalogId,
      );
      assert.ok(entry, `unknown catalog entry ${catalogId}`);
      activeInstalls += 1;
      maxInstalls = Math.max(maxInstalls, activeInstalls);
      try {
        await delay(options.installDelayMs, undefined, { signal });
        if (options.holdInstall?.pluginId === entry.pluginId) await options.holdInstall.release;
        if (options.failInstallFor === entry.pluginId) throw new Error(`install failed for ${entry.pluginId}`);
        const pluginInstanceId = `pi_${entry.pluginId}`;
        const now = Date.now();
        const record: PluginInstanceRecord = {
          pluginInstanceId,
          pluginId: entry.pluginId,
          packageDigest: expectedRelease.packageDigest,
          lifecycleState: 'installed',
          configReadiness: 'ready',
          activationState: 'disabled',
          runtimeState: 'stopped',
          lifecycleRevision: 1,
          installedAt: now,
          updatedAt: now,
        };
        await store.transaction(async (transaction) => {
          await transaction.instances.put(record);
        });
        installs.set(entry.pluginId, pluginInstanceId);
        return { pluginInstanceId, packageDigest: expectedRelease.packageDigest };
      } finally {
        activeInstalls -= 1;
      }
    },
  };

  const installation = prepareInitialPluginInstallation({
    statePath: options.statePath,
    inventory: store,
    catalog: {
      snapshot: async () => ({ entries: options.remoteCatalog ?? [], status: 'fresh', checkedAt: null }),
    },
    installer,
    loadSelection: async () => ({
      schemaVersion: 1,
      plugins: options.selection ?? [],
    }),
    bundledDefaults: options.entries,
    priorityBundledIds: new Set(options.priorityIds ?? options.entries.map(({ pluginId }) => pluginId)),
    ...(options.concurrency === undefined ? {} : { priorityConcurrency: options.concurrency }),
    ...(options.isSupersededBundledPlugin === undefined
      ? {}
      : { isSupersededBundledPlugin: options.isSupersededBundledPlugin }),
    onPriorityBundledSettled: (outcome) => {
      settled = outcome;
      settledCalls += 1;
    },
    reconcile: async () => {},
    activate: async (pluginId: string) => {
      activeActivations += 1;
      maxActivations = Math.max(maxActivations, activeActivations);
      try {
        await delay(options.activateDelayMs);
        if (options.failActivateFor === pluginId) throw new Error(`activate failed for ${pluginId}`);
        activations.push(pluginId);
      } finally {
        activeActivations -= 1;
      }
    },
    progress: options.onProgress,
    onFailure: () => {},
  });

  return {
    installation,
    installs,
    activations,
    get maxInstalls() {
      return maxInstalls;
    },
    get maxActivations() {
      return maxActivations;
    },
    get settled() {
      return settled;
    },
    get settledCalls() {
      return settledCalls;
    },
  };
}

async function withTempDir(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), 'initial-plugin-concurrency-'));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function readJournal(statePath: string) {
  return JSON.parse(await readFile(statePath, 'utf8')) as {
    plugins: { pluginId: string; enabled: boolean; done: boolean; prepared?: boolean }[];
  };
}

test('priority bundled installs and activations overlap under bounded concurrency', async () => {
  await withTempDir(async (directory) => {
    const entries = Array.from({ length: PLUGIN_COUNT }, (_, index) => catalogEntry(index));
    const statePath = join(directory, 'plugins', 'initial-plugin-installation.json');
    const harness = createHarness({
      statePath,
      entries,
      installDelayMs: 60,
      activateDelayMs: 60,
      concurrency: 4,
    });

    const prepared = await harness.installation;
    await prepared.activate();
    await initialPluginJournalWritesSettled(statePath);

    assert.equal(harness.settled, 'ready');
    assert.equal(harness.settledCalls, 1);
    assert.equal(harness.activations.length, PLUGIN_COUNT);
    // Serial execution would never exceed one in-flight plugin.
    assert.ok(harness.maxInstalls >= 3, `expected overlapping installs, saw ${harness.maxInstalls}`);
    assert.ok(harness.maxActivations >= 3, `expected overlapping activations, saw ${harness.maxActivations}`);

    const journal = await readJournal(statePath);
    assert.equal(journal.plugins.length, PLUGIN_COUNT);
    assert.ok(
      journal.plugins.every((record) => record.done),
      'every receipt must be durable',
    );
    const files = await readdir(join(directory, 'plugins'));
    assert.deepEqual(
      files.filter((file) => file.endsWith('.tmp')),
      [],
      'no temporary journal file may survive the serialized writer',
    );
  });
});

test('a ready priority adapter can activate while a peer installs without settling the whole group', async () => {
  await withTempDir(async (directory) => {
    const entries = [catalogEntry(0), catalogEntry(1), catalogEntry(2)];
    const [slow, fast, deferred] = entries;
    const release = Promise.withResolvers<void>();
    const ready = Promise.withResolvers<void>();
    const harness = createHarness({
      statePath: join(directory, 'plugins', 'initial-plugin-installation.json'),
      entries,
      priorityIds: [slow.pluginId, fast.pluginId],
      installDelayMs: 0,
      activateDelayMs: 0,
      holdInstall: { pluginId: slow.pluginId, release: release.promise },
      onProgress: {
        planned() {},
        failed() {},
        completed(pluginId) {
          if (pluginId === fast.pluginId) ready.resolve();
        },
      },
    });
    const finished = harness.installation.then((prepared) => {
      assert.deepEqual(harness.activations, []);
      return prepared.activate();
    });
    try {
      await Promise.race([
        ready.promise,
        delay(2_000).then(() => assert.fail('Ready priority adapter blocked by a different install')),
      ]);
      assert.ok(harness.activations.includes(fast.pluginId));
      assert.equal(harness.activations.includes(slow.pluginId), false, 'the held priority install blocks itself only');
      assert.equal(harness.settled, undefined);
      // The deferred bundle now shares the startup pool, so it may start while a priority peer
      // is still installing; the priority barrier only waits for its own adapters.
      assert.equal(harness.settled, undefined);
    } finally {
      release.resolve();
      await finished;
    }
    assert.equal(harness.settled, 'ready');
    assert.deepEqual([...harness.activations].sort(), [fast, slow, deferred].map(({ pluginId }) => pluginId).sort());
  });
});

test('a default-disabled priority adapter installs without activation and does not fail the barrier', async () => {
  await withTempDir(async (directory) => {
    const disabled = catalogEntry(0, { defaultEnabled: false });
    const enabled = catalogEntry(1);
    const statePath = join(directory, 'plugins', 'initial-plugin-installation.json');
    const harness = createHarness({
      statePath,
      entries: [disabled, enabled],
      installDelayMs: 0,
      activateDelayMs: 0,
    });

    const prepared = await harness.installation;
    await prepared.activate();
    await initialPluginJournalWritesSettled(statePath);

    assert.equal(harness.settled, 'ready');
    assert.equal(harness.installs.has(disabled.pluginId), true, 'the default-disabled adapter is still installed');
    assert.deepEqual(harness.activations, [enabled.pluginId]);
    const journal = await readJournal(statePath);
    assert.deepEqual(
      journal.plugins.map(({ pluginId, enabled: intent, done }) => ({ pluginId, intent, done })),
      [
        { pluginId: disabled.pluginId, intent: false, done: true },
        { pluginId: enabled.pluginId, intent: true, done: true },
      ],
    );
  });
});

test('bounded concurrency is measurably faster than a serial pass', async () => {
  await withTempDir(async (directory) => {
    const entries = Array.from({ length: PLUGIN_COUNT }, (_, index) => catalogEntry(index));

    const serialHarness = createHarness({
      statePath: join(directory, 'serial', 'initial-plugin-installation.json'),
      entries,
      installDelayMs: 40,
      activateDelayMs: 40,
      concurrency: 1,
    });
    const serialStart = performance.now();
    const serialPrepared = await serialHarness.installation;
    await serialPrepared.activate();
    const serialMs = performance.now() - serialStart;

    const parallelHarness = createHarness({
      statePath: join(directory, 'parallel', 'initial-plugin-installation.json'),
      entries,
      installDelayMs: 40,
      activateDelayMs: 40,
      concurrency: 4,
    });
    const parallelStart = performance.now();
    const parallelPrepared = await parallelHarness.installation;
    await parallelPrepared.activate();
    const parallelMs = performance.now() - parallelStart;

    assert.equal(serialHarness.settled, 'ready');
    assert.equal(parallelHarness.settled, 'ready');
    // Serial lower bound is 7 * (40 + 40) = 560ms; four workers need two waves.
    assert.ok(
      parallelMs < serialMs * 0.7,
      `expected parallel wall time (${parallelMs.toFixed(0)}ms) well below serial (${serialMs.toFixed(0)}ms)`,
    );
  });
});

test('one failing install does not block independent plugins or the settled receipt', async () => {
  await withTempDir(async (directory) => {
    const entries = Array.from({ length: PLUGIN_COUNT }, (_, index) => catalogEntry(index));
    const failing = entries[2].pluginId;
    const statePath = join(directory, 'plugins', 'initial-plugin-installation.json');
    const harness = createHarness({
      statePath,
      entries,
      installDelayMs: 10,
      activateDelayMs: 10,
      failInstallFor: failing,
      concurrency: 4,
    });

    const prepared = await harness.installation;
    await prepared.activate();
    await initialPluginJournalWritesSettled(statePath);

    assert.equal(harness.settled, 'failed');
    const expectedActivated = entries
      .filter(({ pluginId }) => pluginId !== failing)
      .map(({ pluginId }) => pluginId)
      .sort();
    assert.deepEqual([...harness.activations].sort(), expectedActivated);
    const journal = await readJournal(statePath);
    const failedRecord = journal.plugins.find((record) => record.pluginId === failing);
    assert.equal(failedRecord?.done, false, 'the failed receipt stays resumable');
    assert.ok(
      journal.plugins.filter((record) => record.pluginId !== failing).every((record) => record.done),
      'independent plugins must still complete',
    );
  });
});

test('one failing activation does not block independent plugins or the settled receipt', async () => {
  await withTempDir(async (directory) => {
    const entries = Array.from({ length: PLUGIN_COUNT }, (_, index) => catalogEntry(index));
    const failing = entries[4].pluginId;
    const statePath = join(directory, 'plugins', 'initial-plugin-installation.json');
    const harness = createHarness({
      statePath,
      entries,
      installDelayMs: 10,
      activateDelayMs: 10,
      failActivateFor: failing,
      concurrency: 4,
    });

    const prepared = await harness.installation;
    await prepared.activate();
    await initialPluginJournalWritesSettled(statePath);

    assert.equal(harness.settled, 'failed');
    assert.deepEqual(
      [...harness.activations].sort(),
      entries
        .filter(({ pluginId }) => pluginId !== failing)
        .map(({ pluginId }) => pluginId)
        .sort(),
    );
    const journal = await readJournal(statePath);
    assert.equal(journal.plugins.find((record) => record.pluginId === failing)?.done, false);
  });
});

test('a prepared bundled feature starts while an unrelated archive is still installing', async () => {
  await withTempDir(async (directory) => {
    const entries = Array.from({ length: 3 }, (_, index) => catalogEntry(index));
    const [agent, slow, fast] = entries;
    const planned = new Set<string>();
    let releaseInstall!: () => void;
    let completeFeature!: () => void;
    const hold = new Promise<void>((resolve) => {
      releaseInstall = resolve;
    });
    const completed = new Promise<void>((resolve) => {
      completeFeature = resolve;
    });
    const statePath = join(directory, 'plugins', 'initial-plugin-installation.json');
    const harness = createHarness({
      statePath,
      entries,
      priorityIds: [agent.pluginId],
      holdInstall: { pluginId: slow.pluginId, release: hold },
      installDelayMs: 5,
      activateDelayMs: 5,
      onProgress: {
        planned(pluginIds) {
          for (const id of pluginIds) planned.add(id);
        },
        failed() {},
        completed(pluginId) {
          if (pluginId === fast.pluginId) completeFeature();
        },
      },
    });
    const prepared = await harness.installation;
    // Owner reads can arrive as soon as the priority agent opens the chat.
    assert.ok(planned.has(fast.pluginId));
    assert.equal(harness.installs.has(fast.pluginId), false);
    const finished = prepared.activate();
    try {
      await Promise.race([
        completed,
        delay(2_000, undefined, { ref: false }).then(() => {
          throw new Error('A ready feature waited for the unrelated archive');
        }),
      ]);
      assert.deepEqual(harness.activations, [agent.pluginId, fast.pluginId]);
      assert.equal(harness.settled, 'ready');
    } finally {
      releaseInstall();
      await finished;
    }
    assert.equal(harness.activations.at(-1), slow.pluginId);
  });
});

async function waitFor(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('condition did not settle in time');
    await delay(5);
  }
}

test('light console bundles start before a heavy archive and the priority barrier settles early', async () => {
  await withTempDir(async (directory) => {
    const agent = catalogEntry(0, { sizeBytes: 400_000 });
    const heavy = catalogEntry(1, { sizeBytes: 18_000_000, hasConsole: true });
    const lightUi = catalogEntry(2, { sizeBytes: 20_000, hasConsole: true });
    const release = Promise.withResolvers<void>();
    const harness = createHarness({
      statePath: join(directory, 'plugins', 'initial-plugin-installation.json'),
      entries: [heavy, agent, lightUi],
      priorityIds: [agent.pluginId],
      installDelayMs: 1,
      activateDelayMs: 1,
      // Two workers expose the declared order: small UI, priority adapter, heavy archive.
      concurrency: 2,
      holdInstall: { pluginId: heavy.pluginId, release: release.promise },
    });
    const prepared = await harness.installation;
    const finished = prepared.activate();
    try {
      await waitFor(() => harness.settled !== undefined);
      assert.equal(harness.settled, 'ready');
      assert.deepEqual([...harness.activations].sort(), [agent.pluginId, lightUi.pluginId].sort());
      assert.equal(harness.installs.has(heavy.pluginId), false, 'the heavy archive is still held');
    } finally {
      release.resolve();
      await finished;
    }
    assert.equal(harness.activations.at(-1), heavy.pluginId);
  });
});

test('a bundled feedback variant suppresses its superseded remote default', async () => {
  await withTempDir(async (directory) => {
    const bundled = catalogEntry(0);
    const superseded = {
      ...catalogEntry(1),
      catalogId: 'test.public-feedback',
      pluginId: 'test.public-feedback',
      packageDigest: 'sha512-public-feedback',
    };
    const remote = {
      ...catalogEntry(2),
      catalogId: 'test.remote',
      pluginId: 'test.remote',
      packageDigest: 'sha512-remote',
    };
    const harness = createHarness({
      statePath: join(directory, 'plugins', 'initial-plugin-installation.json'),
      entries: [bundled],
      priorityIds: [bundled.pluginId],
      installDelayMs: 0,
      activateDelayMs: 0,
      selection: [
        { pluginId: superseded.pluginId, enabled: true },
        { pluginId: remote.pluginId, enabled: true },
      ],
      remoteCatalog: [superseded, remote],
      isSupersededBundledPlugin: (pluginId) => pluginId === superseded.pluginId,
    });
    const prepared = await harness.installation;
    await prepared.activate();
    assert.equal(harness.installs.has(superseded.pluginId), false, 'the superseded default stays uninstalled');
    assert.equal(harness.installs.has(remote.pluginId), true, 'unrelated remote defaults still install');
  });
});

test('concurrent journal writers serialize without temporary-name collisions', async () => {
  await withTempDir(async (directory) => {
    const statePath = join(directory, 'plugins', 'initial-plugin-installation.json');
    // Simulate bursty step completions from several plugins. A shared temporary
    // name used to let one rename delete another writer's bytes on Windows.
    await Promise.all(
      Array.from({ length: 64 }, (_, index) => saveInitialPluginJournal(statePath, { schemaVersion: 1, seq: index })),
    );
    await initialPluginJournalWritesSettled(statePath);

    const persisted = JSON.parse(await readFile(statePath, 'utf8')) as { seq: number };
    assert.equal(persisted.seq, 63);
    const files = await readdir(join(directory, 'plugins'));
    assert.deepEqual(files, ['initial-plugin-installation.json']);
  });
});
