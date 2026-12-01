import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { recordApprovedAgyCommand, recordPostToolUseAgyCommand } from '../../../scripts/agy-native-task-ledger.mjs';
import { AgyNativeAgentService } from '../src/domains/cats/services/agents/providers/agy-native/AgyNativeAgentService.js';

// Structure from 2026-12-01: long-lived run_command has ACTIVE only, while
// its native task launch receipt is already bound by the production hook ledger.
const session = 'background-receipt-session';
const command = 'python3 -m http.server 4188 --bind 127.0.0.1';

async function replay(t, variant = 'matched', multiTurn = false) {
  const root = mkdtempSync(join(tmpdir(), 'agy-background-receipt-'));
  const workspace = join(root, 'workspace');
  mkdirSync(workspace);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const service = new AgyNativeAgentService({
    catId: 'gemini38',
    command: '/usr/bin/true',
    profile: { enabled: true, autoApprove: true, model: 'gemini-3.8-flash-high', homeRoot: join(root, 'profiles') },
    l0CompilerFn: async () => '# Identity\nFixture cat.',
  });
  const messages = [];
  for await (const message of service.invoke('fixture', {
    workingDirectory: workspace,
    ...(multiTurn ? { activeRunDispatch: { invocationId: 'background-fixture', register: () => () => {} } } : {}),
    spawnCliOverride: async function* (launch) {
      launch.onStdinReady?.(() => {});
      yield {
        event: 'init',
        conversation_id: session,
        init: {
          cwd: launch.cwd,
          agent: launch.args.includes('--agent') ? launch.args[launch.args.indexOf('--agent') + 1] : undefined,
          model: 'gemini-3.8-flash-high',
          permission_mode: 'always-proceed',
        },
      };
      const profileHome = messages.find((m) => m.nativeSessionBinding)?.nativeSessionBinding.profileHome;
      assert.ok(profileHome);
      yield {
        event: 'step_update',
        step_update: {
          conversation_id: session,
          step_index: 0,
          step_type: 'user_input',
          state: 'DONE',
          text_delta: 'fixture',
        },
      };
      if (variant !== 'missing') {
        const payload = {
          conversationId: variant === 'foreign-session' ? 'other-session' : session,
          stepIdx: variant === 'foreign-step' ? 2 : 1,
          toolCall: { id: 'fixture-call', name: 'run_command', args: { CommandLine: command } },
        };
        recordApprovedAgyCommand(payload, workspace, variant === 'different-command' ? 'echo other' : command, {
          profileHome,
        });
        recordPostToolUseAgyCommand(
          { ...payload, output: `task id: ${variant === 'foreign-task' ? 'other-session' : session}/task-1` },
          { profileHome },
        );
      }
      if (variant === 'unreadable')
        writeFileSync(join(profileHome, '.gemini/config/.cat-cafe-command-ledger.sqlite'), 'unreadable receipt');
      yield {
        event: 'step_update',
        step_update: {
          conversation_id: session,
          step_index: 1,
          step_type: 'tool',
          state: 'ACTIVE',
          tool_name: 'run_command',
          tool_info: { name: 'run_command', parameters: { CommandLine: command } },
        },
      };
      if (variant === 'completed' || variant === 'failed') {
        yield {
          event: 'step_update',
          step_update: {
            conversation_id: session,
            step_index: 1,
            step_type: 'tool',
            state: variant === 'completed' ? 'DONE' : 'ERROR',
            tool_name: 'run_command',
            tool_info:
              variant === 'completed'
                ? { name: 'run_command', output: 'Command exited with code 0.' }
                : { name: 'run_command', error: { message: 'Command failed.' } },
          },
        };
      }
      if (variant === 'unknown-state' || variant === 'malformed')
        yield {
          event: 'step_update',
          step_update: {
            conversation_id: session,
            step_index: 1,
            step_type: 'tool',
            state: variant === 'unknown-state' ? 'CANCELLED' : 'ACTIVE',
            tool_name: 'run_command',
            ...(variant === 'malformed' ? { tool_info: { output: 42 } } : {}),
          },
        };
      yield {
        event: 'result',
        result: {
          conversation_id: session,
          status: variant === 'carrier-error' ? 'ERROR' : 'SUCCESS',
          response: 'Preview task launched.',
          ...(variant === 'carrier-error' ? { error: 'Carrier failed.' } : {}),
        },
      };
    },
  }))
    messages.push(message);
  assert.ok(
    messages.some((message) => message.type === 'tool_result'),
    JSON.stringify(messages),
  );
  return {
    messages,
    result: messages.find((m) => m.type === 'tool_result'),
    diagnostic: messages.at(-1)?.metadata?.diagnostics?.agyNative,
  };
}

test('native background launch receipt avoids a false failed command and warning, without confirming completion', async (t) => {
  const { messages, result, diagnostic } = await replay(t);
  assert.equal(result?.toolResultStatus, 'unknown');
  assert.match(result.content, /background.*task.*background-receipt-session\/task-1/i);
  assert.match(result.content, /not.*(reported|confirmed)|pending/i);
  assert.equal(diagnostic.toolResultsConfirmed, false);
  assert.equal(diagnostic.backgroundCommands[0].taskId, `${session}/task-1`);
  assert.equal(messages.filter((m) => m.semanticEvent?.message?.includes('Native tool results unconfirmed')).length, 0);
  assert.equal(messages.at(-1)?.errorCode, undefined);
});

test('continuous native input preserves one background result across result and process-end projections', async (t) => {
  const { messages, result, diagnostic } = await replay(t, 'matched', true);
  assert.equal(result.toolResultStatus, 'unknown');
  assert.equal(messages.filter((message) => message.type === 'tool_result').length, 1);
  assert.equal(messages.filter((message) => message.type === 'done').length, 1);
  assert.equal(messages.filter((message) => message.semanticEvent?.kind === 'warning').length, 0);
  assert.equal(diagnostic.toolResultsConfirmed, false);
  assert.equal(diagnostic.backgroundCommands[0].taskId, `${session}/task-1`);
});

for (const variant of [
  'missing',
  'foreign-session',
  'foreign-step',
  'different-command',
  'foreign-task',
  'unreadable',
  'unknown-state',
  'malformed',
]) {
  test(`${variant} receipt cannot suppress an actually unconfirmed command`, async (t) => {
    const { messages, result, diagnostic } = await replay(t, variant);
    assert.equal(result?.toolResultStatus, 'error');
    assert.equal(diagnostic.toolResultsConfirmed, false);
    assert.ok(messages.some((m) => m.semanticEvent?.message?.includes('Native tool results unconfirmed')));
  });
}

test('an observed command completion takes precedence over a background launch receipt', async (t) => {
  const { result, diagnostic } = await replay(t, 'completed');
  assert.equal(result?.toolResultStatus, 'ok');
  assert.doesNotMatch(result.content, /background task/);
  assert.equal(diagnostic.toolResultsConfirmed, true);
});

test('a verified background launch cannot hide a failed carrier', async (t) => {
  const { messages, result } = await replay(t, 'carrier-error');
  assert.equal(result?.toolResultStatus, 'unknown');
  assert.equal(messages.at(-1)?.errorCode, 'AGY_NATIVE_FAILED');
  assert.match(messages.find((message) => message.type === 'error').error, /Carrier failed/);
});

test('a background receipt cannot overwrite a subsequently observed command failure', async (t) => {
  const { result } = await replay(t, 'failed');
  assert.equal(result?.toolResultStatus, 'error');
  assert.match(result.content, /Command failed/);
});
