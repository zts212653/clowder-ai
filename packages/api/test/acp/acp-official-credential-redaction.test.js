import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { symbols } from 'pino';
import { AcpClient } from '../../dist/domains/cats/services/agents/providers/acp/AcpClient.js';
import { createAgentAdapterAcpRuntime } from '../../dist/domains/plugin/declared/agent-adapter/launch/agent-adapter-acp-runtime.js';
import { logger } from '../../dist/infrastructure/logger.js';
import { queryWindowsJobStopEvidence, readWindowsJobOwnerRecords } from '../../dist/utils/windows-job-owner.js';
import { prepareWindowsProviderHost } from '../../dist/utils/windows-provider-host.js';

test('the native ACP grant redacts only admitted credentials and keeps its exact session binding', async (t) => {
  const parent = await realpath(tmpdir());
  const cwd = await mkdtemp(join(parent, 'official-acp-wire-'));
  const secret = 'fixture-admitted-value-not-a-real-provider-credential';
  const ambient = 'ambient-fixture-value-outside-admitted-environment';
  const previous = process.env.ANTHROPIC_API_KEY;
  const previousDataDir = process.env.CAT_CAFE_DATA_DIR;
  process.env.ANTHROPIC_API_KEY = ambient;
  process.env.CAT_CAFE_DATA_DIR = cwd;
  const command = join(cwd, 'fixture-acp.cjs');
  const nativeId = 'native-id-' + secret;
  await writeFile(
    command,
    `const readline = require('node:readline');
const secret = process.env.OPENAI_API_KEY;
const ambient = ${JSON.stringify(ambient)};
const nativeId = 'native-id-' + secret;
if (!secret || process.env.ANTHROPIC_API_KEY) process.exit(2);
const send = (value) => console.log(JSON.stringify({ jsonrpc: '2.0', ...value }));
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const { method, id, params } = JSON.parse(line);
  if (id === undefined) return;
  if (method === 'initialize') {
    send({ id, result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: 'fixture', version: '1' } } });
  } else if (method === 'session/new') {
    send({ id, result: { sessionId: nativeId } });
  } else if (method === 'session/prompt') {
    if (params.sessionId !== nativeId) process.exit(3);
    for (const matched of ['different-session', nativeId]) {
      send({ method: 'session/update', params: { sessionId: matched, update: {
        sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'fixture echo ' + secret + ' ' + ambient }
      } } });
    }
    send({ id, result: { stopReason: 'end_turn' } });
  } else if (method === 'session/set_config_option') {
    if (params.value === 'close-fixture') {
      process.stderr.write('fixture child exit ' + secret + '\\n', () => process.exit(1));
      return;
    }
    send({ id, error: { code: -32012, message: 'fixture wire error ' + secret, data: { detail: secret } } });
  } else {
    send({ id, result: {} });
  }
});
`,
  );
  const logs = [];
  t.mock.method(logger[symbols.streamSym], 'write', (line) => logs.push(line));
  const client = new AcpClient({
    command: process.execPath,
    args: [command],
    cwd,
    inheritParentEnv: false,
    preparedEnv: {
      ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
      OPENAI_API_KEY: secret,
    },
    ...(process.platform === 'win32' && { prepareProviderHost: () => prepareWindowsProviderHost({ dataDir: cwd }) }),
  });
  t.after(async () => {
    await client.close().catch(() => {});
    if (previous === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = previous;
    if (previousDataDir === undefined) delete process.env.CAT_CAFE_DATA_DIR;
    else process.env.CAT_CAFE_DATA_DIR = previousDataDir;
    assert.equal(dirname(await realpath(cwd)), parent);
    await rm(cwd, { recursive: true, force: true });
  });
  const acp = createAgentAdapterAcpRuntime(async () => {
    await client.initialize();
    return { client, cwd };
  }, t.signal);

  assert.deepEqual(await acp.open({ hostSessionId: 'host-session' }, t.signal), {
    ok: true,
    nativeSessionId: nativeId,
  });
  const { records, invalidPaths } = await readWindowsJobOwnerRecords(cwd);
  assert.deepEqual(invalidPaths, []);
  assert.equal(records.length, process.platform === 'win32' ? 1 : 0);
  const [job] = records;
  if (job) {
    assert.equal(job.apiPid, client.pid);
    assert.equal((await queryWindowsJobStopEvidence(job)).verdict, 'present');
  }
  const frames = await Array.fromAsync(
    await acp.prompt({ hostSessionId: 'host-session', prompt: 'fixture prompt' }, t.signal),
  );
  assert.equal(frames.length, 2);
  assert.equal(frames[0].kind, 'update');
  assert.equal(frames[0].update.sessionId, nativeId);
  const text = frames[0].update.update.content.text;
  assert.match(text, /fixture echo/);
  assert.ok(text.includes(ambient), 'ambient content outside the authorised env is not transformed');
  assert.ok(!text.includes(secret), 'the admitted credential must not reach the official prompt stream');
  assert.deepEqual(frames[1], { kind: 'terminal', stopReason: 'end_turn', finalResponse: true });

  await assert.rejects(client.setSessionConfigOption(nativeId, 'model', 'fixture'), (error) => {
    assert.equal(error.code, -32012);
    assert.match(error.message, /fixture wire error/);
    assert.ok(!JSON.stringify({ message: error.message, data: error.data }).includes(secret));
    return true;
  });
  await assert.rejects(client.setSessionConfigOption(nativeId, 'model', 'close-fixture'), /ACP process exited/);
  const diagnostics = logs.join('');
  assert.match(diagnostics, /fixture child exit/);
  assert.ok(!diagnostics.includes(secret));
  await acp.release('host-session');
  if (job) {
    assert.equal((await queryWindowsJobStopEvidence(job)).verdict, 'absent');
    assert.deepEqual(await readWindowsJobOwnerRecords(cwd), { records: [], invalidPaths: [] });
  }
});
