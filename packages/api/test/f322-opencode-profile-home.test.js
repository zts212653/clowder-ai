import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { readOpenCodeImport } from '../dist/domains/cats/services/session/import/OpenCodeLocalSessionReader.js';

test(
  'Windows OpenCode history uses only the explicitly bound profile',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'f322-oc-profile-'));
    const dataHome = join(root, 'bound');
    const ambient = join(root, 'ambient');
    const knownEnv = [
      'CAT_CAFE_OPENCODE_DATA_HOME',
      'XDG_DATA_HOME',
      'OPENCODE_DATA_DIR',
      'OPENCODE_DB',
      'OPENCODE_CONFIG',
      'OPENCODE_CONFIG_DIR',
      'OPENCODE_CONFIG_CONTENT',
      'OPENCODE_PERMISSION',
    ];
    const previous = knownEnv.map((key) => [key, process.env[key]]);
    t.after(() => {
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(root, { recursive: true, maxRetries: 4, retryDelay: 30 });
    });
    for (const key of knownEnv) delete process.env[key];
    process.env.CAT_CAFE_OPENCODE_DATA_HOME = dataHome;
    process.env.XDG_DATA_HOME = ambient;

    const sessions = [
      [join(dataHome, 'opencode', 'opencode.db'), 'ses_profileBoundFixture'],
      [join(ambient, 'opencode', 'opencode.db'), 'ses_profileAmbientFixture'],
    ];
    for (const [path, id] of sessions) {
      mkdirSync(dirname(path), { recursive: true });
      const db = new DatabaseSync(path);
      db.exec(`CREATE TABLE session_v2 (
      id TEXT PRIMARY KEY, directory TEXT, time_updated INTEGER, time_archived INTEGER,
      parent_id TEXT, time_busy INTEGER, time_idle INTEGER
    )`);
      db.prepare('INSERT INTO session_v2 VALUES (?, ?, 42, NULL, NULL, NULL, NULL)').run(id, root);
      db.close();
    }
    const snapshots = sessions.map(([path]) => readFileSync(path));
    const unknown = { code: 'SESSION_RESUME_FAILED' };

    await t.test('recent sessions come from the bound DB even when the ambient DB exists', async () => {
      const listing = await readOpenCodeImport({ limit: 10 });
      assert.deepEqual(
        listing.sessions.map(({ sessionId }) => sessionId),
        ['ses_profileBoundFixture'],
      );
    });
    await t.test('exact preflight recognizes the bound ID and rejects an ambient ID', async () => {
      const result = await readOpenCodeImport({ sessionId: 'ses_profileBoundFixture' });
      assert.equal(result.sessions[0].sessionId, 'ses_profileBoundFixture');
      await assert.rejects(readOpenCodeImport({ sessionId: 'ses_profileAmbientFixture' }), unknown);
    });
    await t.test('missing and relative bound profiles do not fall back to another DB', async () => {
      process.env.CAT_CAFE_OPENCODE_DATA_HOME = join(root, 'not-created');
      await assert.rejects(readOpenCodeImport({ limit: 10 }), unknown);
      process.env.CAT_CAFE_OPENCODE_DATA_HOME = 'relative';
      await assert.rejects(readOpenCodeImport({ limit: 10 }), unknown);
    });
    await t.test('legacy fallback stays available without an explicit binding', async () => {
      delete process.env.CAT_CAFE_OPENCODE_DATA_HOME;
      const listing = await readOpenCodeImport({ limit: 10 });
      assert.deepEqual(
        listing.sessions.map(({ sessionId }) => sessionId),
        ['ses_profileAmbientFixture'],
      );
    });
    assert.deepEqual(
      sessions.map(([path]) => readFileSync(path)),
      snapshots,
    );
  },
);
