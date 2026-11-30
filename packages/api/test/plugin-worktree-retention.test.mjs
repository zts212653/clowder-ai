import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { fixture, git } from '../../../scripts/lib/worktree-finish-fixture.mjs';
import { moveToQuarantine, quarantineRoot } from '../../../scripts/lib/worktree-quarantine.mjs';
import { safeRealpath } from '../../../scripts/lib/worktree-reaper-probes.mjs';
import {
  withPluginOwnerRequest,
  withPluginOwnerWebhook,
} from '../src/domains/plugin/carrier/plugin-owner-request-context.ts';
import { createWorktreeRetentionFactory } from '../src/infrastructure/worktrees/plugin-worktree-retention.ts';

test('authenticated forwarding binds the real worker to the owner, original bytes, single item and current activation', async () => {
  const f = fixture();
  try {
    const repo = safeRealpath(f.repo),
      path = safeRealpath(f.make('retention-port'));
    const head = git(path, 'rev-parse', 'HEAD').trim();
    const origin = {
      threadId: 'thread_original',
      userId: 'A',
      sourceRef: 'pr:zts212653/clowder-ai#42',
      role: 'review',
    };
    git(path, 'config', '--worktree', 'catcafe.lifecycle.origin', JSON.stringify(origin));
    const dest = moveToQuarantine({
      repo,
      root: quarantineRoot(dirname(repo)),
      entry: {
        path,
        name: 'retention-port',
        registered: true,
        kind: 'worktree',
        notice: { ...origin, path, head, owner: 'codex61-sol', key: 'fixture' },
      },
    });
    const pluginId = 'official.storage-governance',
      instance = 'instance';
    let current = true;
    const port = createWorktreeRetentionFactory({
      scriptRoot: fileURLToPath(new URL('../../../', import.meta.url)),
      repoRoots: async () => [repo],
      readOwnerState: async (threadId, userId, checkedRepo) =>
        threadId === origin.threadId && userId === 'A' && checkedRepo === repo
          ? { owned: true, pinned: false, working: false }
          : null,
    })(instance, async () => {
      assert.ok(current, 'inactive');
    });
    const digest = (body = '') => createHash('sha256').update(body).digest('hex');
    let quarantineDays;
    function forward(method, body, submitted = body, userId = 'A', contributionId = 'storage-governance.retention') {
      return withPluginOwnerRequest(
        {
          pluginId,
          userId,
          contributionId,
          operation: method === 'GET' ? 'read' : 'write',
          signal: new AbortController().signal,
          requestIdentity: {
            requestId: randomUUID(),
            transportRequestId: 'test',
            method,
            declaredPath: 'retention',
            path: 'retention',
            bodyDigest: digest(body),
            queryDigest: digest(),
          },
        },
        () =>
          withPluginOwnerWebhook(
            pluginId,
            contributionId,
            instance,
            false,
            () => {},
            () => port.request(submitted, quarantineDays),
          ),
      );
    }
    await assert.rejects(() => port.request(), /declared owner/);
    await assert.rejects(() => forward('GET', undefined, undefined, 'A', 'storage-governance.scan'), /declared owner/);
    assert.deepEqual((await forward('GET', undefined, undefined, 'B')).items, []);
    const { items } = await forward('GET');
    assert.equal(items.length, 1);
    quarantineDays = 6;
    assert.equal((await forward('GET')).reason, 'invalid-retention-period');
    quarantineDays = 7;
    const { items: configured } = await forward('GET');
    assert.equal(Date.parse(configured[0].purgeAfter) - Date.parse(configured[0].quarantinedAt), 7 * 86_400_000);
    const id = items[0].id;
    const restore = JSON.stringify({ action: 'restore', id });
    const purge = JSON.stringify({ action: 'purge', id, confirmItemId: id });
    assert.equal((await forward('POST', restore, purge)).reason, 'invalid-request');
    assert.equal((await forward('POST', JSON.stringify({ action: 'purge', id }))).reason, 'confirm-item');
    assert.equal((await forward('POST', JSON.stringify({ action: 'restore', id, path }))).reason, 'confirm-item');
    assert.equal(existsSync(dest), true);
    current = false;
    await assert.rejects(() => forward('POST', restore), /inactive/);
    current = true;
    assert.deepEqual(await forward('POST', restore), { state: 'restored' });
    assert.equal(existsSync(path), true);
    assert.deepEqual((await forward('GET')).items, []);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});
