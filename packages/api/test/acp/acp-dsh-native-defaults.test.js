import '../helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AcpAgentService } from '../../dist/domains/cats/services/agents/providers/acp/AcpAgentService.js';
import { AcpClient } from '../../dist/domains/cats/services/agents/providers/acp/AcpClient.js';

async function verifyDefaultsAfterChildReplacement({ preexisting = false, rejectEffort = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'acp-dsh-native-defaults-'));
  const fixture = join(root, 'dsh-fixture.mjs');
  const transcript = join(root, 'wire.jsonl');
  writeFileSync(
    fixture,
    `import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const send = (message) => console.log(JSON.stringify({ jsonrpc: '2.0', ...message }));
const id = 'old-dsh-id';
let state;
const describe = () => ({ sessionId: id, configOptions: [
  { id: 'model', category: 'model', currentValue: state.model, options: [{ value: 'flash' }, { value: 'pro' }] },
  { id: 'effort', category: 'thought_level', currentValue: state.effort,
    options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }] }
] });
const wire = (value) => appendFileSync('wire.jsonl', JSON.stringify(value) + '\\n');
createInterface({ input: process.stdin }).on('line', (line) => {
  const { method, params, id: rpcId } = JSON.parse(line);
  if (rpcId === undefined) return;
  wire([method, params?.sessionId ?? null]);
  let result = {};
  if (method === 'initialize') {
    result = { protocolVersion: 1, agentInfo: { name: 'deepseek-harness-acp', version: 'fixture' },
      agentCapabilities: { sessionCapabilities: { resume: {}, close: {} } } };
  } else if (method === 'session/new') {
    state = { model: 'flash', effort: 'high', history: [] };
    result = describe();
  } else if (method === 'session/resume') {
    state = JSON.parse(readFileSync('native-state.json', 'utf8'));
    result = describe();
  } else if (method === 'session/set_config_option') {
    state[params.configId] = params.value;
    if (params.configId === 'model') state.effort = params.value === 'pro' ? 'medium' : 'high';
    result = describe();
  } else if (method === 'session/prompt') {
    wire(['used', state.model, state.effort]);
    const text = state.history.length === 0 ? 'first reply' : state.history[0];
    state.history.push('first reply');
    writeFileSync('native-state.json', JSON.stringify(state));
    send({ method: 'session/update', params: { sessionId: params.sessionId, update: {
      sessionUpdate: 'agent_message_chunk', content: { type: 'text', text }
    } } });
    result = { stopReason: 'end_turn' };
  }
  send({ id: rpcId, result });
});
`,
  );

  let client;
  const newService = async () => {
    client = new AcpClient({ command: process.execPath, args: [fixture], cwd: root });
    await client.initialize();
    return new AcpAgentService({
      catId: 'opus',
      projectRoot: root,
      mcpSupport: false,
      providerName: 'dsh',
      dshDefaultModel: preexisting ? 'flash' : undefined,
      poolKey: { projectPath: root, providerProfile: 'fixture' },
      pool: {
        async acquire() {
          return { client, release() {} };
        },
      },
    });
  };
  const oldId = 'old-dsh-id';
  if (preexisting) {
    writeFileSync(
      join(root, 'native-state.json'),
      JSON.stringify({ model: 'flash', effort: 'high', history: ['first reply'] }),
    );
  }
  const invoke = async (service, model, effort, sessionId, expectedError = false) => {
    const messages = [];
    for await (const message of service.invoke('continue', {
      sessionId,
      workingDirectory: root,
      executionPreferences: { configurationSource: 'native_tool', model, effort },
    }))
      messages.push(message);
    const failed = messages.some(({ type }) => type === 'error');
    assert.equal(failed, expectedError, JSON.stringify(messages));
    if (expectedError) return;
    assert.match(JSON.stringify(messages), /first reply/);
    assert.ok(messages.some(({ metadata }) => metadata?.sessionId === oldId));
  };
  const previousDataRoot = process.env.CAT_CAFE_DATA_DIR;
  process.env.CAT_CAFE_DATA_DIR = join(root, 'host-data');
  try {
    let service = await newService();
    if (rejectEffort) {
      await invoke(service, 'pro', 'unsupported', oldId, true);
      await invoke(service, '', '', oldId);
    }
    await invoke(service, 'pro', 'low', preexisting ? oldId : undefined);
    await invoke(service, 'pro', '', oldId);
    await invoke(service, '', 'low', oldId);
    await invoke(service, 'pro', 'low', oldId);
    await client.close();
    service = await newService();
    await invoke(service, '', '', oldId);
    const wire = readFileSync(transcript, 'utf8').trim().split('\n').map(JSON.parse);
    assert.deepEqual(
      wire.filter(([method]) => method === 'used'),
      [
        ...(rejectEffort ? [['used', 'flash', 'high']] : []),
        ['used', 'pro', 'low'],
        ['used', 'pro', 'medium'],
        ['used', 'flash', 'low'],
        ['used', 'pro', 'low'],
        ['used', 'flash', 'high'],
      ],
    );
    assert.deepEqual(
      wire.filter(([method]) => method === 'session/new' || method === 'session/resume'),
      [preexisting ? ['session/resume', oldId] : ['session/new', null], ['session/resume', oldId]],
    );
    assert.deepEqual(
      wire.filter(([method]) => method === 'session/prompt'),
      Array.from({ length: rejectEffort ? 6 : 5 }, () => ['session/prompt', oldId]),
    );
  } finally {
    if (previousDataRoot === undefined) delete process.env.CAT_CAFE_DATA_DIR;
    else process.env.CAT_CAFE_DATA_DIR = previousDataRoot;
    await client?.close();
    rmSync(root, { recursive: true, force: true });
  }
}

test('DSH resets native preferences on the same session, including after replacing the ACP process', () =>
  verifyDefaultsAfterChildReplacement());
test('DSH remembers defaults before its first override on a pre-existing session', () =>
  verifyDefaultsAfterChildReplacement({ preexisting: true }));
test('DSH keeps the original settings when model selection succeeds but the effort is rejected', () =>
  verifyDefaultsAfterChildReplacement({ preexisting: true, rejectEffort: true }));
