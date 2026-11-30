import assert from 'node:assert/strict';
import childProcess, { type ExecFileOptions } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { test } from 'node:test';

type Call = { file: string; args: string[]; options: ExecFileOptions };

/** Windows environment names are case-insensitive; the child env is a plain object. */
function envValue(environment: NodeJS.ProcessEnv | undefined, name: string): string | undefined {
  if (!environment) return undefined;
  const key = Object.keys(environment).find((candidate) => candidate.toUpperCase() === name.toUpperCase());
  return key === undefined ? undefined : environment[key];
}

/** Variables an opened application legitimately expects from the user's session. */
const USER_ENVIRONMENT = {
  PATH: 'C:\\Windows\\System32;C:\\QA Files\\tools',
  PATHEXT: '.COM;.EXE;.BAT;.CMD',
  ComSpec: 'C:\\Windows\\System32\\cmd.exe',
  ProgramFiles: 'C:\\Program Files',
  HOMEDRIVE: 'C:',
  HOMEPATH: '\\Users\\QA',
  USERNAME: 'qa-user',
  EDITOR_THEME: 'user-owned',
} as const;

/** Values the Host reads for itself; an opened application must never inherit them. */
const HOST_ENVIRONMENT = {
  CLOWDER_FILE_ACTION_TEST_SENTINEL: 'service-only',
  CAT_CAFE_FILE_ACTION_TEST_SENTINEL: 'service-only',
  OPENAI_API_KEY: 'sk-test-do-not-leak',
  KIMI_AUTH_TOKEN: 'kimi-test-token',
  REDIS_URL: 'redis://:password@127.0.0.1:6399/0',
  VAPID_PRIVATE_KEY: 'vapid-private-key',
} as const;

test('Windows file shell keeps the user environment and drops Host-owned variables', async () => {
  const calls: Call[] = [];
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
  const saved = new Map<string, string | undefined>();
  for (const [name, value] of Object.entries({ ...USER_ENVIRONMENT, ...HOST_ENVIRONMENT })) {
    saved.set(name, process.env[name]);
    process.env[name] = value;
  }
  syncBuiltinESMExports();
  try {
    const { windowsFileActions } = await import('../src/domains/workspace/windows-file-actions.js');
    const file = 'C:\\QA Files\\Test %20.htm';
    assert.equal(await windowsFileActions.run('open-with', file), undefined);
    assert.equal(calls.length, 1);
    const { args, options } = calls[0]!;
    assert.ok(args.includes('-NoProfile'));
    assert.equal(options.timeout, 0);
    assert.equal(options.windowsHide, true);
    // A cold-started application (VS Code, Git, a terminal) resolves its tools
    // from the user's session environment, so all of it must reach the shell.
    for (const [name, value] of Object.entries(USER_ENVIRONMENT)) {
      assert.equal(envValue(options.env, name), value, name);
    }
    // The Host's own configuration and credentials stay inside the API process.
    for (const name of Object.keys(HOST_ENVIRONMENT)) {
      assert.equal(envValue(options.env, name), undefined, name);
    }
    assert.equal(envValue(options.env, 'CLOWDER_FILE_SHELL_ACTION'), 'open-with');
    assert.equal(envValue(options.env, 'CLOWDER_FILE_SHELL_TARGET'), file);
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    childProcess.execFile = execFile;
    syncBuiltinESMExports();
  }
});
