import assert from 'node:assert/strict';
import test from 'node:test';
import { handleStandardAcpPermission } from '../../dist/domains/plugin/declared/agent-adapter-native/agent-adapter-acp-client-helpers.js';

const permitted = {
  sessionId: 'native-current',
  options: [{ kind: 'allow_once', optionId: 'allow-once' }],
};
const signal = new AbortController().signal;

async function decision(params, options) {
  let answer;
  await handleStandardAcpPermission(
    params,
    { sessionId: permitted.sessionId, signal, options, providerId: 'opencode' },
    (value) => {
      answer = value;
    },
  );
  return answer;
}

test('standard ACP requires the matching native session before approving', async () => {
  assert.deepEqual(await decision({ options: permitted.options }, {}), { cancelled: true });
  assert.deepEqual(await decision({ ...permitted, sessionId: 'another' }, {}), { cancelled: true });
  assert.deepEqual(await decision(permitted, {}), { optionId: 'allow-once' });
});

test('standard ACP denies read-only operations and missing required human approval authority', async () => {
  assert.deepEqual(await decision(permitted, { executionPreferences: { workspaceWriteApproval: 'ask_user' } }), {
    cancelled: true,
  });
  assert.deepEqual(
    await decision(permitted, { toolExecutionPolicy: { mode: 'read_only', replayDeniedToolNames: [] } }),
    { cancelled: true },
  );
});

test('standard ACP submits ask-user to the Host and applies its decision', async () => {
  const auditContext = { userId: 'owner', catId: 'role', threadId: 'thread', invocationId: 'turn' };
  const options = {
    auditContext,
    executionPreferences: { workspaceWriteApproval: 'ask_user' },
    runtimeInteractionPort: {
      async request(input, request) {
        assert.deepEqual(input.owner, auditContext);
        assert.equal(request.signal, signal);
        return { kind: 'decision', decisionId: 'allow' };
      },
    },
  };
  assert.deepEqual(await decision(permitted, options), { optionId: 'allow-once' });
});
