import assert from 'node:assert/strict';
import http from 'node:http';
import { afterEach, describe, it } from 'node:test';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import WebSocket from 'ws';

describe('HTTP response compression and Socket.IO frame compression', () => {
  let app;
  let httpServer;
  let socketManager;

  afterEach(async () => {
    if (socketManager) {
      socketManager.close();
      socketManager = undefined;
    }
    if (httpServer) {
      await new Promise((resolve) => httpServer.close(() => resolve(undefined)));
      httpServer = undefined;
    }
    if (app) {
      await app.close();
      app = undefined;
    }
  });

  async function bootServer() {
    const { createApiServer } = await import('../dist/infrastructure/api-server.js');
    app = createApiServer();

    const largePayload = {
      threads: Array.from({ length: 60 }, (_, index) => ({
        id: `thread_${index}`,
        title: `Mobile first-screen compression test thread ${index}`,
        projectPath: '/home/user/cat-cafe',
        participants: ['gemini-neon', 'sonnet', 'opus55'],
        lastActiveAt: 1795613000000 - index * 1000,
      })),
    };

    app.get('/test/large-json', async (_request, reply) => {
      reply.header('vary', 'Origin');
      reply.header('etag', '"compression-etag-v1"');
      return largePayload;
    });

    app.get('/test/small-json', async () => ({ ok: true, size: 'tiny' }));

    app.get('/test/no-transform', async (_request, reply) => {
      reply.header('cache-control', 'private, no-transform');
      return largePayload;
    });

    app.get('/test/binary', async (_request, reply) => {
      reply.type('application/octet-stream');
      return Buffer.alloc(4096, 0x41);
    });

    app.get('/test/sse', async (_request, reply) => {
      reply.type('text/event-stream');
      return `data: ${'hello '.repeat(400)}\n\n`;
    });

    app.get('/test/not-modified', async (_request, reply) => {
      return reply.code(304).send();
    });

    await app.ready();
    return { app, largePayload };
  }

  it('compresses JSON >= 1024 bytes with br when accepted, sets Vary, and preserves ETag', async () => {
    const { app, largePayload } = await bootServer();
    const rawLength = Buffer.byteLength(JSON.stringify(largePayload));

    const res = await app.inject({
      method: 'GET',
      url: '/test/large-json',
      headers: { 'accept-encoding': 'gzip, deflate, br' },
    });

    assert.equal(res.statusCode, 200);
    assert.equal(res.headers['content-encoding'], 'br');
    assert.equal(res.headers.etag, '"compression-etag-v1"');
    assert.match(String(res.headers.vary ?? ''), /Origin/i);
    assert.match(String(res.headers.vary ?? ''), /Accept-Encoding/i);
    assert.ok(
      res.rawPayload.byteLength < rawLength / 2,
      `expected br compression < 50% raw, got ${res.rawPayload.byteLength}/${rawLength}`,
    );
    assert.deepEqual(JSON.parse(brotliDecompressSync(res.rawPayload).toString('utf8')), largePayload);
  });

  it('falls back to gzip when br is rejected or absent', async () => {
    const { app, largePayload } = await bootServer();

    const res = await app.inject({
      method: 'GET',
      url: '/test/large-json',
      headers: { 'accept-encoding': 'br;q=0, gzip;q=0.8' },
    });

    assert.equal(res.statusCode, 200);
    assert.equal(res.headers['content-encoding'], 'gzip');
    assert.deepEqual(JSON.parse(gunzipSync(res.rawPayload).toString('utf8')), largePayload);
  });

  it('does not compress small payloads below 1024 bytes', async () => {
    const { app } = await bootServer();

    const res = await app.inject({
      method: 'GET',
      url: '/test/small-json',
      headers: { 'accept-encoding': 'br, gzip' },
    });

    assert.equal(res.statusCode, 200);
    assert.equal(res.headers['content-encoding'], undefined);
    assert.deepEqual(JSON.parse(res.body), { ok: true, size: 'tiny' });
  });

  it('skips compression for binary, SSE, no-transform, 304, and HEAD responses', async () => {
    const { app } = await bootServer();

    const [binaryRes, sseRes, noTransformRes, notModifiedRes, headRes] = await Promise.all([
      app.inject({ method: 'GET', url: '/test/binary', headers: { 'accept-encoding': 'br, gzip' } }),
      app.inject({ method: 'GET', url: '/test/sse', headers: { 'accept-encoding': 'br, gzip' } }),
      app.inject({ method: 'GET', url: '/test/no-transform', headers: { 'accept-encoding': 'br, gzip' } }),
      app.inject({ method: 'GET', url: '/test/not-modified', headers: { 'accept-encoding': 'br, gzip' } }),
      app.inject({ method: 'HEAD', url: '/test/large-json', headers: { 'accept-encoding': 'br, gzip' } }),
    ]);

    assert.equal(binaryRes.headers['content-encoding'], undefined);
    assert.equal(sseRes.headers['content-encoding'], undefined);
    assert.equal(noTransformRes.headers['content-encoding'], undefined);
    assert.equal(notModifiedRes.statusCode, 304);
    assert.equal(notModifiedRes.headers['content-encoding'], undefined);
    assert.equal(headRes.headers['content-encoding'], undefined);
  });

  it('skips compression for watcher tool callback tickets so completeWatcherToolCallback still receives the JSON string', async () => {
    const { createApiServer } = await import('../dist/infrastructure/api-server.js');
    const { registerCallbackAuthHook } = await import('../dist/routes/callback-auth-prehandler.js');
    const completed = [];
    const registry = {
      verify: async () => ({ valid: false }),
      completeWatcherToolCallback: async (invocationId, callId, response) => {
        completed.push({ invocationId, callId, statusCode: response.statusCode, body: response.body });
      },
    };
    app = createApiServer();
    registerCallbackAuthHook(app, registry, {});
    app.addHook('onRequest', async (req) => {
      req.watcherToolTicket = { invocationId: 'inv-1', callId: 'call-1' };
    });
    const bodyObj = { pad: 'x'.repeat(4000) };
    const expectedRaw = JSON.stringify(bodyObj);
    app.get('/probe-watcher', async () => bodyObj);
    await app.ready();

    for (const acceptEncoding of ['gzip, deflate', 'br']) {
      completed.length = 0;
      const res = await app.inject({
        method: 'GET',
        url: '/probe-watcher',
        headers: { 'accept-encoding': acceptEncoding },
      });
      assert.equal(res.statusCode, 200);
      assert.equal(res.headers['content-encoding'], undefined);
      assert.equal(completed.length, 1, `expected completeWatcherToolCallback once for ${acceptEncoding}`);
      assert.equal(completed[0].body, expectedRaw);
    }
  });

  it('enables Socket.IO perMessageDeflate and httpCompression with 1024B threshold and negotiates deflate on upgrade', async () => {
    const { SocketManager } = await import('../dist/infrastructure/websocket/SocketManager.js');
    httpServer = http.createServer((_req, res) => {
      res.statusCode = 404;
      res.end();
    });
    socketManager = new SocketManager(httpServer);

    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve(undefined)));
    const address = httpServer.address();
    assert.ok(address && typeof address === 'object');

    const ioOpts = socketManager.getIO().opts;
    assert.deepEqual(ioOpts.perMessageDeflate, { threshold: 1024 });
    assert.deepEqual(ioOpts.httpCompression, { threshold: 1024 });

    const negotiatedExtensions = await new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${address.port}/socket.io/?EIO=4&transport=websocket`, {
        perMessageDeflate: true,
      });
      ws.once('upgrade', (response) => {
        const ext = response.headers['sec-websocket-extensions'] ?? '';
        ws.close();
        resolve(String(ext));
      });
      ws.once('error', reject);
    });

    assert.match(negotiatedExtensions, /permessage-deflate/i);
  });
});
