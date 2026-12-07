import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  collectExplicitTestLanePatterns,
  DEDICATED_LANE_TS_EXCLUSIONS,
  ISOLATED_REDIS_TS_TESTS,
  NON_DEFAULT_TS_TEST_EXCLUSIONS,
  resolveUnlistedTsTests,
} from '../scripts/run-unlisted-ts-tests.mjs';

const apiRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = resolve(apiRoot, '..', '..');

function globToRegExp(pattern) {
  return new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/gu, '\\$&').replace(/\*/gu, '[^/]*')}$`, 'u');
}

test('every excluded non-default TS/MJS test path still exists and documents a reason', () => {
  for (const [relPath, reason] of Object.entries(NON_DEFAULT_TS_TEST_EXCLUSIONS)) {
    assert.ok(typeof reason === 'string' && reason.trim().length > 0, `missing reason for ${relPath}`);
    assert.ok(existsSync(join(apiRoot, relPath)), `stale exclusion entry no longer exists: ${relPath}`);
  }
});

test('isolated Redis TS exclusions are wired to test:redis:ts and included when isolated Redis is active', () => {
  const pkgJson = JSON.parse(readFileSync(join(apiRoot, 'package.json'), 'utf8'));
  const redisTsScript = pkgJson.scripts?.['test:redis:ts'];
  assert.equal(typeof redisTsScript, 'string', 'package.json must define test:redis:ts');
  assert.match(redisTsScript, /run-isolated-redis-tests\.mjs/, 'test:redis:ts must run under isolated Redis runner');
  assert.match(redisTsScript, /run-unlisted-ts-tests\.mjs --redis-only/, 'test:redis:ts must invoke --redis-only');

  const defaultUnlisted = new Set(resolveUnlistedTsTests(apiRoot));
  const redisUnlisted = new Set(resolveUnlistedTsTests(apiRoot, { includeIsolatedRedis: true }));
  for (const relPath of ISOLATED_REDIS_TS_TESTS) {
    assert.ok(existsSync(join(apiRoot, relPath)), `missing isolated-Redis test file: ${relPath}`);
    assert.equal(defaultUnlisted.has(relPath), false, `${relPath} must not run in Redis-free default lane`);
    assert.equal(redisUnlisted.has(relPath), true, `${relPath} must run when CAT_CAFE_REDIS_TEST_ISOLATED=1`);
  }
});

test('every dedicated-lane TS exclusion points to a real script covering that file', () => {
  const pkgJson = JSON.parse(readFileSync(join(apiRoot, 'package.json'), 'utf8'));
  for (const [relPath, { script }] of Object.entries(DEDICATED_LANE_TS_EXCLUSIONS)) {
    const cmd = pkgJson.scripts?.[script];
    assert.equal(typeof cmd, 'string', `missing script "${script}" for ${relPath}`);
    assert.ok(cmd.includes(relPath), `script "${script}" must reference ${relPath}`);
  }
});

test('auto-discovered unlisted TS/MJS tests never overlap explicit lanes or exclusions', () => {
  const pkgJson = JSON.parse(readFileSync(join(apiRoot, 'package.json'), 'utf8'));
  const explicitPatterns = collectExplicitTestLanePatterns(pkgJson);
  const explicitRegexes = explicitPatterns.map(globToRegExp);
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

test('relocated concierge live/action suites and auto-discovered lanes are wired into CI', () => {
  const pkgJson = JSON.parse(readFileSync(join(apiRoot, 'package.json'), 'utf8'));
  const explicitRegexes = collectExplicitTestLanePatterns(pkgJson).map(globToRegExp);
  const relocated = [
    'test/domains/concierge/live/context-and-policy.test.ts',
    'test/domains/concierge/live/dispatch.test.mjs',
    'test/domains/concierge/live/late-results.test.ts',
    'test/domains/concierge/live/observability-and-carriers.test.ts',
    'test/domains/concierge/live/startup.test.ts',
    'test/domains/concierge/live/subexecution-and-owner.test.ts',
    'test/domains/concierge/action/page-action-policies.test.ts',
  ];
  for (const relPath of relocated) {
    assert.ok(existsSync(join(apiRoot, relPath)), `missing relocated suite: ${relPath}`);
    assert.equal(
      explicitRegexes.some((rx) => rx.test(relPath)),
      true,
      `relocated suite ${relPath} must be matched by test:concierge-live explicit lane`,
    );
  }

  const ciYml = readFileSync(join(repoRoot, '.github', 'workflows', 'ci.yml'), 'utf8');
  assert.match(
    ciYml,
    /pnpm --dir desktop test/,
    'CI must execute desktop/scripts/run-tests.mjs via pnpm --dir desktop test',
  );
  assert.match(
    ciYml,
    /pnpm --filter @cat-cafe\/api run test:concierge-live/,
    'CI must execute relocated concierge live suites',
  );
  assert.match(
    ciYml,
    /pnpm --filter @cat-cafe\/api run test:ts-unlisted/,
    'CI must execute auto-discovered TS/MJS lane',
  );
  assert.match(
    ciYml,
    /(?:pnpm|"\$pnpm_path") --filter @cat-cafe\/api run test:redis:ts/,
    'CI must execute isolated-Redis TS lane',
  );
});
