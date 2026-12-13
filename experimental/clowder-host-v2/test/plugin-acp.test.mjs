import assert from 'node:assert/strict';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { createAcp } from '../src/plugins/acp.mjs';

test('ACP scopes updates, permissions, fresh MCP binding on load, close and explicit failure after partial text', async () => {
  const methods = [];
  const grants = [];
  const mounts = [];
  const id = 'owned-session';
  const options = [{ kind: 'allow_once', optionId: 'one' }];
  function start() {
    const child = { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() };
    const quit = Promise.withResolvers();
    const write = data => child.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...data }) + '\n');
    const lines = createInterface({ input: child.stdin });
    lines.on('close', () => { child.stdout.end(); quit.resolve({ code: 0 }); });
    lines.on('line', line => {
      const request = JSON.parse(line);
      const { method, params } = request;
      const reply = result => write({ id: request.id, result });
      if (!method) return grants.push(request.result.outcome.outcome);
      methods.push(method);
      if (method === 'initialize') return reply({ protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} } } });
      if (method === 'session/new' || method === 'session/load') {
        mounts.push(params.mcpServers[0].args[0]);
        if (method === 'session/load') assert.equal(params.sessionId, id);
        return reply(method === 'session/new' ? { sessionId: id } : {});
      }
      if (method === 'session/close') return reply({});
      assert.equal(method, 'session/prompt');
      for (const sessionId of ['foreign', id]) {
        for (const title of ['mcp__foreign__tool', 'mcp__clowder__tool']) {
          write({ id: 'grant-' + sessionId + title, method: 'session/request_permission', params: { sessionId, options, toolCall: { title } } });
        }
        for (const [i,rawInput] of [
          { ServerName:'clowder', ToolName:'tool' },
          { ServerName:'other', ToolName:'tool' },
          { ServerName:'clowder', ToolName:'other' }, {},
        ].entries()) {
          write({ id: 'structured-' + sessionId + i, method: 'session/request_permission', params: {
            sessionId, options, toolCall: { title: 'MCP Tool tool', rawInput },
          } });
        }
        write({ method: 'session/update', params: { sessionId, update: {
          sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: sessionId },
        } } });
      }
      reply({ stopReason: 'end_turn', ...(mounts.length > 1 && { error: { code: 429, message: 'quota' } }) });
    });
    return { child, closed: quit.promise, terminate: () => quit.reject(new Error('unexpected ACP kill')) };
  }
  const turns = [];
  for (const [index, resumeNativeSessionId] of [undefined, id].entries()) {
    const server = { name: 'clowder', command: process.execPath, args: [String(index)], env: { TEMP: process.env.TEMP } };
    const port = createAcp({ start, payload: { server, toolNames: ['tool'], workspace: process.env.TEMP, instructions: 'scope' },
      event() {}, signal: new AbortController().signal });
    assert.equal((await port.open({ resumeNativeSessionId })).nativeSessionId, id);
    const frames = await Array.fromAsync(port.prompt({ prompt: 'test' }));
    assert.equal(frames.length, 2);
    assert.equal(frames[0].update.update.content.text, id);
    turns.push(frames.at(-1));
    await port.release();
  }
  assert.equal(turns[0].finalResponse, true);
  assert.equal(turns[1].finalResponse, false);
  assert.equal(turns[1].errorCode, 429);
  assert.deepEqual(methods, ['initialize', 'session/new', 'session/prompt', 'session/close',
    'initialize', 'session/load', 'session/prompt', 'session/close']);
  assert.deepEqual(mounts, ['0', '1']);
  assert.deepEqual(grants, Array(2).fill([
    ...Array(6).fill('cancelled'), 'cancelled', 'selected', 'selected', 'cancelled', 'cancelled', 'cancelled',
  ]).flat());
});
