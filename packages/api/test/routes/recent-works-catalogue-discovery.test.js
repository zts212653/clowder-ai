import assert from 'node:assert/strict';
import fs, { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { withWorkCatalogueRead } from '../../dist/domains/collaborative-content/works/catalogue-read.js';
import { ContentPublicationIndex } from '../../dist/domains/content-owner/state/publication-index.js';

test('request discovers empty threads without opening their on-disk buckets', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'publication-index-'));
  const indexDir = join(root, 'content-owner-index-v1', 'threads');
  await mkdir(indexDir, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));
  const index = new ContentPublicationIndex(join(root, 'content-owner-v1'));
  let reads = 0;
  const original = fs.readdir;
  fs.readdir = (path, ...args) => {
    if (typeof path === 'string' && resolve(path).startsWith(indexDir)) reads += 1;
    return Reflect.apply(original, fs, [path, ...args]);
  };
  syncBuiltinESMExports();
  t.after(() => {
    fs.readdir = original;
    syncBuiltinESMExports();
  });

  const threads = Array.from({ length: 200 }, (_, id) => String(id));
  let requested = 0;
  const works = await withWorkCatalogueRead(
    {
      owner: {
        async *retainedMediaHeads() {},
        async *retainedThreadMediaHeads(owner, threadId) {
          requested += 1;
          assert.deepEqual(await index.references(owner, threadId), []);
        },
      },
      authorize: async () => undefined,
      read: async () => {
        throw new Error('No returned version exists');
      },
    },
    'owner',
    (reader) =>
      reader.recent({ userId: 'owner', threadId: 'catalogue', actor: { kind: 'human', actorId: 'owner' } }, threads, 3),
  );

  assert.deepEqual(works, []);
  assert.equal(requested, threads.length, 'empty thread heads do not need revalidation');
  assert.equal(reads, 1, 'read only the bucket inventory once');
});
