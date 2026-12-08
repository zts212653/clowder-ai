#!/usr/bin/env node

import { execFileSync, spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const REPO_ROOT = resolve(dirname(SCRIPT_PATH), '..');
const API_DOMAINS_PREFIX = 'packages/api/src/domains/';
const API_TEST_PREFIX = 'packages/api/test/';
const BASE_REFS = ['upstream/next', 'origin/next', 'upstream/main', 'origin/main'];

export const ROOT_PATCH_TEST_PATTERN = /^(?:f\d+|pr\d+|issue\d+|\d{3,5})[-_.]/i;

export function checkAddedRootPatchTests(addedFiles) {
  const findings = [];

  for (const rawPath of addedFiles) {
    const normalized = rawPath.replaceAll('\\', '/');
    if (!normalized.startsWith(API_TEST_PREFIX)) continue;
    const rest = normalized.slice(API_TEST_PREFIX.length);
    if (!rest || rest.includes('/')) continue;
    if (ROOT_PATCH_TEST_PATTERN.test(rest)) {
      findings.push({
        check: 'root-patch-test',
        path: normalized,
        reason:
          'Place this patch test in its owning packages/api/test/ subdirectory (e.g. domains/<domain>/, routes/, ' +
          'services/, or integration/ for cross-module coverage; see section 4.2).',
      });
    }
  }

  return findings;
}

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function resolveCommit(ref, cwd) {
  const result = spawnSync('git', ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`], {
    cwd,
    encoding: 'utf8',
  });
  return result.status === 0 ? result.stdout.trim() : undefined;
}

function splitNullPaths(output) {
  return output.split('\0').filter(Boolean);
}

export function runHostKernelGuards({ root = REPO_ROOT, base } = {}) {
  const explicitBase = base || process.env.CAT_CAFE_GATE_BASE_SHA;
  let baseCommit;
  if (explicitBase) {
    baseCommit = resolveCommit(explicitBase, root);
    if (!baseCommit) throw new Error(`Cannot resolve Host Kernel Guard baseline "${explicitBase}" to a commit.`);
  } else {
    for (const ref of BASE_REFS) {
      baseCommit = resolveCommit(ref, root);
      if (baseCommit) break;
    }
    if (!baseCommit) {
      console.warn(
        `WARN check-host-kernel-guards: no baseline found (${BASE_REFS.join(', ')}). ` +
          'Checking staged and untracked changes only. Fetch a base branch or pass --base / CAT_CAFE_GATE_BASE_SHA.',
      );
    }
  }

  const domainBase = baseCommit ?? resolveCommit('HEAD', root);
  const existingDomains = new Set(
    domainBase
      ? splitNullPaths(git(['ls-tree', '-d', '--name-only', '-z', domainBase, '--', API_DOMAINS_PREFIX], root))
      : [],
  );

  // The merge base scopes the committed delta to this branch. Comparing the index includes staged moves.
  const comparison = baseCommit ? [git(['merge-base', baseCommit, 'HEAD'], root).trim()] : [];
  const pathspec = ['--', API_DOMAINS_PREFIX, API_TEST_PREFIX];
  const additions = splitNullPaths(
    git(['diff', '--cached', '--name-only', '--diff-filter=AR', '-z', ...comparison, ...pathspec], root),
  );
  const untracked = splitNullPaths(git(['ls-files', '-z', '--others', '--exclude-standard', ...pathspec], root));
  const addedPaths = [...new Set([...additions, ...untracked])].sort();
  const addedDomains = new Set(
    addedPaths.flatMap((path) => {
      if (!path.startsWith(API_DOMAINS_PREFIX)) return [];
      const separator = path.indexOf('/', API_DOMAINS_PREFIX.length);
      return separator === -1 ? [] : [path.slice(0, separator)];
    }),
  );

  const domainFindings = [...addedDomains]
    .filter((path) => !existingDomains.has(path))
    .map((path) => ({
      check: 'top-level-domain',
      path,
      reason:
        'New top-level domains/* dir requires Host Kernel approval (host-kernel-whitepaper.md sections 4.1 & 5.2).',
    }));
  return [...domainFindings, ...checkAddedRootPatchTests(addedPaths)];
}

function parseCliArgs(argv) {
  const out = { root: REPO_ROOT, base: undefined };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/check-host-kernel-guards.mjs [--root <path>] [--base <git-ref>]');
      process.exit(0);
    }
    if (arg === '--root') {
      const value = argv[++i];
      if (!value) throw new Error('--root requires a value');
      out.root = resolve(process.cwd(), value);
      continue;
    }
    if (arg === '--base') {
      const value = argv[++i];
      if (!value) throw new Error('--base requires a value');
      out.base = value;
      continue;
    }
    throw new Error(`Unknown argument: ${arg}`);
  }
  return out;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === SCRIPT_PATH;
if (isMain) {
  const args = parseCliArgs(process.argv.slice(2));
  const findings = runHostKernelGuards(args);
  if (findings.length > 0) {
    console.error('Host Kernel Guard violations found (docs/architecture/host-kernel-whitepaper.md):');
    for (const item of findings) {
      console.error(`  - [${item.check}] ${item.path}: ${item.reason}`);
    }
    process.exit(1);
  }
  console.log('PASS check-host-kernel-guards: top-level domains and api test placement look clean.');
}
