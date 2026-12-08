import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:http';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { AcpAgentService } from '../../dist/domains/cats/services/agents/providers/acp/AcpAgentService.js';
import { AcpClient } from '../../dist/domains/cats/services/agents/providers/acp/AcpClient.js';
import { AcpHttpStreamClient } from '../../dist/domains/cats/services/agents/providers/acp/AcpHttpStreamClient.js';

const secret = 'fixture-only-value-this-does-not-belong-to-any-provider';
const preparedEnv = { OPENAI_API_KEY: secret };
const sessionId = 'session-fixture';
const update = (id) => ({
  jsonrpc: '2.0',
  method: 'session/update',
  params: {
    sessionId: id,
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `fixture echo ${secret}` } },
  },
});
function turnReply(id, failure) {
  if (failure) {
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32001, message: `fixture prompt error ${secret}`, data: { error: `detail ${secret}` } },
    };
  }
  return { jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } };
}
function streamFrames(id, failure) {
  return [update('foreign-session'), update(sessionId), turnReply(id, failure)]
    .map((frame) => JSON.stringify(frame) + '\n')
    .join('');
}
const config = () => ({ command: 'fixture-not-executable', args: [], cwd: process.cwd(), preparedEnv });

async function stdioClient(t, failure) {
  const emitter = new EventEmitter();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  stdin.on('data', (bytes) => {
    const request = JSON.parse(String(bytes));
    setImmediate(() => {
      if (request.method === 'session/prompt') {
        stdout.write(streamFrames(request.id, failure));
      } else if (request.method === 'initialize' || request.method === 'session/new') {
        const result =
          request.method === 'initialize'
            ? {
                protocolVersion: 1,
                agentCapabilities: {},
                agentInfo: { name: 'fixture', title: 'Fixture', version: '1' },
              }
            : { sessionId };
        stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\n');
      }
    });
  });
  const client = new AcpClient({
    ...config(),
    spawnFn: () => Object.assign(emitter, { stdin, stdout, stderr, killed: false }),
  });
  t.after(async () => {
    emitter.emit('exit', 0, null);
    await client.close();
    stdout.end();
    stderr.end();
  });
  await client.initialize();
  return client;
}

function httpClient(t, failure) {
  const client = new AcpHttpStreamClient(config());
  client.child = { killed: false };
  client.port = 1;
  client.baseUrl = 'http://fixture.invalid/';
  client.newSession = async () => ({ sessionId });
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const request = JSON.parse(init.body);
    assert.equal(request.method, 'session/prompt');
    if (failure === 'http-status') return new Response(`fixture HTTP error ${secret}`, { status: 502 });
    return new Response(streamFrames(request.id, failure));
  });
  return client;
}

for (const [name, createClient] of [
  ['stdio', stdioClient],
  ['HTTP', httpClient],
]) {
  test(`ACP ${name} preserves the active session while redacting a configured token from model text`, async (t) => {
    const client = await createClient(t, false);
    const events = await Array.fromAsync(client.promptStream(sessionId, 'safe fixture prompt', { timeoutMs: 1000 }));
    assert.equal(events.length, 1);
    assert.equal(events[0].sessionId, sessionId);
    assert.match(events[0].update.content.text, /fixture echo/);
    assert.ok(!events[0].update.content.text.includes(secret), 'configured token escaped in native update');
  });
  test(`ACP ${name} keeps JSON-RPC error context without exposing an echoed token to AgentMessage`, async (t) => {
    const client = await createClient(t, true);
    const service = new AcpAgentService({
      catId: 'acp-fixture',
      projectRoot: process.cwd(),
      providerName: 'acp',
      modelName: 'fixture',
      mcpSupport: false,
      mcpServers: [],
      poolKey: { projectPath: process.cwd(), providerProfile: 'fixture' },
      pool: { acquire: async () => ({ client, release() {} }), rememberSession() {} },
    });
    const messages = await Array.fromAsync(service.invoke('safe fixture prompt'));
    const error = messages.find((message) => message.type === 'error');
    assert.match(error?.error, /fixture prompt error/);
    assert.match(error.error, /detail/);
    assert.ok(!error.error.includes(secret), 'configured token escaped in user-visible AgentMessage.error');
  });
}
test('ACP HTTP status errors preserve status and hide a configured token from the response body', async (t) => {
  const client = httpClient(t, 'http-status');
  await assert.rejects(Array.fromAsync(client.promptStream(sessionId, 'safe fixture prompt')), (error) => {
    assert.match(error.message, /ACP HTTP 502: fixture HTTP error/);
    assert.ok(!error.message.includes(secret), 'configured token escaped in HTTP transport error');
    return true;
  });
});

test('ACP HTTP permission response errors hide an echoed token from the loopback response body', async (t) => {
  const server = createServer((_request, response) => {
    response.writeHead(502);
    response.end(`fixture response rejected ${secret}`);
  });
  server.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const client = new AcpHttpStreamClient(config());
  client.port = address.port;
  client.baseUrl = `http://127.0.0.1:${address.port}/`;
  await assert.rejects(client.sendAgentResponse({ jsonrpc: '2.0', id: 'fixture-permission', result: {} }), (error) => {
    assert.match(error.message, /ACP HTTP agent response 502: fixture response rejected/);
    assert.ok(!error.message.includes(secret), 'configured token escaped in HTTP permission response error');
    return true;
  });
});
