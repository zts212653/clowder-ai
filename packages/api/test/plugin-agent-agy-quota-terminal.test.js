import assert from 'node:assert/strict';
import { chmod, realpath, writeFile } from 'node:fs/promises';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { agyOAuthFile, prepareAgyAccount } from '../dist/config/agy-account.js';
import { resolveAgyQuotaExecutionOwner } from '../dist/config/agy-quota-identity.js';
import { writeCatalogAccount } from '../dist/config/catalog-accounts.js';

const require = createRequire(import.meta.url);

test('AGY account terminal runs a fixed bounded query and keeps OAuth changes, failures and cancellation private', async (t) => {
  assert.equal(process.env.CAT_CAFE_TEST_SANDBOX, '1', 'run through scripts/with-test-home.mjs');
  const configRoot = resolve(process.env.HOME, 'agy-native-quota-grant');
  const accountRef = 'agy-11111111-1111-4111-8111-111111111111';
  const layout = prepareAgyAccount(configRoot, accountRef);
  const secret = 'fixtures-private-Agy-OAuth-value';
  const cookie = 'f1x';
  const writeToken = (refreshToken) =>
    writeFile(
      agyOAuthFile(layout.credentialHome),
      JSON.stringify({
        auth_method: 'consumer',
        token: {
          access_token: secret,
          refresh_token: refreshToken,
          expiry: new Date(Date.now() + 60_000).toISOString(),
        },
      }),
      { mode: 0o600 },
    );
  await writeToken('fixture-initial-refresh');
  writeCatalogAccount(configRoot, accountRef, { clientId: 'google', authType: 'oauth', agy: layout });

  const cli = join(configRoot, process.platform === 'win32' ? 'agy.exe' : 'agy');
  await writeFile(cli, 'fixture sentinel. execFile is mocked before the grant loads');
  await chmod(cli, 0o700);
  const oldPath = process.env.PATH;
  process.env.PATH = configRoot;
  const childProcess = require('node:child_process');
  const originalExec = childProcess.execFile;
  const calls = [];
  let beforeReturn;
  let fail = false;
  const usage = {
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: { groups: [{ name: 'Gemini: "Managed model" · 云模型', buckets: [{ remaining_fraction: 0.4 }] }] },
    },
  };
  const fakeExecFile = () => assert.fail('only promisified mock execution is expected');
  Object.defineProperty(fakeExecFile, promisify.custom, {
    value: async (command, args, options) => {
      calls.push({ command, args, options });
      await beforeReturn?.();
      if (fail) throw Object.assign(new Error(secret), { stdout: secret, stderr: secret });
      const frame = JSON.stringify({ ...usage, access_token: secret, cookie });
      return { stdout: 'native handshake\n' + frame, stderr: secret };
    },
  });
  childProcess.execFile = fakeExecFile;
  syncBuiltinESMExports();
  t.after(() => {
    childProcess.execFile = originalExec;
    syncBuiltinESMExports();
    if (oldPath === undefined) delete process.env.PATH;
    else process.env.PATH = oldPath;
  });
  const { createAgyQuotaTerminal } = await import('../dist/config/native-accounts/agy-quota-terminal.js');
  const { snapshot } = await resolveAgyQuotaExecutionOwner(configRoot, accountRef);
  const caller = new AbortController();
  const terminal = createAgyQuotaTerminal({
    projectRoot: configRoot,
    accountRef,
    accountRevision: snapshot.accountRevision,
    credentialVersion: snapshot.credentialVersion,
  });
  await assert.rejects(terminal.capture({ submit: '/login' }, caller.signal), /not authorized/);
  assert.equal(calls.length, 0);

  const result = await terminal.capture({ submit: '/usage' }, caller.signal);
  assert.equal(calls.length, 1);
  assert.equal(await realpath(calls[0].command), await realpath(cli));
  assert.deepEqual(calls[0].args, [
    '--app_data_dir=.gemini/antigravity-cli',
    '--output-format',
    'json',
    '-p',
    '/usage',
  ]);
  assert.equal(calls[0].options.cwd, join(layout.credentialHome, 'cwd'));
  assert.equal(calls[0].options.env.HOME, layout.credentialHome);
  assert.equal(calls[0].options.env.SSH_TTY, 'cat-cafe-file-auth');
  assert.equal(calls[0].options.timeout, 20_000);
  assert.ok(result.observedAt > 0);
  assert.equal(result.output.includes(secret), false);
  assert.equal(result.output.includes(cookie), false, 'short authentication metadata must stay outside the Worker');
  assert.deepEqual(JSON.parse(result.output).command, usage.command);
  assert.equal(Object.hasOwn(JSON.parse(result.output), 'access_token'), false);
  assert.equal(Object.hasOwn(JSON.parse(result.output), 'cookie'), false);

  fail = true;
  await assert.rejects(terminal.capture({ submit: '/usage' }, caller.signal), (error) => {
    assert.equal(error.message, 'agy_quota_reading_unavailable');
    assert.equal(error.stdout, undefined);
    assert.equal(error.stderr, undefined);
    return true;
  });

  fail = false;
  beforeReturn = () => writeToken('fixture-rotated-refresh');
  await assert.rejects(terminal.capture({ submit: '/usage' }, caller.signal), /agy_quota_credential_changed/);
  await assert.rejects(terminal.capture({ submit: '/usage' }, caller.signal), /agy_quota_credential_changed/);
  caller.abort();
  await assert.rejects(terminal.capture({ submit: '/usage' }, caller.signal), { name: 'AbortError' });
  assert.equal(calls.length, 3);
  assert.equal(calls[0].options.signal.aborted, true);
});
