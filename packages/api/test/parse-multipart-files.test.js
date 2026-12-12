import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import sharp from 'sharp';
import './helpers/setup-cat-registry.js';
const png = await sharp({ create: { width: 2, height: 2, channels: 4, background: 'red' } })
  .png()
  .toBuffer();

describe('parseMultipart with mixed image + file attachments', () => {
  let uploadDir;

  beforeEach(async () => {
    uploadDir = await mkdtemp(join(tmpdir(), 'cat-cafe-parse-multipart-'));
  });

  afterEach(async () => {
    if (uploadDir) await rm(uploadDir, { recursive: true, force: true });
  });

  it('routes image/* to ImageContent and other files to FileContent', async () => {
    const { parseMultipart } = await import('../dist/routes/parse-multipart.js');

    const parts = [
      { type: 'field', fieldname: 'content', value: 'check these files' },
      { type: 'field', fieldname: 'threadId', value: 'test-thread' },
      {
        type: 'file',
        fieldname: 'images',
        filename: 'photo.png',
        mimetype: 'image/png',
        toBuffer: async () => png,
      },
      {
        type: 'file',
        fieldname: 'images',
        filename: 'report.pdf',
        mimetype: 'application/pdf',
        toBuffer: async () => Buffer.from('fake-pdf'),
      },
    ];

    const mockRequest = { parts: () => createAsyncIterator(parts) };
    const result = await parseMultipart(mockRequest, uploadDir);

    assert.ok(!('error' in result), `should not return error: ${result.error ?? ''}`);
    assert.equal(result.content, 'check these files');
    assert.equal(result.contentBlocks.length, 3);
    assert.equal(result.contentBlocks[0].type, 'text');
    assert.equal(result.contentBlocks[1].type, 'image');
    assert.equal(result.contentBlocks[2].type, 'file');
    assert.equal(result.contentBlocks[2].fileName, 'report.pdf');
    assert.equal(result.contentBlocks[2].mimeType, 'application/pdf');
    assert.equal(result.contentBlocks[2].fileSize, 'fake-pdf'.length);
  });

  it('carries a bounded UTF-8 text upload through message replay without reopening its URL', async () => {
    const { parseMultipart } = await import('../dist/routes/parse-multipart.js');
    const { projectTextUploads } = await import(
      '../dist/domains/cats/services/agents/routing/context-attachment-prompt.js'
    );
    const { safeParseContentBlocks, safeParseDraftContentBlocks, serializeMessageContentBlocks } = await import(
      '../dist/domains/cats/services/stores/redis/redis-message-parsers.js'
    );
    const { MessageContentsSchema } = await import('@cat-cafe/shared');
    const text = '原文\n"quoted"';
    const files = [
      ['readme.txt', Buffer.from(text)],
      ['binary.txt', Buffer.from([0xff])],
      ['nul.txt', Buffer.from('a\0b')],
      ['wrong.md', Buffer.from('wrong extension')],
      ['large.txt', Buffer.alloc(16 * 1024, 'x')],
    ];
    const parts = [
      { type: 'field', fieldname: 'content', value: 'read it' },
      ...files.map(([filename, buffer]) => ({
        type: 'file',
        fieldname: 'images',
        filename,
        mimetype: 'text/plain',
        toBuffer: async () => buffer,
      })),
    ];
    const result = await parseMultipart({ parts: () => createAsyncIterator(parts) }, uploadDir);
    assert.equal(result.content, 'read it');
    const stored = serializeMessageContentBlocks(result.contentBlocks);
    const raw = JSON.parse(stored);
    assert.equal(raw[1].inlineText, text);
    assert.ok(raw.slice(2).every((file) => file.inlineText === undefined));
    assert.equal(projectTextUploads(MessageContentsSchema.parse(raw)).text, '');
    assert.equal(projectTextUploads(safeParseDraftContentBlocks(stored)).text, '');
    const replay = safeParseContentBlocks(stored);
    assert.equal(JSON.stringify(result.contentBlocks), JSON.stringify(replay));
    assert.equal(JSON.stringify(replay).includes('inlineText'), false);
    assert.equal(projectTextUploads(result.contentBlocks).text, projectTextUploads(replay).text);
    const projected = projectTextUploads(replay);
    assert.deepEqual(projected.blocks, [replay[0], ...replay.slice(2)]);
    assert.ok(projected.text.includes(JSON.stringify({ fileName: 'readme.txt', content: text })));
    assert.ok(!projected.text.includes('/uploads/'));
    assert.equal(replay[1].type, 'file');
    for (const change of [{ inlineText: undefined }, { fileSize: 1 }, { mimeType: 'application/pdf' }]) {
      const invalid = safeParseContentBlocks(JSON.stringify([{ ...raw[1], ...change }]));
      assert.deepEqual(projectTextUploads(invalid), { blocks: invalid, text: '' });
    }
  });

  it('rejects unsupported non-image MIME types', async () => {
    const { parseMultipart } = await import('../dist/routes/parse-multipart.js');

    const parts = [
      { type: 'field', fieldname: 'content', value: 'bad file' },
      {
        type: 'file',
        fieldname: 'images',
        filename: 'evil.exe',
        mimetype: 'application/x-msdownload',
        toBuffer: async () => Buffer.from('bad'),
      },
    ];

    const mockRequest = { parts: () => createAsyncIterator(parts) };
    const result = await parseMultipart(mockRequest, uploadDir);

    assert.ok('error' in result, 'should return error for unsupported MIME');
    assert.ok(result.error.includes('Unsupported'));
  });

  it('handles image-only uploads (backward compat)', async () => {
    const { parseMultipart } = await import('../dist/routes/parse-multipart.js');

    const parts = [
      { type: 'field', fieldname: 'content', value: 'just an image' },
      {
        type: 'file',
        fieldname: 'images',
        filename: 'photo.png',
        mimetype: 'image/png',
        toBuffer: async () => png,
      },
    ];

    const mockRequest = { parts: () => createAsyncIterator(parts) };
    const result = await parseMultipart(mockRequest, uploadDir);

    assert.ok(!('error' in result));
    assert.equal(result.contentBlocks.length, 2);
    assert.equal(result.contentBlocks[0].type, 'text');
    assert.equal(result.contentBlocks[1].type, 'image');
  });

  it('handles file-only uploads (no images)', async () => {
    const { parseMultipart } = await import('../dist/routes/parse-multipart.js');

    const parts = [
      { type: 'field', fieldname: 'content', value: 'just a file' },
      {
        type: 'file',
        fieldname: 'files',
        filename: 'data.json',
        mimetype: 'application/json',
        toBuffer: async () => Buffer.from('{"key":"value"}'),
      },
    ];

    const mockRequest = { parts: () => createAsyncIterator(parts) };
    const result = await parseMultipart(mockRequest, uploadDir);

    assert.ok(!('error' in result));
    assert.equal(result.contentBlocks.length, 2);
    assert.equal(result.contentBlocks[0].type, 'text');
    assert.equal(result.contentBlocks[1].type, 'file');
    assert.equal(result.contentBlocks[1].fileName, 'data.json');
  });

  it('preserves repeated explicit member targets for attachment sends', async () => {
    const { parseMultipart } = await import('../dist/routes/parse-multipart.js');
    const parts = [
      { type: 'field', fieldname: 'content', value: 'targeted attachment context' },
      { type: 'field', fieldname: 'mentions', value: 'opus' },
      { type: 'field', fieldname: 'mentions', value: 'codex' },
    ];

    const result = await parseMultipart({ parts: () => createAsyncIterator(parts) }, uploadDir);

    assert.ok(!('error' in result));
    assert.deepEqual(result.mentions, ['opus', 'codex']);
  });
});

async function* createAsyncIterator(items) {
  for (const item of items) {
    yield item;
  }
}
