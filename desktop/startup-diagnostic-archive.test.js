const assert = require('node:assert/strict');
const { test } = require('node:test');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const { unzipSync, strFromU8 } = require('fflate');
const { createStartupDiagnostics } = require('./startup-diagnostic-archive');
const { createNativeStartupRecovery } = require('./startup-state');

const PORTS = { frontendPort: 38641, apiPort: 38642, redisPort: 38643 };
const ARCHIVE_KEYS = ['api.log', 'desktop.log', 'redis.log', 'summary.json', 'web.log'];

function archiveOf(diagnostics) {
  const files = unzipSync(diagnostics.archive());
  assert.deepEqual(Object.keys(files).sort(), ARCHIVE_KEYS);
  const text = Object.fromEntries(Object.entries(files).map(([name, bytes]) => [name, strFromU8(bytes)]));
  return { summary: JSON.parse(text['summary.json']), text };
}

function serialized(archive) {
  return `${JSON.stringify(archive.summary)}\n${Object.values(archive.text).join('\n')}`;
}

test('a custom error class at the start of a stderr line is captured with its message and exit status', () => {
  const diagnostics = createStartupDiagnostics(PORTS);
  diagnostics.record('api', 'PluginInventoryError: packages[0].agentClientMetadata is invalid');
  diagnostics.exit('api', 1, null);
  const archive = archiveOf(diagnostics);
  assert.equal(archive.summary.exits.api, 1);
  assert.equal(archive.summary.failures.api, 'PluginInventoryError: packages[0].agentClientMetadata is invalid');
  assert.deepEqual(archive.summary.failureTails.api, [
    'PluginInventoryError: packages[0].agentClientMetadata is invalid',
  ]);
  assert.match(archive.text['api.log'], /PluginInventoryError/);
  assert.match(diagnostics.summary('api'), /38642/);
  assert.match(diagnostics.summary('api'), /退出状态 1/);
  assert.match(diagnostics.summary('api'), /PluginInventoryError: packages\[0\]\.agentClientMetadata is invalid/);
});

test('prefixed custom errors and multi-line Fatal error objects produce a meaningful failure summary', () => {
  for (const [line, expected] of [
    [
      '2026-12-15T10:00:00.000Z [api] ZodError: expected object, received string',
      'ZodError: expected object, received string',
    ],
    [
      '[api] [console.error] PluginInventoryError: packages[0].agentClientMetadata is invalid',
      'PluginInventoryError: packages[0].agentClientMetadata is invalid',
    ],
    [
      '[api] Fatal error: PluginInventoryError: packages[0].agentClientMetadata is invalid',
      'PluginInventoryError: packages[0].agentClientMetadata is invalid',
    ],
  ]) {
    const diagnostics = createStartupDiagnostics(PORTS);
    diagnostics.record('api', line);
    diagnostics.exit('api', 1, null);
    assert.equal(archiveOf(diagnostics).summary.failures.api, expected);
  }

  const diagnostics = createStartupDiagnostics(PORTS);
  diagnostics.record(
    'api',
    '[api] Fatal error: {\n' +
      "  name: 'PluginInventoryError',\n" +
      "  message: 'packages[0].agentClientMetadata is invalid',\n" +
      "  code: 'CORRUPT_SNAPSHOT',\n" +
      "  stack: 'PluginInventoryError: stack detail\\n    at run (file:///app/index.js:1:1)'\n" +
      '}',
  );
  diagnostics.exit('api', 1, null);
  const archive = archiveOf(diagnostics);
  assert.equal(
    archive.summary.failures.api,
    'PluginInventoryError: packages[0].agentClientMetadata is invalid [CORRUPT_SNAPSHOT]',
  );
  assert.match(diagnostics.summary('api'), /38642.*退出状态 1.*PluginInventoryError.*packages\[0\]/s);
  assert.ok(archive.summary.failureTails.api.length > 0);
  assert.ok(archive.summary.failureTails.api.some((line) => /name: 'PluginInventoryError'/.test(line)));
});

test('custom errors split across streamed stderr chunks are reassembled before the exit summary', async () => {
  const diagnostics = createStartupDiagnostics(PORTS);
  const stderr = new PassThrough();
  diagnostics.observeOutput('api', stderr);
  stderr.write('2026-12-15T10:00:00.000Z [api] Fatal error: PluginInventoryError: packages[0].');
  stderr.end('agentClientMetadata is invalid');
  await once(stderr, 'end');
  diagnostics.exit('api', 1, null);
  const archive = archiveOf(diagnostics);
  assert.equal(archive.summary.failures.api, 'PluginInventoryError: packages[0].agentClientMetadata is invalid');
  assert.match(diagnostics.summary('api'), /退出状态 1/);
});

test('pino error and fatal JSON lines are summarized and arbitrary structured records are never echoed', () => {
  const fromMessage = createStartupDiagnostics(PORTS);
  fromMessage.record(
    'api',
    JSON.stringify({
      level: 50,
      time: 1,
      pid: 42,
      hostname: 'host',
      msg: '[api] Fatal error: PluginInventoryError: packages[0].agentClientMetadata is invalid',
      token: 'sk-PINO_PRIVATE_1234567890',
      threadId: 'PRIVATE_PINO_THREAD',
    }),
  );
  fromMessage.exit('api', 1, null);
  const messageArchive = archiveOf(fromMessage);
  assert.equal(messageArchive.summary.exits.api, 1);
  assert.equal(messageArchive.summary.failures.api, 'PluginInventoryError: packages[0].agentClientMetadata is invalid');
  assert.match(fromMessage.summary('api'), /38642.*退出状态 1.*PluginInventoryError/s);
  assert.doesNotMatch(serialized(messageArchive), /PINO_PRIVATE|PRIVATE_PINO_THREAD/);

  const fromError = createStartupDiagnostics(PORTS);
  fromError.record(
    'api',
    JSON.stringify({
      level: 60,
      time: 1,
      msg: 'fatal',
      err: { type: 'ZodError', message: 'expected object, received string', stack: 'ZodError: stack\n at x' },
      code: 'CORRUPT_SNAPSHOT',
    }),
  );
  fromError.exit('api', 1, null);
  assert.equal(
    archiveOf(fromError).summary.failures.api,
    'ZodError: expected object, received string [CORRUPT_SNAPSHOT]',
  );
  assert.equal(archiveOf(fromError).summary.exits.api, 1);
  assert.equal(
    archiveOf(fromError).text['api.log'].includes('ZodError: expected object, received string [CORRUPT_SNAPSHOT]'),
    true,
  );

  const fromFields = createStartupDiagnostics(PORTS);
  fromFields.record(
    'web',
    JSON.stringify({
      level: 50,
      ts: 1,
      name: 'PluginInventoryError',
      message: 'packages[0].agentClientMetadata is invalid',
      code: 'CORRUPT_SNAPSHOT',
    }),
  );
  fromFields.exit('web', 1, null);
  assert.equal(
    archiveOf(fromFields).summary.failures.web,
    'PluginInventoryError: packages[0].agentClientMetadata is invalid [CORRUPT_SNAPSHOT]',
  );

  const ignored = createStartupDiagnostics(PORTS);
  ignored.record(
    'api',
    JSON.stringify({
      level: 30,
      msg: 'info',
      token: 'sk-INFO_PRIVATE_1234567890',
      threadId: 'INFO_PRIVATE_THREAD',
      path: 'C:/Users/INFO_PRIVATE_USER/project',
    }),
  );
  ignored.exit('api', 1, null);
  const ignoredArchive = archiveOf(ignored);
  assert.equal(ignoredArchive.summary.failures.api, '服务异常退出（退出状态 1），未捕获到错误输出，请查看日志。');
  assert.doesNotMatch(serialized(ignoredArchive), /INFO_PRIVATE/);
  assert.equal('failureTails' in ignoredArchive.summary, false);

  const malformed = createStartupDiagnostics(PORTS);
  malformed.record('api', '{"level":50,"msg":"truncated without closing brace');
  assert.doesNotThrow(() => malformed.exit('api', 1, null));
  assert.match(archiveOf(malformed).summary.failures.api, /^服务异常退出（退出状态 1）/);

  const schemaInPino = createStartupDiagnostics(PORTS);
  schemaInPino.record(
    'api',
    JSON.stringify({
      level: 50,
      msg: 'failed',
      err: { message: 'A discriminator value for key `kind` could not be extracted from all schema options' },
    }),
  );
  schemaInPino.exit('api', 1, null);
  assert.match(
    archiveOf(schemaInPino).summary.failures.api,
    /^Error: A discriminator value for key `kind` could not be extracted from all schema options$/,
  );
  assert.match(schemaInPino.summary('api'), /38642.*退出状态 1.*无法识别.*kind.*数据类型/s);
});

test('a non-zero exit without a recognizable error still records a sanitized fallback summary and tail', () => {
  const diagnostics = createStartupDiagnostics(PORTS);
  diagnostics.record('api', 'stderr noise from api');
  diagnostics.record('api', 'final api noise');
  diagnostics.record('web', 'stderr noise from web');
  diagnostics.record('redis', 'stderr noise from redis');
  diagnostics.exit('api', 1, null);
  diagnostics.exit('web', 2, null);
  diagnostics.exit('redis', 1, null);
  const archive = archiveOf(diagnostics);
  assert.deepEqual(archive.summary.exits, { api: 1, web: 2, redis: 1 });
  for (const service of ['api', 'web', 'redis']) {
    assert.equal(typeof archive.summary.failures[service], 'string');
    assert.match(archive.summary.failures[service], /服务异常退出/);
    assert.ok(archive.summary.failureTails[service].length <= 6);
    assert.ok(archive.summary.failureTails[service].every((line) => line.length <= 300));
    assert.match(diagnostics.summary(service), /退出状态/);
  }
  assert.match(archive.summary.failures.api, /final api noise/);
  assert.match(archive.summary.failures.web, /stderr noise from web/);
  assert.match(archive.summary.failures.redis, /stderr noise from redis/);
  assert.deepEqual(archive.summary.failureTails.api, ['stderr noise from api', 'final api noise']);
  assert.match(diagnostics.summary('web'), /退出状态 2/);
});

test('a terminating signal without stderr still yields a non-empty failure summary', () => {
  const diagnostics = createStartupDiagnostics(PORTS);
  diagnostics.exit('api', null, 'SIGKILL');
  const archive = archiveOf(diagnostics);
  assert.equal(archive.summary.exits.api, 'SIGKILL');
  assert.match(archive.summary.failures.api, /服务异常退出.*SIGKILL/);
  assert.match(diagnostics.summary('api'), /退出状态 SIGKILL/);
});

test('the rolling tail keeps the last six sanitized lines and bounds every summary entry', () => {
  const diagnostics = createStartupDiagnostics(PORTS);
  for (let index = 1; index <= 10; index += 1) diagnostics.record('api', `noise line ${index}`);
  diagnostics.exit('api', 1, null);
  assert.deepEqual(archiveOf(diagnostics).summary.failureTails.api, [
    'noise line 5',
    'noise line 6',
    'noise line 7',
    'noise line 8',
    'noise line 9',
    'noise line 10',
  ]);

  const long = createStartupDiagnostics(PORTS);
  long.record('api', `Authorization: Bearer LONG_AUTH_SECRET_${'A'.repeat(20000)}`);
  long.record('api', `PluginInventoryError: ${'x'.repeat(5000)} token=LONG_ERROR_SECRET_1234567890`);
  long.exit('api', 1, null);
  const archive = archiveOf(long);
  assert.ok(archive.summary.failures.api.length <= 240);
  for (const line of archive.summary.failureTails.api) assert.ok(line.length <= 300);
  assert.equal(serialized(archive).includes('LONG_AUTH_SECRET_'), false);
  assert.equal(serialized(archive).includes('LONG_ERROR_SECRET_'), false);
  assert.match(archive.summary.failures.api, /^PluginInventoryError: x+/);
});

test('tokens, credentials, cookies and local user paths are redacted from failures, tails and logs', () => {
  const diagnostics = createStartupDiagnostics(PORTS);
  const secrets = [
    'AUTH_SECRET_111',
    'TOKEN_SECRET_222',
    'SK_SECRET_33333333',
    'JWT_SECRET_444',
    'USER_SECRET_555',
    'COOKIE_SECRET_666',
    'BASIC_SECRET_777',
    'SLACK_SECRET_888',
    'GITHUB_SECRET_999',
    'URL_SECRET_000',
  ];
  diagnostics.record('api', `Authorization: Bearer ${secrets[0]}`);
  diagnostics.record('api', `Authorization: Basic ${secrets[6]}`);
  diagnostics.record('api', `token=${secrets[1]}`);
  diagnostics.record('api', `sk-${secrets[2]} and Cookie: session=${secrets[5]}`);
  diagnostics.record(
    'api',
    `eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.${secrets[3]} xoxb-${secrets[7]} ghp_${secrets[8]}`,
  );
  diagnostics.record('api', `https://user:${secrets[9]}@example.com/path?api_key=${secrets[9]}`);
  diagnostics.record(
    'api',
    'file:///C:/Users/USER_SECRET_555/project and /home/USER_SECRET_555/x and D:\\Users\\USER_SECRET_555\\y',
  );
  diagnostics.record(
    'api',
    JSON.stringify({
      token: 'JSON_TOKEN_SECRET_AAA',
      password: 'JSON_PASSWORD_SECRET_BBB',
      path: 'C:/Users/JSON_USER_SECRET_CCC',
    }),
  );
  diagnostics.record('api', 'session_id=SESSION_SECRET_DDD');
  diagnostics.exit('api', 1, null);

  const archive = archiveOf(diagnostics);
  const all = serialized(archive);
  for (const secret of [
    ...secrets,
    'JSON_TOKEN_SECRET_AAA',
    'JSON_PASSWORD_SECRET_BBB',
    'JSON_USER_SECRET_CCC',
    'SESSION_SECRET_DDD',
    'Bearer',
  ]) {
    assert.equal(all.includes(secret), false, `secret leaked into the archive: ${secret}`);
  }
  assert.match(all, /\[redacted\]/);
  assert.match(all, /\[home\]/);
  assert.doesNotMatch(all, /C:\/Users\//);
  assert.doesNotMatch(diagnostics.summary('api'), /SECRET|Bearer/);
  assert.match(diagnostics.summary('api'), /退出状态 1/);

  const inlineJson = createStartupDiagnostics(PORTS);
  inlineJson.record(
    'api',
    JSON.stringify({
      level: 50,
      msg: 'failed',
      err: {
        type: 'PluginInventoryError',
        message: '{"token":"JSON_INLINE_SECRET","password":"JSON_INLINE_PASS"}',
      },
    }),
  );
  inlineJson.exit('api', 1, null);
  const inlineArchive = archiveOf(inlineJson);
  assert.equal(serialized(inlineArchive).includes('JSON_INLINE_SECRET'), false);
  assert.equal(serialized(inlineArchive).includes('JSON_INLINE_PASS'), false);
  assert.match(inlineArchive.summary.failures.api, /token": \[redacted\]/);
});

test('startup state phase and redacted message are included in summary.json only', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'startup-archive-state-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const logDir = path.join(root, 'data', 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  const statePath = path.join(logDir, 'startup-state.json');
  fs.writeFileSync(
    statePath,
    JSON.stringify({
      version: 1,
      pid: process.pid,
      phase: 'failed',
      startedAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_250,
      elapsedMs: 250,
      message:
        'API failed at C:\\Users\\state-user\\app: Authorization: Bearer STATE_AUTH_SECRET; token=STATE_TOKEN_SECRET',
      diagnostics: { raw: 'STATE_RAW_SECRET' },
    }),
  );
  const diagnostics = createStartupDiagnostics(PORTS, { startupStatePath: statePath });
  diagnostics.exit('api', 1, null);
  const archive = archiveOf(diagnostics);
  assert.deepEqual(Object.keys(archive.summary.startupState).sort(), [
    'elapsedMs',
    'message',
    'phase',
    'startedAt',
    'updatedAt',
  ]);
  assert.equal(archive.summary.startupState.phase, 'failed');
  assert.equal(archive.summary.startupState.startedAt, 1_700_000_000_000);
  assert.equal(archive.summary.startupState.updatedAt, 1_700_000_000_250);
  assert.equal(archive.summary.startupState.elapsedMs, 250);
  assert.match(archive.summary.startupState.message, /\[redacted\]/);
  assert.match(archive.summary.startupState.message, /\[home\]/);
  const all = serialized(archive);
  for (const secret of ['STATE_AUTH_SECRET', 'STATE_TOKEN_SECRET', 'STATE_RAW_SECRET', 'state-user', 'Bearer']) {
    assert.equal(all.includes(secret), false, `startup state leaked: ${secret}`);
  }

  const absent = createStartupDiagnostics(PORTS, { startupStatePath: path.join(root, 'missing.json') });
  absent.exit('api', 1, null);
  assert.equal('startupState' in archiveOf(absent).summary, false);

  const noOptions = createStartupDiagnostics(PORTS);
  noOptions.exit('api', 1, null);
  assert.equal('startupState' in archiveOf(noOptions).summary, false);

  fs.writeFileSync(statePath, '{not valid json');
  const malformed = createStartupDiagnostics(PORTS, { startupStatePath: statePath });
  malformed.exit('api', 1, null);
  assert.equal('startupState' in archiveOf(malformed).summary, false);

  fs.writeFileSync(statePath, JSON.stringify({ phase: 'failed', message: 'token=STATE_LOG_DIR_SECRET' }));
  const viaLogDir = createStartupDiagnostics(PORTS, { logDir });
  viaLogDir.exit('api', 1, null);
  const logDirArchive = archiveOf(viaLogDir);
  assert.equal(logDirArchive.summary.startupState.phase, 'failed');
  assert.equal(serialized(logDirArchive).includes('STATE_LOG_DIR_SECRET'), false);
});

test('native recovery forwards the user-data startup-state path into the diagnostic archive', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'startup-archive-wiring-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const logDir = path.join(root, 'data', 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  fs.writeFileSync(
    path.join(logDir, 'startup-state.json'),
    JSON.stringify({ phase: 'failed', message: 'API stopped: token=WIRING_SECRET', elapsedMs: 12 }),
  );
  const recovery = createNativeStartupRecovery({
    runtime: PORTS,
    userDataRoot: root,
    app: {},
    shell: {},
    dialog: { showMessageBox: async (options) => ({ response: options.cancelId ?? 0 }) },
  });
  recovery.diagnostics.exit('api', 1, null);
  const archive = archiveOf(recovery.diagnostics);
  assert.equal(archive.summary.startupState.phase, 'failed');
  assert.equal(archive.summary.startupState.elapsedMs, 12);
  assert.equal(serialized(archive).includes('WIRING_SECRET'), false);
  assert.match(archive.summary.startupState.message, /\[redacted\]/);
});
