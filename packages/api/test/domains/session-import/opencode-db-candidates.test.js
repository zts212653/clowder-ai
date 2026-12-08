import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { resolveOpenCodeDbCandidates } from '../../../dist/domains/cats/services/session/import/OpenCodeDbCandidates.js';

test('an explicit OpenCode database wins over the default search paths', () => {
  const db = join(tmpdir(), 'custom', 'opencode-custom.db');
  const [first] = resolveOpenCodeDbCandidates({
    env: { OPENCODE_DB: db },
    homeDir: tmpdir(),
    platform: process.platform,
  });
  assert.deepEqual(first, { path: db, source: 'OPENCODE_DB' });
});

test('relative OpenCode database overrides use the selected XDG data root', (t) => {
  const homeDir = mkdtempSync(join(tmpdir(), 'opencode-db-locator-'));
  t.after(() => rmSync(homeDir, { recursive: true, force: true }));
  const xdg = join(homeDir, 'data');
  const beta = join(xdg, 'opencode', 'opencode-beta.db');
  mkdirSync(dirname(beta), { recursive: true });
  writeFileSync(beta, 'fixture');
  const env = { OPENCODE_DB: 'custom.db', XDG_DATA_HOME: xdg };
  const found = resolveOpenCodeDbCandidates({ homeDir, env, platform: 'linux' });
  assert.deepEqual(found[0], { path: join(xdg, 'opencode', 'custom.db'), source: 'OPENCODE_DB' });
  assert.ok(found.some(({ path, source }) => path === beta && source === 'xdg'));
});
