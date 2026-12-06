import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PreparedProviderRequestV1 } from '../src/domains/cats/services/types.js';
import type { AgentAdapterV2HostContext } from '../src/domains/plugin/declared/agent-adapter/agent-adapter-session-provider.js';
import { createClaudeSdkTransport } from '../src/domains/plugin/declared/agent-adapter-native/claude/agent-adapter-claude-sdk-transport.js';
import { bindWindowsProviderHostScope } from '../src/utils/windows-provider-host.js';
import { officialAgentArchiveFixture } from './helpers/official-agent-archive-fixture.js';

const { admission, declaration } = officialAgentArchiveFixture('official.agent-claude-code', 'claude-sdk');
const cwd = process.cwd();
const catId = 'claude-scoped-fixture';
const invocationId = 'claude-scoped-invocation';
const model = 'claude-sonnet-4-5';
const nativeLaunch = {
  catId,
  projectRoot: cwd,
  workingDirectory: cwd,
  durableSessionId: 'fixture-session',
  executionPreferences: { clientId: 'anthropic' as const, model },
};
const context = {
  action: 'openSession',
  invocationId,
  cwd,
  executionAccount: { accountRef: 'fixture', displayName: 'Fixture', authType: 'api_key', accountRevision: 'fixture' },
  nativeLaunch,
} satisfies AgentAdapterV2HostContext;
const open = { sessionId: invocationId, cwd, instructions: 'frozen identity', model };

test('the official SDK transport refuses both forms of the retired scoped-member tool policy', async () => {
  const transport = createClaudeSdkTransport()(admission, declaration, async () => {
    assert.fail('unsupported tool policy reached the Worker');
  });
  assert.ok(transport);
  for (const memberSession of [undefined, { sessionId: 'member', generation: 1, executionId: 'event' }]) {
    await assert.rejects(
      transport('openSession', open, new AbortController().signal, {
        ...context,
        toolExecutionPolicy: { mode: 'plugin_native', pluginInstanceId: 'fixture', contributionId: 'player', memberSession },
      }),
      /frozen execution coordinates unavailable/,
    );
  }
});

test('revocation while recording the official SDK request prevents the Worker turn and process', async () => {
  const controller = new AbortController();
  const calls: string[] = [];
  const receipt: PreparedProviderRequestV1[] = [];
  const transport = createClaudeSdkTransport()(admission, declaration, async (action) => {
    calls.push(action);
    assert.equal(action, 'openSession');
    return { ok: true, binding: { state: 'pending_first_input' } };
  });
  assert.ok(transport);
  await transport('openSession', open, controller.signal, context);
  const scope = {
    execution: { catId, invocationId, executionId: 'fixture-execution', userId: 'fixture', threadId: 'fixture' },
    async take() {
      assert.fail('a revoked turn must not take the process host');
    },
    async close() {
      return true;
    },
    clearEvidence() {},
  };
  const run = bindWindowsProviderHostScope(
    async function* () {
      await transport(
        'startTurn',
        { sessionId: invocationId, invocationId, prompt: 'fixture message' },
        controller.signal,
        {
          ...context,
          action: 'startTurn',
          nativeLaunch: {
            ...nativeLaunch,
            async beforeProviderLaunch(prepared) {
              receipt.push(prepared);
              controller.abort(new Error('owner_revoked'));
              return { requestGenerationId: 'fixture-request', generationOrdinal: 1, sessionId: invocationId };
            },
          },
        },
      );
    },
    scope,
  );
  await assert.rejects(run.next(), /owner_revoked/);
  assert.deepEqual(calls, ['openSession']);
  assert.equal(receipt.length, 1);
  assert.equal(receipt[0]?.runtime.model, model);
  assert.equal(receipt[0]?.runtime.toolExecutionPolicy, 'read_only');
  assert.deepEqual(receipt[0]?.tools.declaredServerNames, []);
});
