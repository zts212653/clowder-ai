import assert from 'node:assert/strict';
import { access, rm, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { createRequestGenerationRecorder } from '../dist/domains/cats/services/agents/invocation/request-generation-recorder.js';
import { createAgentLaunchHome } from '../dist/domains/plugin/declared/agent-adapter/launch/agent-launch-gatekeeper.js';
import { declaredCodexExecFixture } from './helpers/declared-codex-exec.js';

test('F299 official Codex CLI awaits the durable request before starting the native process', async (t) => {
  const cwd = await createAgentLaunchHome();
  const oldPath = process.env.PATH;
  t.after(async () => {
    if (oldPath == null) delete process.env.PATH;
    else process.env.PATH = oldPath;
    await rm(cwd, { recursive: true, force: true });
  });
  const windows = process.platform === 'win32';
  const command = join(cwd, windows ? 'codex.cmd' : 'codex');
  const receipt = join(cwd, 'unexpected-native-launch');
  if (windows) {
    await writeFile(
      join(cwd, 'fixture.js'),
      'require("node:fs").writeFileSync(' + JSON.stringify(receipt) + ', "launched");',
    );
    await writeFile(command, '@node "%~dp0\\fixture.js" %*\r\n');
  } else {
    await writeFile(command, '#!/bin/sh\ntouch "$PWD/unexpected-native-launch"\n', { mode: 0o700 });
  }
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
  const session = { sessionId: 'codex-opening-session', prompt: 'codex-message' };
  const context = {
    cwd,
    roleId: 'codex-astra',
    model: 'gpt-test',
    instructions,
    nativeAccountHome: { path: cwd },
    toolExecutionPolicy: { mode: 'read_only' },
  };
  const exec = await declaredCodexExecFixture(t);
  assert.equal((await exec.open(session, context)).readOnly, true);
  await assert.rejects(
    exec.turn(session, {
      ...context,
      async recordPreparedWorkerTurn(native, facts) {
        prepared = {
          v: 1,
          message: { body: session.prompt },
          nativeInstructions: [{ body: native, injectionDecision: 'native_l0_compiled' }],
          runtime: {
            provider: 'openai',
            carrier: 'exec_json',
            protocol: 'exec_json',
            toolExecutionPolicy: 'read_only',
          },
          tools: { finalSurface: 'declared_only', declaredServerNames: facts.declaredServerNames, catCafeSchemas: [] },
          providerNativeVisibility: 'unknown',
        };
        generation = await recorder.recordPrepared(prepared, { attempt: 1 });
        throw new Error('fixture durable launch veto');
      },
    }),
    /fixture durable launch veto/,
  );
  assert.equal(prepared.message.body, session.prompt);
  assert.deepEqual(prepared.nativeInstructions, [{ body: instructions, injectionDecision: 'native_l0_compiled' }]);
  assert.deepEqual(prepared.tools.declaredServerNames, []);
  await assert.rejects(access(receipt), { code: 'ENOENT' });
  assert.equal(deliveries.length, 0, 'preparation is not observed delivery');
  await recorder.recordObserved(generation, { evidenceRef: 'native-thread' });
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].fingerprint, fragment.fingerprint);
  assert.equal(deliveries[0].requestGenerationId, generation.requestGenerationId);
});
