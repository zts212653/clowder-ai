import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { symbols } from 'pino';

// Keep pino's rolling file out of the repository. The temp directory itself is disposable.
process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = 'warn';
process.env.LOG_DIR = mkdtempSync(join(tmpdir(), 'native-exit-diagnostic-'));

const { logger } = await import('../../../../src/infrastructure/logger.js');
const { summarizeNativeExitDiagnostic } = await import(
  '../../../../src/domains/plugin/declared/agent-adapter/agent-adapter-exit-diagnostics.js'
);
const { createAgentAdapterSessionProvider } = await import(
  '../../../../src/domains/plugin/declared/agent-adapter-session-provider.js'
);

const stream = logger[symbols.streamSym] as unknown as { write(line: string): void };

function captureNativeExitLogs(t) {
  const rows = [];
  t.mock.method(stream, 'write', (line) => {
    rows.push(JSON.parse(line));
  });
  return () => rows.filter((row) => row.event === 'native_cli_nonzero_exit');
}

function invokeWithExit(detail, secondDetail) {
  return async (action, _params, _signal, scope) => {
    if (action === 'describe') return { title: 'CLI diagnostic fixture' };
    if (action === 'openSession') return { ok: true, binding: { state: 'pending_first_input' } };
    if (action === 'startTurn') {
      scope?.recordNativeExitDetail?.(detail);
      if (secondDetail) scope?.recordNativeExitDetail?.(secondDetail);
      return (async function* () {
        yield { type: 'done', outcome: 'failed', errorCode: 'cli_failed' };
      })();
    }
    return { ok: true };
  };
}

async function runTurn(provider, sessionId, signal) {
  const opened = await provider.openSession({ sessionId, instructions: 'inst', cwd: process.cwd() }, signal);
  assert.equal(opened.ok, true);
  const turn = await provider.startTurn(
    sessionId,
    { invocation: { invocationId: `inv-${sessionId}` }, prompt: { kind: 'frozen', text: 'hi' } },
    signal,
  );
  assert.equal(turn.ok, true);
  if (!turn.ok) throw new Error('turn did not start');
  return Array.fromAsync(turn.events);
}

const modes = [
  ['scoped', (invoke, signal) => createAgentAdapterSessionProvider(invoke, signal)],
  ['portable', (invoke, signal) => createAgentAdapterSessionProvider({ invoke, catId: 'fixture' }, signal)],
];

const failure = {
  code: 'auth_failed',
  message:
    '\x1b[31mError: Please run /login to continue\x1b[0m\n' +
    'Authorization: Bearer sk-live-abcdefghijklmnopqrstuvwxyz0123456789\n' +
    'user=alice@corp.example POST https://api.example.com/v1?key=secret\n' +
    'cwd=C:\\Users\\alice\\AppData\\Local\\Temp\\private\\config.json\n' +
    'share=\\\\fileserver\\share\\private\\x.txt other=D:\\work dir\\secret.txt posix=/srv/app/internal/path\n' +
    'getaddrinfo ENOTFOUND api.example.com 401 Unauthorized PROMPT_SENTINEL',
};

for (const [mode, createProvider] of modes) {
  test(`${mode} logs one sanitized clue line without replacing the real terminal detail`, async (t) => {
    const logs = captureNativeExitLogs(t);
    const provider = createProvider(invokeWithExit(failure), new AbortController().signal);
    const events = await runTurn(provider, `${mode}-failed-session`, new AbortController().signal);

    assert.deepEqual(
      events.map((event) => event.type),
      ['error', 'done'],
    );
    assert.equal(events[0].disposition, 'terminal');
    assert.equal(events[0].message, failure.message);
    assert.equal(events[0].code, 'auth_failed');
    assert.equal(events[1].outcome, 'failed');

    const rows = logs();
    assert.equal(rows.length, 1, 'non-zero exit is logged exactly once');
    assert.equal(rows[0].code, 'auth_failed');
    assert.deepEqual(rows[0].clues, ['login required', 'authentication failed', 'network failure']);
    assert.deepEqual(rows[0].phrases, ['Please run /login', '401 Unauthorized']);
    assert.equal(rows[0].stderrPresent, true);
    assert.ok(rows[0].errorCodes.includes('ENOTFOUND'));
    assert.ok(rows[0].errorCodes.includes('401'));

    const line = JSON.stringify(rows[0]);
    assert.ok(line.length < 500, 'the API line carries clues, not the stderr body');
    for (const leak of [
      'sk-live-',
      'alice',
      'corp.example',
      'fileserver',
      'PROMPT_SENTINEL',
      'api.example.com',
      'key=secret',
      '/srv/app',
      'Authorization',
      '\u001b',
      'npm ERR!',
    ]) {
      assert.ok(!line.includes(leak), `log leaked ${leak}`);
    }
  });

  test(`${mode} logs repeated detail callbacks only once`, async (t) => {
    const logs = captureNativeExitLogs(t);
    const provider = createProvider(
      invokeWithExit(failure, { code: 'npm_failed', message: 'npm ERR! code EACCES' }),
      new AbortController().signal,
    );
    const events = await runTurn(provider, `${mode}-repeated-session`, new AbortController().signal);
    assert.equal(events[0].message, 'npm ERR! code EACCES');
    const rows = logs();
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0].clues, ['login required', 'authentication failed', 'network failure']);
    assert.deepEqual(rows[0].phrases, ['Please run /login', '401 Unauthorized']);
  });

  test(`${mode} stays silent for a successful turn`, async (t) => {
    const logs = captureNativeExitLogs(t);
    const provider = createProvider(async (action) => {
      if (action === 'describe') return { title: 'CLI diagnostic fixture' };
      if (action === 'openSession') return { ok: true, binding: { state: 'pending_first_input' } };
      return (async function* () {
        yield { type: 'done', outcome: 'completed' };
      })();
    }, new AbortController().signal);
    const events = await runTurn(provider, `${mode}-success-session`, new AbortController().signal);
    assert.deepEqual(
      events.map((event) => event.type),
      ['done'],
    );
    assert.equal(logs().length, 0);
  });

  test(`${mode} suppresses the diagnostic when the turn was cancelled`, async (t) => {
    const logs = captureNativeExitLogs(t);
    const controller = new AbortController();
    const provider = createProvider(invokeWithExit(failure), new AbortController().signal);
    const opened = await provider.openSession(
      { sessionId: `${mode}-cancelled-session`, instructions: 'inst', cwd: process.cwd() },
      controller.signal,
    );
    assert.equal(opened.ok, true);
    controller.abort();
    const turn = await provider.startTurn(
      `${mode}-cancelled-session`,
      { invocation: { invocationId: `${mode}-cancelled` }, prompt: { kind: 'frozen', text: 'hi' } },
      controller.signal,
    );
    assert.equal(turn.ok, true);
    if (!turn.ok) throw new Error('turn did not start');
    const events = await Array.fromAsync(turn.events);
    assert.deepEqual(
      events.map((event) => event.type),
      ['done'],
    );
    assert.equal(logs().length, 0);
  });
}

const chineseFailure = {
  code: 'external_model_blocked',
  message:
    'Error: 部门已启用外部模型管控，外部模型不可用\n' +
    'Authentication required\n' +
    'Please run auth login to continue\n' +
    'session loggedIn:false\n' +
    'user=alice@corp.example request https://internal.example.com/v1?key=TOPSECRET\n' +
    'cwd=C:\\Users\\alice\\private\\config.json\n' +
    'Fatal ERR_LEAKY_SECRET_9f8e7d6c5b4a',
};

const packageFailure = {
  code: 'npm_failed',
  message:
    'npm ERR! code E401\n' +
    '401 Unauthorized\n' +
    'Extension not found\n' +
    'path=C:\\Users\\alice\\AppData\\Roaming\\private\n' +
    'Fatal ERR_LEAKY_SECRET_deadbeef',
};

for (const [mode, createProvider] of modes) {
  test(`${mode} keeps Chinese model restriction and login phrases without surrounding text`, async (t) => {
    const logs = captureNativeExitLogs(t);
    const provider = createProvider(invokeWithExit(chineseFailure), new AbortController().signal);
    const events = await runTurn(provider, `${mode}-chinese-session`, new AbortController().signal);

    assert.equal(events[0].message, chineseFailure.message);
    assert.equal(events[0].code, 'external_model_blocked');
    assert.equal(events[1].outcome, 'failed');

    const rows = logs();
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0].clues, ['login required', 'external model restriction']);
    assert.deepEqual(rows[0].phrases, [
      'Authentication required',
      'auth login',
      'loggedIn:false',
      '部门已启用外部模型管控，外部模型不可用',
    ]);
    assert.equal(rows[0].stderrPresent, true);
    assert.deepEqual(rows[0].errorCodes, []);

    const line = JSON.stringify(rows[0]);
    assert.ok(line.length < 500, 'the API line carries whitelisted phrases, not the stderr body');
    for (const leak of [
      'TOPSECRET',
      'alice',
      'corp.example',
      'internal.example.com',
      'ERR_LEAKY_SECRET',
      '9f8e7d6c5b4a',
      'cwd=',
      'config.json',
      'Error:',
    ]) {
      assert.ok(!line.includes(leak), `log leaked ${leak}`);
    }
  });

  test(`${mode} classifies npm and extension 401 without arbitrary ERR_ suffixes`, async (t) => {
    const logs = captureNativeExitLogs(t);
    const provider = createProvider(invokeWithExit(packageFailure), new AbortController().signal);
    const events = await runTurn(provider, `${mode}-package-session`, new AbortController().signal);

    assert.equal(events[0].message, packageFailure.message);
    const rows = logs();
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0].clues, [
      'authentication failed',
      'extension or plugin load failure',
      'npm/pnpm failure',
    ]);
    assert.deepEqual(rows[0].phrases, ['401 Unauthorized', 'npm ERR! code E401', 'Extension not found']);
    assert.deepEqual(rows[0].errorCodes, ['401']);

    const line = JSON.stringify(rows[0]);
    assert.ok(!line.includes('ERR_LEAKY_SECRET'));
    assert.ok(!line.includes('deadbeef'));
    assert.ok(!line.includes('AppData'));
  });
}

test('unknown and empty stderr keep a safe classification and presence flag', () => {
  const unknown = summarizeNativeExitDiagnostic({ message: 'totally unknown failure ACME_CONFIDENTIAL_XYZ' });
  assert.deepEqual(unknown.clues, ['unclassified CLI exit']);
  assert.deepEqual(unknown.phrases, []);
  assert.deepEqual(unknown.errorCodes, []);
  assert.equal(unknown.stderrPresent, true);
  assert.ok(!JSON.stringify(unknown).includes('ACME_CONFIDENTIAL_XYZ'));

  const empty = summarizeNativeExitDiagnostic({ message: '' });
  assert.deepEqual(empty.clues, ['unclassified CLI exit']);
  assert.deepEqual(empty.phrases, []);
  assert.equal(empty.stderrPresent, false);
});
