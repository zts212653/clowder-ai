import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const { resolveDefaultThreadWorkspace } = await import(
  '../dist/domains/cats/services/agents/invocation/default-thread-workspace.js'
);

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), 'default-workspace-'));
  const runtimeRoot = join(root, 'runtime');
  const workspaceRoot = join(root, 'workspace');
  mkdirSync(runtimeRoot);
  mkdirSync(workspaceRoot);
  return { root, runtimeRoot, workspaceRoot, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test('an existing workspace outside the runtime root resolves', async () => {
  const s = sandbox();
  try {
    const result = await resolveDefaultThreadWorkspace({
      CAT_CAFE_RUNTIME_ROOT: s.runtimeRoot,
      CAT_CAFE_WORKSPACE_ROOT: s.workspaceRoot,
    });
    assert.deepEqual(result, { ok: true, path: realpathSync.native(s.workspaceRoot) });
  } finally {
    s.cleanup();
  }
});

test('a configured workspace inside the runtime root reports a deterministic configuration code', async () => {
  const s = sandbox();
  try {
    const inside = join(s.runtimeRoot, 'project');
    mkdirSync(inside);
    const result = await resolveDefaultThreadWorkspace({
      CAT_CAFE_RUNTIME_ROOT: s.runtimeRoot,
      CAT_CAFE_WORKSPACE_ROOT: inside,
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'workspace_inside_runtime');
    assert.match(result.error, /outside the disposable runtime directory/);
  } finally {
    s.cleanup();
  }
});

test('a runtime root without any configured workspace is refused before using the runtime cwd', async () => {
  const s = sandbox();
  try {
    const result = await resolveDefaultThreadWorkspace({ CAT_CAFE_RUNTIME_ROOT: s.runtimeRoot }, s.runtimeRoot);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'workspace_unconfigured');
  } finally {
    s.cleanup();
  }
});

test('an unusable configured workspace reports workspace_unavailable', async () => {
  const s = sandbox();
  try {
    const notADirectory = join(s.root, 'workspace.txt');
    writeFileSync(notADirectory, 'not a directory');
    const result = await resolveDefaultThreadWorkspace({
      CAT_CAFE_RUNTIME_ROOT: s.runtimeRoot,
      CAT_CAFE_WORKSPACE_ROOT: notADirectory,
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'workspace_unavailable');
  } finally {
    s.cleanup();
  }
});
