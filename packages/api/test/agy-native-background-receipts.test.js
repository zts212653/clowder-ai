import assert from 'node:assert/strict';
import {
  appendFileSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { recordApprovedAgyCommand, recordPostToolUseAgyCommand } from '../../../scripts/agy-native-task-ledger.mjs';
import { AgyNativeAgentService } from '../dist/domains/cats/services/agents/providers/agy-native/AgyNativeAgentService.js';
import { probeBackgroundReads } from './helpers/agy-background-read-probe.mjs';

// Captured native stream shape, plus either a previously hydrated ledger binding
// or the CLI's direct transcript receipt (no PostToolUse for an ACTIVE command).
const session = 'background-receipt-session';
const command = 'python3 -m http.server 4188 --bind 127.0.0.1';

function writeTranscriptFixture(root, profileHome, variant, executedCommand) {
  const logs = join(profileHome, '.gemini/antigravity-cli/brain', session, '.system_generated/logs');
  mkdirSync(logs, { recursive: true });
  const receipt = {
    step_index: variant === 'transcript-wrong-step' ? 2 : 1,
    type: variant === 'transcript-user-input' ? 'USER_INPUT' : 'GENERIC',
    source: variant === 'transcript-user-source' ? 'USER' : 'MODEL',
    status: variant === 'transcript-done' ? 'DONE' : 'RUNNING',
    content: `Tool is running as a background task with task id: ${variant === 'transcript-foreign-task' ? 'foreign' : session}/task-1\nTask Description: ${variant === 'transcript-wrong-command' ? 'echo spoof' : executedCommand}\nTask logs are available at: file:///unused`,
  };
  let contents = `${JSON.stringify(receipt)}\n`;
  if (variant === 'transcript-ambiguous' || variant === 'hydrated-ambiguous')
    contents += `${JSON.stringify({ ...receipt, content: receipt.content.replace('/task-1', '/task-2') })}\n`;
  if (variant === 'transcript-duplicate' || variant === 'hydrated-duplicate') contents += contents;
  if (variant === 'transcript-partial') contents = `not-json\n${contents}{"unfinished":`;
  const transcript = join(logs, 'transcript.jsonl');
  if (variant === 'transcript-oversized') contents += ' '.repeat(16 * 1024 * 1024);
  writeFileSync(transcript, contents);
  if (variant === 'transcript-symlink') {
    const target = join(root, 'redirected-transcript');
    writeFileSync(target, contents);
    rmSync(transcript);
    symlinkSync(target, transcript);
  }
  if (variant === 'transcript-redirected-directory') {
    const target = join(root, 'redirected-logs');
    mkdirSync(target);
    writeFileSync(join(target, 'transcript.jsonl'), contents);
    rmSync(logs, { recursive: true });
    symlinkSync(target, logs);
  }
  return transcript;
}

function assertUnbound(ledger) {
  const db = new DatabaseSync(ledger, { readOnly: true });
  try {
    assert.equal(db.prepare('SELECT task_id FROM approved_commands').get().task_id, null);
  } finally {
    db.close();
  }
}

function hydrateFixture(profileHome, payload, transcriptPath, variant) {
  if (variant.startsWith('transcript')) {
    const ledger = join(profileHome, '.gemini/config/.cat-cafe-command-ledger.sqlite');
    assertUnbound(ledger);
  } else if (variant === 'hydrated-ambiguous' || variant === 'hydrated-duplicate') {
    // A later hook scans the original records and overwrites task_id for
    // each match. The last value must not erase contradictory provenance.
    recordPostToolUseAgyCommand({ conversationId: session, transcriptPath }, { profileHome });
    const db = new DatabaseSync(join(profileHome, '.gemini/config/.cat-cafe-command-ledger.sqlite'), {
      readOnly: true,
    });
    try {
      assert.equal(
        db.prepare('SELECT task_id FROM approved_commands').get().task_id,
        `${session}/${variant === 'hydrated-ambiguous' ? 'task-2' : 'task-1'}`,
      );
    } finally {
      db.close();
    }
  } else {
    // Models a ledger hydrated by a later completed run_command hook.
    recordPostToolUseAgyCommand(
      {
        ...payload,
        output: `task id: ${variant === 'foreign-task' ? 'other-session' : session}/${variant === 'hydrated-mismatched-task' ? 'task-2' : 'task-1'}`,
      },
      { profileHome },
    );
  }
}

function writeApprovedFixture(root, profileHome, workspace, variant) {
  const payload = {
    conversationId: variant === 'foreign-session' ? 'other-session' : session,
    stepIdx: variant === 'foreign-step' ? 2 : 1,
    toolCall: { id: 'fixture-call', name: 'run_command', args: { CommandLine: command } },
  };
  const executedCommand = variant === 'transcript-wrapped' ? `cd '${workspace}' && ${command}` : command;
  recordApprovedAgyCommand(
    payload,
    workspace,
    variant === 'different-command' ? 'echo other' : command,
    { profileHome },
    executedCommand,
  );
  const transcriptPath = writeTranscriptFixture(root, profileHome, variant, executedCommand);
  hydrateFixture(profileHome, payload, transcriptPath, variant);
  if (variant === 'hydrated-missing-transcript') rmSync(transcriptPath);
  const ledger = join(profileHome, '.gemini/config/.cat-cafe-command-ledger.sqlite');
  if (variant === 'ledger-symlink') {
    const target = join(root, 'redirected-ledger.sqlite');
    renameSync(ledger, target);
    symlinkSync(target, ledger);
  }
  if (variant === 'ledger-hardlink') linkSync(ledger, join(root, 'linked-ledger.sqlite'));
  if (variant === 'ledger-redirected-config' || variant === 'ledger-redirected-gemini') {
    const directory = join(profileHome, variant === 'ledger-redirected-config' ? '.gemini/config' : '.gemini');
    const target = join(root, 'redirected-ledger-directory');
    renameSync(directory, target);
    symlinkSync(target, directory);
  }
  return variant.startsWith('transcript')
    ? join(profileHome, '.gemini/config/.cat-cafe-command-ledger.sqlite')
    : undefined;
}

async function* nextBackgroundTurn(profileHome, workspace) {
  yield {
    event: 'step_update',
    step_update: { conversation_id: session, step_index: 2, step_type: 'user_input', state: 'DONE' },
  };
  recordApprovedAgyCommand(
    { conversationId: session, stepIdx: 3, toolCall: { id: 'second-call' } },
    workspace,
    command,
    { profileHome },
  );
  const transcript = join(
    profileHome,
    '.gemini/antigravity-cli/brain',
    session,
    '.system_generated/logs/transcript.jsonl',
  );
  appendFileSync(
    transcript,
    `${JSON.stringify({
      step_index: 3,
      type: 'GENERIC',
      source: 'MODEL',
      status: 'RUNNING',
      content: `task id: ${session}/task-3\nTask Description: ${command}\nTask logs are available at: file:///unused`,
    })}\n`,
  );
  yield {
    event: 'step_update',
    step_update: {
      conversation_id: session,
      step_index: 3,
      step_type: 'tool',
      state: 'ACTIVE',
      tool_name: 'run_command',
      tool_info: { name: 'run_command', parameters: { CommandLine: command } },
    },
  };
  yield { event: 'result', result: { conversation_id: session, status: 'SUCCESS', response: 'Next task launched.' } };
}

async function replay(t, variant = 'matched', multiTurn = false, beforeResult = () => {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agy-background-receipt-')));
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
  let unhydratedLedger;
  let dispatcher;
  for await (const message of service.invoke('fixture', {
    workingDirectory: workspace,
    ...(multiTurn
      ? {
          activeRunDispatch: {
            invocationId: 'background-fixture',
            register: (value) => {
              dispatcher = value;
              return () => {};
            },
          },
        }
      : {}),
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
      if (variant !== 'missing') unhydratedLedger = writeApprovedFixture(root, profileHome, workspace, variant);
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
      beforeResult(profileHome);
      if (variant === 'two-turns')
        assert.equal(
          (
            await dispatcher.dispatch(
              { text: 'next', messageIds: ['next'], deliveryId: 'next' },
              { expectedInvocationId: 'background-fixture', force: false },
            )
          ).accepted,
          true,
        );
      yield {
        event: 'result',
        result: {
          conversation_id: session,
          status: variant === 'carrier-error' ? 'ERROR' : 'SUCCESS',
          response: 'Preview task launched.',
          ...(variant === 'carrier-error' ? { error: 'Carrier failed.' } : {}),
        },
      };
      if (variant === 'two-turns') yield* nextBackgroundTurn(profileHome, workspace);
    },
  }))
    messages.push(message);
  if (unhydratedLedger) assertUnbound(unhydratedLedger);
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

test('zero matching approved commands never read the native transcript', async (t) => {
  const probe = await probeBackgroundReads(t, (arm) => replay(t, 'different-command', false, arm));
  assert.equal(probe.reads.length, 0);
  assert.equal(probe.result.result.toolResultStatus, 'error');
});

for (const multiTurn of [false, true]) {
  test(`background lookup reads once off the HTTP loop (continuous input: ${multiTurn})`, async (t) => {
    const probe = await probeBackgroundReads(t, (arm) => replay(t, 'matched', multiTurn, arm));
    assert.deepEqual(
      {
        reads: probe.reads.length,
        outsideApi: probe.reads.every((read) => read.pid !== process.pid),
        httpServedDuringRead: probe.servedDuringRead,
      },
      { reads: 1, outsideApi: true, httpServedDuringRead: true },
    );
    assert.equal(probe.result.result.toolResultStatus, 'unknown');
    assert.equal(probe.result.diagnostic.toolResultsConfirmed, false);
  });
}

test('continuous input obtains a fresh receipt for each accepted turn', async (t) => {
  const { messages, diagnostic } = await replay(t, 'two-turns', true);
  const results = messages.filter((message) => message.type === 'tool_result');
  assert.deepEqual(
    results.map((result) => result.toolResultStatus),
    ['unknown', 'unknown'],
  );
  assert.match(results[0].content, /task-1/);
  assert.match(results[1].content, /task-3/);
  assert.deepEqual(diagnostic.backgroundCommands, [{ stepIndex: 3, taskId: `${session}/task-3` }]);
  assert.equal(messages.filter((message) => message.semanticEvent?.kind === 'warning').length, 0);
  assert.equal(messages.at(-1).errorCode, undefined);
});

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

for (const variant of ['transcript', 'transcript-wrapped', 'transcript-partial', 'transcript-duplicate']) {
  test(`${variant} launch receipt works when no PostToolUse hook has run`, async (t) => {
    const { messages, result, diagnostic } = await replay(t, variant);
    assert.equal(result.toolResultStatus, 'unknown');
    assert.equal(diagnostic.backgroundCommands[0].taskId, `${session}/task-1`);
    assert.equal(diagnostic.toolResultsConfirmed, false);
    assert.equal(
      messages.filter((m) => m.semanticEvent?.message?.includes('Native tool results unconfirmed')).length,
      0,
    );
  });
}

test('repeated identical native receipts remain valid after a later hook hydrates the ledger', async (t) => {
  const { messages, result, diagnostic } = await replay(t, 'hydrated-duplicate');
  assert.equal(result.toolResultStatus, 'unknown');
  assert.equal(diagnostic.backgroundCommands[0].taskId, `${session}/task-1`);
  assert.equal(diagnostic.toolResultsConfirmed, false);
  assert.equal(
    messages.some((m) => m.semanticEvent?.message?.includes('Native tool results unconfirmed')),
    false,
  );
});

test('continuous native input also reads unhydrated transcript receipts', async (t) => {
  const { messages, result, diagnostic } = await replay(t, 'transcript', true);
  assert.equal(result.toolResultStatus, 'unknown');
  assert.equal(messages.filter((m) => m.type === 'tool_result').length, 1);
  assert.equal(diagnostic.toolResultsConfirmed, false);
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
  'transcript-wrong-command',
  'transcript-user-input',
  'transcript-user-source',
  'transcript-done',
  'transcript-wrong-step',
  'transcript-foreign-task',
  'transcript-ambiguous',
  'transcript-symlink',
  'transcript-redirected-directory',
  'transcript-oversized',
  'hydrated-ambiguous',
  'hydrated-mismatched-task',
  'hydrated-missing-transcript',
  'ledger-symlink',
  'ledger-hardlink',
  'ledger-redirected-config',
  'ledger-redirected-gemini',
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
