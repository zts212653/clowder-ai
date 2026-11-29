import assert from 'node:assert/strict';
import { test } from 'node:test';
import { admitOwnerRetirement } from '../src/domains/worktree/owner-retirement-admission.js';

const head = 'a'.repeat(40);
const source = 'task:task-608';
const principal = { catId: 'codex61-sol', userId: 'user-1', threadId: 'thread-owner' };
const entry = {
  head,
  path: '/fixture/checkout',
  lifecycle: {
    owner: 'codex61-sol',
    policy: 'merged',
    origin: { userId: 'user-1', threadId: 'thread-owner', sourceRef: source, role: 'author' },
  },
};
const input = {
  path: entry.path,
  sourceRef: source,
  expectedHead: head,
  reason: 'This stopped version has no remaining consumer.',
  confirmUnused: true,
  cancellation: {
    kind: 'human-stop-message',
    messageId: 'human-stop',
    quote: 'Do not merge #6937 as it stands.',
    relatedPr: 'pr:owner/repo#6937',
  },
};
function fixture() {
  const message = {
    id: 'human-stop',
    userId: 'user-1',
    threadId: 'thread-decision',
    from: { kind: 'user', userId: 'user-1' },
    content: 'Original task-608: Do not merge #6937 as it stands.',
  };
  const task = {
    id: 'task-608',
    userId: 'user-1',
    threadId: 'thread-owner',
    ownerCatId: 'codex61-sol',
    status: 'done',
  };
  const truth = { state: 'OPEN', sourceRef: 'pr:owner/repo#6937', commits: [head] };
  const deps = {
    messageStore: { getById: async () => message },
    threadStore: { get: async () => ({ createdBy: 'user-1' }) },
    taskStore: { get: async () => task },
    readPr: async () => truth,
    repository: 'owner/repo',
    findPrsForHead: async () => ['pr:owner/repo#6937'],
  };
  return { message, task, truth, deps };
}

test('the actual original caller may retire a stopped OPEN proposal without reopening its done Task', async () => {
  const f = fixture();
  const result = await admitOwnerRetirement(input, principal, entry, f.deps);
  assert.equal(result.disposition, 'abandoned');
  assert.equal(result.originSourceRef, source);
  assert.equal(result.cancelRef, 'thread:thread-decision#human-stop');
  assert.equal(f.task.status, 'done');
  assert.equal(result.mergedPr, undefined);
});

test('owner, account, original thread, HEAD and receipt source cannot be supplied by a label', async () => {
  const f = fixture();
  for (const changed of [{ catId: 'other' }, { userId: 'other' }, { threadId: 'other' }])
    await assert.rejects(admitOwnerRetirement(input, { ...principal, ...changed }, entry, f.deps));
  for (const changed of [
    { expectedHead: 'b'.repeat(40) },
    { sourceRef: 'task:other' },
    { confirmUnused: false },
    { owner: 'other' },
  ])
    await assert.rejects(admitOwnerRetirement({ ...input, ...changed }, principal, entry, f.deps));
});

test('message proof must be a live human original, scoped to the birth Task and associated unmerged PR', async () => {
  for (const change of [
    { from: { kind: 'agent', catId: 'codex61-sol' } },
    { userId: 'other' },
    { deletedAt: 1 },
    { _tombstone: true },
    { content: 'Another unrelated proposal.' },
  ]) {
    const f = fixture();
    Object.assign(f.message, change);
    await assert.rejects(admitOwnerRetirement(input, principal, entry, f.deps));
  }
  const f = fixture();
  f.task.id = 'other';
  await assert.rejects(admitOwnerRetirement(input, principal, entry, f.deps));
  for (const state of ['MERGED', null]) {
    const f = fixture();
    f.truth.state = state;
    await assert.rejects(admitOwnerRetirement(input, principal, entry, f.deps));
  }
});

test('closed PR proof must be the verified local binding and contain the exact HEAD', async () => {
  const f = fixture();
  const closed = { ...input, cancellation: { kind: 'pr-closed-unmerged', prSource: 'pr:owner/repo#7217' } };
  const bound = { ...entry, lifecycle: { ...entry.lifecycle, prSource: 'pr:owner/repo#7217' } };
  f.truth.state = 'CLOSED';
  f.truth.sourceRef = 'pr:owner/repo#7217';
  f.deps.findPrsForHead = async () => ['pr:owner/repo#7217'];
  assert.equal((await admitOwnerRetirement(closed, principal, bound, f.deps)).cancelRef, 'pr:owner/repo#7217');
  await assert.rejects(admitOwnerRetirement(closed, principal, entry, f.deps));
  await assert.rejects(
    admitOwnerRetirement(
      closed,
      principal,
      { ...entry, lifecycle: { ...entry.lifecycle, retention: { sourceRef: 'pr:owner/repo#7217', head } } },
      f.deps,
    ),
  );
  f.truth.commits = ['b'.repeat(40)];
  await assert.rejects(admitOwnerRetirement(closed, principal, bound, f.deps));
});

test('omitting relatedPr or choosing only the Task quote cannot hide a merged PR from the original message', async () => {
  const f = fixture();
  f.truth.state = 'MERGED';
  const omitted = {
    ...input,
    cancellation: { kind: 'human-stop-message', messageId: 'human-stop', quote: 'task-608' },
  };
  await assert.rejects(admitOwnerRetirement(omitted, principal, entry, f.deps), /merged/);
});

test('choosing another OPEN PR cannot hide the original message PR merged to a different base', async () => {
  const f = fixture();
  f.message.content = 'Original task-608: stop #6937 and #6940 as they stand.';
  const picked = {
    ...input,
    cancellation: { ...input.cancellation, quote: f.message.content, relatedPr: 'pr:owner/repo#6940' },
  };
  f.deps.readPr = async (sourceRef) => ({
    sourceRef,
    state: sourceRef.endsWith('#6937') ? 'MERGED' : 'OPEN',
    commits: [head],
  });
  await assert.rejects(admitOwnerRetirement(picked, principal, entry, f.deps), /merged/);
});

test('the Host checks HEAD-associated PRs without treating historical merged mentions as checkout associations', async () => {
  const f = fixture();
  f.message.content = 'Previously #6912 was merged. Original task-608: Do not merge #6937 as it stands.';
  const seen: string[] = [];
  f.deps.readPr = async (sourceRef) => {
    seen.push(sourceRef);
    return {
      sourceRef,
      state: sourceRef.endsWith('#6912') ? 'MERGED' : 'OPEN',
      commits: [sourceRef.endsWith('#6912') ? 'b'.repeat(40) : head],
    };
  };
  const result = await admitOwnerRetirement(input, principal, entry, f.deps);
  assert.equal(result.disposition, 'abandoned');
  assert.equal(seen.includes('pr:owner/repo#6912'), false);
  assert.ok(seen.includes('pr:owner/repo#6937'));
});

test('HEAD association remains authoritative when a caller omits the PR from its selected quote', async () => {
  for (const reference of ['https://github.com/owner/repo/pull/6937', 'pr:owner/repo#6937', 'owner/repo#6937']) {
    const f = fixture();
    f.message.content = `Original task-608: stop ${reference}.`;
    f.truth.state = 'MERGED';
    await assert.rejects(
      admitOwnerRetirement(
        { ...input, cancellation: { kind: 'human-stop-message', messageId: 'human-stop', quote: 'task-608' } },
        principal,
        entry,
        f.deps,
      ),
      /merged/,
    );
  }
  const f = fixture();
  f.message.content += ' Historical https://github.com/foreign/repo/pull/7000 and foreign/repo#7001.';
  f.deps.readPr = async (sourceRef) => {
    assert.equal(sourceRef, 'pr:owner/repo#6937');
    return { ...f.truth, sourceRef };
  };
  assert.equal((await admitOwnerRetirement(input, principal, entry, f.deps)).disposition, 'abandoned');
});

test('closed-bound cancellation rejects another associated exact-HEAD PR that is merged or still open', async () => {
  const closed = { ...input, cancellation: { kind: 'pr-closed-unmerged', prSource: 'pr:owner/repo#7217' } };
  const bound = { ...entry, lifecycle: { ...entry.lifecycle, prSource: 'pr:owner/repo#7217' } };
  for (const state of ['MERGED', 'OPEN']) {
    const f = fixture();
    f.deps.findPrsForHead = async () => ['pr:owner/repo#7217', 'pr:owner/repo#7218'];
    f.deps.readPr = async (sourceRef) => ({
      sourceRef,
      state: sourceRef.endsWith('#7217') ? 'CLOSED' : state,
      commits: [head],
    });
    await assert.rejects(admitOwnerRetirement(closed, principal, bound, f.deps), /merged|open/i);
  }
});

test('association discovery failure cannot become an empty set, and a verified empty set permits a genuinely PR-free owner stop', async () => {
  const f = fixture();
  f.deps.findPrsForHead = async () => {
    throw new Error('association lookup unavailable');
  };
  const stop = { ...input, cancellation: { kind: 'human-stop-message', messageId: 'human-stop', quote: 'task-608' } };
  await assert.rejects(admitOwnerRetirement(stop, principal, entry, f.deps), /unavailable/);
  f.deps.findPrsForHead = async () => [];
  assert.equal((await admitOwnerRetirement(stop, principal, entry, f.deps)).disposition, 'abandoned');
});

test('same-thread unrelated human originals do not authorize retirement of a Task checkout', async () => {
  const f = fixture();
  f.message.threadId = principal.threadId;
  f.message.content = 'ok thanks';
  f.deps.findPrsForHead = async () => [];
  const stop = { ...input, cancellation: { kind: 'human-stop-message', messageId: 'human-stop', quote: 'ok thanks' } };
  await assert.rejects(admitOwnerRetirement(stop, principal, entry, f.deps), /scope|identify|reference/i);
  f.message.content = 'Archive the unrelated task-other.';
  await assert.rejects(
    admitOwnerRetirement(
      { ...stop, cancellation: { ...stop.cancellation, quote: f.message.content } },
      principal,
      entry,
      f.deps,
    ),
    /scope|identify|reference/i,
  );
  f.message.content = 'Archive task-608-other, which is a different task.';
  await assert.rejects(
    admitOwnerRetirement(
      { ...stop, cancellation: { ...stop.cancellation, quote: f.message.content } },
      principal,
      entry,
      f.deps,
    ),
    /scope|identify|reference/i,
  );
});

test('an invocation-only birth with no associated PR cannot use an unscoped human message', async () => {
  const f = fixture();
  f.message.threadId = principal.threadId;
  f.message.content = 'Archive this version.';
  f.deps.findPrsForHead = async () => [];
  const unscoped = {
    ...entry,
    lifecycle: { ...entry.lifecycle, origin: { ...entry.lifecycle.origin, sourceRef: 'invocation:original' } },
  };
  const stop = {
    ...input,
    sourceRef: 'invocation:original',
    cancellation: { kind: 'human-stop-message', messageId: 'human-stop', quote: f.message.content },
  };
  await assert.rejects(admitOwnerRetirement(stop, principal, unscoped, f.deps), /scope|identify|reference/i);
});

test('a human quote may identify an authoritative exact-HEAD PR without a Task birth source', async () => {
  const f = fixture();
  const unscoped = {
    ...entry,
    lifecycle: { ...entry.lifecycle, origin: { ...entry.lifecycle.origin, sourceRef: 'invocation:original' } },
  };
  assert.equal(
    (await admitOwnerRetirement({ ...input, sourceRef: 'invocation:original' }, principal, unscoped, f.deps))
      .disposition,
    'abandoned',
  );
});
