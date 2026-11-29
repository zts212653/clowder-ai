import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import Database from 'better-sqlite3';
import { MatterMemoryStore } from '../../dist/domains/memory/matters/MatterMemoryStore.js';
import { SqliteEvidenceStore } from '../../dist/domains/memory/SqliteEvidenceStore.js';
import { applyMigrations, CURRENT_SCHEMA_VERSION } from '../../dist/domains/memory/schema.js';

/**
 * Construct an occupied SQLite database pinned at historical schema_version = 84
 * BEFORE PR #7321 added description_author_role / summary_author_role, matching
 * live boot99 evidence.sqlite.
 */
function createOccupiedLegacyV84Db({ withDescriptionRole = false, withSummaryRole = false, dbPath = ':memory:' } = {}) {
  const db = new Database(dbPath);
  applyMigrations(db);

  db.pragma('foreign_keys = OFF');
  db.exec(`
    DROP TABLE IF EXISTS memory_matter_entries;
    DROP TABLE IF EXISTS memory_matters;
    CREATE TABLE memory_matters (
      matter_id TEXT PRIMARY KEY,
      owner_user_id TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT NOT NULL,
      revision INTEGER NOT NULL CHECK (revision > 0),
      status TEXT NOT NULL CHECK (status IN ('active', 'retired')),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      description_author_json TEXT CHECK (description_author_json IS NULL OR json_valid(description_author_json)),
      ${withDescriptionRole ? "description_author_role TEXT CHECK (description_author_role IS NULL OR description_author_role = 'watcher')," : ''}
      description_entry_id TEXT,
      access_guards_json TEXT CHECK (access_guards_json IS NULL OR json_valid(access_guards_json))
    );
    CREATE INDEX IF NOT EXISTS idx_memory_matters_owner ON memory_matters(owner_user_id, matter_id);
    CREATE TABLE memory_matter_entries (
      entry_id TEXT PRIMARY KEY,
      matter_id TEXT NOT NULL REFERENCES memory_matters(matter_id) ON DELETE CASCADE,
      source_key TEXT NOT NULL,
      source_json TEXT NOT NULL CHECK (json_valid(source_json)),
      status TEXT NOT NULL CHECK (status IN ('active', 'superseded', 'retired')),
      superseded_by TEXT,
      created_at INTEGER NOT NULL,
      summary TEXT,
      summary_author_json TEXT CHECK (summary_author_json IS NULL OR json_valid(summary_author_json)),
      ${withSummaryRole ? "summary_author_role TEXT CHECK (summary_author_role IS NULL OR summary_author_role = 'watcher')," : ''}
      UNIQUE(matter_id, source_key)
    );
    CREATE INDEX IF NOT EXISTS idx_memory_matter_entries ON memory_matter_entries(matter_id, entry_id);
  `);
  db.pragma('foreign_keys = ON');

  // Seed a pre-existing V84 matter & entry row (no author_role columns)
  db.prepare(
    `INSERT INTO memory_matters (matter_id, owner_user_id, title, description, revision, status, created_at, updated_at, description_author_json, access_guards_json)
     VALUES (?, ?, ?, ?, 1, 'active', 1000, 1000, ?, '[]')`,
  ).run(
    'matter_legacy_v84',
    'owner-a',
    '已有 v84 事情页',
    '历史说明',
    JSON.stringify({ kind: 'agent', catId: 'opus55' }),
  );
  db.prepare(
    `INSERT INTO memory_matter_entries (entry_id, matter_id, source_key, source_json, status, superseded_by, created_at, summary, summary_author_json)
     VALUES (?, ?, ?, ?, 'active', NULL, 1000, ?, ?)`,
  ).run(
    'entry_legacy_v84',
    'matter_legacy_v84',
    'legacy-key-1',
    JSON.stringify({ kind: 'thread', threadId: 'thread-legacy', origin: 'invocation' }),
    '历史归纳',
    JSON.stringify({ kind: 'agent', catId: 'opus55' }),
  );

  // Pin schema_version to 84 (as deployed on 2026-11-16 before #7321)
  db.prepare('DELETE FROM schema_version WHERE version >= 84').run();
  db.prepare('INSERT INTO schema_version(version, applied_at) VALUES (84, ?)').run('2026-11-16T23:03:32.099Z');
  return db;
}

function columnNames(db, table) {
  return db
    .prepare(`PRAGMA table_info(${table})`)
    .all()
    .map((col) => col.name);
}

describe('Schema V85: idempotent matter watcher author role columns migration', () => {
  it('upgrades an occupied V84 database missing both role columns and allows matter writes', () => {
    const db = createOccupiedLegacyV84Db();
    try {
      assert.equal(columnNames(db, 'memory_matters').includes('description_author_role'), false);
      assert.equal(columnNames(db, 'memory_matter_entries').includes('summary_author_role'), false);
      assert.equal(db.prepare('SELECT MAX(version) AS v FROM schema_version').get().v, 84);

      applyMigrations(db);

      assert.ok(CURRENT_SCHEMA_VERSION >= 85, `expected CURRENT_SCHEMA_VERSION >= 85, got ${CURRENT_SCHEMA_VERSION}`);
      assert.equal(db.prepare('SELECT MAX(version) AS v FROM schema_version').get().v, CURRENT_SCHEMA_VERSION);
      assert.ok(columnNames(db, 'memory_matters').includes('description_author_role'));
      assert.ok(columnNames(db, 'memory_matter_entries').includes('summary_author_role'));

      // Pre-existing V84 rows remain intact without spurious watcher roles
      const store = new MatterMemoryStore(db);
      const legacy = store.get('owner-a', 'matter_legacy_v84');
      assert.ok(legacy);
      assert.equal(legacy.title, '已有 v84 事情页');
      assert.equal(legacy.descriptionAuthorRole, undefined);
      const legacyEntries = store.entries('matter_legacy_v84');
      assert.equal(legacyEntries.length, 1);
      assert.equal(legacyEntries[0].summaryAuthorRole, undefined);

      // Appending to the legacy V84 matter succeeds
      const appendReceipt = store.write(
        'owner-a',
        'cat:codex62-sol',
        {
          operation: 'append',
          requestId: 'v85-append-1',
          matterId: 'matter_legacy_v84',
          expectedRevision: 1,
          summary: '升级后追加的普通条目',
          sources: [{ threadId: 'thread-new' }],
        },
        [{ kind: 'thread', threadId: 'thread-new', origin: 'explicit' }],
        { summary: '升级后追加的普通条目', initialDescription: '', descriptionFromEntry: false },
        { kind: 'agent', catId: 'codex62-sol' },
      );
      assert.equal(appendReceipt.outcome, 'applied');

      // Creating a new watcher matter persists both description_author_role and summary_author_role
      const createReceipt = store.write(
        'owner-a',
        'cat:codex62-sol',
        {
          operation: 'create',
          requestId: 'v85-watcher-create-1',
          title: '升级后守望猫新建事情页',
          description: '守望说明',
          summary: '守望归纳',
          sources: [{ threadId: 'thread-watcher' }],
        },
        [{ kind: 'thread', threadId: 'thread-watcher', origin: 'invocation' }],
        { summary: '守望归纳', initialDescription: '守望说明', descriptionFromEntry: false },
        { kind: 'agent', catId: 'codex62-sol' },
        undefined,
        undefined,
        'watcher',
      );
      assert.equal(createReceipt.outcome, 'applied');
      const created = store.get('owner-a', createReceipt.matter.matterId);
      assert.equal(created.descriptionAuthorRole, 'watcher');
      assert.equal(store.entries(createReceipt.matter.matterId)[0].summaryAuthorRole, 'watcher');

      // CHECK constraint still rejects invalid role values
      assert.throws(() =>
        db
          .prepare("UPDATE memory_matters SET description_author_role = 'invalid' WHERE matter_id = ?")
          .run(created.matterId),
      );
      assert.throws(() =>
        db
          .prepare("UPDATE memory_matter_entries SET summary_author_role = 'invalid' WHERE matter_id = ?")
          .run(created.matterId),
      );

      // Re-running applyMigrations is idempotent
      applyMigrations(db);
      assert.equal(db.prepare('SELECT MAX(version) AS v FROM schema_version').get().v, CURRENT_SCHEMA_VERSION);
    } finally {
      db.close();
    }
  });

  it('is idempotent when a V84 database already has one or both role columns', () => {
    for (const opts of [
      { withDescriptionRole: true, withSummaryRole: false },
      { withDescriptionRole: false, withSummaryRole: true },
      { withDescriptionRole: true, withSummaryRole: true },
    ]) {
      const db = createOccupiedLegacyV84Db(opts);
      try {
        applyMigrations(db);
        assert.equal(db.prepare('SELECT MAX(version) AS v FROM schema_version').get().v, CURRENT_SCHEMA_VERSION);
        assert.ok(columnNames(db, 'memory_matters').includes('description_author_role'));
        assert.ok(columnNames(db, 'memory_matter_entries').includes('summary_author_role'));
      } finally {
        db.close();
      }
    }
  });

  it('upgrades an on-disk V84 database via SqliteEvidenceStore.initialize() and persists new matter writes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'schema-v85-file-'));
    const dbPath = join(dir, 'evidence.sqlite');
    const seed = createOccupiedLegacyV84Db({ dbPath });
    seed.close();

    const evidenceStore = new SqliteEvidenceStore(dbPath);
    try {
      await evidenceStore.initialize();
      const db = evidenceStore.getDb();
      assert.equal(db.prepare('SELECT MAX(version) AS v FROM schema_version').get().v, CURRENT_SCHEMA_VERSION);
      assert.ok(columnNames(db, 'memory_matters').includes('description_author_role'));
      assert.ok(columnNames(db, 'memory_matter_entries').includes('summary_author_role'));

      const store = new MatterMemoryStore(db);
      const receipt = store.write(
        'owner-a',
        'cat:opus55',
        {
          operation: 'create',
          requestId: 'v85-file-create-1',
          title: '重启后新写事情页',
          description: '真实文件库升级后写入',
          summary: '真实文件库升级后第一条归纳',
          sources: [{ threadId: 'thread-live' }],
        },
        [{ kind: 'thread', threadId: 'thread-live', origin: 'invocation' }],
        {
          summary: '真实文件库升级后第一条归纳',
          initialDescription: '真实文件库升级后写入',
          descriptionFromEntry: false,
        },
        { kind: 'agent', catId: 'opus55' },
      );
      assert.equal(receipt.outcome, 'applied');
      assert.equal(store.get('owner-a', 'matter_legacy_v84')?.title, '已有 v84 事情页');
    } finally {
      await evidenceStore.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
