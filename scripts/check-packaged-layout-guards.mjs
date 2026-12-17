#!/usr/bin/env node

/**
 * Packaged-layout architecture guards.
 *
 * Two single-source boundaries keep the Windows desktop installer honest:
 *
 *  1. Path resolution — the API runs from a disposable runtime checkout while its
 *     writable state lives under the install tree (`CAT_CAFE_STATE_ROOT`). Business
 *     reads must go through `resolvePersistentStateRoot()` / `resolvePersistentStateRootFor()`
 *     so an unmappable runtime path falls back to the declared root instead of
 *     returning null (which used to surface as empty 401/500 responses).
 *     `redirectRuntimeProjectPath()` may only be called by the persistent root
 *     resolver itself.
 *
 *  2. Request identity — the supported desktop topology proxies /api from the local
 *     page server, so the API sees loopback forwarding headers for genuinely local
 *     pages. Console/session/settings/owner surfaces must use
 *     `isTrustedLocalConsoleRequest()`, which keeps the loopback boundary for the
 *     forwarded client. `isDirectLoopbackRequest()` (which rejects *any* forwarding
 *     header) is only allowed where a proxy of any kind must be refused.
 *
 * The allowlists below are ratchets: adding a call without registering it fails CI,
 * and a stale entry fails too. Counts are per file, so adding a second call to an
 * already-registered file is also a violation.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
export const REPO_ROOT = resolve(dirname(SCRIPT_PATH), '..');
const API_SRC_PREFIX = 'packages/api/src/';

export const GUARDED_SYMBOLS = {
  redirectRuntimeProjectPath: {
    definitionPath: 'packages/api/src/utils/persistent-project-path.ts',
    replacement:
      'resolvePersistentStateRoot() / resolvePersistentStateRootFor() from packages/api/src/utils/state/state-root.ts',
    allowlist: [
      {
        path: 'packages/api/src/utils/state/state-root.ts',
        calls: 2,
        reason:
          'Persistent state root resolver: maps the disposable runtime checkout to its persistent workspace twin and always falls back to a declared root.',
      },
    ],
  },
  isDirectLoopbackRequest: {
    definitionPath: 'packages/api/src/utils/loopback-request.ts',
    replacement:
      'isTrustedLocalConsoleRequest() from packages/api/src/utils/loopback-request.ts (same-machine console behind the local page proxy)',
    allowlist: [
      {
        path: 'packages/api/src/routes/runtime-deployment-routes.ts',
        calls: 1,
        reason:
          'Internal Web->API readiness fact: posted by the desktop Web service over a direct loopback connection, never by a browser through the local page proxy, so any forwarding header must be refused.',
      },
      {
        path: 'packages/api/src/routes/local-owner-gate.ts',
        calls: 1,
        reason:
          'Workspace and project file-access owner gate only: workspaces and project routes are direct-connection-only and refuse any forwarding header, even with an owner session. Legacy migration uses the separate local-console resolver. Covered by workspace-owner-gate.test.js:154-170.',
      },
    ],
  },
};

const CALL_PATTERN_CACHE = new Map();

function callPattern(symbol) {
  let pattern = CALL_PATTERN_CACHE.get(symbol);
  if (!pattern) {
    pattern = new RegExp(`\\b${symbol}\\s*\\(`, 'g');
    CALL_PATTERN_CACHE.set(symbol, pattern);
  }
  return pattern;
}

/**
 * Remove comments so documentation that merely names a guard does not count as a
 * call site. Strings and template literals are preserved (and skipped over).
 */
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: a single-pass scanner is clearer than
// splitting the quote/comment state transitions across helpers.
export function stripComments(source) {
  let out = '';
  let state = 'normal';
  for (let i = 0; i < source.length; i++) {
    const char = source[i];
    const next = source[i + 1];
    if (state === 'normal') {
      if (char === '/' && next === '/') {
        state = 'line';
        i++;
        continue;
      }
      if (char === '/' && next === '*') {
        state = 'block';
        i++;
        continue;
      }
      if (char === "'") state = 'single';
      else if (char === '"') state = 'double';
      else if (char === '`') state = 'template';
      out += char;
      continue;
    }
    if (state === 'line') {
      if (char === '\n') {
        state = 'normal';
        out += char;
      }
      continue;
    }
    if (state === 'block') {
      if (char === '*' && next === '/') {
        state = 'normal';
        i++;
      }
      continue;
    }
    // Inside a string / template literal.
    if (char === '\\') {
      out += char;
      if (i + 1 < source.length) {
        out += source[i + 1];
        i++;
      }
      continue;
    }
    if (
      (state === 'single' && char === "'") ||
      (state === 'double' && char === '"') ||
      (state === 'template' && char === '`')
    ) {
      state = 'normal';
    }
    out += char;
  }
  return out;
}

export function countCallSites(source, symbol) {
  const stripped = stripNonCode(source);
  const matches = stripped.match(callPattern(symbol));
  return matches ? matches.length : 0;
}

/** Comments and literal text are documentation, not call sites. */
export function stripNonCode(source) {
  const withoutComments = stripComments(source);
  let out = '';
  let quote = null;
  for (let i = 0; i < withoutComments.length; i++) {
    const char = withoutComments[i];
    if (!quote) {
      if (char === "'" || char === '"' || char === '`') {
        quote = char;
        out += char;
        continue;
      }
      out += char;
      continue;
    }
    if (char === '\\') {
      out += '  ';
      i++;
      continue;
    }
    if (char === quote) {
      quote = null;
      out += char;
      continue;
    }
    // Keep newlines so counts stay line-addressable; blank everything else.
    out += char === '\n' ? '\n' : ' ';
  }
  return out;
}

function walkTypeScriptFiles(root) {
  const apiSrc = join(root, API_SRC_PREFIX);
  const files = [];
  const walk = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const fullPath = join(directory, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
        continue;
      }
      if (!entry.isFile() || !entry.name.endsWith('.ts')) continue;
      if (entry.name.endsWith('.d.ts') || entry.name.endsWith('.test.ts')) continue;
      files.push(fullPath);
    }
  };
  walk(apiSrc);
  return files.sort();
}

export function collectCallSites({ root = REPO_ROOT, sources, symbol }) {
  const entries =
    sources ??
    walkTypeScriptFiles(root).map((file) => ({
      path: relative(root, file).replaceAll('\\', '/'),
      content: readFileSync(file, 'utf8'),
    }));
  return entries
    .filter((entry) => entry.path !== GUARDED_SYMBOLS[symbol].definitionPath)
    .map((entry) => ({ path: entry.path, calls: countCallSites(entry.content, symbol) }))
    .filter((entry) => entry.calls > 0);
}

export function analyzeCallSites({ symbol, callSites, allowlist = GUARDED_SYMBOLS[symbol].allowlist }) {
  const allowed = new Map(allowlist.map((entry) => [entry.path, entry]));
  const seen = new Set();
  const findings = [];
  const spec = GUARDED_SYMBOLS[symbol];

  for (const site of [...callSites].sort((a, b) => a.path.localeCompare(b.path))) {
    const entry = allowed.get(site.path);
    if (!entry) {
      findings.push({
        check: `unregistered-${symbol}`,
        path: site.path,
        calls: site.calls,
        reason:
          `New ${symbol}() call site. Use ${spec.replacement} instead. ` +
          'If this is an intentional exception, add it to GUARDED_SYMBOLS in scripts/check-packaged-layout-guards.mjs with a written reason.',
      });
      seen.add(site.path);
      continue;
    }
    if (site.calls !== entry.calls) {
      findings.push({
        check: `count-drift-${symbol}`,
        path: site.path,
        calls: site.calls,
        expected: entry.calls,
        reason: `Registered for ${entry.calls} call(s) but found ${site.calls}. Update the allowlist reason and count only after re-auditing the boundary.`,
      });
    }
    seen.add(site.path);
  }

  for (const entry of allowlist) {
    if (!seen.has(entry.path)) {
      findings.push({
        check: `stale-${symbol}`,
        path: entry.path,
        reason: `Allowlist entry no longer matches any ${symbol}() call. Remove it so the ratchet cannot hide a future regression.`,
      });
    }
  }
  return findings;
}

export function runPackagedLayoutGuards({ root = REPO_ROOT, sources } = {}) {
  const findings = [];
  for (const symbol of Object.keys(GUARDED_SYMBOLS)) {
    findings.push(...analyzeCallSites({ symbol, callSites: collectCallSites({ root, sources, symbol }) }));
  }
  return findings;
}

/**
 * The allowlist a maintainer has to edit is printed with every failure so the fix is
 * mechanical, not archaeological.
 */
export function describeAllowlist(symbol) {
  return GUARDED_SYMBOLS[symbol].allowlist
    .map((entry) => `    - ${entry.path} (${entry.calls} call${entry.calls === 1 ? '' : 's'}): ${entry.reason}`)
    .join('\n');
}

function parseCliArgs(argv) {
  const out = { root: REPO_ROOT };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/check-packaged-layout-guards.mjs [--root <path>]');
      process.exit(0);
    }
    if (arg === '--root') {
      const value = argv[++i];
      if (!value) throw new Error('--root requires a value');
      out.root = resolve(process.cwd(), value);
      continue;
    }
    throw new Error(`Unknown argument: ${arg}`);
  }
  return out;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === SCRIPT_PATH;
if (isMain) {
  const args = parseCliArgs(process.argv.slice(2));
  const findings = runPackagedLayoutGuards(args);
  if (findings.length > 0) {
    console.error('Packaged-layout guard violations found:');
    for (const item of findings) {
      console.error(`  - [${item.check}] ${item.path}: ${item.reason}`);
    }
    console.error('\nAllowed call sites (ratchet):');
    for (const symbol of Object.keys(GUARDED_SYMBOLS)) {
      console.error(`  ${symbol}():`);
      const allowlist = describeAllowlist(symbol);
      console.error(allowlist || '    (none)');
    }
    process.exit(1);
  }
  console.log(
    'PASS check-packaged-layout-guards: runtime-path resolution and same-machine request guards keep a single source.',
  );
}
