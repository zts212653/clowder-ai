import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, symlinkSync } from 'node:fs';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { SessionMutex } from '../src/domains/cats/services/agents/invocation/SessionMutex.js';
import { SqliteEvidenceStore } from '../src/domains/memory/SqliteEvidenceStore.js';
import { TasteMemoryProjectionWriter } from '../src/domains/memory/taste/TasteMemoryProjectionWriter.js';
import { TasteObservatoryReader } from '../src/domains/memory/taste/TasteObservatoryReader.js';
import { tasteMemoryId } from '../src/domains/memory/taste/taste-memory-identity.js';
import { approveTasteProposal } from '../src/domains/taste/services/approveTasteProposal.js';
import { createVignetteWriter } from '../src/domains/taste/services/writeVignette.js';
import { InMemoryTasteProposalStore } from '../src/domains/taste/stores/InMemoryTasteProposalStore.js';
import { readTasteMemoryById, visibleTasteMemories } from '../src/routes/taste-browse-reader.js';
import { anchorApproval } from './approval-hub/helpers.js';
import { namedAlphaPathFixture } from './helpers/named-alpha-path-fixture.js';
import { publicTasteApprovalEvidence } from './helpers/taste-source-fixture.js';

const sourcePath = 'private/taste/private.md';
const publicPath = 'docs/taste/vignettes/public.md';
const raw =
  '---\nwhen: 2026-11-22\nquotes: ["Synthetic owner decision"]\nscene: Synthetic input\ntags: [synthetic]\nprivacy: sensitive\n---\n';

function fixture(t: TestContext) {
  const f = namedAlphaPathFixture(t);
  f.write(join(f.main, sourcePath), raw);
  f.write(join(f.main, publicPath), raw.replace('sensitive', 'public'));
  const repository = { canonicalRoot: () => f.main, approvalLockKey: () => f.main, gitCheckoutRoot: () => f.main };
  return { ...f, repository };
}

function observeEnumeration(t: TestContext) {
  const paths: string[] = [];
  const original = fsPromises.readdir;
  t.mock.method(fsPromises, 'readdir', (...args: unknown[]) => {
    paths.push(String(args[0]));
    return Reflect.apply(original, fsPromises, args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  return paths;
}

test('owner browse and detail never enumerate canonical private Taste before the leaf reader', async (t) => {
  const f = fixture(t);
  const enumerated = observeEnumeration(t);
  assert.equal((await visibleTasteMemories(f.repository, 'default-user', true)).length, 1);
  assert.ok(await readTasteMemoryById(f.repository, 'default-user', true, tasteMemoryId(publicPath)));
  assert.equal(await readTasteMemoryById(f.repository, 'default-user', true, tasteMemoryId(sourcePath)), null);
  assert.equal(enumerated.includes(join(f.main, 'private/taste')), false);
});

test('owner observatory statistics do not enumerate canonical private Taste', async (t) => {
  const f = fixture(t);
  const enumerated = observeEnumeration(t);
  const store = new SqliteEvidenceStore(':memory:');
  await store.initialize();
  f.disposers.push(() => store.close());
  const reader = new TasteObservatoryReader(
    store.getDb(),
    f.repository,
    'default-user',
    { get: async () => null },
    { get: async () => null },
    { get: async () => null },
  );
  assert.equal((await reader.read('default-user')).entries.length, 1);
  assert.equal(enumerated.includes(join(f.main, 'private/taste')), false);
});

test('sensitive approval refuses the canonical main write and rolls the real producer back to pending', async (t) => {
  const f = fixture(t);
  const store = new InMemoryTasteProposalStore();
  const originRef = { kind: 'message' as const, threadId: 'thread-synthetic', messageId: 'source-synthetic' };
  const proposal = store.create({
    userId: 'default-user',
    catId: 'codex61-sol',
    threadId: originRef.threadId,
    sourceMessageId: originRef.messageId,
    approvalOriginRef: originRef,
    scene: 'Synthetic owner-approved scene',
    quote: 'Synthetic approval',
    tags: ['synthetic'],
    dimension: 'architecture-aesthetics',
    privacy: 'sensitive',
  });
  await anchorApproval(store, {
    proposalId: proposal.id,
    sourceFeatureId: 'F221',
    ownerUserId: proposal.userId,
    requesterCatId: proposal.catId,
    threadId: proposal.threadId,
    createdAt: proposal.createdAt,
    originRef,
  });
  const result = await approveTasteProposal(proposal.id, 'default-user', {
    store,
    lock: new SessionMutex(),
    lockKey: () => 'synthetic-private-approval',
    writeVignette: createVignetteWriter(f.repository),
    ...publicTasteApprovalEvidence(store.get(proposal.id)),
  });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.reason, 'write_failed');
  assert.equal(store.get(proposal.id)?.status, 'pending');
});

test('lifecycle pre-read excludes canonical private inputs and mutation cannot write them', async (t) => {
  const f = fixture(t);
  const writer = new TasteMemoryProjectionWriter(f.repository);
  assert.equal(await writer.readCurrent(sourcePath), null);
  let recorded = false;
  await assert.rejects(
    writer.apply({
      ownerUserId: 'default-user',
      sourcePath,
      command: {
        action: 'retire',
        requestId: 'synthetic-retire',
        expectedRevision: 'sha256:' + createHash('sha256').update(raw).digest('hex'),
      },
      recordTargetRevision: () => {
        recorded = true;
      },
    }),
    /Named Alpha/,
  );
  assert.equal(recorded, false);
  assert.equal(readFileSync(join(f.main, sourcePath), 'utf8'), raw);
});

test('canonical public lifecycle mutation refuses before starting publication', async (t) => {
  const f = fixture(t);
  let publications = 0;
  const writer = new TasteMemoryProjectionWriter(f.repository, {
    publishProjection: async () => {
      publications++;
      return { commitSha: 'synthetic', alreadyPublished: false };
    },
  });
  await assert.rejects(
    writer.apply({
      ownerUserId: 'default-user',
      sourcePath: publicPath,
      command: { action: 'retire', requestId: 'synthetic-public', expectedRevision: 'sha256:synthetic' },
      recordTargetRevision: () => {},
    }),
    /Named Alpha/,
  );
  assert.equal(publications, 0);
});

test('private Taste output links cannot redirect a sensitive writer outside the instance', async (t) => {
  const f = fixture(t);
  const root = join(f.data, 'taste');
  f.write(join(root, '.placeholder'), '');
  f.write(join(f.outside, '.placeholder'), '');
  symlinkSync(f.outside, join(root, 'private'));
  const store = new InMemoryTasteProposalStore();
  const proposal = store.create({
    userId: 'default-user',
    catId: 'codex61-sol',
    threadId: 'thread-synthetic',
    scene: 'Synthetic scene',
    quote: 'Synthetic quote',
    tags: ['synthetic'],
    dimension: 'architecture-aesthetics',
    privacy: 'sensitive',
  });
  const write = createVignetteWriter({
    canonicalRoot: () => root,
    approvalLockKey: () => root,
    gitCheckoutRoot: () => root,
  });
  await assert.rejects(write(proposal), /Named Alpha/);
  assert.equal(existsSync(join(f.outside, 'taste')), false);
});

test('an admitted private Taste writer and lifecycle action still persist the owner decision', async (t) => {
  const f = fixture(t);
  const root = join(f.data, 'taste');
  const repository = { canonicalRoot: () => root, approvalLockKey: () => root, gitCheckoutRoot: () => root };
  const store = new InMemoryTasteProposalStore();
  const proposal = store.create({
    userId: 'default-user',
    catId: 'codex61-sol',
    threadId: 'thread-synthetic',
    scene: 'Synthetic private scene',
    quote: 'Synthetic private decision',
    tags: ['synthetic'],
    dimension: 'architecture-aesthetics',
    privacy: 'sensitive',
  });
  const written = await createVignetteWriter(repository)(proposal);
  const writer = new TasteMemoryProjectionWriter(repository);
  const current = await writer.readCurrent(written.path);
  assert.ok(current);
  const result = await writer.apply({
    ownerUserId: 'default-user',
    sourcePath: written.path,
    command: { action: 'retire', requestId: 'synthetic-private-retire', expectedRevision: current.revision },
    recordTargetRevision: () => {},
  });
  assert.equal(result.status, 'retired');
  assert.equal((await writer.readCurrent(written.path))?.status, 'retired');
});
