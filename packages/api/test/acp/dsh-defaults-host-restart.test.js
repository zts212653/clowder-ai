import '../helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { AcpAgentService } from '../../dist/domains/cats/services/agents/providers/acp/AcpAgentService.js';
import { AcpClient } from '../../dist/domains/cats/services/agents/providers/acp/AcpClient.js';

const nativeId = 'dsh-original';
const initial = { model: 'flash', effort: 'high', history: [] };
const file = fileURLToPath(import.meta.url);

if (process.argv[2] === '--host') {
  const root = process.cwd();
  const turns = JSON.parse(process.argv[3]);
  const { defaultModel } = JSON.parse(readFileSync('admitted-launch.json', 'utf8'));
  const client = new AcpClient({ command: process.execPath, args: [join(root, 'carrier.cjs')], cwd: root });
  try {
    await client.initialize();
    const service = new AcpAgentService({
      catId: 'opus',
      projectRoot: root,
      providerName: 'dsh',
      mcpSupport: false,
      dshDefaultModel: defaultModel,
      poolKey: { projectPath: root, providerProfile: 'persisted-dsh' },
      pool: {
        async acquire() {
          return { client, release() {} };
        },
      },
    });
    const results = [];
    for (const [model, effort, sessionId] of turns) {
      const events = [];
      for await (const event of service.invoke('continue', {
        workingDirectory: root,
        sessionId,
        executionPreferences: { configurationSource: 'native_tool', model, effort },
      }))
        events.push(event);
      results.push(events);
    }
    // Host lifecycle logging can write to stdout, so keep the receipt separate.
    writeFileSync(process.argv[4], JSON.stringify({ pid: process.pid, results }), { flag: 'wx' });
  } finally {
    await client.close();
  }
} else {
  const carrier = String.raw`
const fs = require('node:fs');
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = (value) => console.log(JSON.stringify({ jsonrpc: '2.0', ...value }));
const wire = (value) => fs.appendFileSync('wire.jsonl', JSON.stringify(value) + '\n');
const id = 'dsh-original';
let state;
const describe = () => ({ sessionId: id, configOptions: [
  { id: 'model', category: 'model', currentValue: state.model, options: [{ value: 'flash' }, { value: 'pro' }] },
  { id: 'effort', category: 'thought_level', currentValue: state.effort,
    options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }] }
] });
rl.on('line', (line) => {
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
    if (params.sessionId !== id) {
      send({ id: rpcId, error: { code: -32602, message: 'no such session' } });
      return;
    }
    state = JSON.parse(fs.readFileSync('native.json', 'utf8'));
    result = describe();
  } else if (method === 'session/set_config_option') {
    state[params.configId] = params.value;
    if (params.configId === 'model') state.effort = params.value === 'pro' ? 'medium' : 'high';
    result = describe();
  } else if (method === 'session/prompt') {
    wire(['selection', params.sessionId, state.model, state.effort]);
    const text = state.history[0] ?? 'original history';
    state.history.push(text);
    fs.writeFileSync('native.json', JSON.stringify(state));
    send({ method: 'session/update', params: { sessionId: params.sessionId, update: {
      sessionUpdate: 'agent_message_chunk', content: { type: 'text', text }
    } } });
    result = { stopReason: 'end_turn' };
  }
  send({ id: rpcId, result });
});
`;

  for (const scenario of ['new', 'upgrade', 'unverified', 'unmanaged-unchanged'])
    test(`DSH original-ID defaults across Host processes (${scenario})`, () => {
      const cwd = mkdtempSync(join(tmpdir(), 'dsh-host-restart-'));
      try {
        writeFileSync(join(cwd, 'carrier.cjs'), carrier);
        const unmanagedUnchanged = scenario === 'unmanaged-unchanged';
        const verified = scenario === 'new' || scenario === 'upgrade';
        const existing = scenario !== 'new';
        writeFileSync(join(cwd, 'admitted-launch.json'), JSON.stringify(verified ? { defaultModel: 'flash' } : {}));
        let hostRun = 0;
        const run = (turns) => {
          const receipt = join(cwd, `host-${++hostRun}.json`);
          execFileSync(process.execPath, [file, '--host', JSON.stringify(turns), receipt], {
            cwd,
            env: { ...process.env, CAT_CAFE_DATA_DIR: join(cwd, 'host-data') },
          });
          return JSON.parse(readFileSync(receipt, 'utf8'));
        };
        if (unmanagedUnchanged) {
          writeFileSync(join(cwd, 'native.json'), JSON.stringify({ ...initial, history: ['original history'] }));
          const first = run([['', '', nativeId]]);
          const second = run([['', '', nativeId]]);
          assert.notEqual(first.pid, second.pid);
          for (const { results } of [first, second]) {
            assert.equal(
              results[0].some(({ type }) => type === 'error'),
              false,
              JSON.stringify(results),
            );
            assert.match(JSON.stringify(results), /original history/);
          }
          const wire = readFileSync(join(cwd, 'wire.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
          assert.deepEqual(
            wire.filter(([method]) => ['session/new', 'session/set_config_option'].includes(method)),
            [],
          );
          assert.deepEqual(
            wire.filter(([method]) => method === 'session/resume'),
            [
              ['session/resume', nativeId],
              ['session/resume', nativeId],
            ],
          );
          assert.deepEqual(
            wire.filter(([method]) => method === 'selection'),
            [
              ['selection', nativeId, 'flash', 'high'],
              ['selection', nativeId, 'flash', 'high'],
            ],
          );
          return;
        }
        if (existing) {
          writeFileSync(
            join(cwd, 'native.json'),
            JSON.stringify({
              ...initial,
              model: 'pro',
              effort: 'low',
              history: ['original history'],
            }),
          );
        }
        const first = run([['pro', 'low', existing ? nativeId : undefined]]);
        // Model/effort are now persisted by the native carrier, not the closed Host.
        assert.deepEqual(JSON.parse(readFileSync(join(cwd, 'native.json'), 'utf8')), {
          ...initial,
          model: 'pro',
          effort: 'low',
          history: existing ? ['original history', 'original history'] : ['original history'],
        });
        const second = run(
          verified
            ? [
                ...(existing
                  ? [
                      ['', '', nativeId],
                      ['pro', 'low', nativeId],
                    ]
                  : []),
                ['pro', '', nativeId],
                ['', 'low', nativeId],
                ['pro', 'low', nativeId],
                ['', '', nativeId],
              ]
            : [
                ['', '', nativeId],
                ['', 'low', nativeId],
                ['pro', '', nativeId],
                ['', '', 'missing-id'],
              ],
        );
        assert.notEqual(first.pid, second.pid);
        const wire = readFileSync(join(cwd, 'wire.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
        const bindings = wire.filter(([method]) => ['session/new', 'session/resume'].includes(method));
        const used = wire.filter(([method]) => method === 'selection');
        if (!verified) {
          for (const result of second.results.slice(0, 3)) {
            assert.match(JSON.stringify(result), /dsh_native_defaults_unavailable/);
          }
          assert.ok(second.results[3].some(({ type }) => type === 'error'));
          assert.deepEqual(bindings, [
            ['session/resume', nativeId],
            ['session/resume', nativeId],
            ['session/resume', 'missing-id'],
          ]);
          assert.deepEqual(used, [['selection', nativeId, 'pro', 'low']]);
          return;
        }
        for (const events of [...first.results, ...second.results]) {
          assert.equal(
            events.some(({ type }) => type === 'error'),
            false,
            JSON.stringify(events),
          );
          assert.match(JSON.stringify(events), /original history/);
        }
        assert.deepEqual(used, [
          ['selection', nativeId, 'pro', 'low'],
          ...(existing
            ? [
                ['selection', nativeId, 'flash', 'high'],
                ['selection', nativeId, 'pro', 'low'],
              ]
            : []),
          ['selection', nativeId, 'pro', 'medium'],
          ['selection', nativeId, 'flash', 'low'],
          ['selection', nativeId, 'pro', 'low'],
          ['selection', nativeId, 'flash', 'high'],
        ]);
        assert.deepEqual(bindings, [
          existing ? ['session/resume', nativeId] : ['session/new', null],
          ['session/resume', nativeId],
        ]);
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    });
}
