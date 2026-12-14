import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isTransientCliExitCode1 } from '../dist/domains/cats/services/agents/invocation/invoke-helpers.js';
import { nativeRuntimeReadiness } from '../dist/routes/native-runtime-readiness.js';
import { buildCliDiagnostics, classifyCliError } from '../dist/utils/cli-diagnostics.js';
import { formatCliExitError } from '../dist/utils/cli-format.js';
import { spawnCli } from '../dist/utils/cli-spawn.js';

for (const witness of [
  'error: failed to run prompt: The provided authorization grant is invalid',
  'error: failed to run prompt: provider managed:kimi-code has no credential configured',
]) {
  test(`Kimi witnessed authentication failure is actionable and not transient: ${witness}`, () => {
    assert.equal(classifyCliError(witness), 'auth_failed');
    const diagnostics = buildCliDiagnostics({
      rawText: witness,
      debugRef: { command: 'kimi', exitCode: 1, signal: null },
    });
    assert.match(diagnostics.publicSummary, /认证失败/);
    assert.match(diagnostics.publicHint, /实际使用.*HOME\/profile/);
    const message = formatCliExitError('Kimi CLI', {
      exitCode: 1,
      signal: null,
      message: 'CLI 异常退出 (code: 1, signal: none)',
      reasonCode: diagnostics.reasonCode,
    });
    assert.equal(isTransientCliExitCode1(message), false);
  });
}

test('only classified authentication failures avoid code-one retry', () => {
  const message = 'Kimi CLI: CLI 异常退出 (code: 1, signal: none)';
  assert.equal(isTransientCliExitCode1(`${message} [auth_failed]`), false);
  assert.equal(isTransientCliExitCode1(message), true);
  assert.equal(classifyCliError('provider sample has no models configured'), undefined);
});

test('installed Kimi remains unverified but supplies login guidance before a turn', async () => {
  const result = await nativeRuntimeReadiness({ id: 'kimi', installed: true, command: 'fixture-kimi' }, 'fixture');
  assert.equal(result.status, 'unknown');
  assert.match(result.loginCommand ?? '', /fixture-kimi/);
  assert.match(result.loginCommand ?? '', /login/);
  assert.match(result.loginCommand ?? '', /HOME/);
  assert.doesNotMatch(JSON.stringify(result), /access_token|refresh_token/);
});

test('actual child stderr produces the classified public diagnostics used by Kimi', async () => {
  const events = [];
  for await (const event of spawnCli({
    command: process.execPath,
    args: [
      '-e',
      "console.error('error: failed to run prompt: provider managed:kimi-code has no credential configured');process.exitCode=1;",
    ],
  }))
    events.push(event);
  const error = events.find((event) => '__cliError' in event);
  assert.ok(error && '__cliError' in error);
  assert.equal(error.reasonCode, 'auth_failed');
  assert.match(error.cliDiagnostics?.publicSummary ?? '', /认证失败/);
  assert.equal(isTransientCliExitCode1(formatCliExitError('Kimi CLI', error)), false);
});

test('Kimi reload conflict writes only its fixed diagnostic even with verbose stderr', async (t) => {
  const previous = process.env.LOG_CLI_STDERR;
  t.after(() => {
    if (previous === undefined) delete process.env.LOG_CLI_STDERR;
    else process.env.LOG_CLI_STDERR = previous;
  });
  process.env.LOG_CLI_STDERR = '1';
  const nativeSessionId = 'session_00000000-0000-4000-8000-000000000000';
  const run = async (reportedId) => {
    const stderr = `error: failed to run prompt: session "${reportedId}" was updated by another client; reload it before continuing`;
    const logs = [];
    const reports = [];
    const stream = spawnCli({
      command: process.execPath,
      args: ['-e', `console.error(${JSON.stringify(stderr)});process.exitCode=1;`],
      diagnosticLogger: { error: (payload, message) => logs.push({ payload, message }) },
      kimiResumeDiagnostic: { nativeSessionId, report: (code) => reports.push(code) },
    });
    await Array.fromAsync(stream);
    return { logs, reports };
  };
  const matched = await run(nativeSessionId);
  assert.deepEqual(matched.reports, ['kimi_session_updated']);
  const exit = matched.logs.find(({ message }) => message === 'CLI abnormal exit');
  assert.equal(exit?.payload.reasonCode, 'kimi_session_updated');
  assert.equal(
    matched.logs.some(({ payload }) => 'stderr' in payload),
    false,
  );

  const other = await run('session_11111111-1111-4111-8111-111111111111');
  assert.deepEqual(other.reports, []);
  const verbose = other.logs.find(({ message }) => message === 'CLI stderr (LOG_CLI_STDERR=1)');
  assert.match(verbose?.payload.stderr ?? '', /reload it/);
});
