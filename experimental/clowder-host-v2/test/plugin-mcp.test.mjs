import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { lstatSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { connectTools } from '../src/plugins/bridge.mjs';
import { digest } from '../src/plugins/package.mjs';

test('a skill-only grant neither claims nor requests missing action tools', async t => {
  const bridge = await connectTools({
    extensions: [{ id: 'read', skills: [{ id:'reference', text:'Only for reading' }], tools:[] }],
    caller:{originTriggerMessageId:'read'}, team:{messages:[{role:'user',id:'read',text:'/reference'}]},
    emit:()=>{}, signal:new AbortController().signal,
  });
  t.after(()=>bridge.close());
  assert.deepEqual(bridge.toolNames,['clowder_read_skill']);
  assert.ok(bridge.instructions.includes(JSON.stringify(bridge.toolNames)));
  assert.doesNotMatch(bridge.instructions,/立即按原文依次调用独立工具|workshop_action|应用操作仅/);
});

// A protocol-level control. Real clients must produce their own independent receipts.
test('standalone MCP child reads a copied skill, advertises its named tool and routes a call to the original owner', async t => {
  const root = mkdtempSync(join(tmpdir(), 'skill-source-'));
  const text = '# Workshop\nOnly this marker proves that the published bytes were read: ' + crypto.randomUUID();
  writeFileSync(join(root, 'SKILL.md'), text);
  const team = { id: 't', messages: [{ id: 'source', role: 'user', text: 'please /workshop' }] };
  const caller = { catId: 'assistant', threadId: 't', userId: 'owner', originTriggerMessageId: 'source' };
  const events = [];
  const extensions = [{ id: 'workshop', sha256: digest('fixture'),
    skills: [{ id: 'workshop', source: root, sha256: digest(text), triggers: ['/workshop'] }],
    tools: [{ name: 'workshop_action', description: 'Test the independent tool', inputSchema: { type: 'object' } }],
    async call(tool, args, identity, scope) {
      assert.equal(identity, caller);
      assert.equal(scope, team);
      return { tool: tool.name, result: args.value * 2 };
    },
  }];
  const bridge = await connectTools({ extensions, caller, team, emit: event => events.push(event),
    signal: new AbortController().signal });
  const { server, instructions } = bridge;
  const child = spawn(server.command, server.args, { windowsHide: true, env: { ...process.env, ...server.env } });
  const closed = once(child, 'close');
  t.after(async () => { child.stdin.end(); await bridge.close(); await closed; });
  assert.match(instructions, /clowder_read_skill/);
  assert.ok(!instructions.includes(text));
  assert.match(instructions,/应用操作仅.*用户.*本轮.*客户端权限/);
  assert.match(instructions,/读取技能.*授权.*成功回执/);
  const published = events[0].path;
  assert.notEqual(published, join(root, 'SKILL.md'));
  assert.ok(lstatSync(published).isFile());
  assert.equal(readFileSync(published, 'utf8'), text);
  const stream = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let sequence = 0;
  async function request(method, params) {
    const id = ++sequence;
    child.stdin.write(JSON.stringify({ id, jsonrpc: '2.0', method, params }) + '\n');
    const { value, done } = await stream.next();
    assert.equal(done, false);
    const response = JSON.parse(value);
    assert.equal(response.id, id);
    return response.result;
  }
  assert.equal((await request('initialize', { protocolVersion: '2025-06-18' })).protocolVersion, '2025-06-18');
  const tools = await request('tools/list', {});
  assert.deepEqual(tools.tools.map(v => v.name), ['workshop_action', 'clowder_read_skill']);
  assert.equal(events.some(e => e.kind === 'skill.read'), false);
  const skill = await request('tools/call', { name: 'clowder_read_skill', arguments: { name: 'workshop' } });
  assert.equal(skill.content[0].text, text);
  const reply = await request('tools/call', { name: 'workshop_action', arguments: { value: 9 } });
  assert.deepEqual(JSON.parse(reply.content[0].text), { tool: 'workshop_action', result: 18 });
  const unknown = await request('tools/call', { name: 'unknown', arguments: {} });
  assert.equal(unknown.isError, true);
  assert.deepEqual(events.map(e => e.kind), ['skill.published', 'mcp.list', 'skill.read', 'mcp.call']);
  assert.ok(events.slice(1).every(e => e.pid === child.pid && e.pid !== process.pid));
  writeFileSync(published, 'changed');
  const tampered = await request('tools/call', { name: 'clowder_read_skill', arguments: { name: 'workshop' } });
  assert.equal(tampered.isError, true);
  assert.equal(events.filter(e => e.kind === 'skill.read').length, 1);
  assert.ok(instructions.includes(JSON.stringify(tools.tools.map(t => t.name))));
  assert.match(instructions, /Clowder.*应用技能.*本地技能/);
  assert.match(instructions, /本轮.*权限.*实时/);
});
