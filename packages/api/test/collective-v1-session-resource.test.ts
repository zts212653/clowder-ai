import assert from 'node:assert/strict';
import { mkdtemp, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createCollectiveArtifactOwnerProxy } from '../src/domains/plugin/host-surface/collective-artifact-owner.js';
import { WorkspaceContentSourceService } from '../src/domains/workspace/workspace-content-source.js';

test('a Collective resource resolves the owner workspace and shares only selected Markdown', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'collective-v1-owner-summary-'));
  const summary = join(root, 'release.md');
  const privateConfig = join(root, '.env');
  t.after(async () => {
    await Promise.all([rm(summary, { force: true }), rm(privateConfig, { force: true })]);
    await rmdir(root);
  });
  await writeFile(summary, 'The review finished Friday.');
  await writeFile(privateConfig, 'REDIS_URL=private-test-data');

  const workspace = new WorkspaceContentSourceService({
    ownerUserId: 'owner',
    resolveWorktreeRoot: async (worktreeId) => {
      assert.equal(worktreeId, 'local-release');
      return { canonicalWorktreeId: worktreeId, root };
    },
  });
  const subject = createCollectiveArtifactOwnerProxy({
    owner: () => undefined,
    assertCurrent: async () => {},
    sessionResource: () => ({ ownerUserId: 'owner', workspace, redisConfigured: true }),
  });
  const readSessionResource = subject.readSessionResource;
  assert.ok(readSessionResource);
  assert.deepEqual(await readSessionResource({ ownerUserId: 'owner', kind: 'redis_configuration_status' }), {
    status: 'available',
    text: '此 Café 已配置 Redis。',
  });
  assert.deepEqual(
    await readSessionResource({ ownerUserId: 'owner', worktreeId: 'local-release', path: 'release.md' }),
    {
      status: 'available',
      text: 'The review finished Friday.',
    },
  );
  assert.deepEqual(await readSessionResource({ ownerUserId: 'owner', worktreeId: 'local-release', path: '.env' }), {
    status: 'unavailable',
  });
  assert.deepEqual(
    await readSessionResource({ ownerUserId: 'another-owner', worktreeId: 'local-release', path: 'release.md' }),
    {
      status: 'unavailable',
    },
  );
  assert.deepEqual(
    await readSessionResource({ ownerUserId: 'owner', worktreeId: 'wrong-project', path: 'release.md' }),
    {
      status: 'unavailable',
    },
  );
});
