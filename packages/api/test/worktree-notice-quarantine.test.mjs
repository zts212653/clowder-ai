import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fixture, git, idle } from '../../../scripts/lib/worktree-finish-fixture.mjs';
import { mergedNoticeKey } from '../../../scripts/lib/worktree-merged-notices.mjs';
import { moveToQuarantine, quarantineRoot } from '../../../scripts/lib/worktree-quarantine.mjs';
import { ownerWorktreeRetention } from '../../../scripts/worktree-owner-retention.mjs';
import {
  deploymentWorktreeRepo,
  managedWorktreeRepos,
  selectedWorktreeRoots,
} from '../src/infrastructure/worktrees/managed-worktree-repos.ts';
import { WorktreeNoticeService } from '../src/infrastructure/worktrees/WorktreeNoticeService.ts';
import { WorktreeNoticeStartGuard } from '../src/infrastructure/worktrees/WorktreeNoticeStartGuard.ts';
import { worktreeNoticeQueryEnv as queryEnv } from './helpers/worktree-notice-cli-fixture.mjs';

test('only an explicit and current directory selection from the current account admits a repo', () => {
  const source = { kind: 'directory-selection' };
  const op = { userId: 'A', rootId: 'id', root: '/repo', expectedEpoch: 0, source };
  const state = { roots: [{ id: 'id', path: '/repo' }], operations: [op], rootEpochs: { id: 1 } };
  assert.deepEqual(selectedWorktreeRoots('A', state), ['/repo']);
  assert.deepEqual(selectedWorktreeRoots('B', state), []);
  assert.deepEqual(selectedWorktreeRoots('A', { ...state, rootEpochs: { id: 3 } }), []);
  assert.deepEqual(selectedWorktreeRoots('A', { ...state, roots: [] }), []);
  assert.deepEqual(
    selectedWorktreeRoots('A', {
      ...state,
      operations: [{ ...op, source: { kind: 'absolute-file', path: '/repo/file' } }],
    }),
    [],
  );
});

test('a linked deployment resolves to the main checkout even when optional directory selections cannot be read', async (t) => {
  const f = fixture();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const linked = f.make('deployed-checkout', 'never');
  const { options, origin, make, messages } = defaultNoticeFixture(f);
  const state = join(f.root, 'state');
  mkdirSync(join(state, 'workspace'), { recursive: true });
  writeFileSync(join(state, 'workspace', 'linked-roots.json'), '[]');
  const saved = process.env.CAT_CAFE_DATA_DIR;
  process.env.CAT_CAFE_DATA_DIR = state;
  t.after(() => {
    if (saved === undefined) delete process.env.CAT_CAFE_DATA_DIR;
    else process.env.CAT_CAFE_DATA_DIR = saved;
  });
  const warnings = [];
  const deployment = await deploymentWorktreeRepo(linked);
  assert.equal(deployment, f.repo);
  const discover = () => managedWorktreeRepos(origin.userId, linked, (message) => warnings.push(message));
  assert.deepEqual(await discover(), [f.repo]);
  writeFileSync(join(state, 'workspace', 'linked-roots.json'), '{');
  assert.deepEqual(await discover(), [f.repo]);
  assert.equal(warnings.length, 1);
  const release = make(f, 'default-release');
  let releasedBeforeDiscovery;
  const service = new WorktreeNoticeService({
    ...options,
    repoRoot: deployment,
    repoRoots: async () => {
      releasedBeforeDiscovery = !existsSync(release);
      return discover();
    },
  });
  await service.sweep();
  assert.equal(releasedBeforeDiscovery, true);
  assert.equal(existsSync(release), false);
  assert.equal(existsSync(linked), true);
  assert.ok(messages.some((m) => m.source.meta.worktreeNotice.kind === 'merged-removed'));
});

function defaultNoticeFixture(f, head = git(f.repo, 'rev-parse', 'HEAD').trim()) {
  const userId = 'owner-user';
  const threadId = 'thread_original';
  const owner = 'codex61-sol';
  const sourceRef = 'pr:fixture/repo#42';
  const origin = { threadId, userId, sourceRef, role: 'review' };
  const make = (repository, name) => {
    const path = repository.make(name);
    git(path, 'config', '--worktree', 'catcafe.lifecycle.origin', JSON.stringify(origin));
    return path;
  };
  const messages = [];
  const options = {
    repoRoot: f.repo,
    scriptRoot: resolve('../..'),
    ownerUserId: userId,
    getThread: async () => ({ createdBy: userId }),
    queryEnv: queryEnv(f, head),
    readOwnerState: async () => ({ owned: true, pinned: false, working: false }),
    isOwnerAvailable: () => true,
    getEngagementPolicy: () => undefined,
    deliver: async (message) => {
      messages.push(message);
      return 'message';
    },
    warn() {},
  };
  return { head, origin, owner, make, messages, options };
}

test(
  'a connected directory stays available without inheriting default automatic release',
  { skip: process.platform === 'win32' },
  async () => {
    const primary = fixture();
    const connected = fixture();
    try {
      const { head, origin, owner, make, messages, options } = defaultNoticeFixture(primary);
      git(connected.repo, 'fetch', primary.repo, 'HEAD');
      git(connected.repo, 'update-ref', 'refs/heads/main', head);
      git(connected.repo, 'update-ref', 'refs/remotes/origin/main', head);
      const release = make(primary, 'deploy-release');
      const untouched = make(connected, 'connected-worktree');
      mkdirSync(join(untouched, 'node_modules'));
      writeFileSync(join(untouched, 'node_modules', 'keep.txt'), 'cache');
      const prior = make(connected, 'old-isolation');
      const qroot = quarantineRoot(connected.root);
      const born = git(prior, 'config', '--worktree', '--get', 'catcafe.lifecycle.createdat').trim();
      const key = mergedNoticeKey(connected.repo, prior, head, owner, origin.sourceRef, head, born);
      moveToQuarantine({
        repo: connected.repo,
        root: qroot,
        entry: {
          name: 'old-isolation',
          path: prior,
          registered: true,
          kind: 'worktree',
          notice: { ...origin, path: prior, key, head, owner },
        },
      });
      const ledger = join(qroot, 'ledger.jsonl');
      const [pending] = readFileSync(ledger, 'utf8').split('\n');
      writeFileSync(ledger, `${pending}\n`);
      const source = { kind: 'directory-selection' };
      const selected = selectedWorktreeRoots(origin.userId, {
        roots: [{ id: 'connected', path: connected.repo }],
        rootEpochs: { connected: 1 },
        operations: [{ userId: origin.userId, rootId: 'connected', root: connected.repo, expectedEpoch: 0, source }],
      });
      assert.deepEqual(selected, [connected.repo]);
      const service = new WorktreeNoticeService({ ...options, repoRoots: async () => [primary.repo, ...selected] });
      await service.sweep();
      assert.equal(existsSync(release), false);
      assert.equal(git(untouched, 'rev-parse', 'HEAD').trim(), head);
      assert.equal(readFileSync(join(untouched, 'node_modules', 'keep.txt'), 'utf8'), 'cache');
      assert.deepEqual(
        messages.map((entry) => entry.source.meta.worktreeNotice.kind),
        ['merged-removed', 'merged-quarantined'],
      );
      const retention = (action) =>
        ownerWorktreeRetention({
          repos: selected,
          userId: origin.userId,
          readOwnerState: async () => ({ userId: origin.userId, owned: true, pinned: false, working: false }),
          cwdProbe: idle,
          action,
        });
      const { items } = await retention({ action: 'list' });
      assert.equal(items[0]?.originalPath, prior);
      assert.deepEqual(await retention({ action: 'restore', id: items[0].id }), { state: 'restored' });
      assert.equal(git(prior, 'rev-parse', 'HEAD').trim(), head);
    } finally {
      rmSync(primary.root, { recursive: true, force: true });
      rmSync(connected.root, { recursive: true, force: true });
    }
  },
);

test('default release returns a dirty checkout to its original owner and the start guard rechecks it', async () => {
  const f = fixture();
  try {
    const { origin, owner, make, messages, options } = defaultNoticeFixture(f);
    const path = make(f, 'dirty-deployment-worktree');
    const draft = 'uncommitted work to preserve\n';
    writeFileSync(join(path, 'README.md'), draft);
    await new WorktreeNoticeService(options).sweep();
    const [notice] = messages;
    assert.equal(readFileSync(join(path, 'README.md'), 'utf8'), draft);
    assert.equal(notice?.source.meta.worktreeNotice.kind, 'merged-unfinished');
    assert.equal(notice?.targetCatId, owner);
    assert.equal(notice.source.meta.worktreeNotice.ownerAction, 'queued');

    const from = { kind: 'system', service: 'worktree-lifecycle' };
    const guardOptions = {
      repoRoot: f.repo,
      scriptRoot: options.scriptRoot,
      queryEnv: options.queryEnv,
      messageStore: { getByIdempotencyKey: async () => ({ ...notice, from, timestamp: Date.now() }) },
      getThread: options.getThread,
    };
    const entry = {
      kind: 'private_input',
      threadId: origin.threadId,
      from,
      owner: { kind: 'user', userId: origin.userId },
      targets: [owner],
      payload: { sourceRecordId: `${notice.idempotencyKey}:private` },
    };
    const guard = new WorktreeNoticeStartGuard(guardOptions);
    assert.deepEqual(await guard.check(entry, owner), { ok: true });
    const optedIn = new WorktreeNoticeStartGuard({ ...guardOptions, quarantineUserId: origin.userId });
    assert.deepEqual(await optedIn.check(entry, owner), { ok: false, reason: 'notice_stale' });
    git(path, 'add', 'README.md');
    git(path, 'commit', '-qm', 'move beyond the noticed head');
    assert.deepEqual(await guard.check(entry, owner), { ok: false, reason: 'notice_stale' });
    assert.equal(readFileSync(join(path, 'README.md'), 'utf8'), draft);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('the real service checks current owner state for the worker and never queues a removal', async () => {
  const root = mkdtempSync(join(tmpdir(), 'notice-quarantine-'));
  try {
    const scripts = join(root, 'scripts');
    mkdirSync(scripts);
    const notice = {
      version: 1,
      key: `worktree:${'a'.repeat(64)}`,
      kind: 'merged-unfinished',
      threadId: 'thread_test',
      userId: 'A',
      owner: 'agent',
      path: join(root, 'repo'),
      sourceRef: 'pr:zts212653/clowder-ai#42',
      head: 'c'.repeat(40),
    };
    writeFileSync(
      join(scripts, 'worktree-retire-merged.mjs'),
      `const outcome = process.argv[2] === '--reconcile'
        ? { reconciled: 0, warnings: [] }
        : ${JSON.stringify({
          ...notice,
          state: 'released',
          storageDisposition: 'removed',
          mergedPr: notice.sourceRef,
          archivePath: join(root, 'archive'),
          restore: 'fixture-restore',
        })};
      console.log(JSON.stringify(outcome));`,
    );
    const inventory = { version: 1, notices: [notice], unroutable: [], unknownPrQueries: [] };
    writeFileSync(
      join(scripts, 'worktree-inventory.mjs'),
      `console.log(${JSON.stringify(JSON.stringify(inventory))});`,
    );
    writeFileSync(
      join(scripts, 'worktree-notice-quarantine.mjs'),
      `import { parentPort } from 'node:worker_threads';
      let count=0; parentPort.on('message',state=>{if(++count===1){parentPort.postMessage({type:'owner-state'});return;}
      parentPort.postMessage({type:'result',result:{reason:state.pinned?'owner-pinned':'unexpected'}});parentPort.close();});
      parentPort.postMessage({type:'owner-state'});`,
    );
    const delivered = [];
    let reads = 0;
    const options = {
      repoRoot: root,
      scriptRoot: root,
      ownerUserId: 'A',
      quarantineUserId: 'A',
      repoRoots: async () => [root, root],
      getThread: async () => ({ createdBy: 'A' }),
      isOwnerAvailable: () => true,
      warn: (m) => {
        throw Error(m);
      },
      readOwnerState: async () => ({ owned: true, pinned: ++reads === 2, working: false }),
      deliver: async (msg) => {
        delivered.push(msg);
        return 'message';
      },
    };
    assert.equal(await new WorktreeNoticeService(options).sweep(), 0);
    assert.equal(reads, 2);
    assert.deepEqual(delivered, [], 'a pinned checkout does not wake its owner or add a repetitive warning');
    assert.equal(await new WorktreeNoticeService({ ...options, ownerUserId: 'B' }).sweep(), 0);
    assert.equal(await new WorktreeNoticeService({ ...options, repoRoot: null, repoRoots: async () => [] }).sweep(), 0);
    assert.equal(reads, 2);
    assert.equal(await new WorktreeNoticeService({ ...options, quarantineUserId: 'B' }).sweep(), 1);
    assert.equal(delivered[0].source.meta.worktreeNotice.kind, 'merged-removed');
    assert.equal(delivered[0].targetCatId, undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test(
  'the default periodic service archives originals and releases rebuildable dependencies',
  { skip: process.platform === 'win32' },
  async () => {
    const f = fixture();
    try {
      const path = f.make('default-archive');
      const head = git(path, 'rev-parse', 'HEAD').trim();
      const userId = 'owner-user';
      const threadId = 'thread_original';
      const sourceRef = 'pr:fixture/repo#42';
      const origin = { threadId, userId, sourceRef, role: 'review' };
      git(path, 'config', '--worktree', 'catcafe.lifecycle.origin', JSON.stringify(origin));
      const original = 'PRIVATE_FIXTURE_VALUE=local-only\n';
      writeFileSync(join(path, '.env.local'), original);
      mkdirSync(join(path, 'node_modules'));
      writeFileSync(join(path, 'node_modules', 'rebuildable.txt'), 'cache');
      const delivered = [];
      const env = queryEnv(f, head);
      const service = new WorktreeNoticeService({
        repoRoot: f.repo,
        scriptRoot: resolve('../..'),
        queryEnv: env,
        ownerUserId: userId,
        getThread: async () => ({ createdBy: userId }),
        readOwnerState: async () => ({ owned: true, pinned: false, working: false }),
        isOwnerAvailable: () => true,
        deliver: async (message) => {
          delivered.push(message);
          return 'message';
        },
        warn() {},
      });
      await service.sweep();
      const [message] = delivered;
      const notice = message?.source.meta.worktreeNotice;
      assert.equal(notice?.kind, 'merged-removed');
      assert.equal(existsSync(path), false);
      assert.equal(readFileSync(join(notice.archivePath, 'files', '.env.local'), 'utf8'), original);
      assert.equal(existsSync(join(notice.archivePath, 'files', 'node_modules')), false);
      assert.equal(message.targetCatId, undefined);

      const restored = f.make('previously-restored');
      const owner = 'codex61-sol';
      git(restored, 'config', '--worktree', 'catcafe.lifecycle.origin', JSON.stringify(origin));
      const born = git(restored, 'config', '--worktree', '--get', 'catcafe.lifecycle.createdat').trim();
      const key = mergedNoticeKey(f.repo, restored, head, owner, sourceRef, head, born);
      const moved = moveToQuarantine({
        repo: f.repo,
        root: quarantineRoot(dirname(f.repo)),
        entry: {
          path: restored,
          name: 'previously-restored',
          registered: true,
          kind: 'worktree',
          notice: { ...origin, path: restored, head, owner, key },
        },
      });
      git(f.repo, 'worktree', 'move', moved, restored);
      assert.throws(
        () =>
          execFileSync(
            process.execPath,
            [
              resolve('../../scripts/worktree-retire-merged.mjs'),
              f.repo,
              restored,
              head,
              sourceRef,
              threadId,
              userId,
              owner,
              key,
            ],
            { env: { ...process.env, ...env }, stdio: 'pipe' },
          ),
        /restored-worktree/,
      );
      assert.equal(git(restored, 'rev-parse', 'HEAD').trim(), head);
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  },
);
