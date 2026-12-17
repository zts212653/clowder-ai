import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const testDir = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(resolve(testDir, '../src/index.ts'), 'utf8');
const healthSrc = readFileSync(resolve(testDir, '../src/routes/boot/health.ts'), 'utf8');

describe('runtime health routes', () => {
  it('keeps root probes while exposing /api/* aliases for same-origin reverse proxies', () => {
    assert.match(src, /registerHealthRoutes\(app, \{/);
    assert.match(healthSrc, /app\.get\('\/health',\s*healthHandler\)/);
    assert.match(healthSrc, /app\.get\('\/api\/health',\s*healthHandler\)/);
    assert.match(src, /app\.get\('\/ready',\s*readyHandler\)/);
    assert.match(src, /app\.get\('\/api\/ready',\s*readyHandler\)/);
  });

  it('reports the same memory readiness as project bootstrap through either owner', () => {
    assert.match(src, /isMemoryReady = \(\) => memoryProvider\.isReady\(\)/);
    assert.match(src, /memory: \{ status: isMemoryReady\(\) \? 'ready' : 'unavailable' \}/);
    assert.match(
      src,
      /stateManager: indexStateManager,\s*bootstrapService: expeditionBootstrapService,\s*isMemoryReady,/,
    );
  });

  it('publishes the captured process revision while managed boots retain their ownership check', () => {
    assert.match(src, /let runtimeDeploymentRevision = resolveInitialBuildRevision\(/);
    assert.match(src, /const context = await beginOwnedRuntimeDeployment\(/);
    assert.match(
      src,
      /if \(context\) \{\s*runtimeDeploymentContext = context;\s*eventLoopTripwire\.setBootId\(context\.bootId\);\s*runtimeDeploymentRevision = context\.runningRevision;/,
    );
    assert.doesNotMatch(src, /resolveRuntimeDeploymentRevision\(/);
    assert.match(src, /readDeploymentRevision: \(\) => runtimeDeploymentRevision/);
    assert.match(healthSrc, /deploymentRevision:\s*options\.readDeploymentRevision\?\.\(\)/);
  });

  it('projects live callback-registry readiness and gives hooks the same invocation authority', () => {
    assert.match(src, /sessionHookAuthenticationReady\s*=\s*\(\)\s*=>\s*registry\.isStartupRecoveryComplete\(\)/);
    assert.match(src, /checks\.sessionHooks\s*=\s*\{\s*ok:\s*sessionHookAuthenticationReady\(\),\s*ms:\s*0\s*\}/);
    assert.match(src, /callbackRegistry:\s*registry/);
  });
});
