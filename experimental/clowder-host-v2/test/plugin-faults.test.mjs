import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { c } from 'tar';
import { invokeAgent } from '../src/plugins/invoke.mjs';
import { createRuntime } from '../src/plugins/index.mjs';

// Deliberate, unsigned local fault carriers. These never stand in for real-client acceptance.
function pack(root, { id, version = '1.0.0', dependencies = [], content = 'ok', adapters = [] }) {
  const dir = mkdtempSync(join(root, 'fixture-'));
  const path = join(dir, 'package');
  mkdirSync(path);
  const manifest = { pluginId: id, name: id, version, contractVersion: '0.4.0-candidate.3', dependencies,
    runtime: { transport: 'builtin', entrypoint: 'index.mjs' },
    contributions: [{ type: 'webhook', id: 'panel', path: 'panel', methods: ['GET'], action: { method: 'panel' } }] };
  writeFileSync(join(path, 'plugin.yaml'), JSON.stringify(manifest));
  const ui = join(path, 'console');
  mkdirSync(join(ui, 'i18n'), { recursive: true });
  for (const locale of ['en', 'zh']) writeFileSync(join(ui, 'i18n', locale + '.yaml'), 'title: ' + id);
  writeFileSync(join(ui, 'pdl.yaml'), JSON.stringify({
    ns: 'fixture', inserts: [{ id: 'open', anchor: 'inbox', at: 'before',
      node: { title: 't:fixture.title', open: { node: 'fixture.panel', as: 'float' } } }],
    views: { 'fixture.panel': { type: 'frame', html: { request: 'read' }, popup: 'modal' } },
    popups: { modal: { at: 'center' } }, requests: { read: { path: 'panel' } },
  }));
  writeFileSync(join(path, 'package.json'), JSON.stringify({ name: id, version, type: 'module' }));
  writeFileSync(join(path, 'agent-adapter-v2.json'), JSON.stringify({ protocolVersion: 2, adapters }));
  writeFileSync(join(path, 'index.mjs'), [
    "import { setTimeout as delay } from 'node:timers/promises';",
    "import { existsSync, readFileSync, appendFileSync } from 'node:fs';",
    'const mode = ' + JSON.stringify(join(root, 'delays.json')) + ';',
    'const log = ' + JSON.stringify(join(root, 'actual.jsonl')) + ';',
    'const record = value => appendFileSync(log, JSON.stringify(value) + "\\n");',
    'export default { create(manifest) { return { start(host) {',
    '  const actions = { panel: ({request}) => {',
    '    if (request.query?.crash) process.exit(19);',
    "    if (request.query?.threadId === 'team') return host.members.list();",
    '    return { status: 200, body: manifest.version + "/" + ' + JSON.stringify(content) + ' };',
    '  } };',
    '  for (const adapter of ' + JSON.stringify(adapters) + ') {',
    '    const prefix = adapter.id + ".";',
    '    actions[prefix + "detect"] = async (_, context) => {',
    '      const ms = existsSync(mode) ? JSON.parse(readFileSync(mode))[adapter.id] : 0;',
    '      record(["probe",adapter.id,ms]);',
    '      if (ms) await delay(ms, undefined, {signal:context.signal});',
    '      return { status:"ready" };',
    '    };',
    '    actions[prefix + "openSession"] = input => ({ok:true,binding:{state:"bound",nativeSessionId:input.sessionId}});',
    '    actions[prefix + "startTurn"] = async function* (input) {',
    '      if(input.prompt.includes("AFTER-ADMISSION")) {',
    '        yield {type:"native_bound",nativeSessionId:input.sessionId};',
    '        throw Object.assign(Error("claimed-then-threw"),{delivery:"not_sent",retryable:true});',
    '      }',
    '      if(input.prompt.includes("PRIVATE-MODEL")) yield {type:"usage",usage:{servedModel:"private-model",totalTokens:73}};',
    '      yield {type:"output",text:"began"};',
    '      await delay(400);',
    '      yield {type:"output",text:manifest.version};',
    '      yield {type:"done",outcome:"completed"};',
    '    };',
    '    actions[prefix + "cancel"] = actions[prefix + "release"] = () => ({ok:true});',
    '  }',
    '  return { actions, stop() { record(["stop",manifest.pluginId]); } };',
    '} }; } };',
  ].join('\n'));
  const file = join(dir, 'fixture.tgz');
  c({ file, cwd: dir, gzip: true, sync: true, portable: true }, ['package']);
  const sha256 = createHash('sha256').update(readFileSync(file)).digest('hex');
  return [file, { id, version, sha256 }];
}

const rootFor = () => mkdtempSync(join(tmpdir(), 'plugin-fault-'));
const observe = root => readFileSync(join(root, 'actual.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
const authorized = { snapshot: () => ({ id: 'scope', messages: [], members: [] }) };
const panel = (runtime, id, query = {}) => runtime.webhook('owner', id, {
  method: 'GET', path: 'panel', query: { threadId: 'scope', ...query },
});
const adapter = (id, carrier) => ({ id, carriers: [carrier], launchPlan: [], sessionIdPattern: '^[0-9a-f-]+$' });

test('C03 native working directory isolates identity, scope, member, provider, carrier and account', async () => {
  const root = rootFor();
  const input = { userId: 'alice', teamId: 'team', projectId: 'project', threadId: 'thread',
    member: { id: 'cat', name: 'Cat', provider: 'adapter', carrier: 'auto', accountId: 'work' } };
  const path = (scope = {}, member = {}, carrier = 'cli') =>
    invokeAgent({ root, input: { ...input, ...scope, member: { ...input.member, ...member } },
      provider: { id: 'adapter', carrier }, extensions: [], request: (_, row) => row.workspace });
  const paths = await Promise.all([path(), ...['userId', 'teamId', 'projectId', 'threadId'].map(key => path({ [key]: 'other' })),
    ...['id', 'provider', 'accountId'].map(key => path({}, { [key]: 'other' })), path({}, {}, 'acp')]);
  assert.equal(new Set(paths).size, paths.length);
  assert.equal(await path(), paths[0]);
});

test('F06 rejects same-version repacks, foreign receipts and restart tampering while retaining the admitted package', async t => {
  const root = rootFor();
  const pkg = pack(root, { id: 'a' });
  const other = pack(root, { id: 'other' });
  const mutated = pack(root, { id: 'a', content: 'changed' });
  let runtime = await createRuntime({ root, ...authorized });
  t.after(() => runtime.close());
  assert.equal((await runtime.install(...pkg)).state, 'running');
  assert.equal((await panel(runtime, 'a')).body, '1.0.0/ok');
  await assert.rejects(runtime.install(...mutated), /Same version changed content/);
  await assert.rejects(runtime.install(other[0], pkg[1]), /Receipt digest mismatch/);
  await assert.rejects(runtime.install(other[0], { ...pkg[1], sha256: other[1].sha256 }), /Receipt identity mismatch/);
  await assert.rejects(runtime.install(pkg[0], { ...pkg[1], version: '0.0.1' }), /Receipt identity mismatch/);
  assert.equal((await panel(runtime, 'a')).body, '1.0.0/ok');
  await runtime.close();
  runtime = await createRuntime({ root, ...authorized });
  assert.equal((await panel(runtime, 'a')).body, '1.0.0/ok');
  await runtime.close();
  const archive = join(root, 'objects', pkg[1].sha256 + '.tgz');
  writeFileSync(archive, readFileSync(mutated[0]));
  runtime = await createRuntime({ root, ...authorized });
  assert.match(runtime.list()[0].reason, /Receipt digest mismatch/);
  await assert.rejects(panel(runtime, 'a'), /Plugin unavailable/);
  writeFileSync(archive, readFileSync(pkg[0]));
  assert.equal((await runtime.enable('a')).state, 'running');
  assert.equal((await panel(runtime, 'a')).body, '1.0.0/ok');
  await runtime.disable('a');
  const source = join(root, 'objects', pkg[1].sha256, 'index.mjs');
  const original = readFileSync(source);
  writeFileSync(source, '// mutated');
  assert.match((await runtime.enable('a')).reason, /Installed plugin content mismatch/);
  writeFileSync(source, original);
  assert.equal((await runtime.enable('a')).state, 'running');
  assert.equal((await panel(runtime, 'a')).body, '1.0.0/ok');
});

test('F05 missing dependency waits, reverse release revokes routes, process.exit isolates and recovers', async t => {
  const root = rootFor();
  const runtime = await createRuntime({ root, ...authorized });
  t.after(() => runtime.close());
  assert.equal((await runtime.install(...pack(root, { id: 'c', dependencies: ['b'] }))).state, 'waiting');
  assert.equal((await runtime.install(...pack(root, { id: 'b', dependencies: ['a'] }))).state, 'waiting');
  assert.equal(runtime.panels().length, 0);
  await runtime.install(...pack(root, { id: 'a' }));
  await runtime.install(...pack(root, { id: 'independent' }));
  assert.equal((await panel(runtime, 'c')).body, '1.0.0/ok');
  assert.equal(runtime.panels().length, 4);
  await runtime.disable('a');
  assert.deepEqual(observe(root), [['stop', 'c'], ['stop', 'b'], ['stop', 'a']]);
  assert.deepEqual(runtime.panels().map(p => p.id), ['independent']);
  await assert.rejects(panel(runtime, 'c'), /Plugin unavailable/);
  await runtime.enable('a');
  assert.equal((await panel(runtime, 'c')).body, '1.0.0/ok');
  await assert.rejects(panel(runtime, 'b', { crash: true }), /worker exited \(19\)/);
  assert.equal(runtime.list().find(p => p.id === 'b').state, 'failed');
  await assert.rejects(panel(runtime, 'c'), /Plugin unavailable/);
  assert.equal((await panel(runtime, 'independent')).body, '1.0.0/ok');
  await runtime.enable('b');
  assert.equal((await panel(runtime, 'c')).body, '1.0.0/ok');
});

test('F01 all probes timeout, slow ACP probe remains independent of healthy CLI, recovery is real', async t => {
  const root = rootFor();
  const runtime = await createRuntime({ root, probeTimeoutMs: 600, snapshot: () => ({ id: 'team', messages: [],
    members: ['fast', 'slow'].map(provider => ({ id: provider, provider, name: provider })) }) });
  t.after(() => runtime.close());
  const id = 'multi';
  const file = join(root, 'delays.json');
  const adapters = [adapter('fast', 'cli'), adapter('slow', 'acp')];
  await runtime.install(...pack(root, { id, adapters }));
  const availability = () => runtime.providers().map(p => p.available);
  assert.deepEqual(availability(), [true, true]);
  const reload = async delays => {
    writeFileSync(file, JSON.stringify(delays));
    await runtime.disable(id);
    await runtime.enable(id);
  };
  await reload({ fast: 8000, slow: 8000 });
  assert.deepEqual(availability(), [false, false]);
  assert.ok(runtime.providers().every(p => p.reason === 'detect timeout'));
  await reload({ fast: 0, slow: 8000 });
  assert.deepEqual(availability(), [true, false]);
  const roster = await panel(runtime, id, { threadId: 'team' });
  assert.deepEqual(roster.map(member => member.available), [true, false]);
  assert.equal(runtime.providers()[1].carrier, 'acp');
  assert.equal(runtime.providers()[1].reason, 'detect timeout');
  await reload({ fast: 0, slow: 30 });
  assert.deepEqual(availability(), [true, true]);
  const records = observe(root).filter(([kind]) => kind === 'probe');
  assert.equal(records.length, 8);
  assert.equal(records.filter(([, , ms]) => ms === 8000).length, 3);
});

test('F05 a live turn holds its version through completion, then allows upgrade, disable and rollback', async t => {
  const root = rootFor();
  const runtime = await createRuntime({ root });
  t.after(() => runtime.close());
  const id = 'versioned';
  const adapters = [adapter('fixture', 'cli')];
  const v1 = pack(root, { id, adapters });
  const v2 = pack(root, { id, adapters, version: '2.0.0' });
  await runtime.install(...v1);
  const began = Promise.withResolvers();
  const run = () => runtime.invoke({ userId: 'u', teamId: 't', member: { id: 'm', provider: 'fixture', name: 'fixture' },
    turnId: randomUUID(), text: 'test', signal: new AbortController().signal, onDelta: began.resolve });
  await assert.rejects(runtime.invoke({ member: { provider: 'fixture', carrier: 'acp' } }), /Provider unavailable/);
  await assert.rejects(runtime.invoke({ member: { provider: 'fixture', carrier: 'mcp' } }), /MCP is not/);
  const live = run();
  assert.equal(await Promise.race([began.promise, live]), 'began');
  await assert.rejects(runtime.install(...v2), /Plugin busy/);
  await assert.rejects(runtime.disable(id), /Plugin busy/);
  assert.equal((await live).text, 'began1.0.0');
  assert.equal((await runtime.install(...v2)).version, '2.0.0');
  assert.equal((await run()).text, 'began2.0.0');
  await runtime.disable(id);
  await assert.rejects(run(), /Provider unavailable/);
  assert.equal((await runtime.rollback(id)).version, '1.0.0');
  assert.equal((await run()).text, 'began1.0.0');
});

test('F01 a ready CLI completes work while the same package still probes ACP', async t => {
  const root = rootFor();
  const probe = Promise.withResolvers();
  const events = [];
  const runtime = await createRuntime({ root, probeTimeoutMs: 2200, onReceipt(row) {
    if (row.kind !== 'probe') return;
    events.push(row);
    if (row.id === 'fast' && row.available) probe.resolve();
  } });
  t.after(() => runtime.close());
  writeFileSync(join(root, 'delays.json'), JSON.stringify({ slow: 8500 }));
  const pending = runtime.install(...pack(root, { id: 'both', adapters: [adapter('fast', 'cli'), adapter('slow', 'acp')] }));
  await Promise.race([probe.promise, pending]);
  const during = runtime.providers();
  const reply = await ask(runtime, 'fast').then(r => r.text, error => error.message);
  const finishedFirst = !events.some(row => row.id === 'slow');
  await pending;
  assert.equal((await ask(runtime, 'fast')).text, 'began1.0.0');
  assert.equal(runtime.providers().find(p => p.id === 'slow').reason, 'detect timeout');
  assert.equal(reply, 'began1.0.0', 'ready CLI must answer before ACP settles');
  assert.ok(finishedFirst);
  assert.ok(during.find(p => p.id === 'fast')?.available);
  assert.ok(during.find(p => p.id === 'slow')?.probing);
});

function ask(runtime, provider) {
  return runtime.invoke({ userId: 'owner', teamId: 'team', member: { id: provider, provider, name: provider },
    turnId: randomUUID(), text: 'test', signal: new AbortController().signal, onDelta() {} });
}

test('F01 restart admits a later CLI package before slow ACP and protects queued work on its own provider', async t => {
  const root = rootFor();
  const initial = await createRuntime({ root });
  await initial.install(...pack(root, { id: 'first', adapters: [adapter('slow', 'acp')] }));
  await initial.install(...pack(root, { id: 'second', adapters: [adapter('fast', 'cli')] }));
  assert.equal((await ask(initial, 'slow')).text, 'began1.0.0');
  await initial.close();
  writeFileSync(join(root, 'delays.json'), JSON.stringify({ slow: 1750 }));
  const events = [];
  const runtime = await createRuntime({ root, probeTimeoutMs: 4500, onReceipt(row) {
    if (row.kind === 'probe') events.push(row);
  } });
  t.after(() => runtime.close());
  const queued = ask(runtime, 'slow').then(r => r.text, error => error.message);
  assert.equal((await ask(runtime, 'fast')).text, 'began1.0.0');
  const beforeSlow = !events.some(e => e.id === 'slow');
  assert.equal(await queued, 'began1.0.0');
  assert.ok(beforeSlow, 'startup blocked fast CLI on another package');
  assert.deepEqual(events.map(e => e.id), ['fast', 'slow']);
});

test('F06 rejects all nine fixture identity, version and digest mismatches before activation', async t => {
  const root = rootFor();
  const runtime = await createRuntime({ root });
  t.after(() => runtime.close());
  for (const id of ['first', 'second', 'third']) {
    const [file, receipt] = pack(root, { id });
    for (const mutation of [{ id: 'foreign' }, { version: '9.8.7' }, { sha256: '0'.repeat(64) }]) {
      await assert.rejects(runtime.install(file, { ...receipt, ...mutation }), { status: 422, message: /Receipt .* mismatch/ });
    }
  }
  assert.deepEqual(runtime.list(), []);
  assert.deepEqual(runtime.panels(), []);
});

test('C21 the transport only honors unclaimed open results, never a post-admission exception',async t=>{
  const root=rootFor();
  const runtime=await createRuntime({root});
  t.after(()=>runtime.close());
  await runtime.install(...pack(root,{id:'admission',adapters:[adapter('fixture','cli')]}));
  await assert.rejects(runtime.invoke({userId:'u',teamId:'t',member:{id:'m',provider:'fixture',name:'fixture'},
    turnId:randomUUID(),text:'AFTER-ADMISSION',signal:new AbortController().signal,onDelta(){}}),
  error=>error.message==='claimed-then-threw'&& !error.retryable && !error.delivery);
});
test('C24 public availability cannot disclose private model or token observations',async t=>{
  const root=rootFor();
  const runtime=await createRuntime({root});
  t.after(()=>runtime.close());
  await runtime.install(...pack(root,{id:'personal',adapters:[adapter('fixture','cli')]}));
  const before=runtime.providers();
  const result=await runtime.invoke({userId:'u',teamId:'t',member:{id:'m',provider:'fixture',name:'fixture'},
    turnId:randomUUID(),text:'PRIVATE-MODEL',privateTo:'m',signal:new AbortController().signal,onDelta(){}});
  assert.equal(result.model,'private-model');
  assert.equal(result.usage.totalTokens,73);
  assert.deepEqual(runtime.providers(),before);
});
