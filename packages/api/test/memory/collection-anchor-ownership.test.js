import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { CollectionIndexBuilder } from '../../dist/domains/memory/CollectionIndexBuilder.js';
import { SqliteEvidenceStore } from '../../dist/domains/memory/SqliteEvidenceStore.js';
import { StructuredScanner } from '../../dist/domains/memory/StructuredScanner.js';

test('full collection rebuild retains a valid anchor owner and deterministically hands it off when it disappears', async (t) => {
  const temp = mkdtempSync(join(tmpdir(), 'collection-anchor-owner-'));
  const root = join(temp, 'sources');
  mkdirSync(root);
  const manifest = {
    id: 'research:anchor-owner',
    kind: 'research',
    name: 'anchor-owner',
    displayName: 'Anchor owner',
    root,
    sensitivity: 'internal',
    scannerLevel: 1,
    indexPolicy: { autoRebuild: true },
    reviewPolicy: {
      authorityCeiling: 'validated',
      requireOwnerApproval: false,
    },
    createdAt: '2026-12-06',
    updatedAt: '2026-12-06',
  };
  const store = new SqliteEvidenceStore(join(temp, 'evidence.sqlite'));
  t.after(() => {
    store.close();
    rmSync(temp, { recursive: true, force: true });
  });
  await store.initialize();
  const db = store.getDb();
  const scanner = new StructuredScanner(manifest.id);
  let reverseScanOrder = false;
  const builder = new CollectionIndexBuilder(
    store,
    manifest,
    {
      discover: (root) => (reverseScanOrder ? scanner.discover(root).reverse() : scanner.discover(root)),
    },
    undefined,
    { perDocumentSecretRejection: true },
  );

  const putDoc = (file, anchor, supersedes) =>
    writeFileSync(
      join(root, file),
      [
        '---',
        `anchor: ${anchor}`,
        'doc_kind: decision',
        ...(supersedes ? [`supersedes: ${supersedes}`] : []),
        '---',
        `# ${file}`,
        '',
        'Synthetic document.',
      ].join('\n'),
    );
  const anchor = `${manifest.id}:SHARED`;
  const owner = () =>
    db.prepare('SELECT source_path, first_indexed_at, generalizable FROM evidence_docs WHERE anchor = ?').get(anchor);
  const passages = () => db.prepare('SELECT content FROM evidence_passages WHERE doc_anchor = ?').pluck().all(anchor);
  const supersedes = () =>
    db
      .prepare("SELECT to_anchor FROM edges WHERE from_anchor = ? AND relation = 'supersedes' ORDER BY to_anchor")
      .pluck()
      .all(anchor);

  putDoc('ref-original.md', 'ORIGINAL-REF');
  putDoc('ref-first.md', 'FIRST-REF');
  putDoc('ref-next.md', 'NEXT-REF');
  putDoc('z-original.md', 'SHARED', 'ORIGINAL-REF');
  await builder.rebuild();
  db.prepare('UPDATE evidence_docs SET generalizable = 1, first_indexed_at = 1000 WHERE anchor = ?').run(anchor);
  db.prepare(
    "INSERT INTO evidence_passages (doc_anchor, passage_id, content, position, created_at) VALUES (?, 'md-0', 'Original passage', 0, '2026-12-06')",
  ).run(anchor);
  const original = owner();

  putDoc('a-first.md', 'SHARED', 'FIRST-REF');
  putDoc('m-next.md', 'SHARED', 'NEXT-REF');
  for (const reverse of [false, true]) {
    reverseScanOrder = reverse;
    const result = await builder.rebuild();
    assert.deepEqual(owner(), original);
    assert.deepEqual(passages(), ['Original passage']);
    assert.deepEqual(supersedes(), [`${manifest.id}:ORIGINAL-REF`]);
    assert.equal(result.indexed, 0);
    assert.equal(result.skipped, 4);
  }

  unlinkSync(join(root, 'z-original.md'));
  const handoff = await builder.rebuild();
  assert.equal(handoff.indexed, 1);
  assert.equal(owner().source_path, 'a-first.md');
  assert.equal(owner().generalizable, null);
  assert.deepEqual(passages(), []);
  assert.deepEqual(supersedes(), [`${manifest.id}:FIRST-REF`]);
  reverseScanOrder = false;
  assert.equal((await builder.rebuild()).indexed, 0);
  assert.equal(owner().source_path, 'a-first.md');
});
