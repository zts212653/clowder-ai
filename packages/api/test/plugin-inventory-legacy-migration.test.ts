import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, type TestContext, test } from 'node:test';
import Database from 'better-sqlite3';
import { MessageStore } from '../src/domains/cats/services/stores/ports/MessageStore.js';
import {
  FilePluginInventoryStore,
  HostInventoryControlPlane,
  MemoryPluginInventoryStore,
} from '../src/domains/plugin/host-inventory/index.js';
import { parsePluginInventorySnapshot } from '../src/domains/plugin/host-inventory/snapshot.js';
import { createDormantPluginRuntimeComposition } from '../src/domains/plugin/runtime-composition.js';
import { PluginStateClient } from '../src/domains/plugin/state-worker/client.js';
import { SqlitePluginInventoryStore } from '../src/domains/plugin/state-worker/stores.js';

type JsonRecord = Record<string, unknown>;
interface InventoryJson {
  schemaVersion: number;
  packages: JsonRecord[];
  instances: JsonRecord[];
}
type InventorySnapshot = Awaited<ReturnType<SqlitePluginInventoryStore['snapshot']>>;

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const sha512 = (text: string) => `sha512-${createHash('sha512').update(text).digest('base64')}`;

const directories: string[] = [];
after(async () => {
  for (const directory of directories) await rm(directory, { recursive: true, force: true });
});

async function tempDir(prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  directories.push(directory);
  return directory;
}

function candidate(pluginId: string, archive: string) {
  const digest = sha512(archive);
  return {
    manifest: {
      pluginId,
      version: '1.0.0',
      contractVersion: '0.1.0',
      name: `Fixture ${pluginId}`,
      features: [{ id: 'agent', name: 'Agent', resources: [] }],
      runtime: { transport: 'builtin' },
    },
    computedPackageDigest: digest,
    expectedPackageDigest: digest,
    packagePluginId: pluginId,
  };
}

async function seedSnapshot(pluginIds: readonly string[]): Promise<InventoryJson> {
  const store = new MemoryPluginInventoryStore();
  let instance = 0;
  let now = 1_000;
  const controlPlane = new HostInventoryControlPlane(store, {
    createInstanceId: () => `pi_${++instance}`,
    now: () => now++,
  });
  for (const [index, pluginId] of pluginIds.entries()) {
    await controlPlane.installPackage(candidate(pluginId, `archive:${pluginId}:${index}`));
  }
  return JSON.parse(JSON.stringify(await store.snapshot())) as InventoryJson;
}

const legacyProfile = {
  id: 'legacy',
  name: 'Legacy',
  command: 'node',
  startupArgs: ['agent.js'],
  spawnInProjectRoot: true,
};

function legacyMetadata(): JsonRecord {
  return {
    catalog: {
      configurationKey: 'clients',
      presets: [{ ...legacyProfile, id: 'preset', name: 'Preset' }],
      clients: [{ id: 'legacy', name: 'Legacy', spawnInProjectRoot: true }],
      defaultClient: { ...legacyProfile },
    },
  };
}

const migratedMetadata = {
  catalog: {
    configurationKey: 'clients',
    presets: [{ id: 'preset', name: 'Preset', command: 'node', startupArgs: ['agent.js'] }],
    clients: [{ id: 'legacy', name: 'Legacy' }],
    defaultClient: { id: 'legacy', name: 'Legacy', command: 'node', startupArgs: ['agent.js'] },
  },
};

async function openSqlite(t: TestContext, file: string) {
  const client = new PluginStateClient();
  t.after(async () => {
    await client.close().catch(() => {});
  });
  const store = new SqlitePluginInventoryStore(file, { client });
  await store.initialize();
  return { client, store };
}

function captureWarnings() {
  const lines: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => {
    lines.push(args.map((arg) => String(arg)).join(' '));
  };
  return {
    lines,
    restore: () => {
      console.warn = original;
    },
  };
}

function skippedEvents(lines: readonly string[]) {
  return lines
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as JsonRecord];
      } catch {
        return [];
      }
    })
    .filter((event) => event.event === 'plugin_inventory_record_skipped');
}

test('legacy agentClientMetadata migrates explicitly on parse and unknown fields stay strict', async () => {
  const snapshot = await seedSnapshot(['local.legacy-meta']);
  snapshot.packages[0]!.agentClientMetadata = legacyMetadata();
  const before = structuredClone(snapshot);
  const parsed = parsePluginInventorySnapshot(snapshot);
  assert.deepEqual(parsed.packages[0]?.agentClientMetadata, migratedMetadata);
  assert.equal(JSON.stringify(parsed.packages[0]?.agentClientMetadata).includes('spawnInProjectRoot'), false);
  assert.deepEqual(snapshot, before, 'migration must not mutate its input');

  const unknownField = {
    ...snapshot,
    packages: [
      {
        ...snapshot.packages[0],
        agentClientMetadata: { ...legacyMetadata(), unexpectedAuthority: true },
      },
    ],
  };
  assert.throws(() => parsePluginInventorySnapshot(unknownField), { code: 'CORRUPT_SNAPSHOT' });
  const unknownProfileField = {
    ...snapshot,
    packages: [
      {
        ...snapshot.packages[0],
        agentClientMetadata: {
          catalog: {
            configurationKey: 'clients',
            presets: [{ ...legacyProfile, unexpectedSecurityField: true }],
            clients: [],
          },
        },
      },
    ],
  };
  assert.throws(() => parsePluginInventorySnapshot(unknownProfileField), { code: 'CORRUPT_SNAPSHOT' });
});

test('legacy JSON file store migrates on read and rewrites atomically when persisted', async () => {
  const directory = await tempDir('plugin-legacy-file-meta-');
  const file = join(directory, 'inventory.json');
  const snapshot = await seedSnapshot(['local.legacy-file']);
  snapshot.packages[0]!.agentClientMetadata = legacyMetadata();
  await writeFile(file, JSON.stringify(snapshot));
  const store = new FilePluginInventoryStore(file);
  const loaded = await store.snapshot();
  assert.deepEqual(loaded.packages[0]?.agentClientMetadata, migratedMetadata);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), snapshot, 'read-only load keeps existing bytes');

  await store.transaction((tx) => {
    const instance = tx.instances.list()[0];
    assert.ok(instance);
    tx.instances.put(instance);
  });
  const rewritten = JSON.parse(await readFile(file, 'utf8')) as InventoryJson;
  assert.equal(JSON.stringify(rewritten).includes('spawnInProjectRoot'), false);
  assert.deepEqual(rewritten.packages[0]?.agentClientMetadata, migratedMetadata);
  const reloaded = await new FilePluginInventoryStore(file).snapshot();
  assert.deepEqual(reloaded.packages[0]?.agentClientMetadata, migratedMetadata);
});

test('legacy inventory.json import stores migrated metadata with a valid content hash', async (t) => {
  const directory = await tempDir('plugin-legacy-sqlite-import-');
  const file = join(directory, 'inventory.json');
  const snapshot = await seedSnapshot(['local.legacy-import']);
  snapshot.packages[0]!.agentClientMetadata = legacyMetadata();
  await writeFile(file, JSON.stringify(snapshot));
  const first = await openSqlite(t, file);
  const loaded = await first.store.snapshot();
  assert.deepEqual(loaded.packages[0]?.agentClientMetadata, migratedMetadata);
  assert.equal(loaded.instances.length, 1);
  await first.client.close();

  const database = new Database(`${file}.state.sqlite`);
  try {
    const row = database.prepare("SELECT json, hash FROM records WHERE kind = 'package'").get() as {
      json: string;
      hash: string;
    };
    assert.equal(sha256(row.json), row.hash, 'persisted row hash matches the exact JSON bytes');
    const raw = JSON.parse(row.json) as JsonRecord;
    assert.equal(JSON.stringify(raw).includes('spawnInProjectRoot'), false);
    assert.deepEqual(raw.agentClientMetadata, migratedMetadata);
  } finally {
    database.close();
  }

  const restarted = await openSqlite(t, file);
  const recovered = await restarted.store.snapshot();
  assert.deepEqual(recovered.packages[0]?.agentClientMetadata, migratedMetadata);
});

test('existing SQLite package rows with old metadata are migrated and rehashed on open', async (t) => {
  const directory = await tempDir('plugin-legacy-sqlite-existing-');
  const file = join(directory, 'inventory.json');
  await writeFile(file, JSON.stringify(await seedSnapshot(['local.legacy-row'])));
  const first = await openSqlite(t, file);
  await first.store.snapshot();
  await first.client.close();
  await rm(file, { force: true });

  const databasePath = `${file}.state.sqlite`;
  const database = new Database(databasePath);
  try {
    const row = database.prepare("SELECT id, json FROM records WHERE kind = 'package'").get() as {
      id: number;
      json: string;
    };
    const raw = JSON.parse(row.json) as JsonRecord;
    raw.agentClientMetadata = legacyMetadata();
    const legacyJson = JSON.stringify(raw);
    database.prepare('UPDATE records SET json = ?, hash = ? WHERE id = ?').run(legacyJson, sha256(legacyJson), row.id);
  } finally {
    database.close();
  }

  const restarted = await openSqlite(t, file);
  const loaded = await restarted.store.snapshot();
  assert.deepEqual(loaded.packages[0]?.agentClientMetadata, migratedMetadata);
  await restarted.client.close();

  const inspected = new Database(databasePath);
  try {
    const row = inspected.prepare("SELECT json, hash FROM records WHERE kind = 'package'").get() as {
      json: string;
      hash: string;
    };
    assert.equal(sha256(row.json), row.hash);
    assert.equal(row.json.includes('spawnInProjectRoot'), false);
    assert.deepEqual(JSON.parse(row.json).agentClientMetadata, migratedMetadata);
  } finally {
    inspected.close();
  }
});

test('legacy import skips one invalid package and its dependent instance while valid inventory loads with a warning', async (t) => {
  const directory = await tempDir('plugin-legacy-skip-import-');
  const file = join(directory, 'inventory.json');
  const snapshot = await seedSnapshot(['local.good', 'local.bad']);
  snapshot.packages[1]!.agentClientMetadata = {
    catalog: 'secret-token-should-not-leak',
  };
  await writeFile(file, JSON.stringify(snapshot));
  const captured = captureWarnings();
  let loaded: InventorySnapshot | undefined;
  try {
    const first = await openSqlite(t, file);
    loaded = await first.store.snapshot();
  } finally {
    captured.restore();
  }
  assert.ok(loaded);
  assert.deepEqual(
    loaded.packages.map((record) => record.pluginId),
    ['local.good'],
  );
  assert.deepEqual(
    loaded.instances.map((record) => record.pluginId),
    ['local.good'],
  );
  const events = skippedEvents(captured.lines);
  assert.ok(events.some((event) => event.kind === 'package'));
  assert.ok(events.some((event) => event.kind === 'instance'));
  assert.ok(events.every((event) => typeof event.reason === 'string' && event.reason.length <= 240));
  assert.equal(captured.lines.join('\n').includes('secret-token-should-not-leak'), false);
});

test('SQLite read path skips corrupt package and instance rows while valid inventory continues to load', async (t) => {
  const directory = await tempDir('plugin-legacy-skip-sqlite-');
  const file = join(directory, 'inventory.json');
  const snapshot = await seedSnapshot(['local.good', 'local.bad', 'local.instance-bad']);
  await writeFile(file, JSON.stringify(snapshot));
  const first = await openSqlite(t, file);
  await first.store.snapshot();
  await first.client.close();

  const database = new Database(`${file}.state.sqlite`);
  let badDigest = '';
  try {
    const packageRows = database.prepare("SELECT id, json FROM records WHERE kind = 'package' ORDER BY id").all() as {
      id: number;
      json: string;
    }[];
    const badPackage = packageRows.find((row) => JSON.parse(row.json).pluginId === 'local.bad');
    assert.ok(badPackage);
    badDigest = JSON.parse(badPackage.json).packageDigest as string;
    database.prepare('UPDATE records SET hash = ? WHERE id = ?').run('0'.repeat(64), badPackage.id);
    const instanceRows = database.prepare("SELECT id, json FROM records WHERE kind = 'instance' ORDER BY id").all() as {
      id: number;
      json: string;
    }[];
    const badInstance = instanceRows.find((row) => JSON.parse(row.json).pluginId === 'local.instance-bad');
    assert.ok(badInstance);
    database.prepare('UPDATE records SET hash = ? WHERE id = ?').run('0'.repeat(64), badInstance.id);
  } finally {
    database.close();
  }

  const captured = captureWarnings();
  let loaded: InventorySnapshot | undefined;
  try {
    const restarted = await openSqlite(t, file);
    loaded = await restarted.store.snapshot();
    assert.equal(await restarted.store.read.packages.get(badDigest), undefined);
    assert.equal(await restarted.store.read.instances.get('pi_2'), undefined);
    assert.equal(await restarted.store.read.instances.get('pi_3'), undefined);
  } finally {
    captured.restore();
  }
  assert.ok(loaded);
  assert.deepEqual(loaded.packages.map((record) => record.pluginId).sort(), ['local.good', 'local.instance-bad']);
  assert.deepEqual(
    loaded.instances.map((record) => record.pluginId),
    ['local.good'],
  );
  const events = skippedEvents(captured.lines);
  assert.ok(events.some((event) => event.kind === 'package'));
  assert.ok(events.filter((event) => event.kind === 'instance').length >= 2);
  assert.ok(events.every((event) => typeof event.reason === 'string' && event.reason.length <= 240));
});

test('dormant plugin runtime startup survives a legacy snapshot with old metadata and one invalid record', async (t) => {
  const projectRoot = await tempDir('plugin-legacy-startup-');
  const hostRoot = join(projectRoot, '.cat-cafe/plugin-host');
  await mkdir(hostRoot, { recursive: true });
  const snapshot = await seedSnapshot(['local.startup-good', 'local.startup-bad']);
  snapshot.packages[0]!.agentClientMetadata = legacyMetadata();
  snapshot.packages[1]!.agentClientMetadata = { catalog: 'invalid-persisted-metadata' };
  await writeFile(join(hostRoot, 'inventory.json'), JSON.stringify(snapshot));

  const runtime = createDormantPluginRuntimeComposition({
    projectRoot,
    messageStore: new MessageStore(),
    now: () => 12_000,
  });
  t.after(async () => {
    await runtime.shutdown().catch(() => {});
  });
  const recovery = await runtime.recoverAfterRestart();
  assert.equal(typeof recovery.inventoryInstances, 'number');
  assert.equal(recovery.resumeRequested, 0);
  const recovered = await runtime.inventoryStore.snapshot();
  assert.deepEqual(
    recovered.packages.map((record) => record.pluginId),
    ['local.startup-good'],
  );
  assert.deepEqual(recovered.packages[0]?.agentClientMetadata, migratedMetadata);
  assert.deepEqual(
    recovered.instances.map((record) => record.pluginId),
    ['local.startup-good'],
  );
});
