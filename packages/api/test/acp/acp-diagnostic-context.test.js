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
        assert.match(excerpt, /\[PEM_REDACTED\]/);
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

for (const [label, details, pattern] of [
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
]) {
  test('DSH resume preserves the old binding on ' + label, async () => {
    const root = mkdtempSync(join(tmpdir(), 'acp-dsh-resume-'));
    const fixture = join(root, 'acp-fixture.mjs');
    const calls = join(root, 'calls.txt');
    writeFileSync(
      fixture,
      `import { createInterface } from 'node:readline';
import { appendFileSync } from 'node:fs';
createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line);
  if (m.id === undefined) return;
  appendFileSync(${JSON.stringify(calls)}, m.method + '\\n');
  const reply = { jsonrpc: '2.0', id: m.id };
  if (m.method === 'initialize') reply.result = {
    protocolVersion: 1, agentInfo: { name: 'deepseek-harness-acp', version: '0.0.1' },
    agentCapabilities: { loadSession: false, sessionCapabilities: { resume: {} } }
  };
  else if (m.method === 'session/resume') reply.error = {
    code: -32603, message: 'Internal error', data: { details: ${JSON.stringify(details)} }
  };
  else if (m.method === 'session/new') reply.result = { sessionId: 'unwanted-fresh-id' };
  else reply.result = { stopReason: 'end_turn' };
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
        providerName: 'dsh',
        poolKey: {},
        pool: {
          async acquire() {
            return { client, release() {} };
          },
        },
      });
      const events = [];
      for await (const event of service.invoke('fixture', {
        workingDirectory: root,
        sessionId: 'old-id',
        ...(label === 'MCP startup'
          ? { frozenAcpMcpServers: [{ name: 'node_repl', command: process.execPath, args: [], env: [] }] }
          : {}),
      }))
        events.push(event);
      const failure = events.find(({ type }) => type === 'error');
      assert.match(failure?.error ?? '', pattern);
      assert.doesNotMatch(JSON.stringify(events), /synthetic-secret|unwanted-fresh-id/);
      assert.doesNotMatch(readFileSync(calls, 'utf8'), /session\/new|session\/prompt/);
    } finally {
      await client.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
}
