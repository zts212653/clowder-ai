// Protocol regression only: the admitted packages run unchanged against synthetic stdio.
// Production acceptance must collect fresh evidence from the actual local applications.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { createRuntime } from '../src/plugins/index.mjs';

const archive = resolve('packages-local/m32');
function bundle(name) {
  const expected = JSON.parse(readFileSync(join(archive, name + '.json'), 'utf8'));
  return [join(archive, expected.file), expected];
}

async function protocol(command) {
  const { createInterface } = await import('node:readline');
  const { readFileSync } = await import('node:fs');
  const { randomUUID } = await import('node:crypto');
  const send = data => console.log(JSON.stringify(data));
  const args = process.argv.slice(3);
  if (process.env.SPIKE_PROFILES_JSON || process.env.SPIKE_EXEC_JSON || process.env.PRIVATE_HOST_SETTING)
    throw Error('Host environment leaked');
  if (args.includes('--version')) return console.log('fixture 1.0.0');
  if (args.includes('models')) return console.log(command === 'opencode' ? 'example/model' : '{"models":[]}');
  if (args.includes('--print') || args.includes('exec')) {
    let text = '';
    for await (const chunk of process.stdin) text += chunk;
    if (!text.includes('REFERENCE') || !text.includes('CURRENT') || !text.includes('attachment-text')) throw Error('Unbound prompt');
    if (args.includes('exec')) {
      const policy = args.find(arg => arg.startsWith('mcp_servers={'));
      if (!policy?.includes('"enabled_tools"=["allowed","clowder_read_skill"]') ||
        !policy.includes('"allowed"={"approval_mode"="approve"}') ||
        !policy.includes('"clowder_read_skill"={"approval_mode"="approve"}') ||
        policy.includes('not_allowed') || policy.includes('default_tools_approval_mode')) throw Error('Invalid grant scope');
      if (!args.includes('features.shell_tool=false') || !args.includes('sandbox_mode="read-only"')) throw Error('Open policy');
      const id = args.includes('resume') ? args[args.indexOf('resume') + 1] : randomUUID();
      send({ type: 'thread.started', thread_id: id });
      send({ type: 'turn.started' });
      send({ type: 'item.completed', item: { type: 'agent_message', id: 'message', text: 'fixture response' } });
      return send({ type: 'turn.completed', usage: { input_tokens: 9, output_tokens: 2, cached_input_tokens: 0 } });
    }
    if (args.includes('bypassPermissions') || !args.includes('--strict-mcp-config')) throw Error('Open policy');
    const policy = JSON.parse(readFileSync(args[args.indexOf('--mcp-config') + 1], 'utf8'));
    if (Object.keys(policy.mcpServers).join() !== 'clowder') throw Error('Missing scoped grant');
    const session_id = args[args.indexOf(args.includes('--resume') ? '--resume' : '--session-id') + 1];
    send({ type: 'system', subtype: 'init', session_id, model: 'fixture' });
    send({ type: 'assistant', message: { id: 'm', model: 'fixture', content: [{ type: 'text', text: 'fixture response' }] } });
    return send({ type: 'result', subtype: 'success', result: 'fixture response', is_error: false,
      total_cost_usd: 0.002, usage: { input_tokens: 9, output_tokens: 2 } });
  }
  if (command === 'opencode' && process.env.OPENCODE_CONFIG) {
    const raw = readFileSync(process.env.OPENCODE_CONFIG, 'utf8');
    const options = JSON.parse(raw).provider?.example?.options;
    if (options?.apiKey !== '{env:CLOWDER_OPENCODE_API_KEY}' || options?.baseURL !== '{env:CLOWDER_OPENCODE_ENDPOINT}' ||
      raw.includes('test-stdio-no-network')) throw Error('Wrong credential projection');
  }
  let choice = 'example/model';
  let effort = 'low';
  const selectors = () => [
    { id: 'model', currentValue: choice, options: [{ name: 'Example (High)', value: 'example/high' }] },
    { id: 'thought_level', currentValue: effort },
  ];
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params } = JSON.parse(line);
    const reply = result => send({ jsonrpc: '2.0', id, result });
    if (method === 'initialize') reply({ protocolVersion: 1, agentCapabilities: { loadSession: true } });
    else if (method === 'session/new' || method === 'session/load') {
      const generated = command === 'kimi' ? 'session_' + randomUUID() :
        command === 'opencode' ? 'ses_' + randomUUID().replaceAll('-', '') : randomUUID();
      reply({ sessionId: params.sessionId || generated,
        configOptions: selectors() });
    } else if (method === 'session/set_config_option') {
      if (params.configId === 'model') choice = params.value;
      if (params.configId === 'thought_level') effort = params.value;
      reply({ configOptions: selectors() });
    }
    else if (method === 'session/prompt') {
      if (command === 'agy' && (choice !== 'example/high' || effort !== 'high')) throw Error('Wrong model or effort');
      const text = params.prompt[0].text;
      if (!text.includes('CURRENT') || !text.includes('REFERENCE') || !text.includes('attachment-text')) throw Error('Prompt missing');
      const update = { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'fixture response' } };
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update } });
      reply({ stopReason: 'end_turn', usage: { inputTokens: 9, outputTokens: 2, totalTokens: 11 } });
    } else reply({});
  }
}

test('M3.2 declaration-only archive does not activate executable code', { skip: !existsSync(join(archive, 'memory-plugin.json')) }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'passive-'));
  const runtime = await createRuntime({ root });
  t.after(() => runtime.close());
  const [path, expected] = bundle('memory-plugin');
  assert.deepEqual(runtime.mountDeclaration(path, expected), {
    id: expected.id, version: expected.version, sha256: expected.sha256, ns: 'memory', icon: 'memory',
  });
  assert.throws(() => runtime.mountDeclaration(path, { ...expected, id: 'other' }), { status: 422 });
  assert.deepEqual(runtime.list(), []);
});

test('M3.2 unchanged client packages, synthetic probe and two exact-session turns over stdio',
  { skip: !existsSync(join(archive, 'agent-codex.json')), timeout: 90_000 }, async t => {
    const clients = [
      ['agent-codex', 'codex', 'cli'], ['agent-claude-code', 'claude', 'cli'],
      ['agent-dsh', 'dsh', 'acp'], ['agent-agy', 'agy', 'acp'], ['agent-kimi', 'kimi', 'acp'],
      ['agent-opencode', 'opencode', 'acp'],
    ];
    const root = mkdtempSync(join(tmpdir(), 'adapters-fixture-'));
    const script = join(root, 'fixture.mjs');
    writeFileSync(script, '(' + protocol.toString() + ')(process.argv[2]);');
    const profiles = {};
    for (const [, command, carrier] of clients) {
      const home = join(root, command);
      mkdirSync(home);
      const config = { home, carrier };
      if (command === 'codex') config.credentialEnv = ['OPENAI_API_KEY'];
      if (command === 'claude') Object.assign(config, { credentialEnv: ['ANTHROPIC_API_KEY'], accountMode: 'api_key' });
      if (command === 'dsh') config.env = { DSH_HOME: home };
      if (command === 'agy') Object.assign(config, { model: 'Example (High)', effort: 'high' });
      if (command === 'opencode') Object.assign(config, { model: 'example/model', accountMode: 'api_key',
        credentialEnv: ['CLOWDER_OPENCODE_API_KEY', 'CLOWDER_OPENCODE_ENDPOINT'] });
      if (command === 'kimi') {
        const folder = join(home, '.kimi-code');
        mkdirSync(folder);
        writeFileSync(join(folder, 'config.toml'),
          'default_model="example"\n[models.example]\nprovider="test"\nmodel="fixture"\n[providers.test]\nbase_url="https://invalid.example"\n');
      }
      profiles[command] = { native: config };
    }
    process.env.SPIKE_EXEC_JSON = JSON.stringify(Object.fromEntries(clients.map(([, cmd]) => [cmd, [process.execPath, script, cmd]])));
    process.env.SPIKE_PROFILES_JSON = JSON.stringify(profiles);
    process.env.CLOWDER_OPENCODE_API_KEY = 'test-stdio-no-network';
    process.env.CLOWDER_OPENCODE_ENDPOINT = 'https://invalid.example';
    process.env.PRIVATE_HOST_SETTING = 'not-for-plugins';
    process.env.OPENAI_API_KEY = 'test-stdio-no-network';
    process.env.ANTHROPIC_API_KEY = 'test-stdio-no-network';
    const receipts = [];
    const runtime = await createRuntime({ root, probeTimeoutMs: 10_000, onReceipt: r => receipts.push(r),
      snapshot: () => ({ id: 't', members: [], messages: [{ id: 'origin', role: 'user', text: 'CURRENT' }] }),
      authorize: () => ({ skillIds: ['guide'], toolNames: ['allowed'],
        extensions: [{ id: 'scoped', tools: [{ name: 'allowed' }, { name: 'not_allowed' }], skills: [{ id: 'guide', text: 'guide' }] }] }),
    });
    t.after(() => runtime.close());
    for (const [pkg, command, carrier] of clients) await t.test(command, async () => {
      const installed = await runtime.install(...bundle(pkg));
      assert.equal(installed.state, 'running', installed.reason);
      const provider = runtime.providers().find(row => row.pluginId === installed.id);
      assert.equal(provider.available, true, provider.reason);
      const events = [];
      const call = sessionId => runtime.invoke({ userId: 'user', originTriggerMessageId: 'origin', threadId: 't',
        member: { id: 'member', provider: provider.id, carrier, name: 'Member', accountId: 'native' },
        context: { references: [{ id: 'r', text: 'REFERENCE' }] },
        attachments: [{ name: 'sample.txt', type: 'text/plain', data: 'data:text/plain;base64,YXR0YWNobWVudC10ZXh0' }],
        signal: AbortSignal.timeout(12_000), onDelta() {}, onEvent: item => events.push(item),
        sessionId, turnId: randomUUID(), text: 'CURRENT',
      });
      const first = await call();
      const second = await call(first.sessionId);
      assert.ok(first.sessionId);
      assert.equal(first.sessionId, second.sessionId);
      assert.equal(first.text, 'fixture response');
      assert.equal(second.text, first.text);
      if (command === 'agy') assert.equal(second.model, 'example/high');
      if (command === 'claude') assert.equal(second.modelSource, 'served');
      assert.equal(receipts.filter(r => r.provider === provider.id && r.kind === 'session.bound').length, 2);
      assert.ok(events.some(e => e.type === 'context'));
      if (carrier === 'cli') assert.ok(events.some(e => e.type === 'usage' && e.usage.outputTokens === 2));
    });
  });

test('M3.2 published composer declaration: add, search, reinsert, retain, delete and isolate owners',
  { skip: !existsSync(join(archive, 'quick-phrases.json')) }, async t => {
    const root = mkdtempSync(join(tmpdir(), 'composer-'));
    const runtime = await createRuntime({ root, snapshot: () => ({ id: 't', messages: [], members: [] }) });
    t.after(() => runtime.close());
    for (const name of ['paas-easter-egg', 'feedback', 'quick-phrases']) {
      const installed = await runtime.install(...bundle(name));
      assert.equal(installed.state, 'running', installed.reason);
    }
    const panels = runtime.panels();
    assert.deepEqual([...new Set(panels.map(p => p.placement))].sort(), ['beside', 'center', 'trigger']);
    const pop = panels.find(p => p.placement === 'trigger');
    assert.equal(pop.i18n.en.title, 'Quick phrases');
    const call = (user, id, body, query) => {
      const { path, method } = pop.requests[id];
      return runtime.webhook(user, pop.id, { method, path, query, body, threadId: 't', sha256: pop.sha256 })
        .then(response => { assert.equal(response.status, 200); return JSON.parse(response.body); });
    };
    await call('a', 'add', { text: 'my text' });
    assert.equal((await call('b', 'list')).items.length, 0);
    const phrase = (await call('a', 'list', undefined, { q: 'my' })).items[0];
    assert.equal(phrase.text, 'my text');
    await runtime.uninstall(pop.id);
    await runtime.install(...bundle('quick-phrases'));
    const picked = await call('a', 'pick', { id: phrase.id });
    assert.deepEqual(picked.args, { into: 'chat-input', text: 'my text' });
    await call('a', 'remove', { id: phrase.id });
    assert.equal((await call('a', 'list')).items.length, 0);
  });
