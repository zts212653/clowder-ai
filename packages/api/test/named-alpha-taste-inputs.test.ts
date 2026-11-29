import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { applyMigrations } from '../src/domains/memory/schema.js';
import { TasteMemoryLifecycleStore } from '../src/domains/memory/taste/TasteMemoryLifecycleStore.js';
import { importTasteTakeawayCandidates } from '../src/domains/memory/taste/TasteTakeawayCandidateImporter.js';
import { namedAlphaPathFixture } from './helpers/named-alpha-path-fixture.js';

const publicInput = 'docs/features/evidence/F321/takeaway-drafts.public.json';
const privateInput = 'private/f321/takeaway-drafts.json';
function draftFile(drafts: Array<{ sourcePath: string; sourceRevision: string; takeaway: string }>) {
  return JSON.stringify({ schemaVersion: 1, status: 'cat_draft_unconfirmed', drafts });
}

test('named startup takeaway import consumes public admitted drafts but neither private inputs nor their references', async (t) => {
  const f = namedAlphaPathFixture(t);
  const db = new Database(':memory:');
  f.disposers.push(() => {
    db.close();
  });
  applyMigrations(db);
  const drafts = ['docs/taste/vignettes/public.md', 'private/taste/private.md'].map((sourcePath, i) => {
    const text = `---\nwhen: 2026-11-22\nquotes: ["Synthetic ${i}"]\nscene: "Synthetic fixture"\ntags: ["fixture"]\nprivacy: ${i ? 'sensitive' : 'public'}\n---\n`;
    f.write(join(f.main, sourcePath), text);
    return {
      sourcePath,
      sourceRevision: `sha256:${createHash('sha256').update(text).digest('hex')}`,
      takeaway: 'Synthetic confirmation',
    };
  });
  f.write(join(f.main, publicInput), draftFile(drafts));
  f.write(join(f.main, privateInput), draftFile([drafts[1]]));
  const result = await importTasteTakeawayCandidates({
    repository: { canonicalRoot: () => f.main, approvalLockKey: () => 'synthetic' },
    lifecycleStore: new TasteMemoryLifecycleStore(db),
    ownerUserId: 'default-user',
  });
  assert.equal(result.imported, 1);
  assert.deepEqual(db.prepare('SELECT source_path FROM taste_takeaway_candidates').all(), [
    { source_path: drafts[0].sourcePath },
  ]);
  assert.ok(result.unavailableInputs.includes(privateInput));
});

test('named takeaway import rejects a public draft input linked outside before reading its JSON', async (t) => {
  const f = namedAlphaPathFixture(t);
  const db = new Database(':memory:');
  f.disposers.push(() => {
    db.close();
  });
  applyMigrations(db);
  const outside = join(f.outside, 'drafts.json');
  f.write(outside, draftFile([]));
  f.write(join(f.main, publicInput + '.placeholder'), '');
  symlinkSync(outside, join(f.main, publicInput));
  const result = await importTasteTakeawayCandidates({
    repository: { canonicalRoot: () => f.main, approvalLockKey: () => 'synthetic' },
    lifecycleStore: new TasteMemoryLifecycleStore(db),
    ownerUserId: 'default-user',
  });
  assert.ok(result.unavailableInputs.includes(publicInput));
});
