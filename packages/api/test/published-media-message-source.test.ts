import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createCatId } from '@cat-cafe/shared';
import sharp from 'sharp';
import { resolveVisibleReplyParent } from '../src/domains/cats/services/stores/visibility.js';
import { createReviewFixture, reviewCat, reviewHuman } from './helpers/artifact-review-fixture.js';

async function fixture(t: { after: (callback: () => Promise<void>) => void }) {
  const root = await mkdtemp(join(tmpdir(), 'f309-message-source-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const uploads = join(root, 'uploads');
  await mkdir(uploads);
  const bytes = await sharp({ create: { width: 160, height: 100, channels: 3, background: '#eee4d5' } })
    .png()
    .toBuffer();
  await writeFile(join(uploads, 'cover.png'), bytes);
  const f = createReviewFixture(root, uploads);
  f.task.current = null;
  const source = {
    kind: 'message' as const,
    threadId: f.publication.threadId,
    messageId: f.publication.id,
    messageRevision: String(f.publication.timestamp),
    expectedUrl: '/uploads/cover.png',
    item: { kind: 'media-gallery' as const, blockId: 'image', itemIndex: 0 },
  };
  return { ...f, root, uploads, bytes, source };
}

function recoveredPublication(f: Awaited<ReturnType<typeof fixture>>) {
  f.publication.from = { kind: 'system', service: 'media-publication' };
  f.publication.catId = null;
  f.publication.source = {
    connector: 'content-review',
    label: '生成图片',
    icon: 'cat-cafe',
    meta: { kind: 'generated_media_publication' },
  };
  return { source: f.source, operationId: 'recovered-image-open', principal: reviewHuman };
}

test('a platform-recovered image opens and reopens through its media owner while remaining non-quotable', async (t) => {
  const f = await fixture(t);
  const input = recoveredPublication(f);
  const reply = { threadId: f.publication.threadId, viewer: { type: 'user' as const } };
  assert.equal(await resolveVisibleReplyParent(f.messageStore, f.publication.id, reply), null);
  const landing = await f.media.resolveMessage(input);
  assert.equal(landing.status, 'resolved');
  if (landing.status !== 'resolved') throw new Error('expected this exact recovered publication');
  assert.deepEqual(await f.media.bytes(landing.asset.contentRef, 1, reviewHuman), f.bytes);
  assert.deepEqual(await f.media.bytes(landing.asset.contentRef, 1, reviewCat), f.bytes);
  assert.deepEqual(await f.media.resolveMessage({ ...input, operationId: 'reopen-recovered-image' }), landing);
  assert.equal(await resolveVisibleReplyParent(f.messageStore, f.publication.id, reply), null);
  f.publication.visibility = 'whisper';
  f.publication.whisperTo = [];
  await assert.rejects(f.media.bytes(landing.asset.contentRef, 1, reviewCat), /access_denied/);
  assert.deepEqual(await f.media.bytes(landing.asset.contentRef, 1, reviewHuman), f.bytes);
});

test('recovered media admission never broadens ordinary system, briefing or revoked-source reads', async (t) => {
  const changes = {
    ordinary_system: (f: Awaited<ReturnType<typeof fixture>>) => {
      f.publication.from = { kind: 'system', service: 'ordinary-notice' };
    },
    missing_marker: (f: Awaited<ReturnType<typeof fixture>>) => {
      f.publication.source = { connector: 'content-review', label: '生成图片', meta: {} };
    },
    wrong_connector: (f: Awaited<ReturnType<typeof fixture>>) => {
      f.publication.source = { connector: 'other', label: '生成图片', meta: { kind: 'generated_media_publication' } };
    },
    malformed_source: (f: Awaited<ReturnType<typeof fixture>>) => {
      f.publication.sourceParseFailure = true;
    },
    conflicting_sender: (f: Awaited<ReturnType<typeof fixture>>) => {
      f.publication.catId = createCatId('codex-astra');
    },
    briefing: (f: Awaited<ReturnType<typeof fixture>>) => {
      f.publication.origin = 'briefing';
    },
    queued: (f: Awaited<ReturnType<typeof fixture>>) => {
      f.publication.deliveryStatus = 'queued';
    },
    canceled: (f: Awaited<ReturnType<typeof fixture>>) => {
      f.publication.deliveryStatus = 'canceled';
    },
    deleted: (f: Awaited<ReturnType<typeof fixture>>) => {
      f.publication.deletedAt = 2000;
    },
    recalled: (f: Awaited<ReturnType<typeof fixture>>) => {
      f.publication.recall = { recalledAt: 2000, recalledBy: 'operator' };
    },
    tombstone: (f: Awaited<ReturnType<typeof fixture>>) => {
      f.publication._tombstone = true;
    },
    foreign_owner: (f: Awaited<ReturnType<typeof fixture>>) => {
      f.publication.userId = 'another-owner';
    },
    foreign_thread: (f: Awaited<ReturnType<typeof fixture>>) => {
      f.publication.threadId = 'another-thread';
    },
  };
  for (const [name, change] of Object.entries(changes)) {
    await t.test(name, async (nested) => {
      const f = await fixture(nested);
      const input = recoveredPublication(f);
      const asset = await f.media.prepare(input);
      change(f);
      await assert.rejects(f.media.read(asset.contentRef, 1, reviewHuman), /access_denied/);
      await assert.rejects(f.media.resolveMessage({ ...input, operationId: 'read-revoked-source' }), /access_denied/);
    });
  }
});

test('queued cat publications cannot open or reuse a retained image owner', async (t) => {
  const f = await fixture(t);
  f.publication.from = { kind: 'agent', catId: createCatId('codex-astra') };
  f.publication.deliveryStatus = 'delivered';
  const input = { source: f.source, operationId: 'delivered-cat-image', principal: reviewHuman };
  const asset = await f.media.prepare(input);
  assert.deepEqual(await f.media.bytes(asset.contentRef, 1, reviewHuman), f.bytes);
  f.publication.deliveryStatus = 'queued';
  await assert.rejects(f.media.read(asset.contentRef, 1, reviewHuman), /access_denied/);
  await assert.rejects(f.media.read(asset.contentRef, 1, reviewCat), /access_denied/);
  await assert.rejects(f.media.resolveMessage({ ...input, operationId: 'queued-cat-image' }), /access_denied/);
});

test('a returned version revalidates its distinct recovered publication through the retained media reader', async (t) => {
  const f = await fixture(t);
  const asset = await f.media.prepare({ source: f.source, operationId: 'original-image', principal: reviewHuman });
  const { scope } = await f.media.origin(asset.contentRef, reviewHuman);
  const returned = f.publish();
  const publication = {
    artifactRef: f.source.expectedUrl,
    sourceRef: `message:${returned.threadId}:${returned.id}`,
    revision: String(returned.timestamp),
  };
  assert.notEqual(publication.sourceRef, asset.sourcePublication.sourceRef);
  await f.sources.assertVisible(scope, publication, reviewHuman);
  returned.from = { kind: 'system', service: 'media-publication' };
  returned.catId = null;
  returned.source = { connector: 'content-review', label: '生成图片', meta: { kind: 'generated_media_publication' } };
  const receipt = await f.owner.settle({
    contentRef: asset.contentRef,
    expectedOwnerRevision: 1,
    bytes: f.bytes,
    actor: reviewCat.actor,
    operationId: 'recovered-return',
    sourcePublication: publication,
    authorizeEffect: () => f.sources.assertVisible(scope, publication, reviewCat),
  });
  assert.equal(receipt.ownerRevision, 2);
  const version = await f.media.read(asset.contentRef, 2, reviewHuman);
  assert.equal(version.contentRef, asset.contentRef);
  assert.deepEqual(version.sourcePublication, publication);
  assert.deepEqual(await f.media.bytes(asset.contentRef, 2, reviewCat), f.bytes);
  const canonical = structuredClone(returned);
  const changes = {
    ordinary_system: { from: { kind: 'system' as const, service: 'ordinary-notice' } },
    missing_marker: { source: { connector: 'content-review', label: '生成图片', meta: {} } },
    wrong_connector: {
      source: { connector: 'other', label: '生成图片', meta: { kind: 'generated_media_publication' } },
    },
    malformed_source: { sourceParseFailure: true },
    conflicting_sender: { catId: createCatId('codex-astra') },
    briefing: { origin: 'briefing' as const },
    queued: { deliveryStatus: 'queued' as const },
    canceled: { deliveryStatus: 'canceled' as const },
    deleted: { deletedAt: 2000 },
    recalled: { recall: { recalledAt: 2000, recalledBy: 'operator' } },
    tombstone: { _tombstone: true },
    foreign_owner: { userId: 'another-owner' },
    foreign_thread: { threadId: 'another-thread' },
  };
  for (const [name, change] of Object.entries(changes)) {
    await t.test(name, async () => {
      f.messages.set(returned.id, { ...structuredClone(canonical), ...change });
      await assert.rejects(f.media.bytes(asset.contentRef, 2, reviewHuman), /access_denied/);
      assert.deepEqual(await f.media.bytes(asset.contentRef, 1, reviewHuman), f.bytes);
    });
  }
  f.messages.set(returned.id, { ...canonical, visibility: 'whisper', whisperTo: [] });
  await assert.rejects(f.media.bytes(asset.contentRef, 2, reviewCat), /access_denied/);
  assert.deepEqual(await f.media.bytes(asset.contentRef, 2, reviewHuman), f.bytes);
  f.messages.set(returned.id, canonical);
  assert.deepEqual(await f.media.bytes(asset.contentRef, 2, reviewCat), f.bytes);
});

test('a persisted message publication opens without any Task and reopens the same immutable owner', async (t) => {
  const f = await fixture(t);
  const input = { source: f.source, operationId: 'message-open', principal: reviewHuman };
  const asset = await f.media.prepare(input);
  assert.equal(f.task.current, null);
  assert.deepEqual(await f.media.bytes(asset.contentRef, 1, reviewCat), f.bytes);
  assert.deepEqual(await f.media.prepare({ ...input, operationId: 'open-from-artifacts' }), asset);
  assert.equal((await f.owner.listOutbox(asset.contentRef)).length, 1);
  const second = f.publish();
  const another = await f.media.prepare({
    ...input,
    operationId: 'different-message',
    source: { ...f.source, messageId: second.id, messageRevision: String(second.timestamp) },
  });
  assert.notEqual(another.contentRef, asset.contentRef, 'same bytes in another publication never merge ledgers');
});

test('task-free message admission rejects stale items and fresh revocation even after content is retained', async (t) => {
  const f = await fixture(t);
  const input = { source: f.source, operationId: 'message-open', principal: reviewHuman };
  await assert.rejects(
    f.media.prepare({ ...input, source: { ...f.source, expectedUrl: '/uploads/foreign.png' } }),
    /publication_changed/,
  );
  await assert.rejects(
    f.media.prepare({ ...input, source: { ...f.source, messageRevision: '999' } }),
    /publication_changed/,
  );
  const asset = await f.media.prepare(input);
  f.publication.visibility = 'whisper';
  f.publication.whisperTo = [];
  await assert.rejects(f.media.bytes(asset.contentRef, 1, reviewCat), /access_denied/);
  assert.deepEqual(await f.media.bytes(asset.contentRef, 1, reviewHuman), f.bytes);
  f.publication.recall = { recalledAt: 2000, recalledBy: 'operator' };
  await assert.rejects(f.media.bytes(asset.contentRef, 1, reviewHuman), /access_denied/);
  await assert.rejects(f.media.currentRevision(asset.contentRef, reviewHuman), /access_denied/);
});

test('human content-block uploads have exact item identity; a queued publication is not admitted', async (t) => {
  const f = await fixture(t);
  f.publication.catId = null;
  f.publication.extra = undefined;
  f.publication.contentBlocks = [{ type: 'image', url: '/uploads/cover.png' }];
  const input = {
    source: { ...f.source, item: { kind: 'content-block' as const, index: 0 } },
    operationId: 'human-upload',
    principal: reviewHuman,
  };
  const asset = await f.media.prepare(input);
  assert.deepEqual(await f.media.bytes(asset.contentRef, 1, reviewHuman), f.bytes);
  f.publication.deliveryStatus = 'queued';
  await assert.rejects(f.media.read(asset.contentRef, 1, reviewHuman), /access_denied/);
});
