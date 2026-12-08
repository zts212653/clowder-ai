import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { prepareAgyAccount } from '../src/config/agy-account.js';
import { nativeAccountLoginCommand } from '../src/config/native-accounts/native-account-login-command.js';
import { prepareAgyAccountLogin } from '../src/scripts/agy-account-login.js';

test('official account login uses the selected file store and cannot inherit another billing identity', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'f320-agy-login-')));
  const saved = { ...process.env };
  try {
    process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = root;
    const { credentialHome: home } = prepareAgyAccount(root, 'agy-11111111-1111-4111-8111-111111111111');
    Object.assign(process.env, {
      AGY_ADC_AUTH: 'true',
      AGY_ACCOUNT: 'foreign',
      AGY_LLM_GATEWAY_API_KEY: 'fake-foreign',
      GEMINI_API_KEY: 'fake-foreign',
      GOOGLE_APPLICATION_CREDENTIALS: '/foreign',
      HTTPS_PROXY: 'http://proxy.test:1234',
    });
    const launch = prepareAgyAccountLogin(home, '/usr/bin/true');
    assert.equal(launch.cwd, home);
    assert.equal(launch.env.HOME, home);
    assert.equal(launch.env.SSH_TTY, 'cat-cafe-file-auth');
    assert.equal(launch.env.HTTPS_PROXY, 'http://proxy.test:1234');
    for (const key of [
      'AGY_ADC_AUTH',
      'AGY_ACCOUNT',
      'AGY_LLM_GATEWAY_API_KEY',
      'GEMINI_API_KEY',
      'GOOGLE_APPLICATION_CREDENTIALS',
    ])
      assert.equal(launch.env[key], undefined, key);
  } finally {
    process.env = saved;
    rmSync(root, { recursive: true, force: true });
  }
});

test('installed AGY account login command uses the shipped script from a separate project directory', (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agy account 'fixture-")));
  const saved = { ...process.env };
  t.after(() => {
    process.env = saved;
    rmSync(root, { recursive: true, force: true });
  });
  const runtime = join(root, 'app');
  const project = join(root, 'user data', 'project');
  const home = join(root, 'user data', 'account');
  const scripts = join(runtime, 'packages', 'api', 'dist', 'scripts');
  const bin = join(root, 'bin');
  for (const dir of [project, home, scripts, bin]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(scripts, 'agy-account-login.js'), 'console.log(JSON.stringify(process.argv.slice(2)));');
  const win = process.platform === 'win32';
  writeFileSync(join(bin, win ? 'agy.cmd' : 'agy'), win ? '@exit /b 0\n' : '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  process.env.PATH = bin + delimiter + process.env.PATH;
  process.env.CAT_CAFE_RUNTIME_ROOT = runtime;
  const command = nativeAccountLoginCommand('agy', home);
  assert.ok(command?.includes('agy-account-login.js'));
  assert.ok(command);
  const [shell, ...args] = win
    ? [
        join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        command,
      ]
    : ['sh', '-c', command];
  assert.deepEqual(JSON.parse(execFileSync(shell, args, { cwd: project, encoding: 'utf8' })), ['--home', home]);
});
