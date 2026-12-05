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
        return { kind: 'decision', decisionId: 'allow_once' };
      },
    },
  };
  assert.deepEqual(await decision(permitted, options), { optionId: 'allow-once' });
});

const persistent = { kind: 'allow_always', optionId: 'always' };
const reject = { kind: 'reject_once', optionId: 'reject' };

function approval(decisionId, expectedChoices) {
  return {
    auditContext: { userId: 'owner', catId: 'role', threadId: 'thread', invocationId: 'turn' },
    executionPreferences: { workspaceWriteApproval: 'ask_user' },
    runtimeInteractionPort: {
      async request(input) {
        assert.deepEqual(
          input.decisions.map(({ id, label }) => [id, label]),
          expectedChoices,
        );
        return { kind: 'decision', decisionId };
      },
    },
  };
}

test('standard ACP keeps the once, always and deny choices distinct', async () => {
  const request = {
    ...permitted,
    options: [persistent, reject, { kind: 'reject_always', optionId: 'always-reject' }, ...permitted.options],
  };
  const choices = [
    ['allow_once', '批准本次'],
    ['allow_always', '始终允许'],
    ['reject_once', '拒绝本次'],
    ['reject_always', '始终拒绝'],
    ['cancel', '取消'],
  ];
  assert.deepEqual(await decision(request, approval('allow_once', choices)), { optionId: 'allow-once' });
  assert.deepEqual(await decision(request, approval('allow_always', choices)), { optionId: 'always' });
  assert.deepEqual(await decision(request, approval('reject_once', choices)), { optionId: 'reject' });
  assert.deepEqual(await decision(request, approval('reject_always', choices)), { optionId: 'always-reject' });
  assert.deepEqual(await decision(request, approval('cancel', choices)), { cancelled: true });
  assert.deepEqual(await decision(request, {}), { optionId: 'allow-once' });
});

test('standard ACP permits an always-only offer through explicit persistent approval', async () => {
  const request = { ...permitted, options: [persistent] };
  const choices = [
    ['allow_always', '始终允许'],
    ['cancel', '取消'],
  ];
  assert.deepEqual(await decision(request, {}), { cancelled: true });
  assert.deepEqual(await decision(request, approval('allow_once', choices)), { cancelled: true });
  assert.deepEqual(await decision(request, approval('allow', choices)), { cancelled: true });
  assert.deepEqual(await decision(request, approval('allow_always', choices)), { optionId: 'always' });
});
