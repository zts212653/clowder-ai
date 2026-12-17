import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { DotLegacySourceReader } from '../src/domains/plugin/migration/dot-legacy-source-reader.js';

const eventId = `dot_evt_${'a'.repeat(64)}`;
const imageId = `dot_img_${'b'.repeat(64)}`;

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'dot-legacy-source-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const paths = {
    images: join(root, 'dot-images'),
    imageFiles: join(root, 'dot-images', 'files'),
  };
  await mkdir(paths.imageFiles, { recursive: true });
  return { root, paths, reader: new DotLegacySourceReader(paths) };
}

test('reads original legacy image metadata and bytes without modifying sources', async (t) => {
  const f = await fixture(t);
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const image = {
    id: imageId,
    ownerUserId: 'owner-1',
    threadId: 'thread-1',
    eventId,
    publicationKey: 'publication-1',
    sha256: createHash('sha256').update(png).digest('hex'),
    byteSize: png.length,
    width: 1,
    height: 1,
    messageId: null,
    alt: 'legacy',
  };
  await Promise.all([
    writeFile(join(f.paths.images, `${imageId}.json`), JSON.stringify(image)),
    writeFile(join(f.paths.images, 'ignored.tmp'), 'not-json'),
    writeFile(join(f.paths.imageFiles, `${imageId}.png`), png),
  ]);

  assert.deepEqual(await f.reader.imageMetadata(), [image]);
  assert.deepEqual(await f.reader.imageBytes(imageId), png);
});

test('refuses symlinked legacy bytes instead of following arbitrary paths', async (t) => {
  const f = await fixture(t);
  const target = join(f.root, 'outside.png');
  await writeFile(target, 'outside');
  await symlink(target, join(f.paths.imageFiles, `${imageId}.png`));
  await assert.rejects(f.reader.imageBytes(imageId), /ELOOP|symbolic link/i);
});
