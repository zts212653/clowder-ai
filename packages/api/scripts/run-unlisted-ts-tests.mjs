#!/usr/bin/env node
/**
 * Auto-discovers and executes all packages/api/test `.test.ts` and `.test.mjs`
 * files that are not already covered by the explicit sub-lanes chained in
 * `packages/api/package.json`'s `test` script (nor excluded as Redis-only or
 * host-CLI-dependent tests).
 *
 * This prevents newly added TypeScript / ESM tests from silently becoming
 * CI-orphaned tests while preserving concurrency isolation of existing lanes.
 */
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MAX_ARGV_CHARS = 6000;
const PUBLIC_TEST_REDIS_URL = 'redis://127.0.0.1:0';

/**
 * Explicit, audited exclusions for `.test.ts` / `.test.mjs` files that cannot
 * run in the default Redis-free `pnpm test` lane.
 */
export const NON_DEFAULT_TS_TEST_EXCLUSIONS = {
  // Require the isolated Redis runner (`pnpm --filter @cat-cafe/api test:redis`)
  'test/custody-source-window-read-cost.test.ts': 'requires isolated Redis runner',
  'test/f322-redis-import.test.ts': 'requires isolated Redis runner',
  'test/growing/redis-user-mention-todo.test.ts': 'requires isolated Redis runner',
  'test/memory/owner-lifecycle-durable-redis.test.ts': 'requires isolated Redis runner',
  'test/redis-f290-scoped-session.test.ts': 'requires isolated Redis runner',
  'test/redis-f290-thread-system.test.ts': 'requires isolated Redis runner',
  'test/redis-settled-index-background.test.ts': 'requires isolated Redis runner',
  'test/redis-settled-page.test.ts': 'requires isolated Redis runner',
  'test/redis-task-native.test.ts': 'run via test:redis:task-native',
  'test/redis-task-native-compat.test.ts': 'run via test:redis:task-native',
  'test/memory/query-embedding-input.test.ts': 'run via test:memory-query-input',
  'test/workspace-file-quotes.stores.test.ts': 'requires isolated Redis runner',
  // Require locally installed provider CLIs / host environment
  'test/secret-installed-agy.test.ts': 'requires host-installed agy CLI',
  'test/secret-installed-claude.test.ts': 'requires host-installed claude CLI',
  'test/secret-installed-codex.test.ts': 'requires host-installed codex CLI',
  // Require dedicated env flags (`F333_MUSIC_SHARED=1`, etc.)
  'test/f327-plugin-package-journey.test.ts': 'run via test:plugin-shared-mcp',
  'test/plugin-native-tracking-source.test.mjs': 'run via test:native-tracking-artifact',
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

export function resolveUnlistedTsTests(rootDir = packageRoot) {
  const pkgJson = JSON.parse(readFileSync(join(rootDir, 'package.json'), 'utf8'));
  const explicitRegexes = collectExplicitTestLanePatterns(pkgJson).map(globToRegExp);
  const allFiles = walkTsTestFiles(join(rootDir, 'test'), rootDir);

  return allFiles.filter((rel) => {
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
  const files = resolveUnlistedTsTests(packageRoot);
  if (listOnly) {
    for (const file of files) console.log(file);
    return;
  }
  if (files.length === 0) {
    console.log('[run-unlisted-ts-tests] 0 unlisted TS/MJS tests to run.');
    return;
  }

  const baseArgs = [
    '--import',
    'tsx',
    '--import',
    './test/helpers/setup-cat-registry.js',
    '--test',
    '--test-concurrency=4',
    '--test-timeout=60000',
  ];
  const chunks = chunkFiles(files, baseArgs);
  const env = {
    ...process.env,
    NODE_ENV: 'test',
    CAT_CAFE_DISABLE_SHARED_STATE_PREFLIGHT: '1',
    REDIS_URL: PUBLIC_TEST_REDIS_URL,
  };

  console.log(
    `[run-unlisted-ts-tests] Running ${files.length} auto-discovered TS/MJS test files in ${chunks.length} chunk(s)...`,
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
