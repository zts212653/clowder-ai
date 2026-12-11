import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  resolveDeclaredDiscoveryWorkspace,
} from '../../../src/domains/plugin/declared/agent-adapter/launch/declared-discovery-process.ts';

function withAllowedRoot<T>(root: string, run: () => Promise<T>): Promise<T> {
  const previousRoots = process.env.PROJECT_ALLOWED_ROOTS;
  const previousAppend = process.env.PROJECT_ALLOWED_ROOTS_APPEND;
  process.env.PROJECT_ALLOWED_ROOTS = root;
  process.env.PROJECT_ALLOWED_ROOTS_APPEND = 'false';
  return run().finally(() => {
    if (previousRoots === undefined) delete process.env.PROJECT_ALLOWED_ROOTS;
    else process.env.PROJECT_ALLOWED_ROOTS = previousRoots;
    if (previousAppend === undefined) delete process.env.PROJECT_ALLOWED_ROOTS_APPEND;
    else process.env.PROJECT_ALLOWED_ROOTS_APPEND = previousAppend;
  });
}

test('discovery anchors to an admitted project workspace instead of an out-of-scope tmpdir', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'declared-discovery-')));
  try {
    const project = join(root, 'project');
    mkdirSync(project);
    await withAllowedRoot(project, async () => {
      assert.equal(await resolveDeclaredDiscoveryWorkspace({ workspace: project }), project);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('discovery keeps the old tmpdir fallback when no supplied workspace is admitted', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'declared-discovery-')));
  try {
    const allowed = join(root, 'allowed');
    const outside = join(root, 'outside');
    mkdirSync(allowed);
    mkdirSync(outside);
    await withAllowedRoot(allowed, async () => {
      assert.equal(await resolveDeclaredDiscoveryWorkspace({ workspace: outside }), realpathSync(tmpdir()));
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('an explicit catalog cwd is preserved for the caller authorization check', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'declared-discovery-')));
  try {
    const cwd = join(root, 'cwd');
    mkdirSync(cwd);
    await withAllowedRoot(join(root, 'allowed'), async () => {
      assert.equal(await resolveDeclaredDiscoveryWorkspace({ cwd, workspace: join(root, 'allowed') }), cwd);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
