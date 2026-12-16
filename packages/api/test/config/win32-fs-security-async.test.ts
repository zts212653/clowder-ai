import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import {
  areWin32DirectoriesAclPrivateAsync,
  resetWin32SecurityCacheForTest,
  type Win32AclAsyncOptions,
  type Win32DirectoryAclSnapshot,
} from '../../dist/config/win32-fs-security.js';

const roots: string[] = [];

async function tempDirectory() {
  const root = await mkdtemp(join(tmpdir(), 'win32-fs-security-async-'));
  roots.push(root);
  return root;
}

function privateSnapshot(): Win32DirectoryAclSnapshot {
  const sid = 'S-1-5-21-111111111-222222222-333333333-1001';
  return { currentUserSid: sid, ownerSid: sid, allowSids: [] };
}

afterEach(async () => {
  resetWin32SecurityCacheForTest();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

test('concurrent checks of one path share a single non-blocking inspection', async () => {
  const directory = await tempDirectory();
  let inspections = 0;
  let complete!: (value: (Win32DirectoryAclSnapshot | null)[]) => void;
  const options: Win32AclAsyncOptions = {
    platform: 'win32',
    inspect: () => {
      inspections += 1;
      return new Promise((resolve) => {
        complete = resolve;
      });
    },
  };
  let settled = false;
  const checks = Array.from({ length: 8 }, () =>
    areWin32DirectoriesAclPrivateAsync([directory], options).finally(() => {
      settled = true;
    }),
  );
  let otherWorkRan = false;
  setImmediate(() => {
    otherWorkRan = true;
  });
  for (let attempt = 0; attempt < 100 && inspections === 0; attempt += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(otherWorkRan, true, 'the async ACL check must yield to other API work');
  assert.equal(settled, false, 'the ACL check must not resolve before its probe does');
  assert.equal(inspections, 1, 'concurrent checks of one normalized path must be single-flight');
  complete([privateSnapshot()]);
  assert.equal((await Promise.all(checks)).every(Boolean), true);
});

test('a stat identity change invalidates the cached ACL decision', async () => {
  const directory = await tempDirectory();
  let inspections = 0;
  const options: Win32AclAsyncOptions = {
    platform: 'win32',
    inspect: async () => {
      inspections += 1;
      return [privateSnapshot()];
    },
  };
  assert.equal(await areWin32DirectoriesAclPrivateAsync([directory], options), true);
  assert.equal(await areWin32DirectoriesAclPrivateAsync([directory], options), true);
  assert.equal(inspections, 1, 'an unchanged path must reuse the short-TTL decision');

  await writeFile(join(directory, 'entry.txt'), 'changed\n');
  assert.equal(await areWin32DirectoriesAclPrivateAsync([directory], options), true);
  assert.equal(inspections, 2, 'a changed stat identity must force a fresh inspection');
});

test('an inspection failure fails closed and is never cached as private', async () => {
  const directory = await tempDirectory();
  let inspections = 0;
  const options: Win32AclAsyncOptions = {
    platform: 'win32',
    inspect: async () => {
      inspections += 1;
      return null;
    },
  };
  assert.equal(await areWin32DirectoriesAclPrivateAsync([directory], options), false);
  assert.equal(await areWin32DirectoriesAclPrivateAsync([directory], options), false);
  assert.equal(inspections, 2, 'a failed observation must not satisfy a later check from cache');
});
