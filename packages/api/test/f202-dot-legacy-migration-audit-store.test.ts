import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { FileDotLegacyMigrationAuditStore } from '../src/domains/plugin/migration/dot-legacy-migration-audit-store.js';

const imageId = `dot_img_${'b'.repeat(64)}`;

function media(hmrId: string) {
  return {
    hmrId,
    metadata: {
      id: imageId,
      ownerUserId: 'owner-1',
      threadId: 'thread-1',
      eventId: `dot_evt_${'a'.repeat(64)}`,
      publicationKey: 'publication-1',
      sha256: 'c'.repeat(64),
      byteSize: 8,
      width: 1,
      height: 1,
      messageId: 'message-1',
      alt: 'legacy',
    },
  };
}

async function store(t: TestContext, contents?: unknown) {
  const directory = await mkdtemp(join(tmpdir(), 'dot-migration-audit-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'audit.json');
  if (contents !== undefined) await writeFile(path, JSON.stringify(contents));
  return new FileDotLegacyMigrationAuditStore(path);
}

test('finds an imported image in the newest completed record the retired migration wrote', async (t) => {
  // Shape written by the migration before its removal, including fields that are no longer read.
  const audit = await store(t, {
    version: 1,
    records: {
      older: { ownerUserId: 'owner-1', receipts: [], media: [media('hmr-old')], sourceDeleted: false, completedAt: 1 },
      newer: { ownerUserId: 'owner-1', receipts: [], media: [media('hmr-new')], sourceDeleted: false, completedAt: 2 },
    },
    supersessions: {},
  });
  assert.equal((await audit.findImage(imageId))?.hmrId, 'hmr-new');
  assert.equal(await audit.findImage(`dot_img_${'d'.repeat(64)}`), undefined);
});

test('a missing audit means no imported images, while a corrupt one fails closed', async (t) => {
  assert.equal(await (await store(t)).findImage(imageId), undefined);
  await assert.rejects((await store(t, { version: 2, records: {} })).findImage(imageId), /dot_migration_audit_corrupt/);
  await assert.rejects((await store(t, { version: 1, records: [] })).findImage(imageId), /dot_migration_audit_corrupt/);
});
