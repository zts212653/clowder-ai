import assert from 'node:assert/strict';
import { readFile, realpath, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { getRegisteredAcpConfig } from '../dist/config/cat-config-loader.js';
import { grantAgentAdapterNativeRuntime } from '../dist/domains/plugin/declared/agent-adapter-native/agent-adapter-native-grant.js';
import { invalidateCliCommand, resolveCliCommand } from '../dist/utils/cli-resolve.js';
import { setupBundledOfficialAgentRuntime } from './helpers/bundled-official-agent-runtime.js';

async function setupOpenCodeAcpFixture(t) {
  assert.equal(process.env.CAT_CAFE_TEST_SANDBOX, '1');
  const ref = { pluginId: 'official.agent-opencode', contributionId: 'opencode' };
  const { registry, projectRoot } = await setupBundledOfficialAgentRuntime(t, [ref.pluginId], {
    grantAgentAdapterNativeRuntime,
  });
  const shim = join(projectRoot, process.platform === 'win32' ? 'opencode.cmd' : 'opencode');
  const script = join(projectRoot, 'fixture.js');
  const callsFile = join(projectRoot, 'acp.ndjson');
  const nativeId = 'fixture-native-session';
  await writeFile(callsFile, '');
  await writeFile(
    script,
    [
      'const { appendFileSync } = require("node:fs");',
      'const { createInterface } = require("node:readline");',
      `const nativeId = ${JSON.stringify(nativeId)};`,
      `const log = ${JSON.stringify(callsFile)};`,
      'appendFileSync(log, JSON.stringify({ method: "fixture/spawn" }) + "\\n");',
      'const send = (message) => console.log(JSON.stringify({ jsonrpc: "2.0", ...message }));',
      'createInterface({ input: process.stdin }).on("line", (line) => {',
      '  const { method, id, params } = JSON.parse(line);',
      '  appendFileSync(log, JSON.stringify({ method, params }) + "\\n");',
      '  let result = {};',
      '  if (method === "initialize") result = { protocolVersion: 1, authMethods: [], agentCapabilities: { loadSession: true, mcpCapabilities: { http: true }, sessionCapabilities: { close: true } } };',
      '  if (method === "session/new" || method === "session/load") result = { sessionId: nativeId, configOptions: [{ id: "model", category: "model" }] };',
      '  if (method === "session/prompt") {',
      '    send({ method: "session/update", params: { sessionId: nativeId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "fixture answer" } } } });',
      '    result = { stopReason: "end_turn" };',
      '  }',
      '  if (id !== undefined) send({ id, result });',
      '});',
    ].join('\n'),
  );
  await writeFile(
    shim,
    process.platform === 'win32'
      ? `@echo off\r\n"${process.execPath}" "%~dp0\\fixture.js" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`,
    { mode: 0o700 },
  );
  const oldPath = process.env.PATH;
  process.env.PATH = projectRoot + delimiter + oldPath;
  invalidateCliCommand('opencode');
  t.after(() => {
    process.env.PATH = oldPath;
    invalidateCliCommand('opencode');
  });
  const command = resolveCliCommand('opencode');
  assert.ok(command);
  assert.equal(await realpath(command), await realpath(shim));

  const catId = 'fixture-opencode-acp';
  const owner = { userId: 'synthetic', threadId: 'fixture-thread' };
  const provider = registry.resolve(ref, { catId });
  assert.ok(provider);
  const options = {
    executionAccountProjectRoot: projectRoot,
    executionPreferences: { clientId: 'opencode', carrier: 'acp', model: 'fixture/model' },
    workingDirectory: projectRoot,
    auditContext: owner,
  };
  return { provider, projectRoot, catId, options, callsFile, nativeId };
}

test('the bundled OpenCode ACP reloads the same native session for changed frozen MCP selection', async (t) => {
  const { provider, projectRoot, options, callsFile, nativeId } = await setupOpenCodeAcpFixture(t);
  const sessionId = 'fixture-host-session';
  const mcp = (tag) =>
    Object.freeze([
      Object.freeze({
        name: 'fixture',
        type: 'http',
        url: `http://127.0.0.1:1/${tag}`,
        headers: Object.freeze([]),
      }),
    ]);
  const before = mcp('before');
  const after = mcp('after');
  const opened = await provider.openSession(
    {
      sessionId,
      cwd: projectRoot,
      instructions: 'fixture identity',
      hostOptions: { ...options, frozenAcpMcpServers: before },
    },
    t.signal,
  );
  assert.deepEqual(opened.binding, { state: 'bound', nativeSessionId: nativeId });
  try {
    for (const [index, servers] of [before, after].entries()) {
      const result = await provider.startTurn(
        sessionId,
        {
          invocation: { invocationId: `fixture-acp-turn-${index}`, callbackEnv: {}, mcpServers: [] },
          prompt: { kind: 'frozen', text: 'fixture prompt' },
          hostOptions: { ...options, frozenAcpMcpServers: servers },
        },
        t.signal,
      );
      assert.ok(result.ok);
      const events = await Array.fromAsync(result.events);
      assert.ok(events.some(({ type, text }) => type === 'output' && text === 'fixture answer'));
      assert.equal(events.at(-1).outcome, 'completed');
    }
  } finally {
    await provider.release(sessionId, 'fixture complete');
  }
  const rpc = (await readFile(callsFile, 'utf8')).trim().split('\n').map(JSON.parse);
  const openedSessions = rpc.filter(({ method }) => method === 'session/new');
  assert.equal(openedSessions.length, 1);
  assert.deepEqual(openedSessions[0].params.mcpServers, before);
  const reloaded = rpc.filter(({ method }) => method === 'session/load');
  assert.equal(reloaded.length, 1);
  assert.equal(reloaded[0].params.sessionId, nativeId);
  assert.deepEqual(reloaded[0].params.mcpServers, after);
  assert.ok(
    rpc.some(({ method, params }) => method === 'session/set_config_option' && params.value === 'fixture/model'),
  );
});

test('the bundled OpenCode ACP refuses saved experimental HTTP transport before starting stdio', async (t) => {
  const { provider, projectRoot, catId, options, callsFile } = await setupOpenCodeAcpFixture(t);
  const acp = { command: 'opencode', startupArgs: ['acp'], transport: 'httpstream', experimental: true };
  await writeFile(
    join(projectRoot, 'cat-template.json'),
    JSON.stringify({ breeds: [{ catId, variants: [{ catId, acp }] }] }),
  );
  assert.deepEqual(getRegisteredAcpConfig(catId, projectRoot, { persistMigrations: false }), acp);

  const sessionId = 'fixture-httpstream-session';
  const opened = await provider.openSession(
    {
      sessionId,
      cwd: projectRoot,
      instructions: 'fixture identity',
      hostOptions: { ...options, frozenAcpMcpServers: [] },
    },
    t.signal,
  );
  if (opened.ok) await provider.release(sessionId, 'fixture complete');

  assert.equal(await readFile(callsFile, 'utf8'), '', 'requested HTTP transport must not spawn the stdio client');
  assert.deepEqual(opened, { ok: false, code: 'failed', reason: 'unsupported_transport' });
});
