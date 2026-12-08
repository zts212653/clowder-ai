/**
 * Image upload pipeline tests
 * - saveUploadedImages: file saving + validation
 * - extractImagePaths: URL → absolute path conversion
 * - CLI flag construction for each agent
 * - Multipart POST + contentBlocks in GET response
 */

import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import './helpers/setup-cat-registry.js';
import Fastify from 'fastify';
import sharp from 'sharp';
import { canonicalTestMessageInput } from './helpers/message-from-fixtures.js';

const png = await sharp({ create: { width: 2, height: 2, channels: 4, background: 'red' } })
  .png()
  .toBuffer();
const jpeg = await sharp(png).jpeg().toBuffer();

describe('saveUploadedImages', () => {
  let uploadDir;

  beforeEach(async () => {
    uploadDir = await mkdtemp(join(tmpdir(), 'cat-cafe-upload-'));
  });

  afterEach(async () => {
    if (uploadDir) console.log('retained own upload fixture:', uploadDir);
  });

  it('saves a valid PNG file and returns metadata', async () => {
    const { saveUploadedImages } = await import('../dist/routes/image-upload.js');

    const fakeFile = createMockFile('test.png', 'image/png', png);
    const saved = await saveUploadedImages([fakeFile], uploadDir);

    assert.equal(saved.length, 1);
    assert.ok(saved[0].absPath.startsWith(resolve(uploadDir)));
    assert.ok(saved[0].urlPath.startsWith('/uploads/'));
    assert.equal(saved[0].content.type, 'image');
    assert.ok(saved[0].content.url.startsWith('/uploads/'));

    // Verify file was written
    const files = await readdir(uploadDir);
    assert.equal(files.length, 1);
    const content = await readFile(join(uploadDir, files[0]));
    assert.deepEqual(content, png);
  });

  it('rejects unsupported MIME types', async () => {
    const { saveUploadedImages, ImageUploadError } = await import('../dist/routes/image-upload.js');

    const fakeFile = createMockFile('evil.exe', 'application/octet-stream', Buffer.from('bad'));
    await assert.rejects(
      () => saveUploadedImages([fakeFile], uploadDir),
      (err) => err instanceof ImageUploadError && err.message.includes('Unsupported'),
    );
  });

  it('rejects files exceeding 10MB', async () => {
    const { saveUploadedImages, ImageUploadError } = await import('../dist/routes/image-upload.js');

    const bigBuffer = Buffer.alloc(11 * 1024 * 1024, 0x42); // 11MB
    const fakeFile = createMockFile('huge.png', 'image/png', bigBuffer);
    await assert.rejects(
      () => saveUploadedImages([fakeFile], uploadDir),
      (err) => err instanceof ImageUploadError && err.message.includes('too large'),
    );
  });

  it('rejects more than 5 files', async () => {
    const { saveUploadedImages, ImageUploadError } = await import('../dist/routes/image-upload.js');

    const files = Array.from({ length: 6 }, (_, i) =>
      createMockFile(`img${i}.png`, 'image/png', Buffer.from(`img${i}`)),
    );
    await assert.rejects(
      () => saveUploadedImages(files, uploadDir),
      (err) => err instanceof ImageUploadError && err.message.includes('Too many'),
    );
  });

  it('saves multiple files with unique names', async () => {
    const { saveUploadedImages } = await import('../dist/routes/image-upload.js');

    const files = [createMockFile('a.png', 'image/png', png), createMockFile('b.jpg', 'image/jpeg', jpeg)];
    const saved = await saveUploadedImages(files, uploadDir);

    assert.equal(saved.length, 2);
    assert.notEqual(saved[0].absPath, saved[1].absPath);

    const diskFiles = await readdir(uploadDir);
    assert.equal(diskFiles.length, 2);
  });

  it('uses MIME extension, ignores malicious filename (regression: XSS via .html)', async () => {
    const { saveUploadedImages } = await import('../dist/routes/image-upload.js');

    const fakeFile = createMockFile('evil.html', 'image/png', png);
    const saved = await saveUploadedImages([fakeFile], uploadDir);

    assert.equal(saved.length, 1);
    assert.ok(saved[0].absPath.endsWith('.png'), `expected .png, got ${saved[0].absPath}`);
    assert.ok(saved[0].urlPath.endsWith('.png'), `expected .png URL, got ${saved[0].urlPath}`);
  });
});

describe('extractImagePaths', () => {
  it('uses packages/api/uploads as the default upload dir regardless of cwd', async () => {
    const { getDefaultUploadDir } = await import('../dist/utils/upload-paths.js');

    const dir = getDefaultUploadDir();
    assert.ok(
      dir.replaceAll('\\', '/').endsWith('/packages/api/uploads'),
      `expected default upload dir to end with /packages/api/uploads, got ${dir}`,
    );
  });

  it('extracts absolute paths from /uploads/ URLs', async () => {
    const { extractImagePaths } = await import('../dist/domains/cats/services/agents/providers/image-paths.js');

    const blocks = [
      { type: 'text', text: 'hello' },
      { type: 'image', url: '/uploads/1234-abcd.png' },
      { type: 'image', url: '/uploads/5678-efgh.jpg' },
    ];

    const paths = extractImagePaths(blocks);
    assert.equal(paths.length, 2);
    assert.ok(paths[0].endsWith('1234-abcd.png'));
    assert.ok(paths[1].endsWith('5678-efgh.jpg'));
  });

  it('returns empty array for undefined contentBlocks', async () => {
    const { extractImagePaths } = await import('../dist/domains/cats/services/agents/providers/image-paths.js');
    assert.deepEqual(extractImagePaths(undefined), []);
  });

  it('ignores non-image blocks', async () => {
    const { extractImagePaths } = await import('../dist/domains/cats/services/agents/providers/image-paths.js');

    const blocks = [
      { type: 'text', text: 'hello' },
      { type: 'code', language: 'js', code: 'x=1' },
    ];
    assert.deepEqual(extractImagePaths(blocks), []);
  });

  it('uses custom uploadDir when provided (regression: env vs opts mismatch)', async () => {
    const { extractImagePaths } = await import('../dist/domains/cats/services/agents/providers/image-paths.js');
    const { resolve } = await import('node:path');

    const blocks = [{ type: 'image', url: '/uploads/test.png' }];
    const paths = extractImagePaths(blocks, '/custom/upload/dir');
    assert.equal(paths.length, 1);
    assert.equal(paths[0], resolve('/custom/upload/dir', 'test.png'));
  });
});

describe('contentBlocks in GET /api/messages', () => {
  let app;
  let messageStore;

  beforeEach(async () => {
    const { MessageStore } = await import('../dist/domains/cats/services/stores/ports/MessageStore.js');
    const { InvocationRegistry } = await import(
      '../dist/domains/cats/services/agents/invocation/InvocationRegistry.js'
    );
    const { ThreadStore } = await import('../dist/domains/cats/services/stores/ports/ThreadStore.js');
    const { messagesRoutes } = await import('../dist/routes/messages.js');

    messageStore = new MessageStore();
    app = Fastify();
    await app.register(messagesRoutes, {
      registry: new InvocationRegistry(),
      messageStore,
      socketManager: { broadcastAgentMessage: () => {} },
      threadStore: new ThreadStore(),
    });
    await app.ready();
  });

  afterEach(async () => {
    if (app) await app.close();
  });

  it('returns contentBlocks when present', async () => {
    messageStore.append(
      canonicalTestMessageInput({
        userId: 'default-user',
        catId: null,
        content: 'check this image',
        contentBlocks: [
          { type: 'text', text: 'check this image' },
          { type: 'image', url: '/uploads/test.png' },
        ],
        mentions: ['opus'],
        timestamp: 1000,
      }),
    );

    const res = await app.inject({ method: 'GET', url: '/api/messages' });
    const body = JSON.parse(res.body);
    assert.equal(body.messages.length, 1);
    assert.ok(body.messages[0].contentBlocks);
    assert.equal(body.messages[0].contentBlocks.length, 2);
    assert.equal(body.messages[0].contentBlocks[0].type, 'text');
    assert.equal(body.messages[0].contentBlocks[1].type, 'image');
  });

  it('omits contentBlocks when not present', async () => {
    messageStore.append(
      canonicalTestMessageInput({
        userId: 'default-user',
        catId: null,
        content: 'text only',
        mentions: [],
        timestamp: 1000,
      }),
    );

    const res = await app.inject({ method: 'GET', url: '/api/messages' });
    const body = JSON.parse(res.body);
    assert.equal(body.messages.length, 1);
    assert.equal(body.messages[0].contentBlocks, undefined);
  });
});

describe('multipart image target routing', () => {
  let app;
  let uploadDir;
  let messageStore;
  let invocationQueue;
  const broadcastedAgentMessages = [];

  beforeEach(async () => {
    uploadDir = await mkdtemp(join(tmpdir(), 'cat-cafe-image-target-'));
    broadcastedAgentMessages.length = 0;

    const { InvocationQueue } = await import('../dist/domains/cats/services/agents/invocation/InvocationQueue.js');
    const { MessageStore } = await import('../dist/domains/cats/services/stores/ports/MessageStore.js');
    const { InvocationRegistry } = await import(
      '../dist/domains/cats/services/agents/invocation/InvocationRegistry.js'
    );
    const { InvocationRecordStore } = await import(
      '../dist/domains/cats/services/stores/ports/InvocationRecordStore.js'
    );
    const { messagesRoutes } = await import('../dist/routes/messages.js');

    messageStore = new MessageStore();
    invocationQueue = new InvocationQueue();
    const mockRouter = {
      previewTargets: async () => ({ targetCats: [], reason: { kind: 'default_cat' } }),
      async resolveTargetsAndIntent() {
        return {
          targetCats: ['opus'],
          routing_warnings: [],
          intent: { intent: 'execute', explicit: false, promptTags: [] },
        };
      },
    };

    app = Fastify();
    await app.register(messagesRoutes, {
      registry: new InvocationRegistry(),
      messageStore,
      socketManager: {
        broadcastAgentMessage: (msg) => {
          broadcastedAgentMessages.push(msg);
        },
        broadcastToRoom: () => {},
        emitToUser: () => {},
      },
      router: mockRouter,
      invocationRecordStore: new InvocationRecordStore(),
      invocationQueue,
      queueProcessor: { async requestDrain() {} },
      uploadDir,
    });
    await app.ready();
  });

  afterEach(async () => {
    if (app) await app.close();
    if (uploadDir) console.log('retained own upload fixture:', uploadDir);
  });

  const sendImageMessage = () => {
    const boundary = '----cat-cafe-test-boundary';
    const payload = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="content"\r\n\r\n请看图\r\n`),
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="images"; filename="clip.png"\r\nContent-Type: image/png\r\n\r\n`,
      ),
      png,
      Buffer.from('\r\n'),
      Buffer.from(`--${boundary}--\r\n`),
    ]);
    return app.inject({
      method: 'POST',
      url: '/api/messages',
      headers: {
        'content-type': `multipart/form-data; boundary=${boundary}`,
        'x-cat-cafe-user': 'alice',
      },
      payload,
    });
  };

  it('returns the stored upload URLs and time so the sender can replace its local preview', async () => {
    const res = await sendImageMessage();

    assert.equal(res.statusCode, 202);
    const body = res.json();
    const stored = messageStore.getById(body.userMessageId);
    assert.ok(stored, 'the user message is stored');
    assert.deepEqual(body.userMessage, {
      id: stored.id,
      timestamp: stored.timestamp,
      contentBlocks: stored.contentBlocks,
    });
    assert.ok(
      body.userMessage.contentBlocks.some(
        (block) => block.type === 'image' && /^\/uploads\/[^/]+\.png$/.test(block.url),
      ),
      'the receipt carries the stored upload URL, not a client-local one',
    );
  });

  it('routes multipart image messages to the mentioned cat (not forced to codex)', async () => {
    const res = await sendImageMessage();

    assert.equal(res.statusCode, 202);
    const [entry] = invocationQueue.list('default', 'alice');
    assert.deepEqual(entry.targets, ['opus'], 'image message should retain the resolved target at Queue ingress');
    const stored = await messageStore.getById(JSON.parse(res.body).userMessageId);
    assert.ok(Array.isArray(stored.contentBlocks), 'canonical source message should retain contentBlocks');
    assert.ok(
      stored.contentBlocks.some((block) => block.type === 'image'),
      'canonical source message should retain the image content block for provider admission',
    );
    // No forced-to-codex notice should be broadcast
    const notice = broadcastedAgentMessages.find(
      (m) => m?.type === 'system_info' && typeof m?.content === 'string' && m.content.includes('已自动转交缅因猫'),
    );
    assert.equal(notice, undefined, 'should NOT broadcast forced-to-codex notice');
  });
});

// --- Test Helpers ---

function createMockFile(filename, mimetype, buffer) {
  return {
    filename,
    mimetype,
    toBuffer: async () => buffer,
  };
}
