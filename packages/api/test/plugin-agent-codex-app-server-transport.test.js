import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { codexV2OAuthBindings } from '../dist/config/native-accounts/codex-app-server-history-owner.js';
import { planCodexV2OAuthSettings } from '../dist/config/native-accounts/codex-managed-app-server-scope.js';
import { createCodexAppServerTransport } from '../dist/domains/plugin/declared/agent-adapter-native/codex/agent-adapter-codex-app-server-transport.js';
import { signedCodexAppServerArgs } from './helpers/declared-codex-exec.js';
import { officialAgentArchiveFixture } from './helpers/official-agent-archive-fixture.js';
import { makePrivateAgentTestDirectory } from './helpers/private-agent-test-directory.js';

const { admission, declaration } = officialAgentArchiveFixture('official.agent-codex', 'codex-app-server');
const { instance, packageRecord } = admission;
const loader = async () => assert.fail('unapproved launch reached the module');

test('only the official Codex App Server registration may receive the scoped native transport', async () => {
  const resolve = createCodexAppServerTransport();
  for (const [candidate, adapter] of [
    [{ instance: { ...instance, pluginId: 'local.unrelated' }, packageRecord }, declaration],
    [{ instance: { ...instance, packageDigest: 'different' }, packageRecord }, declaration],
    [{ instance, packageRecord: { ...packageRecord, packageDigest: 'different' } }, declaration],
    [{ instance, packageRecord: { ...packageRecord, provenance: { kind: 'local-directory' } } }, declaration],
    [{ instance, packageRecord: { ...packageRecord, provenance: { kind: 'local-archive' } } }, declaration],
    [
      { instance, packageRecord },
      { ...declaration, id: 'another-adapter' },
    ],
    [
      { instance, packageRecord },
      { id: declaration.id, protocolVersion: 2 },
    ],
  ]) {
    assert.equal(resolve(candidate, adapter, loader, instance.packageDigest), undefined);
  }
  const selected = resolve(admission, declaration, loader);
  assert.equal(typeof selected, 'function');
  assert.equal(selected.sessionLifetime, 'turn');
  assert.equal(selected.windowsProviderHosts, true);
  assert.equal(selected.usesSessionInstructions, true);
  await assert.rejects(
    selected('openSession', { sessionId: 'turn', instructions: 'Role' }, new AbortController().signal, {
      action: 'openSession',
      invocationId: 'turn',
      executionAccount: { authType: 'oauth' },
    }),
    /Job unavailable/,
  );
  await assert.rejects(
    selected('openSession', { sessionId: 'not-an-admitted-invocation' }, new AbortController().signal),
    /invocation mismatch/,
  );
});

test('managed OAuth rejects MCP present in any configuration layer before App Server launch', async (t) => {
  if (process.platform !== 'win32') return;
  const root = await mkdtemp(join(tmpdir(), 'codex-v2-oauth-config-'));
  const oldProgramData = process.env.ProgramData;
  const oldHome = process.env.USERPROFILE;
  const oldCodexHome = process.env.CODEX_HOME;
  try {
    const home = join(root, 'home');
    const cwd = join(root, 'project');
    const programData = join(root, 'policy');
    await Promise.all([mkdir(home), mkdir(join(cwd, '.codex'), { recursive: true }), mkdir(programData)]);
    process.env.ProgramData = programData;
    process.env.USERPROFILE = root;
    process.env.CODEX_HOME = home;
    const trustedProject = `[projects.${JSON.stringify(cwd)}]\ntrust_level="trusted"\n`;
    await writeFile(join(home, 'config.toml'), trustedProject);
    const plan = planCodexV2OAuthSettings(home, cwd, 'synthetic-workspace');
    assert.equal(plan.provider, 'openai');
    assert.deepEqual(plan.args.slice(0, 2), ['app-server', '--stdio']);
    const args = await signedCodexAppServerArgs(t, plan);
    assert.ok(args.includes('features.hooks=false') && args.includes('approval_policy="never"'));
    const fakeMcp = '[mcp_servers.synthetic]\ncommand="never-started"\nenabled=false\n';
    await writeFile(join(cwd, '.codex', 'config.toml'), fakeMcp);
    assert.throws(() => planCodexV2OAuthSettings(home, cwd, 'synthetic-workspace'), /empty MCP/);
    await writeFile(join(cwd, '.codex', 'config.toml'), '');
    await writeFile(join(home, 'config.toml'), trustedProject + fakeMcp);
    assert.throws(() => planCodexV2OAuthSettings(home, cwd, 'synthetic-workspace'), /empty MCP/);
    await writeFile(join(home, 'config.toml'), trustedProject);
    const system = join(programData, 'OpenAI', 'Codex');
    await mkdir(system, { recursive: true });
    await writeFile(join(system, 'requirements.toml'), '[features]\nhooks=true\n');
    assert.throws(() => planCodexV2OAuthSettings(home, cwd, 'synthetic-workspace'), /policy_unsupported/);
  } finally {
    if (oldProgramData === undefined) delete process.env.ProgramData;
    else process.env.ProgramData = oldProgramData;
    if (oldHome === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = oldHome;
    if (oldCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = oldCodexHome;
    await rm(root, { recursive: true, force: true });
  }
});

test('a Codex OAuth native ID binds one private record and can read the previous two-marker format', async () => {
  if (process.platform !== 'win32') return;
  const root = makePrivateAgentTestDirectory('codex-v2-oauth-receipt-');
  const oldData = process.env.CAT_CAFE_DATA_DIR;
  try {
    process.env.CAT_CAFE_DATA_DIR = root;
    const oldId = '019a643b-2c83-7d82-81fc-b1b6498e2f8a';
    const newId = '019a643b-2c83-7d82-81fc-b1b6498e2f8b';
    const oldAccount = 'a'.repeat(64);
    const newAccount = 'b'.repeat(64);
    assert.equal(await codexV2OAuthBindings.inspect('old-thread-scope', oldId), undefined);
    assert.equal(await codexV2OAuthBindings.record('successor-thread-scope', newId, newAccount), true);
    assert.equal((await readdir(join(root, 'codex-v2-oauth-bindings'))).length, 1);
    const current = await codexV2OAuthBindings.inspect('successor-thread-scope', newId);
    assert.equal(await current.matchesAccount(newAccount), true);
    assert.equal(await current.matchesAccount(oldAccount), false);
    assert.equal(await codexV2OAuthBindings.inspect('different-account-or-workspace', newId), undefined);
    assert.equal(await codexV2OAuthBindings.inspect('successor-thread-scope', oldId), undefined);
    assert.equal(await codexV2OAuthBindings.record('old-thread-scope', oldId), true);
    assert.equal(await codexV2OAuthBindings.record(oldAccount, oldId), true);
    const legacy = await codexV2OAuthBindings.inspect('old-thread-scope', oldId);
    assert.equal(await legacy.matchesAccount(oldAccount), true);
    assert.equal(await legacy.matchesAccount(newAccount), false);
  } finally {
    if (oldData === undefined) delete process.env.CAT_CAFE_DATA_DIR;
    else process.env.CAT_CAFE_DATA_DIR = oldData;
    await rm(root, { recursive: true, force: true });
  }
});

test('the official adapter rejects stale invocation, missing explicit role, and pre-authorized image use before Worker dispatch', async () => {
  if (process.platform !== 'win32') return;
  const resolve = createCodexAppServerTransport();
  const selected = resolve({ instance, packageRecord }, declaration, loader);
  const signal = new AbortController().signal;
  const cwd = process.cwd();
  const accountRef = 'fixture-account';
  const accountRevision = 'fixture-account-revision';
  const context = {
    action: 'openSession',
    invocationId: 'fixture-invocation',
    cwd,
    executionAccount: { accountRef, accountRevision, authType: 'api_key' },
    nativeLaunch: {
      catId: 'unknown-canary-role',
      descriptor: { accountRef, accountRevision, authMode: 'api_key' },
      durableSessionId: 'fixture-session',
      projectRoot: cwd,
      workingDirectory: cwd,
      credentialVersion: 'fixture-credential',
    },
  };
  const open = { sessionId: context.invocationId };
  await assert.rejects(
    selected('openSession', { ...open, sessionId: 'stale-invocation' }, signal, context),
    /invocation mismatch/,
  );
  await assert.rejects(
    selected('openSession', open, signal, context),
    /saved role has no active Codex App Server binding/,
  );
  await assert.rejects(
    selected('openSession', open, signal, { ...context, cwd: 'elsewhere' }),
    /frozen execution coordinates/,
  );
  assert.deepEqual(await selected('input', { ...open, images: ['not-admitted.png'] }, signal), {
    status: 'rejected',
    reason: 'invalid_input',
  });
});
