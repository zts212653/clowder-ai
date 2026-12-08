import assert from 'node:assert/strict';
import { readFile, realpath, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { catRegistry } from '@cat-cafe/shared';
import Fastify from 'fastify';
import { getRegisteredAcpConfig } from '../../dist/config/cat-config-loader.js';
import { AgentRegistry } from '../../dist/domains/cats/services/agents/registry/AgentRegistry.js';
import {
  RegisteredSessionAgentService,
  selectSessionAgentService,
} from '../../dist/domains/cats/services/agents/session-contract/registered-session-agent-service.js';
import { resolveRuntimeMemberSessionRef } from '../../dist/domains/plugin/declared/agent-adapter-official-clients.js';
import { windowsPluginAgentBindingFailure } from '../../dist/domains/plugin/declared/windows-plugin-agent-binding.js';
import { nativeSessionControlRoutes } from '../../dist/routes/native-session-control-routes.js';
import { nativeControlScope } from '../../dist/routes/native-session-target.js';
import { invalidateCliCommand, resolveCliCommand } from '../../dist/utils/cli-resolve.js';
import {
  createWindowsProviderHostScope,
  withWindowsProviderHostScope,
} from '../../dist/utils/windows-provider-host.js';
import { setupBundledOfficialAgentRuntime } from '../helpers/bundled-official-agent-runtime.js';

async function setupOpenCodeAcpFixture(t, compaction) {
  assert.equal(process.env.CAT_CAFE_TEST_SANDBOX, '1');
  const ref = { pluginId: 'official.agent-opencode', contributionId: 'opencode' };
  const { registry, projectRoot } = await setupBundledOfficialAgentRuntime(t, [ref.pluginId]);
  const shim = join(projectRoot, process.platform === 'win32' ? 'opencode.cmd' : 'opencode');
  const script = join(projectRoot, 'fixture.js');
  const callsFile = join(projectRoot, 'acp.ndjson');
  const nativeId = compaction ? 'ses_fixtureF306' : 'ses_fixtureNative';
  await writeFile(callsFile, '');
  await writeFile(
    script,
    [
      'const { appendFileSync } = require("node:fs");',
      'const { createInterface } = require("node:readline");',
      `const nativeId = ${JSON.stringify(nativeId)};`,
      `const compaction = ${JSON.stringify(compaction ?? null)};`,
      `const log = ${JSON.stringify(callsFile)};`,
      'appendFileSync(log, JSON.stringify({ method: "fixture/spawn" }) + "\\n");',
      'const send = (message) => console.log(JSON.stringify({ jsonrpc: "2.0", ...message }));',
      'const update = (sessionId, update) => send({ method: "session/update", params: { sessionId, update } });',
      'createInterface({ input: process.stdin }).on("line", (line) => {',
      '  const { method, id, params } = JSON.parse(line);',
      '  appendFileSync(log, JSON.stringify({ method, params }) + "\\n");',
      '  let result = {};',
      '  if (method === "initialize") result = { protocolVersion: 1, authMethods: [], agentCapabilities: { loadSession: true, mcpCapabilities: { http: true }, sessionCapabilities: { close: true } } };',
      '  if (method === "session/new" || method === "session/load") result = { sessionId: nativeId, configOptions: [{ id: "model", category: "model" }] };',
      '  if (method === "session/load" && compaction) {',
      '    update(nativeId, { sessionUpdate: "session_info_update", _meta: { "opencode/compaction": { reason: "manual", status: "completed", messageId: "msg_replayed" } } });',
      '    update(nativeId, { sessionUpdate: "available_commands_update", availableCommands: [{ name: "compact" }] });',
      '  }',
      '  if (method === "session/prompt") {',
      '    if (params.prompt[0]?.text === "/compact") {',
      '      const mark = (sessionId, status, messageId, extra) => update(sessionId, { sessionUpdate: "session_info_update", _meta: { ...extra, "opencode/compaction": { reason: "manual", status, messageId } } });',
      '      const child = { "opencode/child-session": { sessionId: "ses_child" } };',
      '      mark(nativeId, "started", "msg_child", child);',
      '      mark(nativeId, "completed", "msg_child", child);',
      '      mark(nativeId, "started", "msg_f306");',
      '      mark("ses_foreign", "completed", "msg_f306");',
      '      mark(nativeId, "completed", "msg_replayed");',
      '      mark(nativeId, compaction, "msg_f306");',
      '    } else update(nativeId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "fixture answer" } });',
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
  const prior = catRegistry.getAllConfigs();
  const model = 'fixture/model';
  const member = { id: catId, clientId: 'opencode', carrier: 'acp', defaultModel: model, mcpSupport: false };
  catRegistry.register(catId, member);
  t.after(() => {
    catRegistry.reset();
    for (const [id, config] of Object.entries(prior)) catRegistry.register(id, config);
  });
  const owner = { userId: 'synthetic', threadId: 'fixture-thread' };
  const options = {
    executionAccountProjectRoot: projectRoot,
    executionPreferences: { clientId: 'opencode', carrier: 'acp', model },
    workingDirectory: projectRoot,
    auditContext: owner,
  };
  const readCalls = async () => (await readFile(callsFile, 'utf8')).split('\n').filter(Boolean).map(JSON.parse);
  const withJob = async (invocationId, run) => {
    const scope =
      process.platform === 'win32'
        ? await createWindowsProviderHostScope({
            dataDir: join(projectRoot, 'state'),
            execution: { executionId: invocationId, invocationId, ...owner, catId },
          })
        : undefined;
    try {
      return await withWindowsProviderHostScope(scope, run);
    } finally {
      if (scope) {
        assert.equal(await scope.close(), true);
        scope.clearEvidence();
      }
    }
  };
  return { registry, ref, projectRoot, member, options, readCalls, withJob, nativeId, model };
}

test('the bundled OpenCode ACP reloads the same native session for changed frozen MCP selection', async (t) => {
  const { registry, ref, member, projectRoot, options, readCalls, withJob, nativeId, model } =
    await setupOpenCodeAcpFixture(t);
  const provider = registry.resolve(ref, { catId: member.id });
  assert.ok(provider);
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
      model,
      hostOptions: { ...options, frozenAcpMcpServers: before },
    },
    t.signal,
  );
  assert.deepEqual(opened, { ok: true, binding: { state: 'pending_first_input' } });
  assert.deepEqual(await readCalls(), []);
  try {
    for (const [index, servers] of [before, after].entries()) {
      const invocationId = `fixture-acp-turn-${index}`;
      let prepared = 0;
      const events = await withJob(invocationId, async () => {
        const result = await provider.startTurn(
          sessionId,
          {
            invocation: { invocationId, callbackEnv: {}, mcpServers: [] },
            prompt: { kind: 'frozen', text: 'fixture prompt' },
            hostOptions: {
              ...options,
              invocationId,
              systemPrompt: `dynamic context ${index}`,
              frozenAcpMcpServers: servers,
              async beforeProviderLaunch(snapshot) {
                prepared += 1;
                assert.equal(snapshot.runtime.model, model);
                assert.equal(snapshot.message.body, 'fixture prompt');
                assert.equal((await readCalls()).filter(({ method }) => method === 'session/prompt').length, index);
              },
            },
          },
          t.signal,
        );
        assert.ok(result.ok);
        return Array.fromAsync(result.events);
      });
      assert.equal(prepared, 1, JSON.stringify(events));
      assert.deepEqual(
        events.filter(({ type }) => type === 'native_bound').map(({ nativeSessionId }) => nativeSessionId),
        index === 0 ? [nativeId] : [],
      );
      assert.ok(events.some(({ type, text }) => type === 'output' && text === 'fixture answer'));
      assert.equal(events.at(-1).outcome, 'completed');
    }
  } finally {
    await provider.release(sessionId, 'fixture complete');
  }
  const rpc = await readCalls();
  const openedSessions = rpc.filter(({ method }) => method === 'session/new');
  assert.equal(openedSessions.length, 1);
  assert.deepEqual(openedSessions[0].params.mcpServers, before);
  const reloaded = rpc.filter(({ method }) => method === 'session/load');
  assert.equal(reloaded.length, 1);
  assert.equal(reloaded[0].params.sessionId, nativeId);
  assert.deepEqual(reloaded[0].params.mcpServers, after);
  assert.deepEqual(
    rpc.filter(({ method }) => method === 'session/prompt').map(({ params }) => params.prompt[0].text),
    ['fixture identity\n\ndynamic context 0\n\nfixture prompt', 'dynamic context 1\n\nfixture prompt'],
  );
  assert.ok(
    rpc.some(({ method, params }) => method === 'session/set_config_option' && params.value === 'fixture/model'),
  );
});

for (const status of ['completed', 'failed']) {
  test(`the OpenCode ACP native compaction honors its scoped ${status} marker`, async (t) => {
    const { registry, ref, member, projectRoot, options, readCalls, withJob, nativeId, model } =
      await setupOpenCodeAcpFixture(t, status);
    const provider = registry.resolve(ref, { catId: member.id });
    assert.ok(provider);
    const durableSessionId = 'fixture-host-session';
    const opened = await withJob('fixture-f306-open', () =>
      provider.openSession(
        {
          sessionId: durableSessionId,
          cwd: projectRoot,
          instructions: 'fixture identity',
          model,
          resume: { nativeSessionId: nativeId, onUnavailable: 'fail' },
          hostOptions: { ...options, invocationId: 'fixture-f306-open', frozenAcpMcpServers: [] },
        },
        t.signal,
      ),
    );
    assert.deepEqual(opened, { ok: true, binding: { state: 'bound', nativeSessionId: nativeId } });
    try {
      const session = {
        id: durableSessionId,
        ...options.auditContext,
        cliSessionId: nativeId,
        workingDirectory: projectRoot,
        hostExecutionBoundary: {
          v: 1,
          clientId: 'opencode',
          carrier: 'acp',
          implementationKey: 'plugin:official.agent-opencode/opencode',
          implementationGeneration: 'fixture',
          accountRef: null,
          workspaceRoot: projectRoot,
          projectRoot,
        },
      };
      const observed = [];
      const request = {
        sessionId: nativeId,
        invocationId: 'fixture-f306',
        timeoutMs: 15_000,
        scope: nativeControlScope(session),
        onObserved: async (event) => {
          observed.push(event);
        },
      };
      const compact = provider.nativeControl?.requestNativeCompaction;
      assert.equal(typeof compact, 'function');
      const agents = new AgentRegistry();
      agents.register(member.id, { requestNativeCompaction: compact });
      const app = Fastify();
      t.after(() => app.close());
      await app.register(nativeSessionControlRoutes, {
        enabled: true,
        agentRegistry: agents,
        threadStore: { get: async () => ({ id: session.threadId, createdBy: session.userId }) },
        sessionChainStore: { getActive: () => assert.fail('Unauthorized user must not query a native session') },
      });
      const beforeForeignRequest = await readCalls();
      const foreign = await app.inject({
        method: 'POST',
        url: `/api/threads/${session.threadId}/sessions/${member.id}/compact-native`,
        headers: { 'x-cat-cafe-user': 'other' },
      });
      assert.equal(foreign.statusCode, 403);
      assert.deepEqual(await readCalls(), beforeForeignRequest);
      if (status === 'completed') {
        const event = await withJob(request.invocationId, () => compact(request));
        assert.equal(event.runtimeSessionId, nativeId);
        assert.match(event.evidenceRef, /msg_f306$/);
        assert.deepEqual(observed, [event]);
      } else {
        await assert.rejects(
          withJob(request.invocationId, () => compact(request)),
          /did not complete/,
        );
        assert.deepEqual(observed, []);
      }
      const calls = await readCalls();
      const prompts = calls.filter(({ method }) => method === 'session/prompt');
      assert.deepEqual(
        prompts.map(({ params }) => [params.sessionId, params.prompt[0].text]),
        [[nativeId, '/compact']],
      );
    } finally {
      await provider.release(durableSessionId, 'fixture complete');
    }
  });
}

test('the bundled OpenCode ACP refuses saved experimental HTTP transport before starting stdio', async (t) => {
  const { registry, projectRoot, member, ref, readCalls } = await setupOpenCodeAcpFixture(t);
  const catId = member.id;
  const acp = { command: 'opencode', startupArgs: ['acp'], transport: 'httpstream', experimental: true };
  await writeFile(
    join(projectRoot, 'cat-template.json'),
    JSON.stringify({ breeds: [{ catId, variants: [{ catId, acp }] }] }),
  );
  const saved = getRegisteredAcpConfig(catId, projectRoot, { persistMigrations: false });
  assert.deepEqual(saved, acp);
  const binding = resolveRuntimeMemberSessionRef(member, undefined, saved.agentProvider);
  assert.deepEqual(binding, ref);
  const agents = new AgentRegistry();
  await agents.refresh(async () => {
    const unavailable = windowsPluginAgentBindingFailure(true, member, saved, binding);
    if (unavailable) {
      agents.markUnavailable(catId, unavailable);
      return;
    }
    agents.register(
      catId,
      await selectSessionAgentService(
        binding,
        (selected) => new RegisteredSessionAgentService({ catId, registry, ref: selected }),
        () => assert.fail('Saved official binding unexpectedly fell through to a legacy provider'),
      ),
    );
  });
  assert.equal(agents.has(catId), false);
  assert.throws(() => agents.get(catId), {
    name: 'AgentServiceUnavailableError',
    message: /\(ACP_TRANSPORT_RETIRED\)/,
  });
  assert.deepEqual(await readCalls(), [], 'requested HTTP transport must not spawn the stdio client');
});
