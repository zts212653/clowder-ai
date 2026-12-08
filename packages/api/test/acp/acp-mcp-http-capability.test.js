import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { captureSessionMcpServers } from '../../dist/domains/cats/services/agents/providers/acp/acp-session-env.js';
import { scriptedAcpMember } from '../helpers/configured-acp-member.js';

const callback = (credentialFile) => ({
  CAT_CAFE_API_URL: 'http://127.0.0.1:59999',
  CAT_CAFE_INVOCATION_ID: 'A',
  CAT_CAFE_CALLBACK_TOKEN: 'owned-A',
  CAT_CAFE_CREDENTIAL_FILE: credentialFile,
  CAT_CAFE_MCP_TRANSPORT: 'shared',
});
const managedServer = () => ({
  name: 'cat-cafe-collab',
  command: process.execPath,
  args: [fileURLToPath(new URL('../../../mcp-server/dist/collab.js', import.meta.url))],
  env: [],
});

async function newSessionServers(capabilities, credentialFile) {
  let captured;
  const client = {
    recentCapacitySignal: null,
    agentCapabilities: capabilities,
    onCapacity() {},
    offCapacity() {},
    clearRecentCapacitySignal() {},
    setSessionPermissionHandler() {},
    setSessionRequestHandler() {},
    async newSession(_cwd, mcpServers) {
      captured = mcpServers;
      return { sessionId: 'http-capability-fixture', configOptions: [] };
    },
    async *promptStream(sessionId) {
      yield {
        sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } },
      };
      return 'end_turn';
    },
  };
  const service = scriptedAcpMember({
    config: { id: 'http-capability-fixture', clientId: 'acp', defaultModel: '' },
    projectRoot: process.cwd(),
    client,
  });
  const output = await Array.fromAsync(
    service.invoke('fixture', {
      callbackEnv: callback(credentialFile),
      frozenAcpMcpServers: captureSessionMcpServers([managedServer()]),
    }),
  );
  assert.ok(
    output.some((m) => m.type === 'text'),
    JSON.stringify(output),
  );
  await service.stop();
  assert.ok(captured, 'the service must create a session');
  return captured;
}

test('ACP service keeps managed MCP on stdio when the client advertises http:false', async () => {
  // The credential file is session-scoped and need not exist yet; stdio
  // materialization only needs its path to become the file-authoritative env.
  const [server] = await newSessionServers(
    { mcpCapabilities: { http: false, sse: false } },
    join(tmpdir(), 'acp-http-capability-turn.json'),
  );
  assert.equal(server.type, undefined);
  assert.equal(server.command, process.execPath);
  assert.equal(
    server.env.find(({ name }) => name === 'CAT_CAFE_INVOCATION_ID'),
    undefined,
  );
});

test('ACP service still materializes HTTP for a client that advertises no capabilities', async () => {
  const root = mkdtempSync(join(tmpdir(), 'acp-http-capability-'));
  try {
    const file = join(root, 'turn.json');
    writeFileSync(file, JSON.stringify({ invocationId: 'A', callbackToken: 'owned-A' }), { mode: 0o600 });
    const [server] = await newSessionServers(undefined, file);
    assert.equal(server.type, 'http');
    assert.equal(server.command, undefined);
    assert.equal(
      Object.fromEntries(server.headers.map(({ name, value }) => [name, value]))['x-callback-token'],
      'owned-A',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
