import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';
import { setPluginInventoryDiagnosticsSink } from '../../../dist/domains/plugin/host-inventory/inventory-diagnostics.js';
import { parsePluginInventorySnapshot } from '../../../dist/domains/plugin/host-inventory/snapshot.js';
import { fixture } from '../../helpers/plugin-state-worker-fixture.js';

// A removed display-only ACP client profile field that older builds persisted.
const LEGACY_DISPLAY_FIELD = 'spawnInProjectRoot';

const sha512 = (text) => `sha512-${createHash('sha512').update(text).digest('base64')}`;
const contentHash = (json) => createHash('sha256').update(json).digest('hex');
const LEGACY_DIGEST = sha512('legacy-display-metadata');
const GOOD_DIGEST = sha512('good-display-metadata');
const DEGRADED_DIGEST = sha512('degraded-display-metadata');

function manifestFor(pluginId) {
  return {
    pluginId,
    version: '1.0.0',
    contractVersion: '0.1.0',
    name: `Plugin ${pluginId}`,
    features: [{ id: 'agent', name: 'Agent', resources: [] }],
    runtime: { transport: 'builtin' },
  };
}

/** Display metadata shaped like an older build's ACP client catalog. */
function displayMetadata({ legacy = false, unknown = false } = {}) {
  return {
    catalog: {
      configurationKey: null,
      presets: [
        {
          id: 'legacy-preset',
          name: 'Legacy preset',
          command: 'legacy-agent',
          startupArgs: [],
          ...(legacy ? { [LEGACY_DISPLAY_FIELD]: false } : {}),
        },
      ],
      clients: [{ id: 'legacy-client', ...(legacy ? { [LEGACY_DISPLAY_FIELD]: true } : {}) }],
      defaultClient: {
        id: 'legacy-client',
        name: 'Legacy client',
        command: 'legacy-agent',
        startupArgs: ['--acp'],
        ...(legacy ? { [LEGACY_DISPLAY_FIELD]: true } : {}),
        ...(unknown ? { unknownDisplayField: { nested: true } } : {}),
      },
    },
  };
}

function packageRecord({ pluginId, packageDigest, agentClientMetadata, provenance, packageState = 'installed' }) {
  return {
    packageDigest,
    pluginId,
    version: '1.0.0',
    contractVersion: '0.1.0',
    manifest: manifestFor(pluginId),
    signalSchemas: {},
    ...(agentClientMetadata === undefined ? {} : { agentClientMetadata }),
    ...(provenance === undefined ? {} : { provenance }),
    packageState,
    verifiedAt: 1,
    updatedAt: 1,
  };
}

function instanceRecord({ pluginId, packageDigest, pluginInstanceId }) {
  return {
    pluginInstanceId,
    pluginId,
    packageDigest,
    lifecycleState: 'installed',
    configReadiness: 'ready',
    activationState: 'enabled',
    runtimeState: 'stopped',
    lifecycleRevision: 1,
    installedAt: 1,
    updatedAt: 1,
  };
}

/** A stored-shape snapshot exactly as an older build could have left it on disk. */
function legacySnapshot({ legacy = true, metadata, packageState = 'installed' } = {}) {
  return {
    schemaVersion: 1,
    packages: [
      packageRecord({
        pluginId: 'local.legacy-acp',
        packageDigest: LEGACY_DIGEST,
        agentClientMetadata: metadata ?? displayMetadata({ legacy }),
        packageState,
      }),
    ],
    instances: [
      instanceRecord({ pluginId: 'local.legacy-acp', packageDigest: LEGACY_DIGEST, pluginInstanceId: 'pi_legacy' }),
    ],
  };
}

function readPackageRows(path) {
  const database = new Database(`${path}.state.sqlite`, { readonly: true, fileMustExist: true });
  try {
    return database.prepare("SELECT kind,key,json,hash FROM records WHERE kind='package' ORDER BY id").all();
  } finally {
    database.close();
  }
}

/** Simulates a pre-existing row written by an older build, hash included. */
function rewritePackageRow(path, mutate, { recomputeHash = true } = {}) {
  const database = new Database(`${path}.state.sqlite`);
  try {
    const rows = database.prepare("SELECT rowid AS rowId,json,hash FROM records WHERE kind='package'").all();
    assert.equal(rows.length, 1);
    const value = JSON.parse(rows[0].json);
    mutate(value);
    const json = JSON.stringify(value);
    database
      .prepare('UPDATE records SET json=?, hash=? WHERE rowid=?')
      .run(json, recomputeHash ? contentHash(json) : rows[0].hash, rows[0].rowId);
    return { json, hash: recomputeHash ? contentHash(json) : rows[0].hash };
  } finally {
    database.close();
  }
}

test('a legacy inventory JSON with removed display fields imports, is rewritten, and stores a matching hash', async (t) => {
  const f = await fixture(t);
  await writeFile(f.file, JSON.stringify(legacySnapshot(), null, 2));
  const store = f.open();
  await store.initialize();

  const record = await store.read.packages.get(LEGACY_DIGEST);
  const metadata = record.agentClientMetadata;
  assert.equal(metadata.catalog.defaultClient[LEGACY_DISPLAY_FIELD], undefined);
  assert.equal(metadata.catalog.presets[0][LEGACY_DISPLAY_FIELD], undefined);
  assert.equal(metadata.catalog.clients[0][LEGACY_DISPLAY_FIELD], undefined);
  assert.equal(metadata.catalog.defaultClient.command, 'legacy-agent');
  assert.deepEqual(metadata.catalog.defaultClient.startupArgs, ['--acp']);
  assert.equal((await store.read.instances.get('pi_legacy')).pluginId, 'local.legacy-acp');

  const rewrittenBytes = await readFile(f.file, 'utf8');
  assert.equal(rewrittenBytes.includes(LEGACY_DISPLAY_FIELD), false, 'migrated JSON must not keep the field');
  const rewritten = JSON.parse(rewrittenBytes);
  assert.equal(rewritten.packages[0].agentClientMetadata.catalog.defaultClient.command, 'legacy-agent');
  assert.deepEqual(rewritten.instances, legacySnapshot().instances);

  await store.close();
  const [row] = readPackageRows(f.file);
  assert.equal(row.json.includes(LEGACY_DISPLAY_FIELD), false);
  assert.equal(row.hash, contentHash(row.json));

  const reopened = f.open();
  await reopened.initialize();
  const second = await reopened.read.packages.get(LEGACY_DIGEST);
  assert.equal(second.agentClientMetadata.catalog.defaultClient.id, 'legacy-client');
  await reopened.close();
  assert.equal(await readFile(f.file, 'utf8'), rewrittenBytes, 'a second open must not rewrite legacy JSON');
  assert.deepEqual(readPackageRows(f.file), [row], 'a second open must not rewrite migrated rows');
});

test('pre-existing SQLite package rows with removed display fields migrate json and hash on open', async (t) => {
  const f = await fixture(t);
  await writeFile(f.file, JSON.stringify(legacySnapshot({ legacy: false }), null, 2));
  const seeded = f.open();
  await seeded.initialize();
  await seeded.close();

  const legacy = rewritePackageRow(f.file, (value) => {
    value.agentClientMetadata.catalog.defaultClient[LEGACY_DISPLAY_FIELD] = true;
    value.agentClientMetadata.catalog.presets[0][LEGACY_DISPLAY_FIELD] = true;
  });
  assert.equal(legacy.json.includes(LEGACY_DISPLAY_FIELD), true);
  assert.equal(legacy.hash, contentHash(legacy.json));

  const migrated = f.open();
  await migrated.initialize();
  const record = await migrated.read.packages.get(LEGACY_DIGEST);
  assert.equal(record.agentClientMetadata.catalog.defaultClient[LEGACY_DISPLAY_FIELD], undefined);
  assert.equal(record.agentClientMetadata.catalog.presets[0][LEGACY_DISPLAY_FIELD], undefined);
  assert.equal(record.agentClientMetadata.catalog.defaultClient.name, 'Legacy client');
  await migrated.close();

  const [row] = readPackageRows(f.file);
  assert.equal(row.json.includes(LEGACY_DISPLAY_FIELD), false);
  assert.equal(row.hash, contentHash(row.json));
  assert.notEqual(row.json, legacy.json);

  const reopened = f.open();
  await reopened.initialize();
  await reopened.read.packages.get(LEGACY_DIGEST);
  await reopened.close();
  assert.deepEqual(readPackageRows(f.file), [row], 'row migration must be idempotent');
});

test('unusable display metadata degrades one package instead of corrupting the snapshot', (t) => {
  const events = [];
  setPluginInventoryDiagnosticsSink((event) => events.push(event));
  t.after(() => setPluginInventoryDiagnosticsSink());

  const degradedMetadata = displayMetadata({ legacy: true, unknown: true });
  const parsed = parsePluginInventorySnapshot({
    schemaVersion: 1,
    packages: [
      packageRecord({
        pluginId: 'local.good',
        packageDigest: GOOD_DIGEST,
        agentClientMetadata: displayMetadata(),
      }),
      packageRecord({
        pluginId: 'local.degraded',
        packageDigest: DEGRADED_DIGEST,
        agentClientMetadata: degradedMetadata,
      }),
      packageRecord({ pluginId: 'local.unregistered', packageDigest: sha512('unregistered-display-metadata') }),
    ],
    instances: [
      instanceRecord({ pluginId: 'local.good', packageDigest: GOOD_DIGEST, pluginInstanceId: 'pi_good' }),
      instanceRecord({ pluginId: 'local.degraded', packageDigest: DEGRADED_DIGEST, pluginInstanceId: 'pi_degraded' }),
    ],
  });

  assert.equal(parsed.packages.length, 3);
  assert.equal(parsed.instances.length, 2);
  assert.deepEqual(
    parsed.packages.find((record) => record.pluginId === 'local.good').agentClientMetadata,
    displayMetadata(),
  );
  assert.equal(
    parsed.packages.find((record) => record.pluginId === 'local.unregistered').agentClientMetadata,
    undefined,
  );

  const degraded = parsed.packages.find((record) => record.pluginId === 'local.degraded').agentClientMetadata;
  assert.deepEqual(Object.keys(degraded), ['error'], 'only the existing error variant is produced');
  assert.equal(typeof degraded.error, 'string');
  assert.ok(degraded.error.length > 0 && degraded.error.length <= 512);

  assert.equal(events.length, 1);
  assert.equal(events[0].event, 'plugin-inventory.display-metadata-degraded');
  assert.equal(events[0].pluginId, 'local.degraded');
  assert.equal(events[0].packageDigest, DEGRADED_DIGEST);
  assert.match(events[0].reason, /catalog\.defaultClient/u);
  assert.equal(events[0].reason.includes(LEGACY_DISPLAY_FIELD), true);
});

test('execution-relevant profile fields are never silently accepted on a degraded record', (t) => {
  const events = [];
  setPluginInventoryDiagnosticsSink((event) => events.push(event));
  t.after(() => setPluginInventoryDiagnosticsSink());

  const mutated = displayMetadata();
  mutated.catalog.defaultClient.command = 42;
  mutated.catalog.defaultClient.permissionPolicy = 'allow_everything';
  const parsed = parsePluginInventorySnapshot({
    schemaVersion: 1,
    packages: [packageRecord({ pluginId: 'local.mutated', packageDigest: GOOD_DIGEST, agentClientMetadata: mutated })],
    instances: [],
  });
  const metadata = parsed.packages[0].agentClientMetadata;
  assert.equal(Object.hasOwn(metadata, 'catalog'), false, 'a mutated profile must not be handed over as valid');
  assert.match(metadata.error, /command/u);
  assert.equal(events.length, 1);
});

test('removed display fields never relax package authority validation', () => {
  const mutations = [
    ['package digest', (snapshot) => (snapshot.packages[0].packageDigest = 'sha512-not-canonical')],
    ['provenance', (snapshot) => (snapshot.packages[0].provenance = { kind: 'git' })],
    ['package state', (snapshot) => (snapshot.packages[0].packageState = 'unknown')],
    ['manifest identity', (snapshot) => (snapshot.packages[0].pluginId = 'local.other')],
    ['instance state', (snapshot) => (snapshot.instances[0].runtimeState = 'melting')],
  ];
  for (const [name, mutate] of mutations) {
    const snapshot = legacySnapshot();
    mutate(snapshot);
    assert.throws(() => parsePluginInventorySnapshot(snapshot), { code: 'CORRUPT_SNAPSHOT' }, name);
  }
});

test('a corrupt legacy inventory still fails closed without rewriting the file', async (t) => {
  const f = await fixture(t);
  const corrupt = legacySnapshot();
  corrupt.packages[0].provenance = { kind: 'git' };
  const bytes = JSON.stringify(corrupt, null, 2);
  await writeFile(f.file, bytes);
  const store = f.open();
  await assert.rejects(() => store.initialize(), { code: 'CORRUPT_SNAPSHOT' });
  await store.close();
  assert.equal(await readFile(f.file, 'utf8'), bytes);
});

test('a tampered package row still fails closed after the migration scan', async (t) => {
  const f = await fixture(t);
  await writeFile(f.file, JSON.stringify(legacySnapshot({ legacy: false }), null, 2));
  const seeded = f.open();
  await seeded.initialize();
  await seeded.close();
  rewritePackageRow(f.file, (value) => (value.version = '9.9.9'), { recomputeHash: false });

  const store = f.open();
  await store.initialize();
  await assert.rejects(() => store.read.packages.get(LEGACY_DIGEST), /content hash mismatch/u);
  await store.close();
});

test('a row that cannot be migrated leaves its bytes and startup continues', async (t) => {
  const f = await fixture(t);
  await writeFile(f.file, JSON.stringify(legacySnapshot({ legacy: false }), null, 2));
  const seeded = f.open();
  await seeded.initialize();
  await seeded.close();
  // Removed field present but the stored hash no longer covers the bytes: decoding,
  // not the migration, must reject the row.
  const stale = rewritePackageRow(
    f.file,
    (value) => (value.agentClientMetadata.catalog.defaultClient[LEGACY_DISPLAY_FIELD] = true),
    { recomputeHash: false },
  );
  assert.notEqual(stale.hash, contentHash(stale.json));

  const store = f.open();
  await store.initialize();
  await assert.rejects(() => store.read.packages.get(LEGACY_DIGEST), /content hash mismatch/u);
  await store.close();
  const [row] = readPackageRows(f.file);
  assert.equal(row.json, stale.json, 'an unmigratable row must keep its original bytes');
  assert.equal(row.hash, stale.hash);
});

test('a worker open with unusable display metadata still starts and reports the degradation', async (t) => {
  const f = await fixture(t);
  await writeFile(
    f.file,
    JSON.stringify({
      schemaVersion: 1,
      packages: [
        packageRecord({ pluginId: 'local.good', packageDigest: GOOD_DIGEST, agentClientMetadata: displayMetadata() }),
        packageRecord({
          pluginId: 'local.degraded',
          packageDigest: DEGRADED_DIGEST,
          agentClientMetadata: displayMetadata({ legacy: true, unknown: true }),
        }),
      ],
      instances: [
        instanceRecord({ pluginId: 'local.good', packageDigest: GOOD_DIGEST, pluginInstanceId: 'pi_good' }),
        instanceRecord({ pluginId: 'local.degraded', packageDigest: DEGRADED_DIGEST, pluginInstanceId: 'pi_degraded' }),
      ],
    }),
    { encoding: 'utf8', mode: 0o600 },
  );
  const storesModule = pathToFileURL(
    fileURLToPath(new URL('../../../dist/domains/plugin/state-worker/stores.js', import.meta.url)),
  ).href;
  const script = `const { SqlitePluginInventoryStore } = await import(${JSON.stringify(storesModule)});
const store = new SqlitePluginInventoryStore(process.argv[1]);
await store.initialize();
await store.close();`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script, f.file], {
    encoding: 'utf8',
    timeout: 60000,
  });
  assert.equal(child.status, 0, child.stderr);
  assert.match(child.stderr, /"event":"plugin-inventory\.display-metadata-degraded"/u);
  assert.match(child.stderr, /"pluginId":"local\.degraded"/u);

  const store = f.open();
  await store.initialize();
  const snapshot = await store.snapshot();
  assert.equal(snapshot.packages.length, 2, 'other packages survive degraded display metadata');
  assert.equal(snapshot.instances.length, 2, 'instances survive degraded display metadata');
  assert.deepEqual(
    snapshot.packages.find((record) => record.pluginId === 'local.good').agentClientMetadata,
    displayMetadata(),
  );
  assert.equal(
    Object.hasOwn(
      snapshot.packages.find((record) => record.pluginId === 'local.degraded').agentClientMetadata,
      'error',
    ),
    true,
  );
});

test('Host restart recovery starts from a legacy inventory JSON that still has the removed field', async (t) => {
  const { mkdir, mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { createDormantPluginRuntimeComposition } = await import('../../../dist/domains/plugin/index.js');
  const { MessageStore } = await import('../../../dist/domains/cats/services/stores/ports/MessageStore.js');
  const projectRoot = await mkdtemp(join(tmpdir(), 'legacy-display-recovery-'));
  const hostRoot = join(projectRoot, '.cat-cafe', 'plugin-host');
  await mkdir(hostRoot, { recursive: true });
  const inventoryPath = join(hostRoot, 'inventory.json');
  const legacy = legacySnapshot();
  // A dormant instance keeps recovery free of any resume attempt.
  legacy.instances[0] = { ...legacy.instances[0], activationState: 'disabled', configReadiness: 'incomplete' };
  await writeFile(inventoryPath, JSON.stringify(legacy, null, 2));
  const runtime = createDormantPluginRuntimeComposition({
    projectRoot,
    messageStore: new MessageStore(),
    now: () => 12000,
  });
  t.after(async () => {
    await runtime.shutdown();
    await rm(projectRoot, { recursive: true, force: true });
  });

  const recovery = await runtime.recoverAfterRestart();
  assert.equal(recovery.resumeRequested, 0);
  const snapshot = await runtime.inventoryStore.snapshot();
  assert.equal(snapshot.instances[0].pluginInstanceId, 'pi_legacy');
  assert.equal(snapshot.packages[0].agentClientMetadata.catalog.defaultClient[LEGACY_DISPLAY_FIELD], undefined);
  assert.equal((await readFile(inventoryPath, 'utf8')).includes(LEGACY_DISPLAY_FIELD), false);
});
