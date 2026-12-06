import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, realpath, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { readOpenCodeLocalSessions } from '../dist/domains/cats/services/session/import/OpenCodeLocalSessionIndex.js';
import { inspectOpenCodeLocalSession } from '../dist/domains/cats/services/session/import/OpenCodeLocalSessionInspection.js';
import { createOpenCodeRunJsonTransport } from '../dist/domains/plugin/declared/agent-adapter-native/agent-adapter-opencode-run-json-transport.js';
import { createUnixProviderHostScope } from '../dist/domains/plugin/declared/agent-adapter-native/agent-adapter-platform-process.js';
import { resolveOpenCodeExecutable } from '../dist/domains/plugin/declared/agent-adapter-native/opencode-run-json-execution.js';
import { resolveCliCommand } from '../dist/utils/cli-resolve.js';
import { bindWindowsProviderHostScope, createWindowsProviderHostScope } from '../dist/utils/windows-provider-host.js';
import { setupBundledOfficialAgentRuntime } from './helpers/bundled-official-agent-runtime.js';

test('the bundled OpenCode Worker adopts the installed CLI history and invokes the exact saved native ID', async (t) => {
  assert.equal(process.env.CAT_CAFE_TEST_SANDBOX, '1', 'run through scripts/with-test-home.mjs');
  const ref = { pluginId: 'official.agent-opencode', contributionId: 'opencode-run-json' };
  const catId = 'opencode-import-fixture';
  const model = 'localproof/fixture';
  const command = resolveCliCommand('opencode');
  const executable = await resolveOpenCodeExecutable(command, t.signal);
  assert.ok(executable, 'An installed compatible OpenCode executable is required');
  const { registry, projectRoot } = await setupBundledOfficialAgentRuntime(t, [ref.pluginId], {
    resolveAgentAdapterV2Transport: createOpenCodeRunJsonTransport({
      resolveExecutable: async () => executable,
      readRole: (id) =>
        id === catId
          ? {
              clientId: 'opencode',
              carrier: 'cli',
              agentProvider: 'plugin:official.agent-opencode/opencode-run-json',
              configurationSource: 'native_tool',
              mcpSupport: false,
            }
          : undefined,
    }),
  });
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
    XDG_CONFIG_HOME: home,
    XDG_CACHE_HOME: home,
    XDG_STATE_HOME: home,
    XDG_DATA_HOME: data,
    CAT_CAFE_OPENCODE_DATA_HOME: data,
    TEMP: root,
    TMP: root,
    CAT_CAFE_TEST_SANDBOX: '1',
    OPENCODE_DISABLE_PROJECT_CONFIG: '1',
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
    const body = JSON.parse(await new Response(request).text());
    const hasHistory = JSON.stringify(body.messages).includes(original);
    const hasInstructions = JSON.stringify(body.messages).includes(marker);
    requests.push({ hasHistory, hasInstructions });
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
  const invoke = async (invocationId, prompt, savedNativeId) => {
    const config = join(root, '.cat-cafe', `oc-config-${catId}-${invocationId}`, 'opencode.json');
    const instructions = join(dirname(config), 'system-prompt-l0.md');
    await mkdir(dirname(config), { recursive: true });
    await writeFile(instructions, marker);
    await writeFile(
      config,
      JSON.stringify({
        instructions: [instructions, join(root, 'OPENCODE.md')],
        model,
        providers: {
          localproof: {
            package: '@opencode/ai/providers/openai-compatible',
            env: ['LOCAL_SYNTHETIC_OPENCODE_KEY'],
            settings: { baseURL: `http://127.0.0.1:${server.address().port}/v1` },
            models: { fixture: { name: 'Synthetic fixture', limit: { context: 16_000, output: 2_048 } } },
          },
        },
      }),
    );
    const callbackEnv = { CAT_CAFE_OC_INSTRUCTIONS_ONLY: '1', OPENCODE_CONFIG: config };
    const hostOptions = {
      invocationId,
      hostSessionId: 'durable-import-fixture',
      executionAccountProjectRoot: root,
      workingDirectory: cwd,
      executionPreferences: { clientId: 'opencode', model },
      callbackEnv,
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
      assert.equal(events.at(-1)?.outcome, 'completed', JSON.stringify(events));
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
  const database = join(data, 'opencode', 'opencode.db');
  const indexed = readOpenCodeLocalSessions(database, { limit: 10 });
  assert.equal(indexed.sessions[0].sessionId, nativeId);
  assert.equal((await inspectOpenCodeLocalSession(database, nativeId)).sessionId, nativeId);
  const before = requests.length;
  const resumed = await invoke('f322-resume', 'What was the original code word?', nativeId);
  assert.ok(resumed.some((event) => event.type === 'output' && event.text === original));
  assert.ok(requests.slice(before).some(({ hasHistory, hasInstructions }) => hasHistory && hasInstructions));
});
