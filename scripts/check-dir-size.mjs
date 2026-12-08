import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_ROOT = 'packages/api/src';
export const DEFAULT_WARN_THRESHOLD = 15;
export const DEFAULT_ERROR_THRESHOLD = 25;

const BASE_CANDIDATES = ['upstream/next', 'origin/next', 'upstream/main', 'origin/main', 'HEAD~1'];

function toPosix(value) {
  return value.split(path.sep).join('/');
}

export function isCountedTsFile(fileName) {
  return fileName.endsWith('.ts') && fileName !== 'index.ts' && !fileName.endsWith('.d.ts');
}

function runGit(repoRoot, args) {
  try {
    return execFileSync('git', args, {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return null;
  }
}

export function resolveBaseCommit(repoRoot, requestedBase) {
  const resolveCommit = (ref) => runGit(repoRoot, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  const resolveMergeBase = (ref, fallbackCommit) => runGit(repoRoot, ['merge-base', ref, 'HEAD']) ?? fallbackCommit;

  if (requestedBase) {
    const commit = resolveCommit(requestedBase);
    if (!commit) {
      return {
        baseRef: requestedBase,
        baseCommit: null,
        error: `Cannot resolve base commit/ref: ${requestedBase}`,
        warnings: [],
      };
    }
    return {
      baseRef: requestedBase,
      baseCommit: resolveMergeBase(commit, commit),
      error: null,
      warnings: [],
    };
  }

  for (const candidate of BASE_CANDIDATES) {
    const commit = resolveCommit(candidate);
    if (commit) {
      return {
        baseRef: candidate,
        baseCommit: resolveMergeBase(commit, commit),
        error: null,
        warnings: [],
      };
    }
  }

  return {
    baseRef: null,
    baseCommit: null,
    error: null,
    warnings: ['No baseline git ref found; checking directories against an empty baseline.'],
  };
}

export function countCurrentTsFilesByDir(rootDir, repoRoot = process.cwd()) {
  const counts = new Map();
  const stack = [path.resolve(rootDir)];
  const absRepoRoot = path.resolve(repoRoot);

  while (stack.length > 0) {
    const currentDir = stack.pop();
    const entries = fs.readdirSync(currentDir, { withFileTypes: true });
    let count = 0;

    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (entry.name !== '.git' && entry.name !== 'node_modules') {
          stack.push(path.join(currentDir, entry.name));
        }
        continue;
      }
      if (entry.isFile() && isCountedTsFile(entry.name)) {
        count += 1;
      }
    }

    if (count > 0) {
      const relDir = toPosix(path.relative(absRepoRoot, currentDir)) || '.';
      counts.set(relDir, count);
    }
  }

  return new Map([...counts.entries()].sort((a, b) => a[0].localeCompare(b[0])));
}

export function countGitTsFilesByDir(repoRoot, baseCommit, normRoot) {
  const counts = new Map();
  if (!baseCommit) return counts;

  const args = ['ls-tree', '-r', '--name-only', baseCommit];
  if (normRoot && normRoot !== '.') {
    args.push('--', normRoot);
  }
  const output = runGit(repoRoot, args);
  if (!output) return counts;

  for (const line of output.split(/\r?\n/)) {
    if (!line) continue;
    const baseName = path.posix.basename(line);
    if (!isCountedTsFile(baseName)) continue;
    const dir = path.posix.dirname(line);
    counts.set(dir, (counts.get(dir) ?? 0) + 1);
  }

  return counts;
}

export function checkDirSize(options = {}) {
  const repoRoot = path.resolve(options.repoRoot ?? process.cwd());
  const rootArg = options.root ?? DEFAULT_ROOT;
  const warnThreshold = options.warnThreshold ?? DEFAULT_WARN_THRESHOLD;
  const errorThreshold = options.errorThreshold ?? DEFAULT_ERROR_THRESHOLD;
  const requestedBase = options.baseRef ?? (process.env.CAT_CAFE_GATE_BASE_SHA?.trim() || undefined);

  const absRoot = path.resolve(repoRoot, rootArg);
  const normRoot = toPosix(path.relative(repoRoot, absRoot)) || '.';
  const base = resolveBaseCommit(repoRoot, requestedBase);

  if (base.error) {
    return {
      ok: false,
      error: base.error,
      normRoot,
      warnThreshold,
      errorThreshold,
      baseRef: base.baseRef,
      baseCommit: null,
      totalDirs: 0,
      grandfathered: [],
      dirWarnings: [],
      violations: [],
      warnings: base.warnings,
    };
  }

  const currentCounts = fs.existsSync(absRoot) ? countCurrentTsFilesByDir(absRoot, repoRoot) : new Map();
  const baseCounts = countGitTsFilesByDir(repoRoot, base.baseCommit, normRoot);

  const grandfathered = [];
  const dirWarnings = [];
  const violations = [];

  for (const [dir, currentCount] of currentCounts) {
    const baseCount = baseCounts.get(dir) ?? 0;
    if (currentCount >= errorThreshold) {
      if (currentCount > baseCount) {
        violations.push({ dir, currentCount, baseCount });
      } else {
        grandfathered.push({ dir, currentCount, baseCount });
      }
      continue;
    }
    if (currentCount >= warnThreshold) {
      dirWarnings.push({ dir, currentCount, baseCount });
    }
  }

  return {
    ok: violations.length === 0,
    error: null,
    normRoot,
    warnThreshold,
    errorThreshold,
    baseRef: base.baseRef,
    baseCommit: base.baseCommit,
    totalDirs: currentCounts.size,
    grandfathered,
    dirWarnings,
    violations,
    warnings: base.warnings,
  };
}

function parsePositiveInt(flag, rawValue) {
  const parsed = Number.parseInt(rawValue, 10);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`Invalid integer for ${flag}: ${rawValue}`);
  }
  return parsed;
}

export function parseCliArgs(argv) {
  const parsed = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--root' && argv[i + 1]) {
      parsed.root = argv[++i];
      continue;
    }
    if (arg === '--base' && argv[i + 1]) {
      parsed.baseRef = argv[++i];
      continue;
    }
    if (arg === '--warn' && argv[i + 1]) {
      parsed.warnThreshold = parsePositiveInt(arg, argv[++i]);
      continue;
    }
    if (arg === '--error' && argv[i + 1]) {
      parsed.errorThreshold = parsePositiveInt(arg, argv[++i]);
      continue;
    }
    if (arg === '--exceptions' && argv[i + 1]) {
      i += 1;
      continue;
    }
    throw new Error(`Unknown or incomplete argument: ${arg}`);
  }
  return parsed;
}

function printReport(result) {
  const shortSha = result.baseCommit ? result.baseCommit.slice(0, 12) : 'empty';
  const baseLabel = result.baseRef ? `${result.baseRef} (${shortSha})` : shortSha;
  console.log('');
  console.log('Directory Size Guard (ADR-010 baseline ratchet)');
  console.log(`  warn=${result.warnThreshold} | error=${result.errorThreshold} | root=${result.normRoot}`);
  console.log(`  baseline=${baseLabel}`);

  for (const warning of result.warnings) {
    console.warn(`WARN: ${warning}`);
  }

  for (const item of result.grandfathered) {
    const delta = item.currentCount < item.baseCount ? ` (reduced ${item.baseCount} -> ${item.currentCount})` : '';
    console.log(`  [debt] ${item.dir}: ${item.currentCount} files${delta}`);
  }

  for (const item of result.dirWarnings) {
    console.log(`  [warn] ${item.dir}: ${item.currentCount} files (>= warn=${result.warnThreshold})`);
  }

  for (const item of result.violations) {
    console.error(
      `  [FAIL] ${item.dir}: ${item.currentCount} files (baseline=${item.baseCount}, error=${result.errorThreshold})`,
    );
  }

  console.log('');
  console.log(`Scanned ${result.totalDirs} directories with .ts files`);

  if (result.error) {
    console.error(`FAILED: ${result.error}`);
    return;
  }

  if (!result.ok) {
    console.error(
      `FAILED: ${result.violations.length} directory(s) grew above or reached error=${result.errorThreshold}.`,
    );
    console.error('Split oversized directories or place new files into focused subdirectories.');
    return;
  }

  console.log('PASS: No directory crossed the threshold or added files to existing oversized debt.');
}

function main() {
  const options = parseCliArgs(process.argv.slice(2));
  const result = checkDirSize(options);
  printReport(result);
  if (!result.ok) {
    process.exitCode = 1;
  }
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  main();
}
