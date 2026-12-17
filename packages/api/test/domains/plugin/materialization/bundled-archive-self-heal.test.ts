import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';

import { packageDirectoryName } from '../../../../src/domains/plugin/external-runtime/filesystem-package-locator.ts';
import type {
  PluginInventoryStore,
  PluginInventoryTransaction,
} from '../../../../src/domains/plugin/host-inventory/ports.ts';
import type {
  PluginInstanceRecord,
  PluginInventorySnapshot,
  PluginPackageRecord,
} from '../../../../src/domains/plugin/host-inventory/types.ts';
import { prepareInitialPluginInstallation } from '../../../../src/domains/plugin/manager/initial-plugin-installation.ts';
import { FilesystemBuiltinPluginPackageMaterializer } from '../../../../src/domains/plugin/manager/package-assets/builtin-package-materializer.ts';
import type { OfficialPluginCatalogEntry } from '../../../../src/domains/plugin/official-catalog.ts';
import { publishPluginPackageArchive } from '../../../../src/domains/plugin/official-package-archive.ts';

const execFileAsync = promisify(execFile);
const PLUGIN_ID = 'test.self-heal';
const PACKAGE_NAME = '@test/self-heal';

class MemoryInventory implements PluginInventoryStore {
  private readonly packages = new Map<string, PluginPackageRecord>();
  private readonly instances = new Map<string, PluginInstanceRecord>();
  /** Simulates an unreadable Host inventory; a read failure never proves absence. */
  failReads: 'instances.get' | 'instances.list' | undefined = undefined;

  readonly read: PluginInventoryTransaction = {
    packages: {
      get: async (digest) => this.packages.get(digest),
      list: async () => [...this.packages.values()],
      put: async (record) => {
        this.packages.set(record.packageDigest, record);
      },
    },
    instances: {
      get: async (id) => {
        if (this.failReads === 'instances.get') throw new Error('EIO');
        return this.instances.get(id);
      },
      getCurrent: async (pluginId) =>
        [...this.instances.values()].find((row) => row.pluginId === pluginId && row.lifecycleState === 'installed'),
      list: async (pluginId, lifecycleState) => {
        if (this.failReads === 'instances.list') throw new Error('EIO');
        return [...this.instances.values()].filter(
          (row) =>
            (!pluginId || row.pluginId === pluginId) && (!lifecycleState || row.lifecycleState === lifecycleState),
        );
      },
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
    const instance = [...this.instances.values()].find(
      (row) => row.pluginId === pluginId && row.lifecycleState === 'installed',
    );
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

interface JournalRecord {
  pluginId: string;
  catalogId: string;
  version: string;
  packageDigest: string;
  enabled: boolean;
  done: boolean;
  prepared?: boolean;
  instanceId?: string;
  revision?: number;
}

interface Fixture {
  readonly root: string;
  readonly packagesRoot: string;
  readonly statePath: string;
  readonly entry: OfficialPluginCatalogEntry;
  readonly bytes: Uint8Array;
  readonly digest: string;
  readonly inventory: MemoryInventory;
}

async function createArchive(sourceRoot: string): Promise<{ bytes: Uint8Array; digest: string }> {
  const packageRoot = join(sourceRoot, 'package');
  await mkdir(join(packageRoot, 'dist'), { recursive: true });
  await writeFile(
    join(packageRoot, 'package.json'),
    `${JSON.stringify({ name: PACKAGE_NAME, version: '1.0.0', type: 'module' })}\n`,
  );
  await writeFile(
    join(packageRoot, 'plugin.yaml'),
    [
      `pluginId: ${PLUGIN_ID}`,
      'version: 1.0.0',
      'contractVersion: 0.1.0',
      'name: Self Heal Fixture',
      'features:',
      '  - id: core',
      '    name: Core',
      '    resources: []',
      '    capabilities: []',
      'runtime:',
      '  transport: builtin',
      '  entrypoint: dist/entry.js',
      '',
    ].join('\n'),
  );
  await writeFile(join(packageRoot, 'dist/entry.js'), 'export const marker = "verified";\n');
  const archivePath = join(sourceRoot, 'package.tgz');
  await execFileAsync('tar', ['czf', archivePath, '-C', sourceRoot, 'package'], { windowsHide: true });
  const bytes = await readFile(archivePath);
  return {
    bytes,
    digest: `sha512-${createHash('sha512').update(bytes).digest('base64')}`,
  };
}

async function createFixture(): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), 'initial-plugin-self-heal-'));
  const source = join(root, 'source');
  await mkdir(source, { recursive: true });
  const archive = await createArchive(source);
  return {
    root,
    packagesRoot: join(root, 'packages'),
    statePath: join(root, 'state', 'initial-plugin-installation.json'),
    entry: {
      catalogId: PLUGIN_ID,
      pluginId: PLUGIN_ID,
      packageName: PACKAGE_NAME,
      version: '1.0.0',
      distribution: 'bundled',
      bundledFormat: 'archive',
      archiveUrl: `builtin://${PLUGIN_ID}/1.0.0`,
      packageDigest: archive.digest,
    },
    bytes: archive.bytes,
    digest: archive.digest,
    inventory: new MemoryInventory(),
  };
}

function instanceRecord(fixture: Fixture, overrides: Partial<PluginInstanceRecord> = {}): PluginInstanceRecord {
  const now = Date.now();
  return {
    pluginInstanceId: 'pi_original',
    pluginId: fixture.entry.pluginId,
    packageDigest: fixture.digest,
    lifecycleState: 'installed',
    configReadiness: 'ready',
    activationState: 'enabled',
    runtimeState: 'stopped',
    lifecycleRevision: 2,
    installedAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function completedReceipt(fixture: Fixture, overrides: Partial<JournalRecord> = {}): JournalRecord {
  return {
    pluginId: fixture.entry.pluginId,
    catalogId: fixture.entry.catalogId,
    version: fixture.entry.version,
    packageDigest: fixture.digest,
    enabled: true,
    done: true,
    prepared: true,
    instanceId: 'pi_original',
    revision: 2,
    ...overrides,
  };
}

async function writeJournal(fixture: Fixture, records: readonly JournalRecord[]): Promise<void> {
  await mkdir(dirname(fixture.statePath), { recursive: true });
  await writeFile(fixture.statePath, `${JSON.stringify({ schemaVersion: 1, plugins: records })}\n`);
}

async function readJournal(fixture: Fixture): Promise<JournalRecord[]> {
  return (JSON.parse(await readFile(fixture.statePath, 'utf8')) as { plugins: JournalRecord[] }).plugins;
}

function archiveRoot(fixture: Fixture): string {
  return join(fixture.packagesRoot, packageDirectoryName(fixture.digest));
}

async function publishInstalledArchive(fixture: Fixture): Promise<void> {
  await publishPluginPackageArchive(fixture.packagesRoot, fixture.digest, fixture.bytes);
}

async function removeInstalledArchive(fixture: Fixture): Promise<void> {
  await rm(archiveRoot(fixture), { recursive: true, force: true });
}

interface RunOptions {
  readonly quarantined?: boolean;
  readonly rejectInstall?: boolean;
}

function createRun(fixture: Fixture, options: RunOptions = {}) {
  const installs: string[] = [];
  const restores: string[] = [];
  const activations: string[] = [];
  const completed: string[] = [];
  const failures: { pluginId: string; reason: string }[] = [];
  let installCount = 0;

  const installer = {
    async installFromSnapshot(
      _snapshot: unknown,
      catalogId: string,
      release: { readonly version: string; readonly packageDigest: string },
    ) {
      installs.push(catalogId);
      if (options.rejectInstall) throw new Error('admission denied');
      if (release.version !== fixture.entry.version || release.packageDigest !== fixture.entry.packageDigest) {
        throw new Error('STALE_CATALOG');
      }
      await publishPluginPackageArchive(fixture.packagesRoot, release.packageDigest, fixture.bytes);
      installCount += 1;
      const pluginInstanceId = `pi_healed_${installCount}`;
      fixture.inventory.putInstance(instanceRecord(fixture, { pluginInstanceId }));
      return { pluginInstanceId, packageDigest: release.packageDigest };
    },
  };

  const prepared = prepareInitialPluginInstallation({
    statePath: fixture.statePath,
    inventory: fixture.inventory,
    catalog: { snapshot: async () => ({ entries: [], status: 'fresh' as const, checkedAt: null }) },
    installer,
    loadSelection: async () => ({ schemaVersion: 1, plugins: [] }),
    bundledDefaults: [fixture.entry],
    packagesRoot: fixture.packagesRoot,
    restoreBundledArchive: async (entry) => {
      restores.push(entry.pluginId);
      await publishPluginPackageArchive(fixture.packagesRoot, entry.packageDigest, fixture.bytes);
    },
    isQuarantined: async () => options.quarantined === true,
    reconcile: async () => {},
    activate: async (pluginId) => {
      activations.push(pluginId);
    },
    progress: {
      planned() {},
      completed(pluginId) {
        completed.push(pluginId);
      },
      failed(pluginId, reason) {
        failures.push({ pluginId, reason });
      },
    },
    onFailure: () => {},
  });

  return { prepared, installs, restores, activations, completed, failures };
}

async function materialize(fixture: Fixture) {
  return new FilesystemBuiltinPluginPackageMaterializer({ packagesRoot: fixture.packagesRoot }).resolve({
    pluginInstanceId: 'pi_check',
    pluginId: fixture.entry.pluginId,
    packageDigest: fixture.digest,
    packageName: fixture.entry.packageName,
    sourceKind: 'catalog',
  });
}

test('heals a completed receipt whose installed entity is gone', async (t) => {
  const fixture = await createFixture();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  // The previous install left a durable receipt and verified bytes, but neither
  // the inventory entity nor the digest-addressed archive survived.
  await writeJournal(fixture, [completedReceipt(fixture)]);
  const run = createRun(fixture);

  const prepared = await run.prepared;
  await prepared.activate();

  assert.equal(run.installs.length, 1, 'the trusted bundled release is admitted exactly once');
  assert.equal(run.restores.length, 0, 'a full reinstall republishes through the verified installer');
  const [persisted] = await readJournal(fixture);
  assert.equal(persisted.done, true);
  assert.equal(persisted.instanceId, 'pi_healed_1');
  const instances = await fixture.inventory.read.instances.list(fixture.entry.pluginId);
  assert.equal(instances.length, 1);
  assert.equal(instances[0].packageDigest, fixture.digest);
  assert.deepEqual(await readFile(join(archiveRoot(fixture), 'package.tgz')), Buffer.from(fixture.bytes));

  const materialized = await materialize(fixture);
  try {
    assert.equal(
      await readFile(join(materialized.rootDir, 'dist/entry.js'), 'utf8'),
      'export const marker = "verified";\n',
    );
  } finally {
    await materialized.release();
  }
});

test('does not reinstall an intact completed receipt', async (t) => {
  const fixture = await createFixture();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  await publishInstalledArchive(fixture);
  fixture.inventory.putInstance(instanceRecord(fixture));
  await writeJournal(fixture, [completedReceipt(fixture)]);
  const run = createRun(fixture);

  const prepared = await run.prepared;
  await prepared.activate();

  assert.equal(run.installs.length, 0);
  assert.equal(run.restores.length, 0);
  assert.equal(run.activations.length, 0);
  const [persisted] = await readJournal(fixture);
  assert.equal(persisted.instanceId, 'pi_original');
});

test('leaves a retired uninstall tombstone alone', async (t) => {
  const fixture = await createFixture();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  fixture.inventory.putInstance(
    instanceRecord(fixture, { lifecycleState: 'retired', retiredAt: Date.now(), activationState: 'disabled' }),
  );
  await writeJournal(fixture, [completedReceipt(fixture)]);
  const run = createRun(fixture);

  await (await run.prepared).activate();

  assert.equal(run.installs.length, 0);
  assert.equal(run.restores.length, 0);
  assert.equal((await readJournal(fixture))[0].done, true);
});

test('leaves a newer owner upgrade alone', async (t) => {
  const fixture = await createFixture();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  fixture.inventory.putInstance(
    instanceRecord(fixture, {
      pluginInstanceId: 'pi_upgraded',
      packageDigest: `sha512-${Buffer.alloc(64, 9).toString('base64')}`,
    }),
  );
  await writeJournal(fixture, [completedReceipt(fixture)]);
  const run = createRun(fixture);

  await (await run.prepared).activate();

  assert.equal(run.installs.length, 0);
  assert.equal(run.restores.length, 0);
  assert.equal((await readJournal(fixture))[0].done, true);
});

test('leaves a disabled receipt alone', async (t) => {
  const fixture = await createFixture();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  await writeJournal(fixture, [completedReceipt(fixture, { enabled: false })]);
  const run = createRun(fixture);

  await (await run.prepared).activate();

  assert.equal(run.installs.length, 0);
  assert.equal(run.restores.length, 0);
  assert.equal((await readJournal(fixture))[0].done, true);
});

test('leaves a disabled installed instance alone even when its archive is gone', async (t) => {
  const fixture = await createFixture();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  // Owner disable keeps lifecycleState installed; only activationState records the intent.
  fixture.inventory.putInstance(instanceRecord(fixture, { activationState: 'disabled' }));
  await writeJournal(fixture, [completedReceipt(fixture)]);
  const run = createRun(fixture);

  await (await run.prepared).activate();

  assert.equal(run.installs.length, 0);
  assert.equal(run.restores.length, 0, 'a disabled owner state is never repaired');
  assert.equal((await readJournal(fixture))[0].done, true);
});

test('refuses a receipt whose version or digest no longer matches the bundled release', async (t) => {
  const fixture = await createFixture();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  await writeJournal(fixture, [
    completedReceipt(fixture, {
      version: '0.9.0',
      packageDigest: `sha512-${Buffer.alloc(64, 7).toString('base64')}`,
    }),
  ]);
  const run = createRun(fixture);

  await (await run.prepared).activate();

  assert.equal(run.installs.length, 0);
  assert.equal(run.restores.length, 0);
  assert.equal((await readJournal(fixture))[0].done, true);
});

test('refuses to heal a quarantined plugin', async (t) => {
  const fixture = await createFixture();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  await writeJournal(fixture, [completedReceipt(fixture)]);
  const run = createRun(fixture, { quarantined: true });

  await (await run.prepared).activate();

  assert.equal(run.installs.length, 0);
  assert.equal(run.restores.length, 0);
  assert.equal((await readJournal(fixture))[0].done, true);
});

test('stays closed when the receipt entity cannot be read', async (t) => {
  const fixture = await createFixture();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  fixture.inventory.failReads = 'instances.get';
  await writeJournal(fixture, [completedReceipt(fixture)]);
  const run = createRun(fixture);

  await (await run.prepared).activate();

  assert.equal(run.installs.length, 0);
  assert.equal(run.restores.length, 0);
  const [persisted] = await readJournal(fixture);
  assert.equal(persisted.done, true);
  assert.equal(persisted.instanceId, 'pi_original');
});

test('never turns an unreadable instance list into a reinstall', async (t) => {
  const fixture = await createFixture();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  fixture.inventory.failReads = 'instances.list';
  await writeJournal(fixture, [completedReceipt(fixture)]);
  const run = createRun(fixture);

  await (await run.prepared).activate();

  assert.equal(run.installs.length, 0);
  assert.equal(run.restores.length, 0);
  assert.equal((await readJournal(fixture))[0].done, true);
});

test('restores only an absent digest archive for an otherwise intact receipt', async (t) => {
  const fixture = await createFixture();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  fixture.inventory.putInstance(instanceRecord(fixture));
  await publishInstalledArchive(fixture);
  await removeInstalledArchive(fixture);
  await writeJournal(fixture, [completedReceipt(fixture)]);
  const run = createRun(fixture);

  await (await run.prepared).activate();

  assert.equal(run.installs.length, 0, 'the inventory entity is intact');
  assert.equal(run.restores.length, 1);
  assert.deepEqual(await readFile(join(archiveRoot(fixture), 'package.tgz')), Buffer.from(fixture.bytes));
  const materialized = await materialize(fixture);
  try {
    assert.equal(
      await readFile(join(materialized.rootDir, 'dist/entry.js'), 'utf8'),
      'export const marker = "verified";\n',
    );
  } finally {
    await materialized.release();
  }
});

test('never overwrites a replaced archive', async (t) => {
  const fixture = await createFixture();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  fixture.inventory.putInstance(instanceRecord(fixture));
  await publishInstalledArchive(fixture);
  await writeFile(join(archiveRoot(fixture), 'package.tgz'), 'tampered');
  await writeJournal(fixture, [completedReceipt(fixture)]);
  const run = createRun(fixture);

  await (await run.prepared).activate();

  assert.equal(run.restores.length, 0, 'present bytes are never replaced automatically');
  assert.equal(run.installs.length, 0);
  assert.equal(await readFile(join(archiveRoot(fixture), 'package.tgz'), 'utf8'), 'tampered');
  await assert.rejects(materialize(fixture));
});

test('a rejected reinstall keeps the receipt resumable', async (t) => {
  const fixture = await createFixture();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  await writeJournal(fixture, [completedReceipt(fixture)]);
  const run = createRun(fixture, { rejectInstall: true });

  await (await run.prepared).activate();

  assert.equal(run.installs.length, 1);
  const [persisted] = await readJournal(fixture);
  assert.equal(persisted.done, false, 'a rejected admission is never marked complete');
  assert.deepEqual(run.failures, [{ pluginId: fixture.entry.pluginId, reason: 'install-failed' }]);
  assert.equal((await fixture.inventory.read.instances.list(fixture.entry.pluginId)).length, 0);
});
