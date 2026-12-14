import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

test('bundled plugin --check succeeds from a directory outside the repository', (t) => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'bundled-plugin-formatting-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  const script = path.resolve(import.meta.dirname, '../scripts/copy-bundled-plugin-packages.mjs');
  const env = { ...process.env };
  delete env.CLOWDER_FEEDBACK_VARIANT;

  const result = spawnSync(process.execPath, [script, '--check'], {
    cwd: outside,
    env,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 120000,
  });

  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
});
