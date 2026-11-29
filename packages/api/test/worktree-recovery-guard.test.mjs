import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { formatWorktreeNotice } from '@cat-cafe/shared';
import { removeFinishedWorktree } from '../../../scripts/lib/worktree-direct-release.mjs';
import { fixture, idle } from '../../../scripts/lib/worktree-finish-fixture.mjs';
import { releasedWorktreeNotices } from '../../../scripts/lib/worktree-merged-notices.mjs';
import { reconciledSubject } from '../../../scripts/lib/worktree-reconciled-fixture.mjs';
import {
  automaticReleaseTransactions,
  reconcileAutomaticReleases,
} from '../../../scripts/lib/worktree-release-transactions.mjs';
import { PersistedQueueDelivery } from '../src/domains/cats/services/agents/invocation/PersistedQueueDelivery.ts';
import { createDeliverFn } from '../src/infrastructure/scheduler/delivery.ts';
import { WorktreeNoticeStartGuard } from '../src/infrastructure/worktrees/WorktreeNoticeStartGuard.ts';
import { createPersistedQueueFixture } from './helpers/persisted-queue-fixture.ts';

for (const state of ['aborted', 'interrupted']) {
  test(`a real ${state} recovery notice still starts its owner when the inventory CLI is unavailable`, async () => {
    const f = fixture();
    let runtime;
    try {
      const s = reconciledSubject(f);
      if (state === 'aborted') {
        assert.throws(
          () =>
            removeFinishedWorktree({
              repo: f.repo,
              root: s.root,
              actor: 'worktree-lifecycle',
              authorizationRef: s.sourceRef,
              entry: {
                path: s.path,
                head: s.head,
                lifecycle: s.lifecycle,
                finishSourceRef: s.sourceRef,
                mergedAt: s.head,
                mergedPr: s.sourceRef,
              },
              validate() {
                throw new Error('fixture paused before removal');
              },
            }),
          /worktree release incomplete/,
        );
      } else {
        s.interrupt();
        mkdirSync(s.path);
        assert.equal(reconcileAutomaticReleases(f.repo, { cwdProbe: idle }).reconciled, 1);
      }
      assert.equal(automaticReleaseTransactions(f.repo)[0].state, state);
      const [produced] = releasedWorktreeNotices(f.repo, []);
      assert.equal(produced.kind, 'merged-retirement-blocked');
      const scriptRoot = join(f.root, 'unavailable');
      mkdirSync(join(scriptRoot, 'scripts'), { recursive: true });
      writeFileSync(
        join(scriptRoot, 'scripts/worktree-inventory.mjs'),
        "throw new Error('fixture CLI unavailable');\n",
      );
      let guard;
      runtime = createPersistedQueueFixture(undefined, {
        autoDrain: false,
        worktreeNoticeStartGuard: { check: (...args) => guard.check(...args) },
      });
      guard = new WorktreeNoticeStartGuard({
        repoRoot: f.repo,
        scriptRoot,
        messageStore: runtime.messages,
        getThread: async () => ({ createdBy: s.userId }),
      });
      const notice = { ...produced, version: 1, ownerAction: 'queued' };
      await createDeliverFn({
        messageStore: runtime.messages,
        persistedQueueDelivery: new PersistedQueueDelivery({
          messages: runtime.messages,
          queue: runtime.queue,
          progress: async () => 'owned_deferred_busy',
        }),
        socketManager: { broadcastToRoom() {}, emitToUser() {} },
      })({
        threadId: s.threadId,
        userId: s.userId,
        targetCatId: s.owner,
        sourceCategory: 'scheduled',
        idempotencyKey: `${notice.key}:owner-queued-v1`,
        content: formatWorktreeNotice(notice),
        privateContent: 'Recover the original interrupted release.',
        source: {
          connector: 'worktree-lifecycle',
          label: '工位通知',
          icon: 'settings',
          meta: { worktreeNotice: notice },
        },
      });
      assert.equal(runtime.queue.list(s.threadId, s.userId).length, 1);
      await runtime.processor.processNext(s.threadId, s.userId);
      const deadline = Date.now() + 3000;
      while (!runtime.starts.length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
      assert.equal(runtime.starts.length, 1, 'CLI failure cannot suspend genuine original-owner recovery');
      assert.equal(runtime.starts[0].threadId, s.threadId);
      assert.equal(runtime.starts[0].userId, s.userId);
    } finally {
      await runtime?.close();
      rmSync(f.root, { recursive: true, force: true });
    }
  });
}
