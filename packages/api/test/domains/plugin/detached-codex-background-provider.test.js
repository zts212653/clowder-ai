import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { InMemoryTurnExecutionStore } from '../../../dist/domains/cats/services/stores/memory/InMemoryTurnExecutionStore.js';
import { invokeCodexBackground } from '../../../dist/domains/plugin/declared/agent-adapter-native/codex/agent-adapter-codex-v2-watcher-launch.js';
import { ownerSystemThreadId } from '../../../dist/domains/plugin/host-surface/conversation/owner-system-thread.js';
import { collectDetachedProviderText } from '../../../dist/domains/plugin/member-sessions/detached/detached-provider-execution.js';
import { windowsProviderHostScopeFor } from '../../../dist/utils/windows-provider-host.js';

test('the Codex background adapter preserves saved-session scope and settles after provider exit', async () => {
  const catId = 'codex';
  const ownerUserId = 'synthetic-owner';
  const sourceThreadId = 'synthetic-source';
  const auditThreadId = ownerSystemThreadId(ownerUserId, 'memory_ops');
  const executions = new InMemoryTurnExecutionStore();
  const options = {
    sessionId: 'existing-native-session',
    toolExecutionPolicy: { mode: 'read_only', replayDeniedToolNames: [] },
    callbackEnv: { CAT_CAFE_USER_ID: ownerUserId },
  };
  let id;
  let exited = false;
  const profile = {
    purpose: 'summarize',
    ownerUserId,
    sourceThreadId,
    auditThreadId,
    executions,
    async createJob({ execution }) {
      assert.equal(execution.threadId, auditThreadId);
      id = execution.invocationId;
      assert.equal(executions.get(id)?.status, 'running');
      return {
        execution,
        async close() {
          exited = true;
          return true;
        },
        clearEvidence() {},
      };
    },
  };
  const carrier = {
    async captureInvocationOptions(input) {
      assert.equal(input.mcpSupport, false);
      assert.equal(input.memoryCuration, 'summarize');
    },
    async *invoke(prompt, launch) {
      assert.equal(prompt, 'authorized Plugin prompt');
      assert.equal(launch.sessionId, options.sessionId);
      assert.equal(launch.toolExecutionPolicy.mode, 'read_only');
      assert.equal(launch.auditContext.threadId, auditThreadId);
      assert.equal(launch.callbackEnv.CAT_CAFE_USER_ID, ownerUserId);
      assert.equal(windowsProviderHostScopeFor(id)?.execution.invocationId, id);
      const chain = createHash('sha256')
        .update(JSON.stringify([ownerUserId, catId, 'summarize', sourceThreadId]))
        .digest('hex');
      assert.equal(launch.hostSessionId, 'memory:' + chain);
      assert.equal(exited, false);
      yield {
        type: 'text',
        content: 'Plugin summary',
        metadata: { servedResponseId: 'fresh', model: 'served-model', usage: { inputTokens: 3 } },
      };
      yield { type: 'done', sessionId: 'next-native-session' };
    },
  };
  const run = (value) =>
    invokeCodexBackground(profile, catId, carrier, 'authorized Plugin prompt', value, async () => {});
  await assert.rejects(
    Array.fromAsync(run({ ...options, callbackEnv: { CAT_CAFE_USER_ID: 'other-owner' } })),
    /owner_or_policy_mismatch/,
  );
  assert.equal(id, undefined);
  const result = await collectDetachedProviderText(run(options), 'configured-model', true);
  assert.deepEqual(result, {
    text: 'Plugin summary',
    success: true,
    sessionId: 'next-native-session',
    usage: { inputTokens: 3 },
    modelId: 'served-model',
  });
  assert.equal(exited, true);
  assert.equal(executions.get(id)?.status, 'succeeded');
  assert.equal(executions.get(id)?.executionKind, 'memory_curation');
  assert.ok(executions.get(id)?.providerTeardownAt);
  assert.deepEqual(executions.listResponsePending(), []);
});
