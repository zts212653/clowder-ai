import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import test from 'node:test';
import {
  createMemberGatewayHandler,
  type MemberGatewayDeps,
  MemberGatewaySurfaceReplacedError,
} from '../src/member-gateway.js';

function createMockRequest(url: string): IncomingMessage {
  const req = new EventEmitter() as IncomingMessage & { aborted: boolean };
  req.method = 'POST';
  req.url = url;
  req.aborted = false;
  req.headers = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    'x-invocation-id': 'inv-1',
    'x-callback-token': 'tok-1',
    'x-mcp-connection-id': 'conn-1',
  };
  req.socket = { remoteAddress: '127.0.0.1' } as IncomingMessage['socket'];
  return req;
}

function createMockResponse() {
  const res = new EventEmitter() as ServerResponse & {
    statusCode: number;
    headersSent: boolean;
    writableEnded: boolean;
    _headers: Record<string, unknown>;
    _body: string;
  };
  res.statusCode = 0;
  res.headersSent = false;
  res.writableEnded = false;
  res._headers = {};
  res._body = '';
  res.writeHead = ((status: number, headers?: Record<string, unknown>) => {
    res.statusCode = status;
    res.headersSent = true;
    if (headers) Object.assign(res._headers, headers);
    return res;
  }) as ServerResponse['writeHead'];
  res.end = ((chunk?: string | Uint8Array) => {
    if (chunk !== undefined) res._body += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    res.writableEnded = true;
    res.emit('finish');
    return res;
  }) as ServerResponse['end'];
  return res;
}

function baseDeps(overrides: Partial<MemberGatewayDeps> = {}): MemberGatewayDeps {
  return {
    verify: async () => ({
      ok: true,
      context: {
        invocationId: 'inv-1',
        callbackToken: 'tok-1',
        catId: 'cat-1',
        userId: 'user-1',
        threadId: 'thread-1',
        apiBaseUrl: 'http://127.0.0.1:1',
        toolsetEnv: {},
        sharedContext: {
          v: 1,
          deploymentId: 'test',
          workspaceRoot: '/tmp',
          capabilityRoot: '/tmp',
          dataDir: '/tmp',
          allowedWorkspaceDirs: ['/tmp'],
          families: [],
        },
      },
    }),
    resolveFamilies: () => [],
    ...overrides,
  };
}

test('createMemberGatewayHandler returns HTTP 409 surface_replaced when createMcpServer reports activation replacement', async () => {
  const warnings: Array<{ payload: Record<string, unknown>; message: string }> = [];
  const handler = createMemberGatewayHandler(
    baseDeps({
      createMcpServer: async () => {
        throw new MemberGatewaySurfaceReplacedError('internal secret=should-not-echo');
      },
      log: { warn: (payload, message) => warnings.push({ payload, message }) },
    }),
  );
  const req = createMockRequest('/api/plugin-mcp/instance/ordinary?shared=1&activation=stale-rev');
  const res = createMockResponse();
  await handler(req, res, { jsonrpc: '2.0', id: 1, method: 'tools/list' });

  assert.equal(res.statusCode, 409);
  const body = JSON.parse(res._body);
  assert.equal(body.error, 'surface_replaced');
  assert.equal(typeof body.message, 'string');
  assert.ok(!res._body.includes('should-not-echo'), 'must return static host payload without echoing exception text');
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].payload.reason, 'surface_replaced');
});

test('createMemberGatewayHandler returns HTTP 409 surface_replaced when server.connect or resolveFamilies reports activation replacement', async () => {
  let closed = 0;
  const connectHandler = createMemberGatewayHandler(
    baseDeps({
      createMcpServer: async () => ({
        connect: async () => {
          throw new MemberGatewaySurfaceReplacedError();
        },
        close: async () => {
          closed++;
        },
      }),
    }),
  );
  const res1 = createMockResponse();
  await connectHandler(createMockRequest('/api/plugin-mcp/instance/ordinary?shared=1&activation=stale'), res1, {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/list',
  });
  assert.equal(res1.statusCode, 409);
  assert.equal(JSON.parse(res1._body).error, 'surface_replaced');
  assert.equal(closed, 1, 'server must still be closed when connect rejects with surface_replaced');

  const familyHandler = createMemberGatewayHandler(
    baseDeps({
      resolveFamilies: async () => {
        throw new MemberGatewaySurfaceReplacedError();
      },
    }),
  );
  const res2 = createMockResponse();
  await familyHandler(createMockRequest('/mcp?shared=1'), res2, {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/list',
  });
  assert.equal(res2.statusCode, 409);
  assert.equal(JSON.parse(res2._body).error, 'surface_replaced');
});

test('createMemberGatewayHandler preserves HTTP 500 surface_unavailable for genuine and spoofed factory errors', async () => {
  for (const thrown of [
    new Error('provider secret=sk-live-123'),
    Object.assign(new Error('spoofed secret=sk-live-456'), { statusCode: 409, code: 'surface_replaced' }),
  ]) {
    const handler = createMemberGatewayHandler(
      baseDeps({
        createMcpServer: async () => {
          throw thrown;
        },
      }),
    );
    const res = createMockResponse();
    await handler(createMockRequest('/api/plugin-mcp/instance/ordinary?shared=1&activation=rev'), res, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
    });
    assert.equal(res.statusCode, 500);
    assert.deepEqual(JSON.parse(res._body), { error: 'surface_unavailable' });
    assert.ok(!res._body.includes('sk-live-'));
  }
});
