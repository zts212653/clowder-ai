import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import Fastify from 'fastify';
import { kimiManagedOAuthHome, prepareKimiManagedOAuthHome } from '../src/config/native-accounts/kimi-managed-oauth.js';
import { accountsRoutes } from '../src/routes/accounts.js';
import { loginKimiAccount } from '../src/scripts/kimi-account-login.js';

test('installed account settings return bundled login commands and keep Kimi enrollment separate from the machine login', async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "native OAuth roots 'fixture-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const install = join(root, 'app');
  const project = join(root, 'user data', 'project');
  const global = join(root, 'user data', 'global');
  const data = join(root, 'user data', 'data');
  const bin = join(root, 'fake cli');
  const scripts = join(install, 'packages', 'api', 'dist', 'scripts');
  for (const dir of [project, global, data, scripts, bin]) mkdirSync(dir, { recursive: true });
  for (const agent of ['agy', 'kimi']) {
    writeFileSync(join(scripts, `${agent}-account-login.js`), 'console.log(JSON.stringify(process.argv.slice(2)));');
    const windows = process.platform === 'win32';
    writeFileSync(join(bin, agent + (windows ? '.cmd' : '')), windows ? '@exit /b 0\n' : '#!/bin/sh\nexit 0\n', {
      mode: 0o700,
    });
  }
  t.mock.method(process, 'cwd', () => project);
  t.mock.method(process, 'emitWarning', () => {});
  const original = { ...process.env };
  t.after(() => {
    process.env = original;
  });
  process.env.PATH = bin + delimiter + process.env.PATH;
  process.env.CAT_CAFE_RUNTIME_ROOT = install;
  process.env.CAT_CAFE_WORKSPACE_ROOT = project;
  process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = global;
  process.env.CAT_CAFE_DATA_DIR = data;

  const runCommand = (command: string) => {
    const [shell, ...args] =
      process.platform === 'win32'
        ? [
            join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            command,
          ]
        : ['sh', '-c', command];
    return JSON.parse(execFileSync(shell, args, { cwd: project, encoding: 'utf8' }));
  };
  const app = Fastify();
  t.after(() => app.close());
  await app.register(accountsRoutes);
  const headers = { 'x-cat-cafe-user': 'fixture' };
  const create = (fields: Record<string, unknown>) =>
    app.inject({
      method: 'POST',
      url: '/api/accounts',
      headers,
      payload: { projectPath: project, authType: 'oauth', displayName: 'QA', ...fields },
    });
  const agy = await create({ clientId: 'google', agyOAuth: true });
  assert.equal(agy.statusCode, 200, agy.body);
  const agyProfile = agy.json().profile;
  assert.ok(agyProfile.agyLoginCommand?.includes('agy-account-login.js'), agyProfile.agyLoginCommand);
  assert.ok(!agyProfile.agyLoginCommand.includes('pnpm'));
  assert.ok(agyProfile.agy.credentialHome.startsWith(global));
  assert.deepEqual(runCommand(agyProfile.agyLoginCommand), ['--home', agyProfile.agy.credentialHome]);

  const kimi = await create({ clientId: 'kimi', kimiOAuth: true });
  assert.equal(kimi.statusCode, 200, kimi.body);
  const profile = kimi.json().profile;
  assert.match(profile.id, /^kimi-/);
  const home = kimiManagedOAuthHome(project, profile.id);
  assert.equal(profile.envVars?.KIMI_CODE_HOME, home);
  assert.ok(home.startsWith(data));
  assert.equal(profile.kimiLoginReady, false);
  assert.ok(profile.kimiLoginCommand?.includes('kimi-account-login.js'));
  assert.deepEqual(runCommand(profile.kimiLoginCommand), ['--home', home]);
  assert.equal(
    (await create({ clientId: 'kimi', kimiOAuth: true, envVars: { KIMI_CODE_HOME: global } })).statusCode,
    400,
  );
  const listed = await app.inject({ url: `/api/accounts?projectPath=${encodeURIComponent(project)}`, headers });
  const reopened = listed.json().providers.find((row: { id: string }) => row.id === profile.id);
  assert.equal(reopened.kimiLoginCommand, profile.kimiLoginCommand);
  assert.equal(reopened.kimiLoginReady, false);
  const repoint = await app.inject({
    method: 'PATCH',
    url: `/api/accounts/${profile.id}`,
    headers,
    payload: { projectPath: project, envVars: { KIMI_CODE_HOME: global } },
  });
  assert.equal(repoint.statusCode, 400, repoint.body);
  assert.equal(listed.json().providers.find((row: { id: string }) => row.id === 'kimi')?.kimiLoginCommand, undefined);
});

test('Kimi interactive cancellation releases the login lease and reopens the same credential directory', async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'kimi-oauth-launch-')));
  const original = { ...process.env };
  t.after(() => {
    process.env = original;
    rmSync(root, { recursive: true, force: true });
  });
  process.env.CAT_CAFE_DATA_DIR = join(root, 'private data');
  process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = root;
  process.env.KIMI_CODE_HOME = join(root, 'wrong home');
  process.env.KIMI_CODE_OAUTH_HOST = 'https://wrong.example.test';
  const home = prepareKimiManagedOAuthHome(root, 'kimi-fixture');
  writeFileSync(
    join(home, 'login'),
    [
      "const { appendFileSync, existsSync } = require('node:fs');",
      "const first = !existsSync('visits');",
      "appendFileSync('visits', JSON.stringify([process.cwd(), process.env.KIMI_CODE_HOME, !!process.env.KIMI_CODE_OAUTH_HOST]) + '\\n');",
      'process.exit(first ? 130 : 0);',
    ].join('\n'),
  );
  assert.equal(await loginKimiAccount(home, process.execPath), 130);
  assert.ok(!existsSync(join(home, '.clowder-oauth-refresh.lock')));
  assert.equal(await loginKimiAccount(home, process.execPath), 0);
  assert.ok(!existsSync(join(home, '.clowder-oauth-refresh.lock')));
  assert.deepEqual(
    readFileSync(join(home, 'visits'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line)),
    [
      [home, home, false],
      [home, home, false],
    ],
  );
  assert.ok(!existsSync(process.env.KIMI_CODE_HOME));
});
