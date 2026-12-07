import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  collectExplicitTestLanePatterns,
  NON_DEFAULT_TS_TEST_EXCLUSIONS,
  resolveUnlistedTsTests,
} from '../scripts/run-unlisted-ts-tests.mjs';

const apiRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('every excluded non-default TS/MJS test path still exists and documents a reason', () => {
  for (const [relPath, reason] of Object.entries(NON_DEFAULT_TS_TEST_EXCLUSIONS)) {
    assert.ok(typeof reason === 'string' && reason.trim().length > 0, `missing reason for ${relPath}`);
    assert.ok(existsSync(join(apiRoot, relPath)), `stale exclusion entry no longer exists: ${relPath}`);
  }
});

test('auto-discovered unlisted TS/MJS tests never overlap explicit lanes or exclusions', () => {
  const pkgJson = JSON.parse(readFileSync(join(apiRoot, 'package.json'), 'utf8'));
  const explicitPatterns = collectExplicitTestLanePatterns(pkgJson);
  const explicitRegexes = explicitPatterns.map(
    (p) => new RegExp(`^${p.replace(/[.+^${}()|[\]\\]/gu, '\\$&').replace(/\*/gu, '[^/]*')}$`, 'u'),
  );
  const unlisted = resolveUnlistedTsTests(apiRoot);

  assert.ok(unlisted.length > 0, 'expected auto-discovered unlisted TS/MJS tests');
  for (const file of unlisted) {
    assert.equal(Object.hasOwn(NON_DEFAULT_TS_TEST_EXCLUSIONS, file), false, `excluded file leaked: ${file}`);
    assert.equal(
      explicitRegexes.some((rx) => rx.test(file)),
      false,
      `explicitly listed file duplicated in unlisted lane: ${file}`,
    );
  }
});
