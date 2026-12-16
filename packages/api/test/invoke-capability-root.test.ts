import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const {
  assertMappedCapabilitySource,
  ensureCapabilitySourceSeeded,
  readInvokeCapabilitySourceState,
  resolveInvokeCapabilityRoot,
} = await import('../dist/config/capabilities/invoke-capability-root.js');
const { readCapabilitiesConfigState } = await import('../dist/config/capabilities/capability-orchestrator.js');

function envSandbox() {
  const root = mkdtempSync(join(tmpdir(), 'invoke-capability-root-'));
  const runtime = join(root, 'runtime');
  const workspace = join(root, 'workspace');
  mkdirSync(runtime);
  mkdirSync(workspace);
  const previous = {
    CAT_CAFE_CONFIG_ROOT: process.env.CAT_CAFE_CONFIG_ROOT,
    CAT_CAFE_RUNTIME_ROOT: process.env.CAT_CAFE_RUNTIME_ROOT,
    CAT_CAFE_WORKSPACE_ROOT: process.env.CAT_CAFE_WORKSPACE_ROOT,
    CAT_CAFE_DEPLOYMENT_ID: process.env.CAT_CAFE_DEPLOYMENT_ID,
  };
  delete process.env.CAT_CAFE_CONFIG_ROOT;
  delete process.env.CAT_CAFE_DEPLOYMENT_ID;
  process.env.CAT_CAFE_RUNTIME_ROOT = runtime;
  process.env.CAT_CAFE_WORKSPACE_ROOT = workspace;
  return {
    runtime,
    workspace,
    binaryRoot: join(runtime, 'app'),
    cleanup() {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test('a fresh runtime-redirected deployment seeds capabilities on its first invoke', async () => {
  const sandbox = envSandbox();
  try {
    mkdirSync(sandbox.binaryRoot);
    mkdirSync(join(sandbox.workspace, 'app'));
    const root = await resolveInvokeCapabilityRoot(sandbox.binaryRoot);
    assert.notEqual(root, sandbox.binaryRoot, 'the runtime checkout is redirected to persistent storage');
    const state = await readCapabilitiesConfigState(root);
    assert.equal(state.kind, 'present', 'the first invoke must not fail as a missing capabilities source');
    const config = JSON.parse(readFileSync(join(root, '.cat-cafe', 'capabilities.json'), 'utf8'));
    assert.equal(config.version, 2);
  } finally {
    sandbox.cleanup();
  }
});

test('a corrupt redirected capabilities file stays fail-closed and is never overwritten', async () => {
  const sandbox = envSandbox();
  try {
    mkdirSync(sandbox.binaryRoot);
    mkdirSync(join(sandbox.workspace, 'app'));
    const root = await resolveInvokeCapabilityRoot(sandbox.binaryRoot);
    mkdirSync(join(root, '.cat-cafe'), { recursive: true });
    const file = join(root, '.cat-cafe', 'capabilities.json');
    writeFileSync(file, '{not valid json');
    await ensureCapabilitySourceSeeded(root, sandbox.binaryRoot);
    assert.equal(readFileSync(file, 'utf8'), '{not valid json', 'an unreadable source must never be replaced');
    await resolveInvokeCapabilityRoot(sandbox.binaryRoot);
    assert.equal(readFileSync(file, 'utf8'), '{not valid json');
    assert.equal(await readInvokeCapabilitySourceState(sandbox.binaryRoot), 'unreadable');
    assert.throws(
      () => assertMappedCapabilitySource(false, sandbox.binaryRoot, root),
      /Persistent capabilities source is missing or unreadable/,
    );
  } finally {
    sandbox.cleanup();
  }
});
