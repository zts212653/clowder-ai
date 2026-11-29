import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import cookie from '@fastify/cookie';
import Fastify from 'fastify';
import { sessionAuthPlugin, sessionRoute } from '../dist/infrastructure/session-auth.js';

const credsDir = mkdtempSync(join(tmpdir(), 'cat-cafe-provider-creds-'));
process.env.CAT_CAFE_MCP_CREDS_DIR = credsDir;

const {
  bindSessionCredentialFile,
  prepareSessionCredentialFile,
  resolveSessionCredentialFile,
  writeSessionCredentialFile,
} = await import('../dist/domains/cats/services/agents/providers/session-credential-file.js');

after(() => {
  delete process.env.CAT_CAFE_MCP_CREDS_DIR;
  rmSync(credsDir, { recursive: true, force: true });
});

function callbackEnv(invocationId, callbackToken) {
  return {
    CAT_CAFE_THREAD_ID: 'thread-1',
    CAT_CAFE_CAT_ID: 'codex-sol',
    CAT_CAFE_INVOCATION_ID: invocationId,
    CAT_CAFE_CALLBACK_TOKEN: callbackToken,
  };
}

function readCreds(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

for (const phase of ['pre-aborted', 'partial-write', 'staged']) {
  test(`credential publication cancelled at ${phase} preserves the old file`, async (t) => {
    const path = join(credsDir, `cancel-${phase}.json`);
    const old = JSON.stringify({ invocationId: 'old', callbackToken: 'old-token' });
    writeFileSync(path, old, { mode: 0o600 });
    const controller = new AbortController();
    if (phase === 'pre-aborted') controller.abort();
    const originalWrite = fsPromises.writeFile;
    const originalRename = fsPromises.rename;
    let renames = 0;
    const write = t.mock.method(fsPromises, 'writeFile', async (target, payload, options) => {
      if (phase === 'partial-write') {
        await originalWrite(target, '{"partial":', options);
        controller.abort();
        return originalWrite(target, payload, { ...options, flag: 'w' });
      }
      await originalWrite(target, payload, options);
      if (phase === 'staged') controller.abort();
    });
    const rename = t.mock.method(fsPromises, 'rename', async (...args) => {
      renames++;
      return originalRename(...args);
    });
    syncBuiltinESMExports();
    try {
      assert.equal(await writeSessionCredentialFile(callbackEnv('new', 'new-token'), path, controller.signal), false);
      assert.equal(readFileSync(path, 'utf8'), old);
      assert.equal(renames, 0, 'cancellation before commit must not issue rename');
      assert.deepEqual(
        readdirSync(credsDir).filter((name) => name.startsWith(`cancel-${phase}.json.`)),
        [],
      );
    } finally {
      write.mock.restore();
      rename.mock.restore();
      syncBuiltinESMExports();
    }
  });
}

for (const fails of [false, true]) {
  test(`an in-flight credential rename owns its result despite cancellation; failure=${fails}`, async (t) => {
    const path = join(credsDir, `commit-${fails}.json`);
    writeFileSync(path, JSON.stringify({ invocationId: 'old', callbackToken: 'old-token' }), { mode: 0o600 });
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    const controller = new AbortController();
    const originalRename = fsPromises.rename;
    const rename = t.mock.method(fsPromises, 'rename', async (...args) => {
      started.resolve();
      await release.promise;
      if (fails) throw new Error('injected in-flight rename failure');
      return originalRename(...args);
    });
    syncBuiltinESMExports();
    let settled = false;
    const pending = writeSessionCredentialFile(callbackEnv('new', 'new-token'), path, controller.signal).then((ok) => {
      settled = true;
      return ok;
    });
    try {
      await started.promise;
      controller.abort();
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(settled, false, 'a cancelled caller must still await the committed operation');
      assert.equal(readCreds(path).invocationId, 'old');
      release.resolve();
      assert.equal(await pending, !fails);
      assert.equal(readCreds(path).invocationId, fails ? 'old' : 'new');
      assert.deepEqual(
        readdirSync(credsDir).filter((name) => name.startsWith(`commit-${fails}.json.`)),
        [],
      );
      assert.equal(statSync(path).mode & 0o777, 0o600);
    } finally {
      release.resolve();
      await pending;
      rename.mock.restore();
      syncBuiltinESMExports();
    }
  });
}

test('a failed atomic replacement preserves the complete old payload without a direct overwrite', async (t) => {
  const path = join(credsDir, 'failed-replacement.json');
  const old = JSON.stringify({ invocationId: 'old-invocation', callbackToken: 'old-token' });
  writeFileSync(path, old, { mode: 0o600 });
  const originalWrite = fsPromises.writeFile;
  const rename = t.mock.method(fsPromises, 'rename', async () => {
    throw new Error('injected Windows replacement failure');
  });
  let directWrites = 0;
  const write = t.mock.method(fsPromises, 'writeFile', async (target, payload, options) => {
    if (target === path) {
      directWrites++;
      await originalWrite(target, '{"partial":', options);
      throw new Error('injected partial direct write');
    }
    return originalWrite(target, payload, options);
  });
  syncBuiltinESMExports();
  try {
    assert.equal(await writeSessionCredentialFile(callbackEnv('new-invocation', 'new-token'), path), false);
    assert.equal(readFileSync(path, 'utf8'), old);
    assert.equal(directWrites, 0);
    assert.deepEqual(
      readdirSync(credsDir).filter((name) => name.startsWith('failed-replacement.json.')),
      [],
    );
  } finally {
    rename.mock.restore();
    write.mock.restore();
    syncBuiltinESMExports();
  }
});

test('browser session responds while an invocation credential is waiting to be published', async (t) => {
  const app = Fastify();
  await app.register(cookie);
  await app.register(sessionAuthPlugin);
  await app.register(sessionRoute);

  const publishing = Promise.withResolvers();
  const release = Promise.withResolvers();
  const rename = fsPromises.rename;
  const delayedRename = t.mock.method(fsPromises, 'rename', async (source, destination) => {
    publishing.resolve();
    await release.promise;
    await rename(source, destination);
  });
  syncBuiltinESMExports();
  const pending = Promise.resolve(
    prepareSessionCredentialFile('codex', callbackEnv('pending-publication', 'fixture-token')),
  );
  try {
    assert.equal(
      await Promise.race([publishing.promise.then(() => 'publishing'), pending.then(() => 'returned')]),
      'publishing',
    );

    const response = await app.inject('/api/session');
    assert.equal(response.statusCode, 200);
    release.resolve();
    const prepared = await pending;
    assert.equal(readCreds(prepared.path).invocationId, 'pending-publication');
  } finally {
    release.resolve();
    await pending;
    delayedRename.mock.restore();
    syncBuiltinESMExports();
    await app.close();
  }
});

test('provider namespaces cannot alias the same provider session id', async () => {
  const acp = await prepareSessionCredentialFile('acp', callbackEnv('acp-1', 'acp-token'));
  const codex = await prepareSessionCredentialFile('codex', callbackEnv('codex-1', 'codex-token'));
  assert.ok(acp);
  assert.ok(codex);
  bindSessionCredentialFile('acp', 'same-session-id', acp.path);
  bindSessionCredentialFile('codex', 'same-session-id', codex.path);

  const acpResume = await prepareSessionCredentialFile('acp', callbackEnv('acp-2', 'acp-token-2'), 'same-session-id');
  const codexResume = await prepareSessionCredentialFile(
    'codex',
    callbackEnv('codex-2', 'codex-token-2'),
    'same-session-id',
  );

  assert.equal(acpResume.path, acp.path);
  assert.equal(codexResume.path, codex.path);
  assert.notEqual(acpResume.path, codexResume.path);
  assert.equal(readCreds(acp.path).invocationId, 'acp-2');
  assert.equal(readCreds(codex.path).invocationId, 'codex-2');
});

test('publication preserves POSIX owner-only file mode and does not mutate the input env', async () => {
  const input = callbackEnv('invocation-1', 'token-1');
  const prepared = await prepareSessionCredentialFile('codex', input);
  assert.ok(prepared);
  if (process.platform !== 'win32') assert.equal(statSync(prepared.path).mode & 0o777, 0o600);
  assert.equal(prepared.env.CAT_CAFE_CREDENTIAL_FILE, prepared.path);
  assert.equal(input.CAT_CAFE_CREDENTIAL_FILE, undefined);
});

test('binding capacity is isolated per provider namespace', () => {
  const codex = resolveSessionCredentialFile('codex-capacity', callbackEnv('codex-capacity', 'token'));
  assert.ok(codex);
  bindSessionCredentialFile('codex-capacity', 'codex-session', codex.path);

  for (let index = 0; index <= 1_000; index++) {
    bindSessionCredentialFile('acp-capacity', `acp-session-${index}`, `/tmp/acp-credential-${index}.json`);
  }

  const resumed = resolveSessionCredentialFile(
    'codex-capacity',
    callbackEnv('codex-capacity-resume', 'token-2'),
    'codex-session',
  );
  assert.equal(resumed.path, codex.path, 'ACP churn must not evict an unrelated Codex session binding');
});
