import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { parseToolsetEnv, registerCollabToolset, registerFullToolset } from '../dist/server-toolsets.js';

for (const [name, register] of [
  ['full', registerFullToolset],
  ['collab', registerCollabToolset],
]) {
  test(`${name} omits the retired question entry and rejects cached calls`, async () => {
    const server = new McpServer({ name: `retirement-${name}`, version: '1' });
    register(server, parseToolsetEnv({}));
    const client = new Client({ name: 'retirement-consumer', version: '1' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const names = (await client.listTools()).tools.map((tool) => tool.name);
      assert(!names.includes('cat_cafe_request_user_input')); // mcp-cutover-negative-reference: absence
      assert(names.includes('cat_cafe_manage_conversation_decision'));
      const result = await client.callTool({
        name: 'cat_cafe_request_user_input', // mcp-cutover-negative-reference: rejection
        arguments: {
          questions: [{ header: 'Choice', question: 'Continue?', options: [{ label: 'Yes' }, { label: 'No' }] }],
        },
      });
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, /not found/i);
    } finally {
      await client.close();
      await server.close();
    }
  });
}

test('a stale named tool policy fails closed at startup', () => {
  const retired = 'cat_cafe_request_user_input'; // mcp-cutover-negative-reference: rejection
  assert.throws(
    () => parseToolsetEnv({ CAT_CAFE_ALLOWED_TOOL_NAMES: JSON.stringify([retired]) }),
    /Invalid watcher tool surface/,
  );
});
