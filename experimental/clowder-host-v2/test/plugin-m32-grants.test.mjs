import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs, { lstatSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { c } from 'tar';
import { createKernel } from '../src/kernel/index.mjs';
import { permissions } from '../src/host/permissions.mjs';
import { extensions, initExtensions } from '../src/host/extensions.mjs';
import { connectTools, publishSkill } from '../src/plugins/bridge.mjs';
import { createRuntime } from '../src/plugins/index.mjs';

const sha = text => createHash('sha256').update(text).digest('hex');

function packageFixture(root) {
  const folder = join(root, 'package');
  mkdirSync(join(folder, 'console/i18n'), { recursive: true });
  const id = 'fixture.profiles';
  const version = '1.0.0';
  const write = (name, body) => writeFileSync(join(folder, name), typeof body === 'string' ? body : JSON.stringify(body));
  write('package.json', { name: id, version });
  write('plugin.yaml', { pluginId: id, name: id, version, contractVersion: '0.4.0-candidate.3',
    runtime: { transport: 'builtin', entrypoint: 'index.mjs' },
    contributions: [{ type: 'webhook', path: 'items', methods: ['GET', 'POST'], action: { method: 'items' } }] });
  write('agent-adapter-v2.json', { protocolVersion: 2, adapters: [{ id: 'example', carriers: ['cli'], launchPlan: [
    { action: 'startTurn', carrier: 'cli', executable: { nativeInput: { command: 'fixture' } } },
  ] }] });
  write('console/i18n/en.yaml', 'title: Items');
  write('console/i18n/zh.yaml', 'title: 记录');
  write('console/pdl.yaml', { ns: 'items', inserts: [{ id: 'pick', anchor: 'chat.composer.tools', at: 'inside',
    node: { title: 't:items.title', open: { node: 'items.pick', as: 'float' } } }], popups: { pop: { at: 'trigger' } },
    views: { 'items.pick': { popup: 'pop', blocks: [{ type: 'pop' }], sources: { view: 'list' } } },
    requests: { list: { path: 'items', query: { q: 'state.q' } }, save: { path: 'items', method: 'POST', body: { text: '@text' } } } });
  write('index.mjs', [
    "import { basename } from 'node:path';",
    "import { setTimeout as delay } from 'node:timers/promises';",
    "export default { create() { return { start(host) { return { actions: {",
    "  async 'example.detect'(_, { signal }) {",
    "    const command = JSON.parse(process.env.SPIKE_EXEC_JSON).fixture;",
    "    if (!Array.isArray(command) || command.length !== 2 || command[1] !== basename(process.env.HOME)) throw Error('Profile command leak');",
    "    if (basename(process.env.HOME) === 'slow') await delay(3000, null, {signal});",
    "    return { status: 'ready', configuredModel: basename(process.env.HOME) };",
    "  },",
    "  'example.openSession'() { return {ok:true,binding:{nativeSessionId:'id'}}; },",
    "  async *'example.startTurn'({model,effort,prompt}) {",
    "    yield {type:'tool_call',callId:'a',name:'lookup',input:{sensitive:'private'}};",
    "    yield {type:'tool_result',callId:'a',status:'ok',output:'private'};",
    "    if(prompt==='quota') { yield {type:'error',code:'429',message:'quota'}; return; }",
    "    yield {type:'output',text:[basename(process.env.HOME), model, effort].join('/')};",
    "    yield {type:'done',outcome:'completed',messageUsage:{inputTokens:2,outputTokens:1,costUsd:0.25}};",
    "  },",
    "  'example.cancel'(){}, 'example.release'(){},",
    "  async items({request},_,owner) {",
    "    const key=owner.userId; const entry=await host.storage.get(key);",
    "    if(request.method==='POST') await host.storage.compareAndSet(key,entry?.revision ?? null,request.body.text);",
    "    return {status:200,body:(await host.storage.get(key))?.value};",
    "  }",
    "} }; } }; } };",
  ].join('\n'));
  const file = join(root, 'fixture.tgz');
  c({ cwd: root, gzip: true, file, sync: true }, ['package']);
  return [file, { id, version, sha256: sha(readFileSync(file)) }];
}

test('independent profile probes, data retained after reinstall, telemetry and quota are per account', async t => {
  const root = mkdtempSync(join(tmpdir(), 'profiles-'));
  const homes = Object.fromEntries(['fast', 'slow'].map(name => [name, { home: join(root, name) }]));
  process.env.SPIKE_PROFILES_JSON = JSON.stringify({ fixture: homes });
  process.env.SPIKE_EXEC_JSON = JSON.stringify({ fixture: {
    fast: [process.execPath, 'fast'], slow: [process.execPath, 'slow'],
  } });
  const events = [];
  const runtime = await createRuntime({ root, probeTimeoutMs: 700,
    snapshot: () => ({ name: 'User', members: [], messages: [] }), onReceipt: r => events.push(r) });
  t.after(() => runtime.close());
  const files = packageFixture(root);
  const installed = await runtime.install(...files);
  assert.equal(installed.state, 'running');
  const [fast, slow] = runtime.providers();
  assert.equal(fast.available, true);
  assert.equal(fast.model, 'fast');
  assert.equal(slow.reason, 'detect timeout');
  const refresh = runtime.probe('example', 'cli', 'slow');
  assert.equal(runtime.providers()[1].probing, true);
  const recorded = [];
  const invoke = (accountId, text) => runtime.invoke({ member: {
    id: 'cat', provider: 'example', carrier: 'cli', accountId, name: 'Test', model: 'actual', effort: 'high' },
    userId: 'user', turnId: randomUUID(), text, signal: AbortSignal.timeout(2500), onEvent: event => recorded.push(event),
  });
  await assert.rejects(invoke('missing', 'first'), /Provider unavailable/);
  const result = await invoke('fast', 'hello');
  assert.equal(result.text, 'fast/actual/high');
  assert.deepEqual(result.usage, { inputTokens: 2, outputTokens: 1, totalTokens: 3, cost: 0.25 });
  assert.ok(recorded.some(e => e.type === 'tool.result' && e.name === 'lookup'));
  assert.doesNotMatch(JSON.stringify(recorded), /private/);
  await assert.rejects(invoke('fast', 'quota'), /quota/);
  assert.ok(runtime.providers()[0].quota);
  assert.equal(runtime.providers()[1].quota, undefined);
  assert.equal((await refresh)[0].reason, 'detect timeout');
  assert.equal(events.filter(e => e.kind === 'probe' && e.accountId === 'fast').length, 1);
  const [panel] = runtime.panels();
  assert.equal(panel.placement, 'trigger');
  const call = (user, body) => runtime.webhook(user, installed.id, { threadId: 'thread', sha256: panel.sha256,
    path: panel.path, method: body ? 'POST' : 'GET', body });
  await call('owner', { text: 'retained' });
  await assert.rejects(call('owner', { text: 'other', threadId: 'foreign' }), { status: 403 });
  assert.equal((await call('other')).body, undefined);
  await runtime.uninstall(installed.id);
  assert.deepEqual(runtime.providers(), []);
  assert.deepEqual(runtime.list(), []);
  await assert.rejects(call('owner'), { status: 404 });
  await runtime.install(...files);
  assert.equal((await call('owner')).body, 'retained');
});

test('MCP session checks live identity before list, skill read and plugin execution', async t => {
  const document = '# Signed document';
  let revoked = false;
  let executed = false;
  const bridge = await connectTools({
    caller: { catId: 'cat', originTriggerMessageId: 'message' },
    team: { messages: [{ id: 'message', role: 'user', text: '/skill' }] },
    signal: AbortSignal.timeout(6000), emit() {}, assertCurrent() { if (revoked) throw Error('revoked'); },
    extensions: [{ id: 'project.asset', tools: [{ name: 'owned' }], call() { executed = true; },
      skills: [{ id: 'skill', text: document, sha256: sha(document) }] }],
  });
  const { command, args, env } = bridge.server;
  const child = spawn(command, args, { env: { ...env, SystemRoot: process.env.SystemRoot }, windowsHide: true });
  const done = once(child, 'close');
  t.after(async () => { child.stdin.end(); await bridge.close(); await done; });
  const response = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  async function query(method, name, args = {}) {
    const id = randomUUID();
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params: { name, arguments: args } }) + '\n');
    const reply = JSON.parse((await response.next()).value);
    assert.equal(reply.id, id);
    return reply.result;
  }
  const skill = () => query('tools/call', 'clowder_read_skill', { name: 'skill' });
  assert.equal((await skill()).content[0].text, document);
  revoked = true;
  assert.ok((await skill()).isError);
  assert.ok((await query('tools/list')).isError);
  assert.ok((await query('tools/call', 'owned')).isError);
  assert.equal(executed, false);
});

test('C15 grants belong to one thread and cannot revive across account swaps or re-grants',async t=>{
  let sql;
  const kernel=createKernel({dbPath:':memory:',configure:access=>{sql=access;}});
  t.after(()=>kernel.close());
  const vault=permissions({sql,kernel,runtime:{skills:()=>[],tools:()=>[]},receipt(){}});
  const owner='owner';
  const command=(type,data)=>kernel.command(owner,{requestId:randomUUID(),type,...data});
  const member={id:'writer',provider:'demo',carrier:'cli',accountId:'alpha',name:'writer'};
  const {threadId,projectId}=command('project.create',{name:'alpha',members:[member]});
  const other=command('thread.create',{name:'other',projectId});
  const skill=await vault.change(owner,{threadId,action:'publish',kind:'skill',name:'stamp',text:'owned'});
  const change=(action,id=threadId)=>vault.change(owner,{...skill,threadId:id,memberId:member.id,action});
  const authorize=()=>vault.authorize({userId:owner,threadId,member});
  await change('grant');
  const initial=authorize();
  assert.deepEqual(initial.skillIds,['stamp']);
  assert.equal((await change('call')).result,'owned');
  await assert.rejects(change('call',other.threadId),{status:403});
  command('access.grant',{threadId,grantee:'reader'});
  assert.throws(()=>vault.list('reader',threadId),{status:403});
  await assert.rejects(vault.change('reader',{...skill,threadId,memberId:member.id,action:'grant'}),{status:403});
  await change('revoke');
  await change('grant');
  assert.throws(initial.assertCurrent,{status:403});
  const renewed=authorize();
  command('member.update',{threadId,memberId:member.id,name:'renamed'});
  renewed.assertCurrent();
  command('member.update',{threadId,memberId:member.id,accountId:'beta'});
  assert.throws(renewed.assertCurrent,{status:403});
  assert.throws(authorize,{status:403});
  await assert.rejects(change('call'),{status:403});
  command('member.update',{threadId,memberId:member.id,accountId:'alpha'});
  assert.deepEqual(vault.list(owner,threadId).grants,[]);
  assert.throws(renewed.assertCurrent,{status:403});
});

test('C11 missing preferred account does not leak its model and effort into another account',async t=>{
  let sql;
  const kernel=createKernel({dbPath:':memory:',configure:access=>{sql=access;initExtensions(sql);}});
  t.after(()=>kernel.close());
  const rows=['a','b'].map(accountId=>({id:'engine',carrier:'cli',accountId,available:true,
    model:'model-'+accountId,effort:'low',models:[],efforts:['low','high']}));
  const admin=extensions({sql,runtime:{providers:()=>rows}});
  admin.claim('owner');
  await admin.manage('owner',{action:'configure',provider:'engine',accountId:'b',carrier:'cli',model:'saved',effort:'high'});
  assert.equal(admin.providers('owner')[0].model,'saved');
  assert.equal(admin.providers('other')[0].model,'model-a');
  const account=rows.pop();
  const [remaining]=admin.providers('owner');
  assert.equal(remaining.model,'model-a');
  assert.equal(remaining.effort,'low');
  assert.equal(remaining.accounts[0].model,'model-a');
  assert.equal(remaining.accounts[0].effort,'low');
  rows.push(account);
  assert.equal(admin.providers('owner')[0].model,'saved');
});

test('C15 skill publication copies without symlink privileges, rejects changed bytes and reports denied ACL', t=>{
  const source=mkdtempSync(join(tmpdir(),'skill-test-'));
  const text='# approved';
  writeFileSync(join(source,'SKILL.md'),text);
  const skill={id:'published',source,sha256:sha(text)};
  const copy=publishSkill(skill);
  assert.equal(copy.sha256,skill.sha256);
  assert.equal(lstatSync(copy.path).isSymbolicLink(),false);
  assert.equal(readFileSync(copy.path,'utf8'),text);
  writeFileSync(join(source,'SKILL.md'),'changed');
  assert.equal(readFileSync(copy.path,'utf8'),text);
  assert.throws(()=>publishSkill(skill),/digest mismatch/);
  const blocked=t.mock.method(fs,'cpSync',()=>{throw Object.assign(Error('denied '+source),{code:'EACCES'});});
  syncBuiltinESMExports();
  t.after(()=>{blocked.mock.restore();syncBuiltinESMExports();});
  assert.throws(()=>publishSkill(skill),error=>{
    assert.equal(error.code,'EACCES');
    assert.match(error.message,/权限/);
    assert.equal(error.message.includes(source),false);
    return true;
  });
});
