import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { SessionChainStore } from '../dist/domains/cats/services/stores/ports/SessionChainStore.js';
import { sessionChainRoutes } from '../dist/routes/session-chain.js';

const owner = 'default-user';
const threadId = 'old-codex-thread';
const catId = 'codex';
const nativeId = '019a643b-2c83-7d82-81fc-b1b6498e2f8a';
const messageId = 'previous-role-response';

async function fixture(t, { eligible = true, busy = false, imported = false } = {}) {
  const app = Fastify();
  t.after(() => app.close());
  const sessionChainStore = new SessionChainStore();
  const old = await sessionChainStore.create({ userId: owner, threadId, catId, cliSessionId: nativeId });
  if (imported)
    await sessionChainStore.update(old.id, {
      externalImport: {
        clientId: 'openai',
        cliSessionId: nativeId,
        firstPrompt: '',
        projectPath: 'C:/synthetic',
        lastActivityAt: 1,
        importedAt: 1,
      },
    });
  let busyNow = busy;
  let currentText = 'The owner and this Codex member already discussed the work to resume.';
  let checked = 0;
  const guards = [];
  await app.register(sessionChainRoutes, {
    sessionChainStore,
    threadStore: { get: async (id) => (id === threadId ? { id, createdBy: owner } : null) },
    messageStore: {
      getById: async (id) =>
        id === messageId
          ? {
              id,
              threadId,
              userId: owner,
              catId,
              content: currentText,
              timestamp: 1,
              lifecycle: { kind: 'response', status: 'completed' },
            }
          : null,
    },
    sessionSealer: {
      requestSeal: async ({ sessionId, reason }) => {
        assert.equal(reason, 'manual');
        assert.equal(guards.at(-1), 'acquired');
        assert.equal(sessionId, old.id);
        return { accepted: Boolean(sessionChainStore.transitionToSealing(sessionId, reason)) };
      },
      finalize: async ({ sessionId }) => {
        sessionChainStore.update(sessionId, { status: 'sealed' });
        return { sealed: true, clean: true };
      },
    },
    isSessionSwitchBusy: () => busyNow,
    resolveSessionSealLiveness: async () => ({ catIds: [], complete: true }),
    invocationTracker: {
      has: () => false,
      guardSessionSeal: () => {
        guards.push('acquired');
        return { acquired: true, release: () => guards.push('released') };
      },
    },
    canRecoverOrdinaryCodexHistory: async (session) => {
      checked += 1;
      assert.equal(session.id, old.id);
      assert.equal(session.cliSessionId, nativeId);
      return eligible;
    },
  });
  const request = (method, url, payload, user = owner, remoteAddress = '127.0.0.1') =>
    app.inject({ method, url, remoteAddress, headers: { 'x-cat-cafe-user': user }, ...(payload ? { payload } : {}) });
  const preview = (user, remoteAddress) =>
    request(
      'GET',
      '/api/sessions/' + old.id + '?codexMigrationContextMessageId=' + messageId,
      undefined,
      user,
      remoteAddress,
    );
  const confirm = (evidence) =>
    request('POST', '/api/sessions/' + old.id + '/seal', {
      codexMigration: {
        threadId,
        catId,
        nativeSessionId: nativeId,
        contextMessageId: messageId,
        contextSha256: evidence.context.sha256,
      },
    });
  const modifyContext = () => {
    currentText += ' Changed after preview.';
  };
  return {
    old,
    sessionChainStore,
    preview,
    confirm,
    modifyContext,
    setBusy: () => {
      busyNow = true;
    },
    checked: () => checked,
  };
}

test('the owner previews exact ordinary Codex history, then explicitly prepares just its one succeeding chain', async (t) => {
  const f = await fixture(t);
  const preview = await f.preview();
  assert.equal(preview.statusCode, 200);
  const evidence = preview.json().codexMigration;
  assert.deepEqual([evidence.threadId, evidence.catId, evidence.nativeSessionId], [threadId, catId, nativeId]);
  assert.equal(evidence.context.id, messageId);
  assert.match(evidence.context.excerpt, /already discussed/);
  assert.equal(f.sessionChainStore.get(f.old.id).status, 'active', 'preview is read-only');
  const confirmed = await f.confirm(evidence);
  assert.equal(confirmed.statusCode, 200);
  assert.equal(confirmed.json().session.cliSessionId, nativeId);
  assert.equal(f.sessionChainStore.get(f.old.id).status, 'sealed');
  assert.equal(
    f.sessionChainStore.getActive(catId, threadId, owner),
    null,
    'the product message owns successor creation',
  );
  assert.equal((await f.confirm(evidence)).statusCode, 409);
  assert.equal(f.sessionChainStore.getChain(catId, threadId, owner).length, 1);
  assert.equal(f.checked(), 2, 'admission is read again under the real seal guard');
});

test('Codex migration requires local owner, visible unchanged context, an idle chain and unavailable ordinary resume', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.preview('another-owner')).statusCode, 403);
  assert.equal((await f.preview(owner, '192.0.2.1')).statusCode, 403);
  const evidence = (await f.preview()).json().codexMigration;
  assert.ok(evidence);
  f.modifyContext();
  assert.equal((await f.confirm(evidence)).statusCode, 409);
  const updated = (await f.preview()).json().codexMigration;
  f.setBusy();
  assert.equal((await f.confirm(updated)).statusCode, 409);
  assert.equal(f.sessionChainStore.get(f.old.id).status, 'active');
  const importFixture = await fixture(t, { imported: true });
  assert.equal((await importFixture.preview()).statusCode, 409);
  assert.equal(importFixture.checked(), 0);
  const resumable = await fixture(t, { eligible: false });
  assert.equal((await resumable.preview()).statusCode, 409);
  assert.equal(resumable.sessionChainStore.get(resumable.old.id).status, 'active');
});

test('the actual ordinary transport admits recovery only for the exact saved scope with a missing receipt', async (t) => {
  if (process.platform !== 'win32') return t.skip('ordinary Codex transport is Windows-only');
  const { mkdir, mkdtemp, realpath } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { catRegistry } = await import('@cat-cafe/shared');
  const root = await realpath(await mkdtemp(join(tmpdir(), 'codex-migration-fixture-')));
  const cwd = join(root, 'workspace');
  const home = join(root, '.codex');
  const policy = join(root, 'policy');
  await Promise.all([mkdir(cwd), mkdir(home), mkdir(policy)]);
  const previous = { CAT_CAFE_DATA_DIR: process.env.CAT_CAFE_DATA_DIR, ProgramData: process.env.ProgramData };
  process.env.CAT_CAFE_DATA_DIR = root;
  process.env.ProgramData = policy;
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const pluginId = 'local.agent-codex-app-server-candidate';
  const roleRef = 'plugin:' + pluginId + '/codex-app-server';
  t.mock.method(catRegistry, 'tryGet', () => ({
    config: { clientId: 'openai', carrier: 'app_server', configurationSource: 'native_tool', agentProvider: roleRef },
  }));
  const nativeDir = '../dist/domains/plugin/declared/agent-adapter-native/';
  const { codexV2OrdinaryArchiveDigest: digest, createCodexV2CanaryTransport } = await import(
    nativeDir + 'agent-adapter-codex-v2-canary.js'
  );
  const { canRecoverOrdinaryCodexHistory, readOrdinaryCodexScope } = await import(
    nativeDir + 'agent-adapter-codex-v2-ordinary.js'
  );
  const { codexV2OAuthReceipt } = await import(nativeDir + 'agent-adapter-codex-v2-oauth.js');
  const transport = createCodexV2CanaryTransport()(
    {
      instance: { pluginId, packageDigest: digest },
      packageRecord: { pluginId, packageDigest: digest, provenance: { kind: 'local-archive' } },
    },
    { protocolVersion: 2, id: 'codex-app-server' },
    async () => assert.fail('preview opened a Worker or exposed the historical UUID'),
  );
  const accountEnv = { HOME: root, CODEX_HOME: home };
  const providerOptions = await transport.captureInvocationOptionsFor(catId)({
    workingDirectory: cwd,
    accountEnv,
    mcpSupport: false,
  });
  const record = {
    id: 'fixture-record',
    userId: owner,
    threadId,
    catId,
    cliSessionId: nativeId,
    workingDirectory: cwd,
  };
  const binding = {
    providerOptions,
    implementation: { key: roleRef },
    projectRoot: root,
    workspace: { workingDirectory: cwd },
  };
  assert.equal(await canRecoverOrdinaryCodexHistory(record, binding), true);
  assert.equal(await canRecoverOrdinaryCodexHistory(record, { ...binding, providerOptions: undefined }), false);
  assert.equal(
    await canRecoverOrdinaryCodexHistory(record, { ...binding, executionAccount: { authType: 'oauth' } }),
    false,
  );
  assert.equal(await canRecoverOrdinaryCodexHistory({ ...record, workingDirectory: home }, binding), false);
  const { key } = await readOrdinaryCodexScope(
    {
      action: 'openSession',
      invocationId: 'fixture-turn',
      cwd,
      accountEnv,
      nativeLaunch: {
        catId,
        durableSessionId: record.id,
        projectRoot: root,
        workingDirectory: cwd,
        codexOrdinary: { profile: providerOptions.codexOrdinaryNativeProfile, policy: {} },
      },
    },
    { execution: { userId: owner, threadId, catId, invocationId: 'fixture-turn' } },
  );
  assert.ok(await codexV2OAuthReceipt(key, nativeId, true));
  assert.equal(
    await canRecoverOrdinaryCodexHistory(record, binding),
    false,
    'a known binding cannot be sealed by migration',
  );
});
