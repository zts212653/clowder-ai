import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { createRequestGenerationRecorder } from '../dist/domains/cats/services/agents/invocation/request-generation-recorder.js';
import { grantAgentAdapterCodexExec } from '../dist/domains/plugin/declared/agent-adapter-native/codex/agent-adapter-codex-native-grant.js';

test('F299 official Codex CLI awaits the durable request before starting the native process', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'codex-f299-grant-'));
  const oldPath = process.env.PATH;
  t.after(async () => {
    if (oldPath == null) delete process.env.PATH;
    else process.env.PATH = oldPath;
    await rm(cwd, { recursive: true, force: true });
  });
  const command = process.platform === 'win32' ? 'codex.cmd' : 'codex';
  await writeFile(join(cwd, command), '#!/bin/sh\nexit 99\n', { mode: 0o700 });
  process.env.PATH = cwd + delimiter + (oldPath ?? '');

  let prepared;
  let generation;
  const deliveries = [];
  const fragment = {
    id: 'profile-capsule',
    fingerprint: 'sha256:opening-fixture',
    section: 'identity_context',
    text: '## 主人画像\n\n先讲结果。',
    complete: true,
    lifetime: new AbortController().signal,
  };
  const recorder = createRequestGenerationRecorder({
    invocationId: 'codex-opening-invocation',
    threadId: 'codex-opening-thread',
    userId: 'codex-opening-owner',
    catId: 'codex-astra',
    transcriptWriter: {
      keyedContentDigest: async () => `hmac-sha256:${'a'.repeat(64)}`,
      appendDurableEvent: async () => {},
    },
    sessionChainStore: {
      getActive: async () => ({
        id: 'codex-opening-session',
        threadId: 'codex-opening-thread',
        catId: 'codex-astra',
        seq: 0,
      }),
    },
    sessionFragments: [fragment],
    onSessionFragmentsObserved: (receipts) => deliveries.push(...receipts),
    snapshot: () => ({
      continuity: { mode: 'cold', contextEpoch: 1, transition: 'fresh', capability: 'exact', compactionRefs: [] },
      messageSourceRefs: [],
      nativeInstructionSourceRefs: [],
      presentations: [],
    }),
  });
  const instructions = 'CODEX-L0\n## 主人画像\n\n先讲结果。';
  const activationSignal = new AbortController().signal;
  const request = {
    catId: 'codex-astra',
    activationSignal,
    hostSession: {
      sessionId: 'codex-opening-session',
      cwd,
      model: 'gpt-test',
      instructions,
      prompt: 'codex-message',
      hostOptions: {
        executionPreferences: { clientId: 'openai', carrier: 'cli' },
        toolExecutionPolicy: { mode: 'read_only' },
        async beforeProviderLaunch(options) {
          prepared = options;
          generation = await recorder.recordPrepared(prepared, { attempt: 1 });
          throw new Error('fixture durable launch veto');
        },
      },
    },
  };
  const opened = grantAgentAdapterCodexExec({ ...request, action: 'openSession' });
  assert.deepEqual(
    await opened.prepare({ hostSessionId: request.hostSession.sessionId, instructions }, activationSignal),
    { allowTools: true },
  );
  const started = grantAgentAdapterCodexExec({ ...request, action: 'startTurn' });
  const input = {
    hostSessionId: request.hostSession.sessionId,
    stdin: request.hostSession.prompt,
    args: [
      'exec',
      '--json',
      '-c',
      `developer_instructions=${JSON.stringify(instructions)}`,
      '--model',
      'gpt-test',
      '--',
      '-',
    ],
  };
  for (const args of [
    input.args.map((arg) => (arg.startsWith('developer_instructions=') ? 'developer_instructions="override"' : arg)),
    [...input.args.slice(0, -1), input.stdin],
  ]) {
    await assert.rejects(started.run({ ...input, args }, activationSignal), /outside the Host grant/);
    assert.equal(prepared, undefined);
  }
  await assert.rejects(started.run(input, activationSignal), /fixture durable launch veto/);

  assert.equal(prepared.message.body, request.hostSession.prompt);
  assert.deepEqual(prepared.nativeInstructions, [{ body: instructions, injectionDecision: 'native_l0_compiled' }]);
  assert.equal(prepared.runtime.carrier, 'exec_json');
  assert.equal(prepared.runtime.toolExecutionPolicy, 'read_only');
  assert.deepEqual(prepared.tools.declaredServerNames, []);
  assert.equal(deliveries.length, 0, 'preparation is not observed delivery');
  await recorder.recordObserved(generation, { evidenceRef: 'native-thread' });
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].fingerprint, fragment.fingerprint);
  assert.equal(deliveries[0].requestGenerationId, generation.requestGenerationId);
});
