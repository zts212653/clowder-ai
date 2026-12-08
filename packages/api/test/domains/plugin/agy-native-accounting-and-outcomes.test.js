import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decideAgyNativeHookPayload } from '../../../../../scripts/agy-native-effect-guard.mjs';
import { evaluateVoidHold } from '../../../dist/domains/cats/services/agents/routing/void-hold-detect.js';
import { RegisteredSessionAgentService } from '../../../dist/domains/cats/services/agents/session-contract/registered-session-agent-service.js';
import { setupBundledOfficialAgentRuntime } from '../../helpers/bundled-official-agent-runtime.js';

test('unknown native operations are refused by the pre-effect hook, before any post-hoc projection', () => {
  const verdict = decideAgyNativeHookPayload({
    toolCall: { name: 'future_unqualified_tool', args: {} },
    workspacePaths: ['/tmp'],
  });
  assert.equal(verdict.decision, 'deny');
  assert.match(verdict.reason, /unknown|unqualified|unsupported/i);
});

test('the bundled AGY Worker preserves canonical MCP identity through Host custody', async (t) => {
  const ref = { pluginId: 'official.agent-agy', contributionId: 'agy' };
  const nativeSessionId = 'agy-accounting-fixture';
  const argumentsValue = { reason: 'fixture download' };
  const reply = '我已持球等待下载完成。';
  const toolStep = (state, toolInfo) => ({
    event: 'step_update',
    step_update: {
      conversation_id: nativeSessionId,
      step_index: 1,
      step_type: 'tool',
      tool_name: 'call_mcp_tool',
      state,
      tool_info: toolInfo,
    },
  });
  const { registry, projectRoot } = await setupBundledOfficialAgentRuntime(t, [ref.pluginId], {
    grantAgentAdapterNativeRuntime(request) {
      if (request.action === 'openSession') return { prepare: async () => ({ agentFile: 'fixture/agent.md' }) };
      if (request.action !== 'startTurn') return;
      return {
        async *run() {
          for (const value of [
            { event: 'init', conversation_id: nativeSessionId },
            toolStep('ACTIVE', {
              parameters: {
                ServerName: 'cat-cafe-collab',
                ToolName: 'cat_cafe_hold_ball',
                Arguments: argumentsValue,
              },
            }),
            toolStep('DONE', { output: '{"held":true}' }),
            toolStep('DONE', { output: '{"held":true}' }),
            { event: 'result', result: { conversation_id: nativeSessionId, status: 'SUCCESS', response: reply } },
          ])
            yield { kind: 'record', value };
          yield { kind: 'exit', code: 0 };
        },
      };
    },
  });
  const service = new RegisteredSessionAgentService({
    catId: 'agy-accounting-fixture',
    ref,
    registry,
    metadata: { provider: 'google', model: 'fixture' },
    resolveInstructions: async () => 'fixture role',
  });
  t.after(() => service.releaseAll('fixture-close'));
  const messages = await Array.fromAsync(
    service.invoke('fixture', {
      hostSessionId: 'fixture-session',
      invocationId: 'fixture-turn',
      workingDirectory: projectRoot,
      signal: t.signal,
    }),
  );
  const [call] = messages.filter(({ type }) => type === 'tool_use');
  const results = messages.filter(({ type }) => type === 'tool_result');
  assert.equal(call.toolName, 'mcp:cat-cafe-collab/cat_cafe_hold_ball');
  assert.deepEqual(call.toolInput, argumentsValue);
  assert.equal(results.length, 1);
  assert.equal(results[0].toolUseId, call.toolUseId);
  assert.equal(results[0].toolResultStatus, 'ok');
  assert.equal(results[0].content, '{"held":true}');
  assert.equal(messages.find(({ type }) => type === 'text').content, reply);
  assert.equal(messages.at(-1).providerOutcome, 'completed');
  assert.equal(
    evaluateVoidHold({
      text: reply,
      toolNames: [call.toolName],
      lineStartMentions: [],
      structuredTargetCats: [],
    }).shouldEmit,
    false,
  );
});
