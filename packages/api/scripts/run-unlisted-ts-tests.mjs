#!/usr/bin/env node
/**
 * Auto-discovers and executes all packages/api/test `.test.ts` and `.test.mjs`
 * files that are not already covered by the explicit sub-lanes chained in
 * `packages/api/package.json`'s `test` script (nor excluded as Redis-only or
 * host-CLI-dependent tests).
 *
 * When executed under the isolated Redis runner (`CAT_CAFE_REDIS_TEST_ISOLATED=1`)
 * or via `--redis-only` (`pnpm --filter @cat-cafe/api test:redis:ts`), the
 * isolated-Redis TypeScript suites are included and preserve the allocated
 * `REDIS_URL`.
 */
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MAX_ARGV_CHARS = 6000;
const PUBLIC_TEST_REDIS_URL = 'redis://127.0.0.1:0';

/**
 * TypeScript suites that require the isolated Redis runner and are executed via
 * `pnpm --filter @cat-cafe/api test:redis:ts` (and automatically when `pnpm test`
 * runs inside `test:redis` with `CAT_CAFE_REDIS_TEST_ISOLATED=1`).
 */
export const ISOLATED_REDIS_TS_TESTS = [
  'test/custody-source-window-read-cost.test.ts',
  'test/f322-redis-import.test.ts',
  'test/growing/redis-user-mention-todo.test.ts',
  'test/memory/owner-lifecycle-durable-redis.test.ts',
  'test/redis-f290-scoped-session.test.ts',
  'test/redis-f290-thread-system.test.ts',
  'test/redis-settled-index-background.test.ts',
  'test/redis-settled-page.test.ts',
  'test/workspace-file-quotes.stores.test.ts',
];

/**
 * TypeScript/ESM suites owned by dedicated package.json scripts with special
 * flags, fixtures, or isolated Redis commands.
 */
export const DEDICATED_LANE_TS_EXCLUSIONS = {
  'test/redis-task-native.test.ts': { script: 'test:redis:task-native', reason: 'run via test:redis:task-native' },
  'test/redis-task-native-compat.test.ts': {
    script: 'test:redis:task-native',
    reason: 'run via test:redis:task-native',
  },
  'test/memory/query-embedding-input.test.ts': {
    script: 'test:memory-query-input',
    reason: 'run via test:memory-query-input',
  },
  'test/f327-plugin-package-journey.test.ts': {
    script: 'test:plugin-shared-mcp',
    reason: 'run via test:plugin-shared-mcp',
  },
  'test/plugin-native-tracking-source.test.mjs': {
    script: 'test:native-tracking-artifact',
    reason: 'run via test:native-tracking-artifact',
  },
};

/**
 * Host-CLI suites requiring locally installed provider binaries.
 */
export const HOST_CLI_TS_EXCLUSIONS = {
  'test/secret-installed-agy.test.ts': 'requires host-installed agy CLI',
  'test/secret-installed-claude.test.ts': 'requires host-installed claude CLI',
  'test/secret-installed-codex.test.ts': 'requires host-installed codex CLI',
  'test/secret-installed-dsh.test.ts': 'requires host-installed dsh CLI',
  'test/secret-installed-native-acp.test.ts': 'requires host-installed opencode/kimi CLI runtime',
  'test/secret-installed-opencode-mcp.test.ts': 'requires host-installed opencode CLI runtime',
};

/**
 * Complete map of `.test.ts` / `.test.mjs` files excluded from the Redis-free
 * default `test:ts-unlisted` lane, paired with their owning reason/lane.
 */
export const NON_DEFAULT_TS_TEST_EXCLUSIONS = {
  ...Object.fromEntries(ISOLATED_REDIS_TS_TESTS.map((rel) => [rel, 'run via test:redis:ts / test:redis'])),
  ...Object.fromEntries(Object.entries(DEDICATED_LANE_TS_EXCLUSIONS).map(([rel, meta]) => [rel, meta.reason])),
  ...HOST_CLI_TS_EXCLUSIONS,
};

function walkTsTestFiles(dir, rootDir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkTsTestFiles(full, rootDir));
    } else if (entry.isFile() && /\.(?:test\.ts|test\.mjs)$/u.test(entry.name)) {
      out.push(relative(rootDir, full).split('\\').join('/'));
    }
  }
  return out.sort();
}

function globToRegExp(pattern) {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/gu, '\\$&').replace(/\*/gu, '[^/]*');
  return new RegExp(`^${escaped}$`, 'u');
}

export function collectExplicitTestLanePatterns(pkgJson) {
  const scripts = pkgJson.scripts ?? {};
  const visited = new Set();
  const patterns = [];

  function visit(name) {
    if (visited.has(name) || typeof scripts[name] !== 'string') return;
    visited.add(name);
    const cmd = scripts[name];
    for (const m of cmd.matchAll(/(?<=^|[\s"'])(test\/[^\s"']+\.test\.(?:ts|mjs))(?=$|[\s"'])/gu)) {
      patterns.push(m[1]);
    }
    for (const m of cmd.matchAll(/pnpm run (test:[a-zA-Z0-9:_-]+)/gu)) {
      if (m[1] !== 'test:ts-unlisted') visit(m[1]);
    }
  }

  visit('test');
  return patterns;
}

export function resolveUnlistedTsTests(rootDir = packageRoot, { includeIsolatedRedis = false } = {}) {
  const pkgJson = JSON.parse(readFileSync(join(rootDir, 'package.json'), 'utf8'));
  const explicitRegexes = collectExplicitTestLanePatterns(pkgJson).map(globToRegExp);
  const allFiles = walkTsTestFiles(join(rootDir, 'test'), rootDir);
  const isolatedRedisSet = new Set(ISOLATED_REDIS_TS_TESTS);

  return allFiles.filter((rel) => {
    if (includeIsolatedRedis && isolatedRedisSet.has(rel)) return true;
    if (Object.hasOwn(NON_DEFAULT_TS_TEST_EXCLUSIONS, rel)) return false;
    return !explicitRegexes.some((rx) => rx.test(rel));
  });
}

function chunkFiles(files, baseArgs) {
  const chunks = [];
  const baseLength = baseArgs.reduce((acc, arg) => acc + arg.length + 1, 0);
  let chunk = [];
  let len = baseLength;
  for (const file of files) {
    if (chunk.length > 0 && len + file.length + 1 > MAX_ARGV_CHARS) {
      chunks.push(chunk);
      chunk = [];
      len = baseLength;
    }
    chunk.push(file);
    len += file.length + 1;
  }
  if (chunk.length > 0) chunks.push(chunk);
  return chunks;
}

function main() {
  const listOnly = process.argv.includes('--list');
  const redisOnly = process.argv.includes('--redis-only');
  const hasIsolatedRedis = process.env.CAT_CAFE_REDIS_TEST_ISOLATED === '1';

  const files = redisOnly
    ? [...ISOLATED_REDIS_TS_TESTS]
    : resolveUnlistedTsTests(packageRoot, { includeIsolatedRedis: hasIsolatedRedis });

  if (listOnly) {
    for (const file of files) console.log(file);
    return;
  }
  if (redisOnly && !hasIsolatedRedis) {
    console.error(
      '[run-unlisted-ts-tests] --redis-only requires CAT_CAFE_REDIS_TEST_ISOLATED=1 (use `pnpm test:redis:ts`).',
    );
    process.exitCode = 1;
    return;
  }
  if (files.length === 0) {
    console.log('[run-unlisted-ts-tests] 0 unlisted TS/MJS tests to run.');
    return;
  }

  const concurrency = redisOnly ? '1' : String(Math.max(1, Math.min(4, availableParallelism())));
  const baseArgs = [
    '--import',
    'tsx',
    '--import',
    './test/helpers/setup-cat-registry.js',
    '--test',
    `--test-concurrency=${concurrency}`,
    '--test-timeout=60000',
  ];
  const chunks = chunkFiles(files, baseArgs);
  const env = {
    ...process.env,
    NODE_ENV: 'test',
    CAT_CAFE_DISABLE_SHARED_STATE_PREFLIGHT: '1',
    REDIS_URL: hasIsolatedRedis && process.env.REDIS_URL ? process.env.REDIS_URL : PUBLIC_TEST_REDIS_URL,
  };

  console.log(
    `[run-unlisted-ts-tests] Running ${files.length} ${redisOnly ? 'isolated-Redis' : 'auto-discovered'} TS/MJS test files in ${chunks.length} chunk(s)...`,
  );
  for (let i = 0; i < chunks.length; i++) {
    const res = spawnSync(process.execPath, [...baseArgs, ...chunks[i]], {
      cwd: packageRoot,
      env,
      stdio: 'inherit',
    });
    if (res.error) throw res.error;
    if (res.status !== 0) {
      process.exitCode = res.status ?? 1;
      return;
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main();
}
