import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { resolveCliPathEntry } from '../../src/utils/cli-resolve.js';

test('a missing CLI candidate is a normal PATH miss without a thrown filesystem error', (t) => {
  const missing = join(tmpdir(), `missing-cli-${process.pid}.exe`);
  const stat = t.mock.method(fs, 'statSync');
  syncBuiltinESMExports();
  try {
    assert.equal(resolveCliPathEntry(missing), null);
    const probes = stat.mock.calls.filter((call) => call.arguments[0] === missing);
    assert.equal(probes.length, 1);
    assert.equal(probes[0]?.error, undefined);
    assert.equal(resolveCliPathEntry(process.execPath), process.execPath);
  } finally {
    stat.mock.restore();
    syncBuiltinESMExports();
  }
});
