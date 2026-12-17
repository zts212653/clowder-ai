import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { PluginManifest } from '@clowder-ai/plugin-contract';
import {
  type RetainablePackage,
  RetainedPackageStageCache,
} from '../../../src/domains/plugin/package-resolution/retained-package-stage.ts';

const manifest = {
  pluginId: 'test.retained',
  version: '1.0.0',
  contractVersion: '0.1.0',
  name: 'Retained',
  features: [],
} as unknown as PluginManifest;

async function stageRoot(label: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), `retained-${label}-`));
  await writeFile(join(root, 'entry.js'), '// fixture\n');
  return root;
}

function fixturePackage(rootDir: string, onRelease: () => Promise<void> | void): RetainablePackage {
  return {
    rootDir,
    manifest,
    verifyIntegrity: async () => {
      throw new Error('the retained lease must not re-run the full package hash');
    },
    release: async () => {
      await onRelease();
    },
  };
}

test('reuses an idle verified stage without re-running the full integrity check', async () => {
  const cache = new RetainedPackageStageCache<RetainablePackage>({ ttlMs: 60_000 });
  const roots: string[] = [];
  let creates = 0;
  let releases = 0;
  const create = async () => {
    creates++;
    const root = await stageRoot('reuse');
    roots.push(root);
    return fixturePackage(root, async () => {
      releases++;
      await rm(root, { recursive: true, force: true });
    });
  };

  const [first, concurrent] = await Promise.all([
    cache.acquire('key', 'archive-a', create),
    cache.acquire('key', 'archive-a', create),
  ]);
  assert.equal(creates, 1, 'concurrent acquires share one staging pass');
  assert.equal(first.rootDir, concurrent.rootDir);
  await first.verifyIntegrity();
  await first.release();
  await concurrent.release();
  assert.equal(releases, 0, 'a released lease keeps the verified stage retained');

  const reused = await cache.acquire('key', 'archive-a', create);
  assert.equal(creates, 1);
  assert.equal(reused.rootDir, first.rootDir);
  await reused.verifyIntegrity();
  await reused.release();
  await cache.clear();
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

test('invalidates a changed tree, archive generation, prefix or idle TTL', async () => {
  const cache = new RetainedPackageStageCache<RetainablePackage>({ ttlMs: 30 });
  const roots: string[] = [];
  let creates = 0;
  const create = async () => {
    creates++;
    const root = await stageRoot('invalidate');
    roots.push(root);
    return fixturePackage(root, () => undefined);
  };

  const first = await cache.acquire('["pi","digest",1]', 'archive-a', create);
  const firstRoot = first.rootDir;
  await first.release();
  await writeFile(join(firstRoot, 'entry.js'), '// mutated\n');
  assert.rejects(() => first.verifyIntegrity(), /changed after verified staging/);

  const restaged = await cache.acquire('["pi","digest",1]', 'archive-a', create);
  assert.equal(creates, 2, 'a mutated retained tree is re-staged');
  assert.notEqual(restaged.rootDir, firstRoot);
  await restaged.release();

  const replacement = await cache.acquire('["pi","digest",1]', 'archive-b', create);
  assert.equal(creates, 3, 'an archive replacement is re-staged');
  await replacement.release();

  await cache.invalidatePrefix('["pi","digest",');
  const afterInvalidate = await cache.acquire('["pi","digest",1]', 'archive-b', create);
  assert.equal(creates, 4, 'uninstall/update invalidation drops the retained stage');
  await afterInvalidate.release();

  await new Promise((resolve) => setTimeout(resolve, 80));
  const afterTtl = await cache.acquire('["pi","digest",1]', 'archive-b', create);
  assert.equal(creates, 5, 'an idle retained stage expires');
  await afterTtl.release();
  await cache.clear();
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

test('a damaged retained directory is rejected fail-closed', async () => {
  const cache = new RetainedPackageStageCache<RetainablePackage>({ ttlMs: 60_000 });
  const roots: string[] = [];
  let creates = 0;
  const create = async () => {
    creates++;
    const root = await stageRoot('damaged');
    roots.push(root);
    return fixturePackage(root, () => undefined);
  };
  const lease = await cache.acquire('damaged', 'a', create);
  const firstRoot = lease.rootDir;
  await lease.release();
  await rm(firstRoot, { recursive: true, force: true });
  const restaged = await cache.acquire('damaged', 'a', create);
  assert.equal(creates, 2, 'a missing retained directory is staged again');
  assert.notEqual(restaged.rootDir, firstRoot);
  await cache.clear();
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});
