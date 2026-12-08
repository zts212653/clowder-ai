import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import sharp from 'sharp';

import { publishGeneratedImage } from '../dist/domains/cats/services/agents/providers/generated-image-publication.js';
import { routeParallel } from '../dist/domains/cats/services/agents/routing/route-parallel.js';
import { routeSerial } from '../dist/domains/cats/services/agents/routing/route-serial.js';
import { MessageStore } from '../dist/domains/cats/services/stores/ports/MessageStore.js';

for (const [name, route] of [
  ['serial', routeSerial],
  ['parallel', routeParallel],
]) {
  test(`${name}: generated galleries survive the real message route and getById readback`, async (t) => {
    const base = await realpath(await mkdtemp(join(tmpdir(), 'generated-gallery-')));
    t.after(() => rm(base, { recursive: true, force: true }));
    const sourceDir = join(base, 'originals');
    const uploadDir = join(base, 'uploads');
    const sourcePath = join(sourceDir, 'persisted.png');
    await mkdir(sourceDir);
    const bytes = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#48705b' } })
      .png()
      .toBuffer();
    await writeFile(sourcePath, bytes);
    const image = await publishGeneratedImage({
      sourcePath,
      uploadDir,
      mimeType: 'image/png',
      publicationKey: 'gallery-route-fixture',
      provider: 'skill',
      toolName: 'image-fixture',
    });
    const store = new MessageStore();
    let sequence = 0;
    const records = [];
    const append = store.append.bind(store);
    store.append = (input) => {
      const value = append(input);
      records.push(value);
      return value;
    };
    const deps = {
      services: {
        gemini38: {
          async *invoke() {
            yield {
              type: 'system_info',
              catId: 'gemini38',
              content: JSON.stringify({ type: 'rich_block', block: image.richBlock, provenance: image.provenance }),
            };
            yield { type: 'text', catId: 'gemini38', content: 'Image attached.' };
            yield { type: 'done', catId: 'gemini38' };
          },
        },
      },
      invocationDeps: {
        registry: { create: () => ({ invocationId: `images-${++sequence}`, callbackToken: 'fixture-token' }) },
        sessionManager: { get: async () => null, getOrCreate: async () => ({}), resolveWorkingDirectory: () => base },
        threadStore: {
          get: async () => null,
          getParticipantsWithActivity: async () => [],
          consumeMentionRoutingFeedback: async () => null,
          updateParticipantActivity: async () => {},
        },
        apiUrl: 'http://127.0.0.1:3102',
      },
      messageStore: store,
      draftStore: { upsert: async () => {}, touch: async () => {}, delete: async () => {} },
    };
    for await (const _event of route(deps, ['gemini38'], 'show image', 'image-owner', 'image-thread')) {
      /* consume */
    }
    const stored = records.find((record) => record.catId === 'gemini38' && record.origin === 'stream');
    assert.ok(stored);
    const reread = await store.getById(stored.id);
    const blocks = reread.extra.rich.blocks.filter((block) => block.kind === 'media_gallery');
    assert.equal(blocks.length, 1);
    assert.deepEqual(blocks[0], image.richBlock);
    await rm(sourcePath);
    assert.deepEqual(await readFile(join(uploadDir, blocks[0].items[0].url.slice('/uploads/'.length))), bytes);
  });
}
