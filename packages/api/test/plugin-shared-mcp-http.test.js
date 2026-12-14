import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  InitializeRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { guardPluginToolsListTransport } from '../dist/routes/plugin-shared-mcp.js';
import { sharedPluginFixture } from './helpers/shared-plugin-mcp-fixture.js';

test('a dynamic shared factory relays discovery and calls to a loopback MCP upstream', async (t) => {
  const methods = [];
  const tool = { name: 'upstream_tool', inputSchema: { type: 'object' } };
  const upstream = createServer(async (req, res) => {
    assert.equal(req.url, '/mcp');
    assert.equal(req.method, 'POST');
    const { id, method, params } = JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString('utf8'));
    methods.push(method);
    const results = {
      initialize: {
        protocolVersion: params?.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: 'fixture', version: '1' },
      },
      'tools/list': { tools: [tool] },
      'tools/call': { content: [{ type: 'text', text: params?.arguments?.text }] },
    };
    res
      .writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify({ jsonrpc: '2.0', id, result: results[method] }));
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => upstream.close(resolve)));
  const dynamic = (client) => {
    const server = new Server({ name: 'fixture', version: '1' }, { capabilities: { tools: {} } });
    server.setRequestHandler(InitializeRequestSchema, (req) => client.invoke(req.method, req.params));
    server.setRequestHandler(ListToolsRequestSchema, (req) => client.invoke(req.method, req.params));
    server.setRequestHandler(CallToolRequestSchema, (req) => client.invoke(req.method, req.params));
    return server;
  };
  const f = await sharedPluginFixture('fixture', { ordinary: dynamic }, async (method, _context, _projects, params) => {
    const response = await fetch(`http://127.0.0.1:${upstream.address().port}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    return (await response.json()).result;
  });
  t.after(() => f.close());
  const target = await f.path();
  const initialized = await f.rpc('a', target, 'initialize', {
    protocolVersion: '2025-11-25',
    capabilities: {},
    clientInfo: { name: 'fixture', version: '1' },
  });
  assert.equal(initialized.body.result.protocolVersion, '2025-11-25');
  assert.deepEqual((await f.rpc('a', target)).body.result.tools, [tool]);
  assert.deepEqual(
    (await f.rpc('a', target, 'tools/call', { name: tool.name, arguments: { text: 'roundtrip' } })).body.result.content,
    [{ type: 'text', text: 'roundtrip' }],
  );
  assert.deepEqual(methods, ['initialize', 'tools/list', 'tools/call']);
});

test('a Collective installation without a binding projection keeps shared HTTP access until deactivation', async (t) => {
  const f = await sharedPluginFixture('official.collective-connector');
  t.after(() => f.close());
  const path = await f.path();
  const response = await f.rpc('a', path, 'tools/call', { name: 'ordinary', arguments: {} });
  assert.equal(response.status, 200, response.text);
  assert.notEqual(response.body.result.isError, true);
  assert.equal(f.calls.length, 1);
  f.actions.deactivate('instance');
  assert.notEqual((await f.rpc('a', path, 'tools/call', { name: 'ordinary', arguments: {} })).status, 200);
  assert.equal(f.calls.length, 1);
});

test('dynamic tools/list rejects malformed input and output schemas with reused IDs', async (t) => {
  const dynamic = (client) => {
    const tools = new Server({ name: 'dynamic-fixture', version: '1' }, { capabilities: { tools: {} } });
    tools.setRequestHandler(ListToolsRequestSchema, async () => client.invoke('fixture.tools.list', {}));
    return tools;
  };
  const schema = { $id: 'urn:fixture:tool-schema', type: 'object' };
  const valid = { name: 'fixture_tool', inputSchema: schema };
  let tool = valid;
  const f = await sharedPluginFixture('fixture', { ordinary: dynamic }, async () => ({ tools: [tool] }));
  t.after(() => f.close());
  const path = await f.path();
  assert.deepEqual((await f.rpc('a', path, 'tools/list')).body.result.tools, [valid]);
  const malformed = { ...schema, properties: { value: { type: 'string', pattern: '[' } } };
  for (const field of ['inputSchema', 'outputSchema']) {
    tool = { ...valid, [field]: malformed };
    const response = await f.rpc('a', path, 'tools/list');
    assert.equal(response.status, 200);
    assert.deepEqual(response.body.error, { code: -32603, message: 'Plugin MCP tool schema invalid' });
    assert.equal(response.body.result, undefined);
  }
});

test('the dynamic tools/list guard preserves same-ID response tracking and resets it on close', async () => {
  const outgoing = [];
  const transport = guardPluginToolsListTransport({
    start: async () => {},
    send: async (message) => outgoing.push(message),
    close: async () => {},
  });
  transport.onmessage = () => {};
  transport.onmessage({ jsonrpc: '2.0', id: 'same-id', method: 'tools/list' });
  await transport.send({ jsonrpc: '2.0', id: 'same-id', method: 'sampling/createMessage' });
  await transport.send({
    jsonrpc: '2.0',
    id: 'same-id',
    result: {
      tools: [
        {
          name: 'invalid',
          inputSchema: { type: 'object', properties: { value: { type: 'string', pattern: '[' } } },
        },
      ],
    },
  });
  assert.equal(outgoing[0].method, 'sampling/createMessage');
  assert.equal(outgoing[1].error.code, -32603);

  transport.onmessage({ jsonrpc: '2.0', id: 'pending-list', method: 'tools/list' });
  await transport.close();
  await transport.start();
  transport.onmessage({ jsonrpc: '2.0', id: 'pending-list', method: 'tools/call' });
  const callResponse = { jsonrpc: '2.0', id: 'pending-list', result: { content: [] } };
  await transport.send(callResponse);
  assert.equal(outgoing[2], callResponse);
});

test('HTTP uses canonical member grants, independent callers/projects, and contribution-owned tools', async () => {
  const f = await sharedPluginFixture();
  try {
    const ordinary = await f.path();
    const responses = await Promise.all(
      ['a', 'b'].map((project) =>
        f.rpc(project, ordinary, 'tools/call', { name: 'ordinary', arguments: {}, _meta: { catId: 'forged' } }),
      ),
    );
    for (const [index, response] of responses.entries()) {
      assert.equal(response.status, 200, response.text);
      const identity = JSON.parse(response.body.result.content[0].text);
      const project = index === 0 ? 'a' : 'b';
      assert.equal(identity.catId, `f333-${project}`);
      assert.equal(identity.project, f.projects[project]);
    }
    const before = f.calls.length;
    const foreign = await f.rpc('a', ordinary, 'tools/call', { name: 'owner', arguments: {} });
    assert.ok(foreign.body.error || foreign.body.result?.isError);
    assert.equal(f.calls.length, before);
    await f.setBlocked('a', ['f333-a']);
    assert.notEqual((await f.rpc('a', ordinary)).status, 200, 'guessing an HTTP URL cannot bypass blockedCats');
    assert.equal((await f.rpc('b', ordinary)).status, 200);
    await f.setBlocked('a');
    Object.assign(f.records.a, { toolExecutionPolicy: { mode: 'read_only', replayDeniedToolNames: [] } });
    assert.notEqual((await f.rpc('a', ordinary)).status, 200);
  } finally {
    await f.close();
  }
});
test('queued revocation and configuration refresh reject old results and old discovery URLs', async () => {
  const f = await sharedPluginFixture();
  try {
    const old = await f.path();
    const pending = f.wait('ordinary_slow', 'a');
    const response = f.rpc('a', old, 'tools/call', { name: 'ordinary_slow', arguments: {} });
    await pending.ready;
    await f.setBlocked('a', ['f333-a']);
    pending.release();
    const revoked = await response;
    assert.equal(revoked.body.result.isError, true);
    assert.ok(!revoked.text.includes('thread-a'));
    await f.setBlocked('a');
    f.refresh();
    assert.notEqual((await f.rpc('a', old)).status, 200);
    const fresh = await f.path();
    assert.notEqual(old, fresh);
    assert.equal((await f.rpc('a', fresh)).status, 200);
    f.actions.deactivate('instance');
    assert.notEqual((await f.rpc('a', fresh)).status, 200);
    f.activate();
    f.refresh();
    assert.equal((await f.rpc('a', await f.path())).status, 200);
  } finally {
    await f.close();
  }
});
test('deactivated contribution old tool name is rejected, sibling keeps working', async () => {
  const f = await sharedPluginFixture();
  try {
    const ordinary = await f.path('ordinary');
    const owner = await f.path('owner');
    assert.equal((await f.rpc('a', owner, 'tools/call', { name: 'owner', arguments: {} })).status, 200);
    const before = f.calls.length;

    // Stop only the ordinary contribution (video-analysis analogue), keep the
    // sibling shared-server contribution (video-generation analogue) running.
    f.refresh(['owner']);
    const rejected = await f.rpc('a', ordinary, 'tools/call', { name: 'ordinary', arguments: {} });
    assert.notEqual(rejected.status, 200, 'the old tool name must be rejected');
    assert.equal(f.calls.length, before, 'a rejected call must not execute the plugin action');

    const surviving = await f.rpc('a', await f.path('owner'), 'tools/call', {
      name: 'owner',
      arguments: {},
    });
    assert.equal(surviving.status, 200, 'the sibling contribution stays usable on the shared server');
    assert.ok(f.calls.length > before);
  } finally {
    await f.close();
  }
});

test('same request IDs in two contributions cancel independently and release request resources', async () => {
  const f = await sharedPluginFixture();
  try {
    const ordinary = await f.path();
    const owner = await f.path('owner');
    const a = f.wait('ordinary_slow', 'a');
    const b = f.wait('owner_slow', 'a');
    const first = f.rpc('a', ordinary, 'tools/call', { name: 'ordinary_slow', arguments: {} });
    const second = f.rpc('a', owner, 'tools/call', { name: 'owner_slow', arguments: {} });
    await Promise.all([a.ready, b.ready]);
    assert.equal((await f.rpc('a', ordinary, 'notifications/cancelled', { requestId: 1 }, undefined)).status, 202);
    const cancelled = await first;
    assert.equal(cancelled.body.result.isError, true);
    b.release();
    const unaffected = await second;
    assert.equal(unaffected.body.result.isError, undefined);
    a.release();
    assert.equal((await f.rpc('a', ordinary)).status, 200, 'the old request ID has been released');
  } finally {
    await f.close();
  }
});
