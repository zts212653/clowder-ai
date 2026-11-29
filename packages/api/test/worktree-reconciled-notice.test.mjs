import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { formatWorktreeNotice } from '@cat-cafe/shared';
import { fixture } from '../../../scripts/lib/worktree-finish-fixture.mjs';
import { releasedNoticeKey, releasedWorktreeNotices } from '../../../scripts/lib/worktree-merged-notices.mjs';
import { reconciledSubject } from '../../../scripts/lib/worktree-reconciled-fixture.mjs';
import { PersistedQueueDelivery } from '../src/domains/cats/services/agents/invocation/PersistedQueueDelivery.ts';
import { createDeliverFn } from '../src/infrastructure/scheduler/delivery.ts';
import { WorktreeNoticeService } from '../src/infrastructure/worktrees/WorktreeNoticeService.ts';
import { WorktreeNoticeStartGuard } from '../src/infrastructure/worktrees/WorktreeNoticeStartGuard.ts';
import { createPersistedQueueFixture } from './helpers/persisted-queue-fixture.ts';

function commands(f, s) {
  const scriptRoot = join(f.root, 'commands');
  mkdirSync(join(scriptRoot, 'scripts'), { recursive: true });
  mkdirSync(join(f.root, 'bin'));
  const gh = join(f.root, 'bin/gh');
  writeFileSync(
    gh,
    `#!/usr/bin/env node\nconst a=process.argv.slice(2),h=${JSON.stringify(s.head)};if(a[0]==='repo')console.log('fixture/repo');else if(a.includes('--paginate'))console.log(h);else console.log(JSON.stringify({base:{ref:'main',repo:{full_name:'fixture/repo'}},state:'closed',merged:true,head:{sha:h},merge_commit_sha:h,commits:1,html_url:'https://github.com/fixture/repo/pull/42'}));\n`,
  );
  chmodSync(gh, 0o700);
  // Freeze just the inventory observation to reproduce a collected-before-removal race.
  // Reconciliation, retirement, and exact release queries all execute the production CLI.
  for (const name of ['worktree-inventory.mjs', 'worktree-retire-merged.mjs']) {
    const real = resolve('../../scripts', name);
    writeFileSync(
      join(scriptRoot, 'scripts', name),
      `import{execFileSync}from'node:child_process';import{readFileSync}from'node:fs';const a=process.argv.slice(2);console.log(${name === 'worktree-inventory.mjs' ? "!a.includes('--released-notice')?readFileSync(new URL('../inventory.json',import.meta.url),'utf8'):" : ''}execFileSync(process.execPath,[${JSON.stringify(real)},...a],{encoding:'utf8'}));\n`,
    );
  }
  return {
    scriptRoot,
    queryEnv: { PATH: `${join(f.root, 'bin')}:${process.env.PATH}`, CAT_CAFE_DATA_DIR: join(f.root, 'data') },
    inventory(notices) {
      writeFileSync(
        join(scriptRoot, 'inventory.json'),
        JSON.stringify({ version: 1, notices, unroutable: [], unknownPrQueries: [] }),
      );
    },
  };
}

test('reconciled release cancels the old Queue work and stale inventory persists the recovery kind before replay', async () => {
  const f = fixture();
  let runtime;
  let service;
  try {
    const s = reconciledSubject(f);
    const command = commands(f, s);
    let guard;
    runtime = createPersistedQueueFixture(undefined, {
      autoDrain: false,
      worktreeNoticeStartGuard: { check: (...args) => guard.check(...args) },
    });
    const messages = runtime.messages;
    const getThread = async () => ({ createdBy: s.userId });
    guard = new WorktreeNoticeStartGuard({ repoRoot: f.repo, ...command, messageStore: messages, getThread });
    const send = createDeliverFn({
      messageStore: messages,
      persistedQueueDelivery: new PersistedQueueDelivery({
        messages,
        queue: runtime.queue,
        progress: async () => 'owned_deferred_busy',
      }),
      socketManager: { broadcastToRoom() {}, emitToUser() {} },
    });
    const enqueue = async (notice) => {
      const display = { ...notice, version: 1, ownerAction: 'queued' };
      return send({
        threadId: s.threadId,
        userId: s.userId,
        targetCatId: s.owner,
        sourceCategory: 'scheduled',
        idempotencyKey: `${notice.key}:owner-queued-v1`,
        content: formatWorktreeNotice(display),
        privateContent: 'Finish the original checkout.',
        source: {
          connector: 'worktree-lifecycle',
          label: '工位通知',
          icon: 'settings',
          meta: { worktreeNotice: display },
        },
      });
    };
    const originalMessage = await enqueue(s.notice);
    const pending = s.interrupt();
    const old = runtime.queue.list(s.threadId, s.userId)[0];
    assert.deepEqual(await guard.check(old, s.owner), { ok: true }, 'unfinished transaction remains actionable');
    const recoveryKey = releasedNoticeKey(f.repo, pending);
    const queued = runtime.queue.list(s.threadId, s.userId);
    assert.equal(queued.length, 1);
    const warnings = [];
    service = new WorktreeNoticeService({
      repoRoot: f.repo,
      ...command,
      getThread,
      isOwnerAvailable: () => true,
      getEngagementPolicy: () => undefined,
      deliver: send,
      warn: (x) => warnings.push(x),
    });
    command.inventory([s.notice]);
    await service.sweep();
    const terminal = s.records().at(-1);
    assert.equal(terminal.state, 'reconciled-removed');
    assert.deepEqual(warnings, [], 'production reconciliation and retirement must complete before judging History');
    const recovered = messages.getByIdempotencyKey(s.userId, s.threadId, recoveryKey);
    assert.equal(
      recovered?.source.meta.worktreeNotice.kind,
      'merged-removal-interrupted',
      'stale inventory must not claim the History key with an ordinary completion',
    );
    assert.match(recovered.content, /中断/);
    assert.equal(recovered.source.meta.worktreeNotice.archivePath, terminal.archivePath);
    assert.match(recovered.source.meta.worktreeNotice.restore, /worktree add/);
    assert.equal(recovered.source.meta.worktreeNotice.ownerAction, undefined);
    for (const entry of queued) {
      assert.deepEqual(await guard.check(entry, s.owner), { ok: false, reason: 'notice_stale' });
      await runtime.processor.processNext(s.threadId, s.userId);
    }
    const deadline = Date.now() + 3000;
    while (
      queued.some((entry) => runtime.queue.getEntrySnapshot(s.threadId, s.userId, entry.id)) &&
      Date.now() < deadline
    )
      await new Promise((r) => setTimeout(r, 5));
    assert.equal(runtime.starts.length, 0);
    for (const entry of queued) assert.equal(await runtime.queue.getDurableEntry(s.threadId, entry.id), null);
    command.inventory(releasedWorktreeNotices(f.repo, []));
    await service.sweep();
    const final = messages.getByThread(s.threadId, 100, s.userId);
    assert.equal(final.length, 2, 'the historical busy notice and one recovery result are preserved');
    assert.equal(final.filter((m) => m.id === recovered.id).length, 1);
    assert.equal(
      final.find((m) => m.id === recovered.id).source.meta.worktreeNotice.kind,
      'merged-removal-interrupted',
    );
    assert.ok(
      final.some((m) => m.id === originalMessage),
      'the old History entry is never deleted',
    );
    assert.equal(runtime.queue.list(s.threadId, s.userId).length, 0);
    assert.deepEqual(warnings, []);
    assert.equal(readFileSync(join(terminal.archivePath, 'files/.env.local'), 'utf8'), 'UNIQUE_ORIGINAL=preserved\n');
  } finally {
    await service?.stop();
    await runtime?.close();
    rmSync(f.root, { recursive: true, force: true });
  }
});
