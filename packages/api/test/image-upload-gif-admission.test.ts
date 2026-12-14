import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import sharp from 'sharp';
import { saveUploadedImages } from '../src/routes/image-upload.js';
import { ImageUploadError } from '../src/utils/image-storage.js';
import { disposalGif } from './helpers/disposal-gif.js';

/** Repeat a complete, genuinely encoded frame without allocating a large raw animation fixture. */
async function repeatedGif(width: number, height: number, count: number) {
  const still = await sharp({ create: { width, height, channels: 3, background: '#be6d47' } })
    .gif({ delay: 50, loop: 1 })
    .toBuffer();
  const paletteBytes = still[10] & 0x80 ? 3 * 2 ** ((still[10] & 7) + 1) : 0;
  const start = 13 + paletteBytes;
  const bytes = Buffer.concat([
    still.subarray(0, start),
    ...Array.from({ length: count }, () => still.subarray(start, -1)),
    Buffer.from([0x3b]),
  ]);
  const meta = await sharp(bytes, { animated: true, limitInputPixels: false }).metadata();
  assert.equal(meta.pages, count);
  await sharp(bytes, { page: count - 1, pages: 1 }).stats();
  return bytes;
}

const hugeCanvas = Buffer.from(disposalGif(2));
hugeCanvas.writeUInt16LE(8000, 6);
hugeCanvas.writeUInt16LE(8000, 8);
const rejected = [
  ['601 frames', await repeatedGif(2, 1, 601)],
  ['33 million cumulative pixels', await repeatedGif(1000, 1000, 33)],
  ['64 million logical canvas pixels', hugeCanvas],
  ['GIF signature without a valid image', Buffer.from('474946383961020001000000003b', 'hex')],
] as const;

async function upload(bytes: Buffer, uploadDir: string) {
  const [saved] = await saveUploadedImages([{ mimetype: 'image/png', toBuffer: async () => bytes }], uploadDir);
  return saved;
}

for (const [name, bytes] of rejected)
  test(`multipart upload refuses ${name} before creating any upload`, async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'f309-gif-reject-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    await assert.rejects(upload(bytes, root), ImageUploadError);
    assert.deepEqual(await readdir(root), []);
  });

for (const disposal of [2, 3] as const)
  test(`multipart upload preserves the complete GIF with variable delay, transparency and disposal ${disposal}`, async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'f309-gif-accept-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const bytes = disposalGif(disposal);
    const saved = await upload(bytes, root);
    assert.ok(saved);
    assert.match(saved.urlPath, /\.gif$/);
    const actual = await readFile(saved.absPath);
    assert.deepEqual(actual, bytes);
    const meta = await sharp(actual, { animated: true }).metadata();
    assert.deepEqual([meta.width, meta.pageHeight, meta.pages, meta.delay, meta.loop], [2, 1, 3, [50, 110, 170], 0]);
    const last = await sharp(actual, { page: 2, pages: 1 }).ensureAlpha().raw().toBuffer();
    assert.deepEqual([...last.subarray(4, 8)], [0, 255, 0, 255]);
    assert.equal(last[3], disposal === 2 ? 0 : 255);
  });
