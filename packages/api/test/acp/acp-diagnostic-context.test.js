import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AcpAgentService } from '../../dist/domains/cats/services/agents/providers/acp/AcpAgentService.js';
import { AcpClient } from '../../dist/domains/cats/services/agents/providers/acp/AcpClient.js';

for (const providerName of ['google', 'Pi']) {
  for (const ending of ['complete', 'missing', 'truncated']) {
    test(`${providerName} ACP diagnostics redact ${ending} short-wrapped PEM before delivery`, async () => {
      const root = mkdtempSync(join(tmpdir(), 'acp-context-pem-'));
      const key = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' });
      const body = key.replace(/-----[^-]+-----/g, '').replace(/\s/g, '');
      const secretLines = body.match(/.{1,16}/g);
      const tail = ending === 'complete' ? '\n-----END PRIVATE KEY-----' : ending === 'truncated' ? '\n-----END' : '';
      writeFileSync(
        join(root, 'diagnostic.txt'),
        `previous benign context\n-----BEGIN PRIVATE KEY-----\n${secretLines.join('\n')}${tail}`,
      );
      const fixture = join(root, 'acp-fixture.mjs');
      writeFileSync(
        fixture,
        `import { createInterface } from 'node:readline';
import { readFileSync } from 'node:fs';
createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line);
  if (m.id === undefined) return;
  const reply = { jsonrpc: '2.0', id: m.id };
  if (m.method === 'initialize') reply.result = {
    protocolVersion: 1, agentInfo: { name: 'fixture', title: 'Fixture', version: '1' },
    agentCapabilities: { loadSession: true, promptCapabilities: {} }
  };
  else if (m.method === 'session/new') reply.result = { sessionId: 'fixture-session' };
  else if (m.method === 'session/prompt') reply.error = {
    code: -32603, message: 'upstream failed',
    data: { diagnostics: readFileSync(${JSON.stringify(join(root, 'diagnostic.txt'))}, 'utf8') }
  };
  else reply.result = {};
  process.stdout.write(JSON.stringify(reply) + '\\n');
});`,
      );
      const client = new AcpClient({ command: process.execPath, args: [fixture], cwd: root });
      try {
        await client.initialize();
        const service = new AcpAgentService({
          catId: 'opus',
          projectRoot: root,
          mcpSupport: false,
          providerName,
          poolKey: {},
          pool: {
            async acquire() {
              return { client, release() {} };
            },
          },
        });
        const messages = [];
        for await (const message of service.invoke('fixture', { workingDirectory: root })) messages.push(message);
        const error = messages.find((message) => message.type === 'error');
        assert.equal(error.errorCode, 'prompt_failure');
        assert.equal(error.metadata.cliDiagnostics.reasonCode, undefined);
        const excerpt = error.metadata.cliDiagnostics.safeExcerpt;
        assert.match(excerpt, /previous benign context/);
        assert.match(excerpt, /\[(?:PEM_REDACTED|credential redacted)\]/);
        for (const secret of secretLines) {
          assert.ok(!JSON.stringify(messages).includes(secret), 'private-key body leaked in a delivered event');
        }
        assert.doesNotMatch(error.error, /BEGIN|previous benign context/);
        assert.equal(messages.filter((message) => message.type === 'error').length, 1);
      } finally {
        await client.close();
        rmSync(root, { recursive: true, force: true });
      }
    });
  }
}

for (const [label, details, pattern, outcome = -32603] of [
  [
    'MCP startup',
    'mcp-client(node_repl): initial connection or tool synchronization failed; token=synthetic-secret',
    /dsh_resume_mcp_startup.*node_repl/s,
  ],
  [
    'file sharing',
    "EBUSY: resource busy or locked, open 'G:\\private\\synthetic-secret\\session.v4.jsonl.zstd'",
    /dsh_resume_file_access.*EBUSY/s,
  ],
  ['write lease', 'session "synthetic-secret" is already owned by an active write handle', /dsh_resume_write_lease/],
  ['unknown', 'synthetic-secret', /dsh_resume_unclassified/],
  ['no reply', '', /dsh_resume_timeout/, 'timeout'],
  ['no reply with native settings', '', /dsh_resume_timeout/, 'native-timeout'],
  ['other RPC error', 'synthetic-secret', /dsh_resume_unclassified/, -32000],
  ['unadvertised resume', '', /未声明会话恢复能力/, 'unsupported'],
  ['restored history', '', null, 'success'],
  ['resumed identity differs', '', /dsh_resume_id_mismatch/, 'foreign-id'],
  ['resumed turn returns no events', '', /empty_response/, 'empty'],
  ['non-DSH fallback', '', null, 'legacy'],
  ['non-DSH empty resume fallback', '', null, 'legacy-empty'],
]) {
  test('ACP resume: ' + label, async () => {
    const root = mkdtempSync(join(tmpdir(), 'acp-dsh-resume-'));
    const fixture = join(root, 'acp-fixture.mjs');
    const calls = join(root, 'calls.txt');
    const history = join(root, 'old-history.txt');
    const priorHistory = 'original native history\n';
    const legacy = typeof outcome === 'string' && outcome.startsWith('legacy');
    writeFileSync(history, priorHistory);
    writeFileSync(
      fixture,
      `import { createInterface } from 'node:readline';
import { appendFileSync, readFileSync } from 'node:fs';
const outcome = ${JSON.stringify(outcome)};
createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line);
  if (m.id === undefined) return;
  appendFileSync(${JSON.stringify(calls)}, JSON.stringify([m.method, m.params?.sessionId]) + '\\n');
  const reply = { jsonrpc: '2.0', id: m.id };
  if (m.method === 'initialize') reply.result = {
    protocolVersion: 1, agentInfo: { name: ${JSON.stringify(legacy ? 'fixture' : 'deepseek-harness-acp')}, version: '0.0.1' },
    agentCapabilities: { loadSession: false, sessionCapabilities: outcome === 'unsupported' ? {} : { resume: {} } }
  };
  else if (m.method === 'session/resume') {
    if (outcome.endsWith?.('timeout')) return;
    if (outcome === 'foreign-id') reply.result = { sessionId: 'different-native-id' };
    else if (['success', 'empty', 'legacy-empty'].includes(outcome)) reply.result = { sessionId: m.params.sessionId };
    else reply.error = {
      code: typeof outcome === 'number' ? outcome : -32000,
      message: 'Internal error synthetic-secret', data: { details: ${JSON.stringify(details)} }
    };
  }
  else if (m.method === 'session/new') reply.result = { sessionId: 'unwanted-fresh-id' };
  else if (m.method === 'session/prompt') {
    const sessionId = m.params.sessionId;
    if (sessionId === 'old-id' && ['empty', 'legacy-empty'].includes(outcome)) {
      reply.result = { stopReason: 'end_turn' };
      process.stdout.write(JSON.stringify(reply) + '\\n');
      return;
    }
    const text = sessionId === 'old-id' ? readFileSync(${JSON.stringify(history)}, 'utf8') : 'fresh response';
    if (sessionId === 'old-id') appendFileSync(${JSON.stringify(history)}, 'new turn\\n');
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: {
      sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }
    } }) + '\\n');
    reply.result = { stopReason: 'end_turn' };
  } else reply.result = {};
  process.stdout.write(JSON.stringify(reply) + '\\n');
});`,
    );
    const client = new AcpClient({ command: process.execPath, args: [fixture], cwd: root });
    const sendRequest = client.sendRequest.bind(client);
    client.sendRequest = (method, params, timeout) =>
      sendRequest(method, params, method === 'session/resume' ? 100 : timeout);
    const bindings = [];
    try {
      await client.initialize();
      const service = new AcpAgentService({
        catId: 'opus',
        projectRoot: root,
        mcpSupport: false,
        providerName: legacy ? 'fixture' : 'dsh',
        poolKey: {},
        pool: {
          rememberSession(_key, id) {
            bindings.push(id);
          },
          async acquire() {
            return { client, release() {} };
          },
        },
      });
      const events = [];
      for await (const event of service.invoke('fixture', {
        workingDirectory: root,
        sessionId: 'old-id',
        ...(outcome === 'native-timeout'
          ? { executionPreferences: { configurationSource: 'native_tool', model: '', effort: 'fixture' } }
          : {}),
        ...(label === 'MCP startup'
          ? { frozenAcpMcpServers: [{ name: 'node_repl', command: process.execPath, args: [], env: [] }] }
          : {}),
      }))
        events.push(event);
      const failure = events.find(({ type }) => type === 'error');
      const wire = readFileSync(calls, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      const expected = [['initialize', null]];
      if (outcome !== 'unsupported') expected.push(['session/resume', 'old-id']);
      if (['success', 'empty', 'legacy-empty'].includes(outcome)) expected.push(['session/prompt', 'old-id']);
      if (legacy) expected.push(['session/new', null], ['session/prompt', 'unwanted-fresh-id']);
      assert.deepEqual(wire, expected);
      if (pattern) {
        assert.match(failure?.error ?? '', pattern);
        assert.doesNotMatch(JSON.stringify(events), /synthetic-secret|unwanted-fresh-id|different-native-id/);
        assert.deepEqual(bindings, outcome === 'empty' ? ['old-id'] : []);
        assert.equal(readFileSync(history, 'utf8'), priorHistory);
      } else {
        assert.equal(failure, undefined);
        assert.deepEqual(
          bindings,
          outcome === 'legacy-empty' ? ['old-id', 'unwanted-fresh-id'] : [legacy ? 'unwanted-fresh-id' : 'old-id'],
        );
        assert.match(JSON.stringify(events), outcome === 'success' ? /original native history/ : /fresh response/);
      }
    } finally {
      await client.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
}
