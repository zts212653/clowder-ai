#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const REPO_ROOT = resolve(dirname(SCRIPT_PATH), '..');
const API_DOMAINS_REL = 'packages/api/src/domains';
const API_TEST_PREFIX = 'packages/api/test/';

export const ALLOWED_TOP_LEVEL_DOMAINS = Object.freeze(
  new Set([
    'approval-hub',
    'auto-dream',
    'ball-custody',
    'browser',
    'capabilities',
    'cats',
    'collaborative-content',
    'concierge',
    'console-themes',
    'content-owner',
    'feat-trajectory',
    'growing',
    'guides',
    'health',
    'home-state',
    'human-disposition',
    'limb',
    'managed-job',
    'memory',
    'messaging',
    'plugin',
    'preview',
    'projects',
    'prompt-hooks',
    'routing-context',
    'runtime-deployment',
    'runtime-interaction',
    'services',
    'signal-intake',
    'signals',
    'story',
    'suggestions',
    'taste',
    'terminal',
    'thread-navigation',
    'video-studio',
    'workspace',
  ]),
);

export const ROOT_PATCH_TEST_PATTERN = /^(?:f\d+|pr\d+|issue\d+|\d{3,5})[-_.]/i;

export function checkTopLevelDomains(
  root = REPO_ROOT,
  { allowedDomains = ALLOWED_TOP_LEVEL_DOMAINS, flagStale = true } = {},
) {
  const domainsDir = resolve(root, API_DOMAINS_REL);
  if (!existsSync(domainsDir)) return [];

  const findings = [];
  const entries = readdirSync(domainsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  const presentDirs = new Set();

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    presentDirs.add(entry.name);
    if (!allowedDomains.has(entry.name)) {
      findings.push({
        check: 'top-level-domain',
        path: `${API_DOMAINS_REL}/${entry.name}`,
        reason:
          'New top-level domains/* dir requires Host Kernel approval (host-kernel-whitepaper.md sections 4.1 & 5.2).',
      });
    }
  }

  if (flagStale) {
    for (const allowedName of [...allowedDomains].sort()) {
      if (!presentDirs.has(allowedName)) {
        findings.push({
          check: 'stale-allowed-domain',
          path: `${API_DOMAINS_REL}/${allowedName}`,
          reason:
            'Retired domain still listed in ALLOWED_TOP_LEVEL_DOMAINS; remove it in lockstep to prevent recreation.',
        });
      }
    }
  }

  return findings;
}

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
          'New root patch test files are disallowed in packages/api/test/; use the owning module subdir (section 4.2).',
      });
    }
  }

  return findings;
}

function tryGit(args, cwd) {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch {
    return null;
  }
}

function canResolveCommit(ref, cwd) {
  if (!ref) return false;
  return tryGit(['rev-parse', '--verify', `${ref}^{commit}`], cwd) !== null;
}

function splitNullPaths(output) {
  if (!output) return [];
  return output.split('\0').filter(Boolean);
}

export function collectAddedApiTestFiles({ repoRoot = REPO_ROOT, base } = {}) {
  if (tryGit(['rev-parse', '--is-inside-work-tree'], repoRoot) === null) {
    return [];
  }

  const candidateBase = base || process.env.CAT_CAFE_GATE_BASE_SHA || 'origin/next';
  const committedDiff = canResolveCommit(candidateBase, repoRoot)
    ? splitNullPaths(
        tryGit(
          ['diff', '--name-only', '--diff-filter=AR', '-z', `${candidateBase}...HEAD`, '--', 'packages/api/test'],
          repoRoot,
        ),
      )
    : [];

  const staged = splitNullPaths(
    tryGit(['diff', '--name-only', '--diff-filter=AR', '-z', '--cached', '--', 'packages/api/test'], repoRoot),
  );
  const untracked = splitNullPaths(
    tryGit(['ls-files', '-z', '--others', '--exclude-standard', '--', 'packages/api/test'], repoRoot),
  );

  return [...new Set([...committedDiff, ...staged, ...untracked].map((p) => p.replaceAll('\\', '/')))].sort();
}

export function runHostKernelGuards({ root = REPO_ROOT, base, allowedDomains, flagStale } = {}) {
  const domainFindings = checkTopLevelDomains(root, { allowedDomains, flagStale });
  const addedApiTests = collectAddedApiTestFiles({ repoRoot: root, base });
  const testFindings = checkAddedRootPatchTests(addedApiTests);
  return [...domainFindings, ...testFindings];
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
