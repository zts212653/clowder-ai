import assert from 'node:assert/strict';
import childProcess, { type ExecFileOptions } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { test } from 'node:test';

test('Windows file shell receives only the system environment and the exact action arguments', async () => {
  const execFile = childProcess.execFile;
  childProcess.execFile = ((
    file: string,
    args: string[],
    options: ExecFileOptions,
    callback: (error: null, result: { stdout: string; stderr: string }) => void,
  ) => {
    calls.push({ file, args, options });
    callback(null, { stdout: '0', stderr: '' });
  }) as unknown as typeof execFile;
  const calls: Array<{ file: string; args: string[]; options: ExecFileOptions }> = [];
  const inherited = process.env.CLOWDER_FILE_ACTION_TEST_SENTINEL;
  process.env.CLOWDER_FILE_ACTION_TEST_SENTINEL = 'service-only';
  syncBuiltinESMExports();
  try {
    const { windowsFileActions } = await import('../src/domains/workspace/windows-file-actions.js');
    const file = 'C:\\QA Files\\Test %20.htm';
    assert.equal(await windowsFileActions.run('open-with', file), undefined);
    assert.equal(calls.length, 1);
    const { options, args } = calls[0]!;
    assert.ok(args.includes('-NoProfile'));
    assert.equal(options.timeout, 0);
    assert.equal(options.windowsHide, true);
    assert.ok(options.env?.SystemRoot);
    assert.equal(options.env?.CLOWDER_FILE_SHELL_ACTION, 'open-with');
    assert.equal(options.env?.CLOWDER_FILE_SHELL_TARGET, file);
    assert.equal(options.env?.CLOWDER_FILE_ACTION_TEST_SENTINEL, undefined);
    assert.equal(options.env?.PATH, undefined);
  } finally {
    if (inherited === undefined) delete process.env.CLOWDER_FILE_ACTION_TEST_SENTINEL;
    else process.env.CLOWDER_FILE_ACTION_TEST_SENTINEL = inherited;
    childProcess.execFile = execFile;
    syncBuiltinESMExports();
  }
});
