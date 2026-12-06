import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decideAgyNativeHookPayload } from '../../../scripts/agy-native-effect-guard.mjs';
import { AgyNativeProgress } from '../dist/domains/cats/services/agents/providers/agy-native/agy-native-progress.js';
import { evaluateVoidHold } from '../dist/domains/cats/services/agents/routing/void-hold-detect.js';

test('unknown native operations are refused by the pre-effect hook, before any post-hoc projection', () => {
  const verdict = decideAgyNativeHookPayload({
    toolCall: { name: 'future_unqualified_tool', args: {} },
    workspacePaths: ['/tmp'],
  });
  assert.equal(verdict.decision, 'deny');
  assert.match(verdict.reason, /unknown|unqualified|unsupported/i);
});

test('native MCP calls reach host custody and memory consumers under their canonical tool identity', () => {
  const parameters = {
    ServerName: 'cat-cafe-collab',
    ToolName: 'cat_cafe_hold_ball',
    Arguments: { reason: 'real download' },
  };
  const progress = new AgyNativeProgress('gemini38', {
    provider: 'google',
    model: 'gemini-3.8-flash-high',
    sessionId: 'native-session',
  });
  const event = {
    kind: 'step',
    conversationId: 'native-session',
    stepIndex: 88,
    stepType: 'tool',
    toolName: 'call_mcp_tool',
    toolParameters: parameters,
    state: 'ACTIVE',
  };
  const live = progress.step(event);
  assert.equal(live[0].toolName, 'mcp:cat-cafe-collab/cat_cafe_hold_ball');
  assert.equal(
    evaluateVoidHold({
      text: '我已持球等待下载完成。',
      toolNames: live.map((call) => call.toolName),
      lineStartMentions: [],
      structuredTargetCats: [],
    }).shouldEmit,
    false,
  );
  assert.deepEqual(live[0].toolInput, parameters.Arguments);
  const result = progress.step({ ...event, state: 'DONE', toolParameters: null, toolOutput: '{"held":true}' });
  assert.equal(result[0].toolName, live[0].toolName, 'sparse completion retains the resolved MCP identity');
});
