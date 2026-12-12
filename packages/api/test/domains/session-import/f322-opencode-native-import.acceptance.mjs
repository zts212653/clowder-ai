import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, realpath, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { catRegistry } from '@cat-cafe/shared';
import { createUnixProviderHostScope } from '../../../dist/domains/plugin/declared/agent-adapter/launch/agent-adapter-platform-process.js';
import { declaredDiscoveryProcess } from '../../../dist/domains/plugin/declared/agent-adapter/launch/declared-discovery-process.js';
import { sourceSemver } from '../../../dist/domains/plugin/manager/local-directory-semver.js';
import { resolveCliCommand } from '../../../dist/utils/cli-resolve.js';
import { resolveWindowsSpawnPlan } from '../../../dist/utils/cli-spawn-win.js';
import {
  bindWindowsProviderHostScope,
  createWindowsProviderHostScope,
} from '../../../dist/utils/windows-provider-host.js';
import { setupBundledOfficialAgentRuntime } from '../../helpers/bundled-official-agent-runtime.js';

test('the bundled OpenCode Worker adopts the installed CLI history and invokes the exact saved native ID', async (t) => {
  assert.equal(process.env.CAT_CAFE_TEST_SANDBOX, '1', 'run through scripts/with-test-home.mjs');
  const ref = { pluginId: 'official.agent-opencode', contributionId: 'opencode-run-json' };
  const catId = 'opencode-import-fixture';
  const model = 'localproof/fixture';
  const command = resolveCliCommand('opencode');
  assert.ok(command, 'An installed compatible OpenCode executable is required');
  const plan = process.platform === 'win32' ? resolveWindowsSpawnPlan(command, []) : { command, shell: false };
  assert.ok(!plan.shell, 'The chosen OpenCode executable must launch without a shell');
  const path = await realpath(plan.command);
  const version = await declaredDiscoveryProcess({
    action: 'detect',
    plans: [
      {
        id: 'fixture-opencode-version',
        action: 'detect',
        executable: { source: 'path', command: 'opencode' },
        args: ['--version'],
        cwd: 'privateHome',
        transport: 'stdio',
      },
    ],
    signal: t.signal,
    lifetime: t.signal,
    async assertCurrent() {},
    async run({ requestId, planId }, { openProcess }) {
      assert.ok(openProcess);
      const child = await openProcess({ hostSessionId: requestId, planId }, t.signal);
      await child.endInput();
      const [stdout, stderr, [exit]] = await Promise.all([
        Array.fromAsync(child.stdout),
        Array.fromAsync(child.stderr),
        Array.fromAsync(child.exit),
      ]);
      assert.deepEqual(exit, { code: 0, signal: null });
      return /^opencode v(\d+\.\d+\.\d+)\s*$/im.exec(
        [stdout, stderr].map((bytes) => Buffer.concat(bytes).toString()).join('\n'),
      )?.[1];
    },
  });
  assert.ok(version && sourceSemver.satisfies(version, '>=2.4.3'), 'Run JSON requires OpenCode 2.4.3 or later');
  const executable = { path, version };
  catRegistry.register(catId, {
    id: catId,
    clientId: 'opencode',
    carrier: 'cli',
    defaultModel: model,
    agentProvider: 'plugin:official.agent-opencode/opencode-run-json',
    configurationSource: 'native_tool',
    mcpSupport: false,
  });
  const { registry, projectRoot } = await setupBundledOfficialAgentRuntime(t, [ref.pluginId]);
  const root = await realpath(projectRoot);
  const cwd = join(root, 'workspace');
  const home = join(root, 'native-home');
  const data = join(root, 'native-data');
  const ownerDir = join(root, 'job-evidence');
  await Promise.all([cwd, home, data, ownerDir].map((path) => mkdir(path)));
  const savedEnv = process.env;
  process.env = {
    SystemRoot: savedEnv.SystemRoot,
    PATH: savedEnv.PATH,
    HOME: home,
    USERPROFILE: home,
    APPDATA: home,
    LOCALAPPDATA: home,
    PROGRAMDATA: home,
    XDG_CONFIG_HOME: home,
    XDG_CACHE_HOME: home,
    XDG_STATE_HOME: home,
    XDG_DATA_HOME: data,
    CAT_CAFE_OPENCODE_DATA_HOME: data,
    TEMP: root,
    TMP: root,
    CAT_CAFE_TEST_SANDBOX: '1',
    OPENCODE_DISABLE_MODELS_FETCH: '1',
    OPENCODE_DISABLE_AUTOUPDATE: '1',
    LOCAL_SYNTHETIC_OPENCODE_KEY: 'f322-fictional-only',
  };
  t.after(() => {
    process.env = savedEnv;
  });

  const original = 'F322-ORIGINAL-NATIVE-HISTORY';
  const marker = 'F322_CURRENT_CAT_NATIVE_SYSTEM_SLOT';
  const requests = [];
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
      response.writeHead(404).end();
      return;
    }
    const body = JSON.parse(await new Response(request).text());
    const hasHistory = JSON.stringify(body.messages).includes(original);
    const hasInstructions = JSON.stringify(body.messages).includes(marker);
    requests.push({ model: body.model, hasHistory, hasInstructions });
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    const chunk = (delta, finish_reason) =>
      response.write(
        `data: ${JSON.stringify({
          id: 'chatcmpl_f322',
          object: 'chat.completion.chunk',
          created: 1,
          model: 'fixture',
          choices: [{ index: 0, delta, finish_reason }],
        })}\n\n`,
      );
    chunk({ role: 'assistant', content: hasHistory ? original : 'NO_HISTORY' }, null);
    chunk({}, 'stop');
    response.end('data: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const provider = registry.resolve(ref, { catId });
  assert.ok(provider?.windowsProviderHosts);
  await writeFile(
    join(cwd, 'opencode.json'),
    JSON.stringify({
      model,
      small_model: model,
      policies: [
        { action: 'provider.use', resource: '*', effect: 'deny' },
        { action: 'provider.use', resource: 'localproof', effect: 'allow' },
      ],
      providers: {
        localproof: {
          name: 'Synthetic fixture',
          package: '@opencode/ai/providers/openai-compatible',
          settings: { baseURL: 'http://127.0.0.1:' + server.address().port + '/v1', apiKey: 'f322-fictional-only' },
          models: {
            fixture: { name: 'Synthetic fixture', modelID: 'fixture', limit: { context: 16_000, output: 2_048 } },
          },
        },
      },
    }),
  );
  const invoke = async (invocationId, prompt, savedNativeId) => {
    const callbackEnv = {};
    const preparedPrompts = [];
    const hostOptions = {
      invocationId,
      hostSessionId: 'durable-import-fixture',
      executionAccountProjectRoot: root,
      workingDirectory: cwd,
      executionPreferences: { clientId: 'opencode', model },
      callbackEnv,
      async beforeProviderLaunch(prepared) {
        assert.equal(prepared.runtime.model, model);
        preparedPrompts.push(prepared.message.body);
        return { requestGenerationId: invocationId, generationOrdinal: 1, sessionId: invocationId };
      },
    };
    const signal = AbortSignal.any([t.signal, AbortSignal.timeout(30_000)]);
    const opened = await provider.openSession(
      {
        sessionId: invocationId,
        cwd,
        instructions: marker,
        model,
        hostOptions,
        ...(savedNativeId ? { resume: { nativeSessionId: savedNativeId, onUnavailable: 'fail' } } : {}),
      },
      signal,
    );
    assert.ok(opened.ok, JSON.stringify(opened));
    if (savedNativeId) assert.equal(opened.binding.nativeSessionId, savedNativeId);
    const jobOptions = {
      dataDir: ownerDir,
      execution: { executionId: invocationId, invocationId, threadId: 'fixture-thread', catId, userId: 'synthetic' },
    };
    const job =
      process.platform === 'win32'
        ? await createWindowsProviderHostScope(jobOptions)
        : createUnixProviderHostScope(jobOptions);
    try {
      const iterator = bindWindowsProviderHostScope(async function* () {
        const result = await provider.startTurn(
          invocationId,
          {
            invocation: { invocationId, callbackEnv, mcpServers: [] },
            hostOptions,
            prompt: { kind: 'frozen', text: prompt },
          },
          signal,
        );
        assert.ok(result.ok, JSON.stringify(result));
        yield* result.events;
      }, job);
      const events = await Array.fromAsync({ [Symbol.asyncIterator]: () => iterator });
      assert.equal(events.at(-1)?.outcome, 'completed', JSON.stringify({ events, preparedPrompts, requests }));
      assert.deepEqual(preparedPrompts, [prompt]);
      return events;
    } finally {
      await provider.release(invocationId, 'fixture finished');
      assert.equal(await job.close(), true, 'the invocation process and descendants must be reaped');
      job.clearEvidence();
    }
  };

  const first = await invoke('f322-first', `Remember ${original}.`);
  const nativeId = first.find(({ type }) => type === 'native_bound')?.nativeSessionId;
  assert.match(nativeId, /^ses_/);
  assert.ok(
    requests.some(({ hasInstructions }) => hasInstructions),
    'first turn must reach the isolated model',
  );
  const scope = { cwd, timeoutMs: 8000, invocationId: 'f322-read' };
  assert.equal(typeof provider.listLocalSessions, 'function');
  assert.equal(typeof provider.inspectLocalSession, 'function');
  const indexed = await provider.listLocalSessions({ ...scope, limit: 10 });
  assert.equal(indexed.sessions[0].sessionId, nativeId);
  const inspected = await provider.inspectLocalSession({ ...scope, sessionId: nativeId });
  assert.equal(inspected.sessionId, nativeId);
  assert.equal(await realpath(inspected.projectPath), cwd);
  const before = requests.length;
  const resumed = await invoke('f322-resume', 'What was the original code word?', nativeId);
  assert.ok(resumed.some((event) => event.type === 'output' && event.text === original));
  assert.ok(requests.every((request) => request.model === 'fixture'));
  assert.ok(requests.slice(before).some(({ hasHistory, hasInstructions }) => hasHistory && hasInstructions));
});
