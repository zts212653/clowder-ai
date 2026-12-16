import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

const { SubsystemSupervisor } = await import('../../dist/infrastructure/boot/subsystem-supervisor.js');
const { inspectPluginHostPersistence, preparePluginHostBoot, pluginInventoryPath } = await import(
  '../../dist/infrastructure/boot/plugin-host-isolation.js'
);

const roots: string[] = [];
function makeProject(): { project: string; hostRoot: string; inventoryPath: string } {
  const project = mkdtempSync(join(tmpdir(), 'boot-plugin-isolation-'));
  roots.push(project);
  const hostRoot = join(project, '.cat-cafe', 'plugin-host');
  mkdirSync(hostRoot, { recursive: true });
  return { project, hostRoot, inventoryPath: join(hostRoot, 'inventory.json') };
}
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('plugin host read-only preflight', () => {
  it('accepts a clean or valid empty inventory without creating files', () => {
    const { project, hostRoot } = makeProject();
    assert.deepEqual(inspectPluginHostPersistence(project), { ok: true });
    assert.deepEqual(readdirSync(hostRoot), []);

    writeFileSync(join(hostRoot, 'inventory.json'), JSON.stringify({ schemaVersion: 1, packages: [], instances: [] }));
    assert.deepEqual(inspectPluginHostPersistence(project), { ok: true });
    assert.deepEqual(
      readdirSync(hostRoot),
      ['inventory.json'],
      'preflight is read-only and must not migrate into SQLite',
    );
  });

  it('classifies invalid JSON as unreadable and schema damage as CORRUPT_SNAPSHOT', () => {
    const { project, inventoryPath } = makeProject();
    writeFileSync(inventoryPath, '{not-json');
    const invalid = inspectPluginHostPersistence(project);
    assert.equal(invalid.ok, false);
    if (!invalid.ok) {
      assert.equal(invalid.failure.errorCode, 'PLUGIN_INVENTORY_JSON_UNREADABLE');
      assert.equal(invalid.failure.affectedPath, inventoryPath);
      assert.match(invalid.failure.message, /零插件降级模式/);
    }
    assert.equal(readFileSync(inventoryPath, 'utf8'), '{not-json');

    writeFileSync(
      inventoryPath,
      JSON.stringify({ schemaVersion: 1, packages: [{ pluginId: 'broken' }], instances: [] }),
    );
    const corrupt = inspectPluginHostPersistence(project);
    assert.equal(corrupt.ok, false);
    if (!corrupt.ok) {
      assert.equal(corrupt.failure.errorCode, 'CORRUPT_SNAPSHOT');
      assert.equal(corrupt.failure.affectedPath, inventoryPath);
      assert.match(corrupt.failure.recoveryHint, /原始文件保持原样/);
    }
    assert.deepEqual(readdirSync(join(inventoryPath, '..')), ['inventory.json']);
  });

  it('detects a damaged SQLite state database without modifying it', () => {
    const { project, inventoryPath } = makeProject();
    const sqlitePath = `${inventoryPath}.state.sqlite`;
    writeFileSync(sqlitePath, 'this is not a sqlite database');
    const before = readFileSync(sqlitePath);
    const result = inspectPluginHostPersistence(project);
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.failure.errorCode, 'PLUGIN_INVENTORY_SQLITE_CORRUPT');
      assert.equal(result.failure.affectedPath, sqlitePath);
    }
    assert.deepEqual(readFileSync(sqlitePath), before);
    assert.equal(existsSync(inventoryPath), false);
  });
});

describe('plugin host boot plan', () => {
  it('keeps normal mode on the original paths when the inventory is healthy', () => {
    const { project, hostRoot, inventoryPath } = makeProject();
    writeFileSync(inventoryPath, JSON.stringify({ schemaVersion: 1, packages: [], instances: [] }));
    const supervisor = new SubsystemSupervisor({ mode: 'normal', now: () => 10 });
    const plan = preparePluginHostBoot({ projectRoot: project, supervisor });
    assert.equal(plan.mode, 'normal');
    assert.equal(plan.skipHostStartup, false);
    assert.equal(plan.fallbackPaths, undefined);
    assert.equal(supervisor.describe('plugin-host')?.status, 'ok');
    assert.deepEqual(readdirSync(hostRoot), ['inventory.json']);
    plan.cleanup();
  });

  it('degrades to an empty fallback directory and leaves corrupt bytes untouched', () => {
    const { project, hostRoot, inventoryPath } = makeProject();
    const corruptBytes = Buffer.from('{"schemaVersion":1,"packages":[{"pluginId":"broken"}],"instances":[]}');
    writeFileSync(inventoryPath, corruptBytes);
    const supervisor = new SubsystemSupervisor({ mode: 'normal', now: () => 20 });
    const plan = preparePluginHostBoot({ projectRoot: project, supervisor });
    try {
      assert.equal(plan.mode, 'degraded');
      assert.equal(plan.skipHostStartup, true);
      assert.ok(plan.fallbackPaths);
      assert.notEqual(plan.fallbackPaths.inventorySnapshotPath, inventoryPath);
      assert.match(plan.fallbackPaths.inventorySnapshotPath, /clowder-plugin-safe-/);
      assert.equal(supervisor.describe('plugin-host')?.status, 'degraded');
      assert.equal(supervisor.describe('plugin-host')?.errorCode, 'CORRUPT_SNAPSHOT');
      assert.equal(supervisor.describe('plugin-host')?.affectedPath, inventoryPath);
      assert.deepEqual(readFileSync(inventoryPath), corruptBytes, 'original inventory bytes must not change');
      assert.deepEqual(readdirSync(hostRoot), ['inventory.json'], 'no SQLite sidecar or rewrite may be created');
    } finally {
      plan.cleanup();
    }
    assert.equal(existsSync(plan.fallbackPaths?.inventorySnapshotPath ?? ''), false);
  });

  it('safe mode skips the plugin host even when the inventory is damaged', () => {
    const { project, hostRoot, inventoryPath } = makeProject();
    const corruptBytes = Buffer.from('{not-json');
    writeFileSync(inventoryPath, corruptBytes);
    const supervisor = new SubsystemSupervisor({ mode: 'safe', now: () => 30 });
    const plan = preparePluginHostBoot({ projectRoot: project, supervisor });
    try {
      assert.equal(plan.mode, 'safe');
      assert.equal(plan.skipHostStartup, true);
      assert.ok(plan.fallbackPaths);
      const state = supervisor.describe('plugin-host');
      assert.equal(state?.status, 'skipped');
      assert.equal(state?.errorCode, 'SAFE_MODE_PLUGIN_HOST_SKIPPED');
      assert.match(state?.message ?? '', /安全模式/);
      assert.deepEqual(readFileSync(inventoryPath), corruptBytes);
      assert.deepEqual(readdirSync(hostRoot), ['inventory.json']);
      assert.equal(supervisor.degradedCount, 0);
    } finally {
      plan.cleanup();
    }
    assert.equal(pluginInventoryPath(project), inventoryPath);
  });
});
