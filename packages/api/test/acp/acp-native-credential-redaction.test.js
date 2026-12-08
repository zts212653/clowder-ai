import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { AcpAgentService } from '../../dist/domains/cats/services/agents/providers/acp/AcpAgentService.js';
import { AcpClient } from '../../dist/domains/cats/services/agents/providers/acp/AcpClient.js';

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

test(`ACP stdio preserves the active session while redacting a configured token from model text`, async (t) => {
  const client = await stdioClient(t, false);
  const events = await Array.fromAsync(client.promptStream(sessionId, 'safe fixture prompt', { timeoutMs: 1000 }));
  assert.equal(events.length, 1);
  assert.equal(events[0].sessionId, sessionId);
  assert.match(events[0].update.content.text, /fixture echo/);
  assert.ok(!events[0].update.content.text.includes(secret), 'configured token escaped in native update');
});
test(`ACP stdio keeps JSON-RPC error context without exposing an echoed token to AgentMessage`, async (t) => {
  const client = await stdioClient(t, true);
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
