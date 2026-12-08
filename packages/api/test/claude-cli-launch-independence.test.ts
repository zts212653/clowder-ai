import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import type { PreparedProviderRequestV1 } from '../src/domains/cats/services/types.js';

test('official Claude CLI launch does not load the legacy Claude execution class', async (t) => {
  const hook = registerHooks({
    resolve(specifier, context, next) {
      if (/\/ClaudeAgentService\.[jt]s$/u.test(specifier)) throw new Error('Legacy Claude execution dependency');
      return next(specifier, context);
    },
  });
  t.after(() => hook.deregister());
  const { grantAgentAdapterClaudePrint } = await import(
    '../src/domains/plugin/declared/agent-adapter-native/claude/agent-adapter-claude-native-grant.js'
  );
  assert.equal(typeof grantAgentAdapterClaudePrint, 'function');
});

for (const rejectRecording of [false, true]) {
  test(`official Claude CLI records both instruction files before launch (${rejectRecording ? 'rejected' : 'accepted'})`, async (t) => {
    assert.equal(process.env.CAT_CAFE_TEST_SANDBOX, '1');
    const path = process.env.PATH;
    const temp = resolve(tmpdir());
    const root = await mkdtemp(join(temp, 'claude-print-f299-'));
    await writeFile(join(root, 'claude'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
    process.env.PATH = `${root}${delimiter}${path ?? ''}`;
    const dataDir = process.env.CAT_CAFE_DATA_DIR;
    process.env.CAT_CAFE_DATA_DIR = root;
    const activation = new AbortController();
    t.after(async () => {
      activation.abort();
      if (dataDir === undefined) delete process.env.CAT_CAFE_DATA_DIR;
      else process.env.CAT_CAFE_DATA_DIR = dataDir;
      if (path === undefined) delete process.env.PATH;
      else process.env.PATH = path;
      assert.equal(dirname(root), temp);
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    });
    const { grantAgentAdapterClaudePrint } = await import(
      '../src/domains/plugin/declared/agent-adapter-native/claude/agent-adapter-claude-native-grant.js'
    );
    const instructions = 'CLAUDE-L0';
    const append = 'route-append-pack';
    const prompt = 'message-bytes';
    const scope = { sessionId: 'host-f299', cwd: root, instructions, prompt };
    let observed: PreparedProviderRequestV1 | undefined;
    const request = {
      pluginId: 'official.agent-claude-code',
      contributionId: 'claude-code',
      packageDigest: 'fixture-digest',
      pluginInstanceId: 'fixture-instance',
      catId: 'opus',
      activationSignal: activation.signal,
      hostSession: {
        ...scope,
        hostOptions: {
          executionAccountProjectRoot: root,
          executionPreferences: {
            clientId: 'anthropic' as const,
            carrier: 'cli' as const,
            configurationSource: 'native_tool' as const,
            model: '',
            effort: '',
            nativeAuthentication: true,
          },
          systemPrompt: append,
          async beforeProviderLaunch(prepared: PreparedProviderRequestV1) {
            observed = prepared;
            if (rejectRecording) throw new Error('durable append failed');
            return { requestGenerationId: 'request-1', generationOrdinal: 1, sessionId: scope.sessionId };
          },
        },
      },
    };
    const prepare = grantAgentAdapterClaudePrint({ ...request, action: 'openSession' })?.prepare;
    assert.ok(prepare);
    const prepared = await prepare({ hostSessionId: scope.sessionId, instructions }, activation.signal);
    assert.ok(prepared.agentFile);
    const run = grantAgentAdapterClaudePrint({ ...request, action: 'startTurn' })?.run;
    assert.ok(run);
    const stream = run(
      {
        hostSessionId: scope.sessionId,
        stdin: prompt,
        args: [
          '--print',
          '--verbose',
          '--output-format',
          'stream-json',
          '--system-prompt-file',
          prepared.agentFile,
          '--tools',
          '',
          '--strict-mcp-config',
          '--setting-sources',
          '',
        ],
      },
      activation.signal,
    );
    if (rejectRecording) await assert.rejects(stream, /durable append failed/);
    else assert.ok(await stream, 'only a committed request can receive a process iterator');
    assert.equal(observed?.message.body, prompt);
    assert.equal(observed?.runtime.carrier, 'print_sdk');
    assert.deepEqual(observed?.nativeInstructions, [
      { body: await readFile(prepared.agentFile, 'utf8'), injectionDecision: 'native_l0_compiled' },
      {
        body: await readFile(join(dirname(prepared.agentFile), 'append.txt'), 'utf8'),
        injectionDecision: 'route_append_system_prompt',
      },
    ]);
  });
}
