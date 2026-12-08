import assert from 'node:assert/strict';
import { chmod, mkdir, realpath, writeFile } from 'node:fs/promises';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import Fastify from 'fastify';

const require = createRequire(import.meta.url);

test('Claude quota passes only a verified native or managed login to the bounded two-model terminal', async (t) => {
  assert.equal(process.env.CAT_CAFE_TEST_SANDBOX, '1');
  const root = join(process.env.HOME, 'claude-quota-terminal');
  const claudeHome = join(root, 'native-login');
  const config = join(root, '.cat-cafe');
  const credentialPath = join(config, 'credentials.json');
  const nativeToken = 'sk-ant-oat01-native-fixture';
  const managedToken = 'sk-ant-oat01-managed-fixture';
  await Promise.all([mkdir(claudeHome, { recursive: true }), mkdir(config, { recursive: true })]);
  const nativeCredential = JSON.stringify({ claudeAiOauth: { accessToken: nativeToken } });
  await writeFile(join(claudeHome, '.credentials.json'), nativeCredential, { mode: 0o600 });
  await writeFile(
    join(config, 'accounts.json'),
    JSON.stringify({
      managed: { clientId: 'anthropic', authType: 'oauth', claude: { kind: 'long_lived_token' } },
    }),
  );
  const save = (accessToken) =>
    writeFile(credentialPath, JSON.stringify({ managed: { accessToken } }), { mode: 0o600 });
  await save(managedToken);

  const cli = join(root, process.platform === 'win32' ? 'claude.exe' : 'claude');
  await writeFile(cli, 'Synthetic CLI sentinel. Captures are mocked before any real exec.');
  await chmod(cli, 0o700);
  const previousEnvironment = { ...process.env };
  process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = root;
  process.env.CLAUDE_CONFIG_DIR = claudeHome;
  process.env.PATH = root;
  delete process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR;
  delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
  delete process.env.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR;
  delete process.env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST;
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_BASE_URL;

  const child = require('node:child_process');
  const originalExec = child.execFile;
  const originalSync = child.execFileSync;
  const calls = [];
  let beforeReturn;
  let fail = false;
  let spoofModel = false;
  const fakeExec = () => assert.fail('only promisified synthetic CLI execution is authorized');
  Object.defineProperty(fakeExec, promisify.custom, {
    value: async (command, args, options) => {
      const model = args[args.indexOf('--model') + 1];
      const token = model === 'haiku' ? nativeToken : managedToken;
      calls.push({ command, args, options, model });
      await beforeReturn?.();
      if (fail) throw Object.assign(new Error(token), { stdout: token, stderr: token });
      return {
        stdout: [
          { type: 'system', secret: token },
          { type: 'assistant', message: { model: spoofModel ? token : 'actual-' + model, content: token } },
          {
            type: 'rate_limit_event',
            rate_limit_info: {
              cookie: 'ck1',
              unifiedWindows: {
                weekly: { status: 'allowed_warning', diagnostics: token },
                malformedStatus: { status: token },
                [token]: { utilization: 0.8 },
              },
            },
          },
          { type: 'result', subtype: 'success', bearer: token },
        ]
          .map((frame) => JSON.stringify(frame))
          .join('\n'),
        stderr: token,
      };
    },
  });
  child.execFile = fakeExec;
  child.execFileSync = (command, args) => {
    assert.equal(command, '/usr/bin/security');
    assert.deepEqual(args.slice(0, 2), ['find-generic-password', '-a']);
    assert.match(args.at(-1), /^Claude Code-credentials-[a-f0-9]{8}$/);
    return nativeCredential;
  };
  syncBuiltinESMExports();
  t.after(() => {
    child.execFile = originalExec;
    child.execFileSync = originalSync;
    syncBuiltinESMExports();
    process.env = previousEnvironment;
  });

  const [{ resolveByAccountRef }, { claudeExecutionAccountSnapshot }, { createClaudeQuotaTerminal }] =
    await Promise.all([
      import('../dist/config/account-resolver.js'),
      import('../dist/config/claude-token-account.js'),
      import('../dist/config/native-accounts/claude-quota-terminal.js'),
    ]);
  const create = (accountRef, model) => {
    const current = claudeExecutionAccountSnapshot(resolveByAccountRef(root, accountRef));
    assert.ok(current.credentialVersion);
    return createClaudeQuotaTerminal(
      {
        projectRoot: root,
        accountRef,
        accountRevision: current.accountRevision,
        credentialVersion: current.credentialVersion,
      },
      model,
    );
  };
  const native = create('claude', 'haiku');
  const signal = new AbortController().signal;
  await assert.rejects(native.capture({ submit: 'unscoped prompt' }, signal), /not authorized/);
  const nativeOutput = await native.capture({ submit: '/usage' }, signal);
  assert.equal(calls[0].options.env.CLAUDE_CONFIG_DIR, claudeHome);
  assert.equal(calls[0].options.env.CLAUDE_CODE_OAUTH_TOKEN, undefined);
  assert.equal(nativeOutput.output.includes(nativeToken), false);
  assert.equal(nativeOutput.output.includes('ck1'), false);

  process.env.CLAUDE_CODE_OAUTH_TOKEN = 'sk-ant-oat01-ambient-fixture';
  process.env.ANTHROPIC_API_KEY = 'unselected-key-fixture';
  const managed = create('managed', 'fable');
  const managedOutput = await managed.capture({ submit: '/usage' }, signal);
  assert.equal(calls[1].options.env.CLAUDE_CODE_OAUTH_TOKEN, managedToken);
  assert.equal(calls[1].options.env.ANTHROPIC_API_KEY, undefined);
  assert.equal(managedOutput.output.includes(managedToken), false);
  const frames = managedOutput.output.split('\n').map((line) => JSON.parse(line));
  assert.equal(frames[0].message.model, 'actual-fable');
  assert.deepEqual(frames[1].rate_limit_info.unifiedWindows, {
    weekly: { status: 'allowed_warning' },
    malformedStatus: {},
  });
  assert.deepEqual(
    calls.map(({ model }) => model),
    ['haiku', 'fable'],
  );
  for (const { command, args, model, options } of calls) {
    assert.equal(await realpath(command), await realpath(cli));
    assert.deepEqual(args, [
      '--safe-mode',
      '-p',
      '--no-session-persistence',
      '--output-format',
      'stream-json',
      '--verbose',
      '--model',
      model,
      '--tools',
      '',
      '--system-prompt',
      'Reply only OK.',
      'Reply only OK.',
    ]);
    assert.equal(options.signal, signal);
    assert.equal(options.timeout, 45_000);
    assert.equal(options.maxBuffer, 1_048_576);
  }

  spoofModel = true;
  const invalid = await managed.capture({ submit: '/usage' }, signal);
  assert.equal(JSON.parse(invalid.output.split('\n')[0]).message.model, '');
  fail = true;
  await assert.rejects(managed.capture({ submit: '/usage' }, signal), (error) => {
    assert.equal(error.message, 'claude_quota_cli_failed');
    assert.equal(error.stdout, undefined);
    assert.equal(error.stderr, undefined);
    return true;
  });
  fail = false;
  beforeReturn = () => save('sk-ant-oat01-rotated-fixture');
  await assert.rejects(managed.capture({ submit: '/usage' }, signal), /claude_quota_credential_changed/);
  delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
  delete process.env.ANTHROPIC_API_KEY;
  beforeReturn = () => {
    process.env.ANTHROPIC_BASE_URL = 'http://127.0.0.1:1/magpie-fixture-never-contacted';
  };
  await assert.rejects(native.capture({ submit: '/usage' }, signal), /claude_quota_credential_changed/);
  const callsBeforeRejectedLaunch = calls.length;
  await assert.rejects(native.capture({ submit: '/usage' }, signal), /claude_quota_credential_changed/);
  assert.equal(calls.length, callsBeforeRejectedLaunch);
});

test('explicit CLI quota sampling authenticates and rejects malformed input before launching anything', async () => {
  const { registerClaudeQuotaRoutes } = await import('../dist/routes/accounts-claude-quota.js');
  const app = Fastify();
  registerClaudeQuotaRoutes(app);
  try {
    const anonymous = await app.inject({ method: 'POST', url: '/api/accounts/a/claude/quota', payload: {} });
    assert.equal(anonymous.statusCode, 401);
    const invalid = await app.inject({
      method: 'POST',
      url: '/api/accounts/a/claude/quota',
      headers: { 'x-cat-cafe-user': 'fixture' },
      payload: { model: 'arbitrary', command: 'unsafe' },
    });
    assert.equal(invalid.statusCode, 400);
  } finally {
    await app.close();
  }
});
