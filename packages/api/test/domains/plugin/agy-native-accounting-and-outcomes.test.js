import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { test } from 'node:test';
import { catRegistry } from '@cat-cafe/shared';
import { decideAgyNativeHookPayload } from '../../../../../scripts/agy-native-effect-guard.mjs';
import { agyOAuthFile, prepareAgyAccount } from '../../../dist/config/agy-account.js';
import { writeCatalogAccount } from '../../../dist/config/catalog-accounts.js';
import { freezeExecutionAccountBinding } from '../../../dist/domains/cats/services/agents/invocation/execution-account-binding.js';
import { evaluateVoidHold } from '../../../dist/domains/cats/services/agents/routing/void-hold-detect.js';
import { prepareWiring } from '../../integration/registered-fixture-cli.js';

test('unknown native operations are refused by the pre-effect hook, before any post-hoc projection', () => {
  const verdict = decideAgyNativeHookPayload({
    toolCall: { name: 'future_unqualified_tool', args: {} },
    workspacePaths: ['/tmp'],
  });
  assert.equal(verdict.decision, 'deny');
  assert.match(verdict.reason, /unknown|unqualified|unsupported/i);
});

test('the bundled AGY Worker preserves canonical MCP identity through Host custody', async (t) => {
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
  const fixture = await prepareWiring(t, ['gemini']);
  const accountRef = 'agy-11111111-1111-4111-8111-111111111111';
  const agy = prepareAgyAccount(fixture.root, accountRef);
  await writeFile(
    agyOAuthFile(agy.credentialHome),
    JSON.stringify({
      auth_method: 'consumer',
      id_token_email: 'fixture@example.invalid',
      token: { access_token: 'synthetic', refresh_token: 'synthetic-first', expiry: '2099-01-01T00:00:00Z' },
    }),
    { mode: 0o600 },
  );
  writeCatalogAccount(fixture.root, accountRef, {
    clientId: 'google',
    authType: 'oauth',
    displayName: 'Fixture AGY',
    agy,
  });
  const model = 'gemini-4-argon-high';
  const frames = [
    toolStep('ACTIVE', {
      parameters: { ServerName: 'cat-cafe-collab', ToolName: 'cat_cafe_hold_ball', Arguments: argumentsValue },
    }),
    toolStep('DONE', { output: '{"held":true}' }),
    toolStep('DONE', { output: '{"held":true}' }),
    { event: 'result', result: { conversation_id: nativeSessionId, status: 'SUCCESS', response: reply } },
  ];
  await fixture.register(
    'gemini',
    [
      'if (args.includes("--version")) { console.log("AGY 1.0.0"); return; }',
      `send({ event: "init", conversation_id: ${JSON.stringify(nativeSessionId)}, init: { agent: arg("--agent"), cwd: process.cwd(), model: arg("--model"), permission_mode: "request-review" } });`,
      'await Array.fromAsync(process.stdin);',
      `for (const frame of ${JSON.stringify(frames)}) send(frame);`,
    ],
    {
      clientId: 'google',
      defaultModel: model,
      configurationSource: 'managed_account',
      accountRef,
      agyProfile: { enabled: true, carrier: 'native', model, trustedWorkspaces: [fixture.workspace] },
    },
  );
  const binding = freezeExecutionAccountBinding({
    catId: 'gemini',
    catConfig: catRegistry.tryGet('gemini')?.config,
    model,
    workspace: { workingDirectory: fixture.workspace, workingProjectRoot: fixture.root, usesDefaultWorkspace: false },
  });
  assert.equal(binding.executionAccount?.accountRef, accountRef);
  assert.ok(binding.resolvedAccount?.agy);
  const messages = await Array.fromAsync(
    fixture.service('gemini').invoke('fixture', {
      hostSessionId: 'fixture-session',
      invocationId: 'fixture-turn',
      workingDirectory: fixture.workspace,
      executionAccountProjectRoot: fixture.root,
      executionAccount: binding.executionAccount,
      executionPreferences: binding.executionPreferences,
      nativeFileAccount: binding.resolvedAccount.agy,
      beforeProviderLaunch: async (prepared) => assert.ok(prepared.nativeInstructions.length),
      signal: t.signal,
    }),
  );
  assert.deepEqual(
    messages.filter(({ type }) => type === 'error').map(({ error }) => error),
    [],
  );
  const [call] = messages.filter(({ type }) => type === 'tool_use');
  const results = messages.filter(({ type }) => type === 'tool_result');
  assert.ok(call, 'expected an MCP call from the admitted native CLI');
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
