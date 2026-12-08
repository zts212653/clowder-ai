/**
 * #1463 S3: a missing provider CLI must surface through the existing F212
 * `metadata.cliDiagnostics` channel instead of a bare text bubble.
 *
 * The shortcut happens before spawn, so these tests also pin that no process evidence
 * (exit code, stderr/safeExcerpt) is invented and that `cli_not_found` never auto-files
 * an issue.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const { buildCliNotFoundDiagnostic } = await import('../dist/utils/cli-diagnostics.js');
const { shouldTrigger, TRIGGERING_REASON_CODES } = await import(
  '../dist/domains/cats/services/frustration/FrustrationDetector.js'
);
const { AgyNativeStartupError } = await import(
  '../dist/domains/cats/services/agents/providers/agy-native/agy-native-errors.js'
);
const { missingAgyNativeCliError } = await import(
  '../dist/domains/cats/services/agents/providers/agy-native/agy-native-launch.js'
);
const { grantAgentAdapterCodexExec } = await import(
  '../dist/domains/plugin/declared/agent-adapter-native/codex/agent-adapter-codex-native-grant.js'
);
const { invalidateCliCommand, resolveCliCommand } = await import('../dist/utils/cli-resolve.js');

function assertNoProcessEvidence(diagnostic) {
  assert.equal(diagnostic.safeExcerpt, undefined, 'no stderr exists before spawn');
  assert.equal(diagnostic.debugRef.exitCode, undefined, 'no exit code exists before spawn');
  assert.equal(diagnostic.debugRef.signal, null, 'no signal exists before spawn');
}

test('buildCliNotFoundDiagnostic emits a structured cli_not_found payload', () => {
  assert.equal(typeof buildCliNotFoundDiagnostic, 'function', 'S3 builder is missing');
  const diagnostic = buildCliNotFoundDiagnostic('kimi', 'linux');

  assert.equal(diagnostic.reasonCode, 'cli_not_found');
  assert.match(diagnostic.publicSummary, /kimi CLI 未找到/);
  assert.match(diagnostic.publicHint, /kimi-code\/install\.sh/);
  assert.equal(diagnostic.debugRef.command, 'kimi');
  assertNoProcessEvidence(diagnostic);
  // The folded panel renders publicHint verbatim, not as Markdown.
  assert.equal(diagnostic.publicHint.includes('`'), false);
});

test('Windows install hint stays platform-specific', () => {
  assert.equal(typeof buildCliNotFoundDiagnostic, 'function', 'S3 builder is missing');
  const diagnostic = buildCliNotFoundDiagnostic('agy', 'win32');
  assert.match(diagnostic.publicHint, /install\.cmd/);
  assert.equal(diagnostic.publicHint.includes('install.sh'), false);
});

test('known command keeps the shared install hint and bare command', () => {
  const diagnostic = buildCliNotFoundDiagnostic('codex', 'linux');
  assert.equal(diagnostic.publicSummary, 'codex CLI 未找到');
  assert.match(diagnostic.publicHint, /npm install -g @openai\/codex/);
  assert.equal(diagnostic.debugRef.command, 'codex');
  assertNoProcessEvidence(diagnostic);
});

test('custom POSIX executable path never reaches the public payload', () => {
  const raw = '/srv/private-team/private-install/codex';
  const diagnostic = buildCliNotFoundDiagnostic(raw, 'linux', 'Codex CLI');
  assert.equal(diagnostic.publicSummary, 'Codex CLI 未找到');
  assert.equal(diagnostic.debugRef.command, 'Codex CLI');
  assert.match(diagnostic.publicHint, /自定义 CLI 命令或路径/);
  const serialized = JSON.stringify(diagnostic);
  assert.equal(serialized.includes(raw), false);
  assert.equal(serialized.includes('/srv/private-team'), false);
  assertNoProcessEvidence(diagnostic);
});

test('custom Windows executable path never reaches the public payload', () => {
  const raw = 'C:\\Users\\alice\\private-install\\codex.exe';
  const diagnostic = buildCliNotFoundDiagnostic(raw, 'win32', 'Codex CLI');
  const serialized = JSON.stringify(diagnostic);
  assert.equal(serialized.includes('alice'), false);
  assert.equal(serialized.includes('private-install'), false);
  assert.equal(serialized.includes('codex.exe'), false);
  assert.equal(diagnostic.debugRef.command, 'Codex CLI');
  assertNoProcessEvidence(diagnostic);
});

test('cli_not_found never auto-files an issue, while spawn_failed still does', () => {
  assert.equal(TRIGGERING_REASON_CODES.has('cli_not_found'), false);
  assert.equal(TRIGGERING_REASON_CODES.has('spawn_failed'), true);

  const missing = { type: 'cli_error', diagnostics: { reasonCode: 'cli_not_found' } };
  const spawned = { type: 'cli_error', diagnostics: { reasonCode: 'spawn_failed' } };
  assert.equal(shouldTrigger(missing), false);
  assert.equal(shouldTrigger(spawned), true);
});

test('AGY missing binary uses AgyNativeStartupError with the same diagnostic', () => {
  assert.equal(typeof missingAgyNativeCliError, 'function', 'AGY missing-CLI factory is missing');
  const error = missingAgyNativeCliError();

  assert.ok(error instanceof AgyNativeStartupError);
  assert.match(error.message, /agy CLI 未找到/);
  assert.equal(error.cliDiagnostics?.reasonCode, 'cli_not_found');
  assert.match(error.cliDiagnostics?.publicHint ?? '', /antigravity\.google\/cli\/install/);
  assertNoProcessEvidence(error.cliDiagnostics);
});

test('the official Codex grant stops when the executable is missing', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'issue1463-codex-'));
  const previous = Object.fromEntries(
    ['HOME', 'USERPROFILE', 'PATH', 'APPDATA', 'LOCALAPPDATA'].map((key) => [key, process.env[key]]),
  );
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    invalidateCliCommand('codex');
    rmSync(home, { recursive: true, force: true });
  });
  Object.assign(process.env, { HOME: home, USERPROFILE: home, PATH: home, APPDATA: home, LOCALAPPDATA: home });
  invalidateCliCommand('codex');
  assert.equal(resolveCliCommand('codex'), null);
  const instructions = 'Fixture identity';
  const sessionId = 'issue1463-codex';
  const prompt = 'Fixture request';
  const request = {
    catId: 'codex',
    activationSignal: t.signal,
    hostSession: {
      sessionId,
      cwd: home,
      instructions,
      prompt,
      hostOptions: {
        executionPreferences: { clientId: 'openai', carrier: 'cli' },
        beforeProviderLaunch: () => assert.fail('a missing binary cannot reach request recording'),
      },
    },
  };
  const prepare = grantAgentAdapterCodexExec({ ...request, action: 'openSession' })?.prepare;
  assert.ok(prepare);
  await prepare({ hostSessionId: sessionId, instructions }, t.signal);
  const run = grantAgentAdapterCodexExec({ ...request, action: 'startTurn' })?.run;
  assert.ok(run);
  await assert.rejects(
    run(
      {
        hostSessionId: sessionId,
        stdin: prompt,
        args: ['exec', '--json', '-c', `developer_instructions=${JSON.stringify(instructions)}`, '--', '-'],
      },
      t.signal,
    ),
    { message: 'Codex executable is unavailable' },
  );
  grantAgentAdapterCodexExec({ ...request, action: 'release' });
});
