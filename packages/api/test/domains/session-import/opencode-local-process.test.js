import assert from 'node:assert/strict';
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { test } from 'node:test';
import { promisify } from 'node:util';

test('Windows OpenCode import uses a bounded native process check and refuses a confirmed writer', async (t) => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  const execFile = cp.execFile;
  const calls = [];
  let stdout;
  let failure;
  Object.defineProperty(process, 'platform', { value: 'win32' });
  cp.execFile = () => assert.fail('Unexpected callback-based probe');
  cp.execFile[promisify.custom] = async (file, args, options) => {
    calls.push({ file, args, options });
    if (failure) throw failure;
    return { stdout: file === 'powershell.exe' ? stdout : '' };
  };
  syncBuiltinESMExports();
  t.after(() => {
    cp.execFile = execFile;
    Object.defineProperty(process, 'platform', platform);
    syncBuiltinESMExports();
  });
  const { assertOpenCodeSessionProcessInactive } = await import(
    '../../../dist/domains/cats/services/session/import/OpenCodeLocalSessionInspection.js'
  );

  const session = 'ses_target';
  const command = '"C:\\Program Files\\OpenCode\\opencode.exe" run';
  for (const flag of ['--session "ses_target"', '--session="ses_target"', '-s ses_target']) {
    stdout = JSON.stringify([{ CommandLine: `${command} ${flag}` }]);
    await assert.rejects(assertOpenCodeSessionProcessInactive(session), { code: 'SESSION_ACTIVE_WRITER' });
  }
  assert.equal(calls[0].file, 'powershell.exe');
  assert.match(calls[0].args.at(-1), /Name = 'opencode\.exe'/);
  assert.match(calls[0].args.at(-1), /-ErrorAction Stop/);
  assert.ok(calls[0].options.timeout > 0 && calls[0].options.timeout <= 5_000);
  assert.equal(calls[0].options.maxBuffer, 4 * 1024 * 1024);
  assert.equal(calls[0].options.windowsHide, true);

  stdout = JSON.stringify([
    { CommandLine: `${command} --session=ses_target_other` },
    { CommandLine: `${command} "--session ses_target"` },
    { CommandLine: `${command} -- --session ses_target` },
    { CommandLine: `${command} ${String.raw`"quoted \" --session ses_target"`}` },
  ]);
  await assertOpenCodeSessionProcessInactive(session);
  stdout = '[]';
  await assertOpenCodeSessionProcessInactive(session);
  stdout = '[{"CommandLine":null}]';
  await assert.rejects(assertOpenCodeSessionProcessInactive(session));
  failure = new Error('CIM unavailable');
  await assert.rejects(assertOpenCodeSessionProcessInactive(session), failure);
});
