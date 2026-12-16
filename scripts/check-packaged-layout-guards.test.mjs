import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  analyzeCallSites,
  countCallSites,
  GUARDED_SYMBOLS,
  runPackagedLayoutGuards,
  stripComments,
} from './check-packaged-layout-guards.mjs';

const SCRIPT_PATH = fileURLToPath(new URL('./check-packaged-layout-guards.mjs', import.meta.url));
const tempRoots = [];

function createFixtureRoot(files) {
  const root = mkdtempSync(join(tmpdir(), 'cc-packaged-guards-'));
  tempRoots.push(root);
  for (const [path, content] of Object.entries(files)) {
    const fullPath = join(root, path);
    mkdirSync(dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, content, 'utf8');
  }
  return root;
}

function runCli(root) {
  return spawnSync(process.execPath, [SCRIPT_PATH, '--root', root], {
    encoding: 'utf8',
    env: { ...process.env, CAT_CAFE_GATE_BASE_SHA: '' },
  });
}

afterEach(() => {
  for (const dir of tempRoots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('check-packaged-layout-guards', () => {
  it('ignores documentation that merely names the guarded functions', () => {
    const source = `
      // redirectRuntimeProjectPath(runtimeRoot) is intentionally not used here.
      /* isDirectLoopbackRequest(request) would reject the local page proxy. */
      const text = 'redirectRuntimeProjectPath(';
      export function safe() { return text; }
    `;
    assert.equal(countCallSites(source, 'redirectRuntimeProjectPath'), 0);
    assert.equal(countCallSites(source, 'isDirectLoopbackRequest'), 0);
    assert.match(stripComments(source), /redirectRuntimeProjectPath\(/);
  });

  it('counts real call sites, including chained and awaited calls', () => {
    const source = `
      const a = await redirectRuntimeProjectPath(root);
      resolver.then(() => redirectRuntimeProjectPath(other)).catch(() => null);
      if (!isDirectLoopbackRequest(request)) reply.code(403);
    `;
    assert.equal(countCallSites(source, 'redirectRuntimeProjectPath'), 2);
    assert.equal(countCallSites(source, 'isDirectLoopbackRequest'), 1);
  });

  it('fails an unregistered call site with migration guidance', () => {
    const findings = analyzeCallSites({
      symbol: 'redirectRuntimeProjectPath',
      callSites: [{ path: 'packages/api/src/routes/business.ts', calls: 1 }],
    });
    const unregistered = findings.filter((finding) => finding.check === 'unregistered-redirectRuntimeProjectPath');
    assert.equal(unregistered.length, 1);
    assert.match(unregistered[0].reason, /resolvePersistentStateRoot/);
  });

  it('fails a second call in an already registered file', () => {
    const findings = analyzeCallSites({
      symbol: 'redirectRuntimeProjectPath',
      allowlist: GUARDED_SYMBOLS.redirectRuntimeProjectPath.allowlist,
      callSites: [{ path: 'packages/api/src/utils/state/state-root.ts', calls: 3 }],
    });
    assert.equal(findings.length, 1);
    assert.equal(findings[0].check, 'count-drift-redirectRuntimeProjectPath');
  });

  it('fails every stale allowlist entry so the ratchet cannot hide a regression', () => {
    const findings = analyzeCallSites({
      symbol: 'isDirectLoopbackRequest',
      allowlist: GUARDED_SYMBOLS.isDirectLoopbackRequest.allowlist,
      callSites: [],
    });
    assert.equal(findings.length, 2);
    assert.deepEqual(
      findings.map((finding) => finding.check),
      ['stale-isDirectLoopbackRequest', 'stale-isDirectLoopbackRequest'],
    );
    assert.deepEqual(
      findings.map((finding) => finding.path).sort(),
      ['packages/api/src/routes/local-owner-gate.ts', 'packages/api/src/routes/runtime-deployment-routes.ts'].sort(),
    );
  });

  it('passes clean call sites and the current repository', () => {
    assert.deepEqual(
      analyzeCallSites({
        symbol: 'isDirectLoopbackRequest',
        allowlist: GUARDED_SYMBOLS.isDirectLoopbackRequest.allowlist,
        callSites: [
          { path: 'packages/api/src/routes/runtime-deployment-routes.ts', calls: 1 },
          { path: 'packages/api/src/routes/local-owner-gate.ts', calls: 1 },
        ],
      }),
      [],
    );
    assert.deepEqual(runPackagedLayoutGuards(), []);
  });

  it('fails when the local-owner-gate registration is missing from the allowlist or observed calls', () => {
    const missingFromCalls = analyzeCallSites({
      symbol: 'isDirectLoopbackRequest',
      allowlist: GUARDED_SYMBOLS.isDirectLoopbackRequest.allowlist,
      callSites: [{ path: 'packages/api/src/routes/runtime-deployment-routes.ts', calls: 1 }],
    });
    assert.deepEqual(
      missingFromCalls.map((finding) => ({ check: finding.check, path: finding.path })),
      [{ check: 'stale-isDirectLoopbackRequest', path: 'packages/api/src/routes/local-owner-gate.ts' }],
    );

    const missingFromAllowlist = analyzeCallSites({
      symbol: 'isDirectLoopbackRequest',
      allowlist: GUARDED_SYMBOLS.isDirectLoopbackRequest.allowlist.filter(
        (entry) => entry.path !== 'packages/api/src/routes/local-owner-gate.ts',
      ),
      callSites: [
        { path: 'packages/api/src/routes/runtime-deployment-routes.ts', calls: 1 },
        { path: 'packages/api/src/routes/local-owner-gate.ts', calls: 1 },
      ],
    });
    assert.deepEqual(
      missingFromAllowlist.map((finding) => ({
        check: finding.check,
        path: finding.path,
        calls: finding.calls,
      })),
      [
        {
          check: 'unregistered-isDirectLoopbackRequest',
          path: 'packages/api/src/routes/local-owner-gate.ts',
          calls: 1,
        },
      ],
    );
  });

  it('fails a duplicate local-owner-gate call and an unknown path alongside the registered pair', () => {
    const duplicate = analyzeCallSites({
      symbol: 'isDirectLoopbackRequest',
      allowlist: GUARDED_SYMBOLS.isDirectLoopbackRequest.allowlist,
      callSites: [
        { path: 'packages/api/src/routes/runtime-deployment-routes.ts', calls: 1 },
        { path: 'packages/api/src/routes/local-owner-gate.ts', calls: 2 },
      ],
    });
    assert.equal(duplicate.length, 1);
    assert.equal(duplicate[0].check, 'count-drift-isDirectLoopbackRequest');
    assert.equal(duplicate[0].path, 'packages/api/src/routes/local-owner-gate.ts');
    assert.equal(duplicate[0].calls, 2);
    assert.equal(duplicate[0].expected, 1);

    const unknown = analyzeCallSites({
      symbol: 'isDirectLoopbackRequest',
      allowlist: GUARDED_SYMBOLS.isDirectLoopbackRequest.allowlist,
      callSites: [
        { path: 'packages/api/src/routes/runtime-deployment-routes.ts', calls: 1 },
        { path: 'packages/api/src/routes/local-owner-gate.ts', calls: 1 },
        { path: 'packages/api/src/routes/unknown-owner-surface.ts', calls: 1 },
      ],
    });
    assert.equal(unknown.length, 1);
    assert.equal(unknown[0].check, 'unregistered-isDirectLoopbackRequest');
    assert.equal(unknown[0].path, 'packages/api/src/routes/unknown-owner-surface.ts');
  });

  it('exits non-zero and prints the allowlist for a violating tree', () => {
    const root = createFixtureRoot({
      'packages/api/src/utils/persistent-project-path.ts':
        'export async function redirectRuntimeProjectPath(p) { return p; }\n',
      'packages/api/src/utils/loopback-request.ts':
        'export function isDirectLoopbackRequest(request) { return true; }\n',
      'packages/api/src/utils/state/state-root.ts':
        'export function a(p) { return redirectRuntimeProjectPath(p); }\nexport function b(p) { return redirectRuntimeProjectPath(p); }\n',
      'packages/api/src/routes/runtime-deployment-routes.ts':
        'export function c(request) { return isDirectLoopbackRequest(request); }\n',
      'packages/api/src/routes/local-owner-gate.ts':
        'export function e(request) { return isDirectLoopbackRequest(request); }\n',
      'packages/api/src/routes/console.ts': 'export function d(request) { return isDirectLoopbackRequest(request); }\n',
    });
    const result = runCli(root);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /unregistered-isDirectLoopbackRequest/);
    assert.match(result.stderr, /isTrustedLocalConsoleRequest/);
    assert.match(result.stderr, /Allowed call sites \(ratchet\):/);
    assert.match(result.stderr, /local-owner-gate\.ts \(1 call\)/);
  });

  it('exits zero for a tree that only uses the registered call sites', () => {
    const root = createFixtureRoot({
      'packages/api/src/utils/persistent-project-path.ts':
        'export async function redirectRuntimeProjectPath(p) { return p; }\n',
      'packages/api/src/utils/loopback-request.ts':
        'export function isDirectLoopbackRequest(request) { return true; }\n',
      'packages/api/src/utils/state/state-root.ts':
        'export function a(p) { return redirectRuntimeProjectPath(p); }\nexport function b(p) { return redirectRuntimeProjectPath(p); }\n',
      'packages/api/src/routes/runtime-deployment-routes.ts':
        'export function c(request) { return isDirectLoopbackRequest(request); }\n',
      'packages/api/src/routes/local-owner-gate.ts':
        'export function e(request) { return isDirectLoopbackRequest(request); }\n',
    });
    const result = runCli(root);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /PASS check-packaged-layout-guards/);
  });
});
