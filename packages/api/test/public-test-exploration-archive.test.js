import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const packageRoot = fileURLToPath(new URL('..', import.meta.url));
const archiveConsumers = [
  'capability-evolution-exploration-archive-projection.test.js',
  'capability-evolution-exploration-football.test.js',
  'capability-evolution-exploration-integrity.test.js',
  'capability-evolution-exploration-record-failures.test.js',
];

// The retired exploration archive proofs belong to the home source tier.
test('retired exploration archive proofs remain outside the public export', () => {
  const exported = existsSync(resolve(packageRoot, '../../.sync-provenance.json'));
  if (exported) {
    assert.equal(existsSync(resolve(packageRoot, 'source-tests')), false, 'public export must omit the source tier');
  } else {
    for (const name of archiveConsumers) {
      assert(existsSync(resolve(packageRoot, 'source-tests', name)), `${name} must retain its home source proof`);
    }
  }
});
