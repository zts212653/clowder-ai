import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createCodexV2CanaryTransport } from '../dist/domains/plugin/declared/agent-adapter-native/codex/agent-adapter-codex-v2-canary.js';
import {
  codexV2OAuthReceipt,
  planCodexV2OAuthSettings,
} from '../dist/domains/plugin/declared/agent-adapter-native/codex/agent-adapter-codex-v2-oauth.js';

const pluginId = 'local.agent-codex-app-server-candidate';
const digest = 'sha512-MPiGzrhRhJGO0rEWm8OXz1eBdRcGeJTAfBtlr7r1ZQfjHMx8z+ZbXbDJ++OUOQI/qb9LUardng9ovsZOP1DoQw==';
const importDigest = 'sha512-LS6wS+ebL81nx8UgcIcR/7OSaphNhdE8WrSq0czY+/nruZaKTiE26iFkrj4/QLSi8PmpUsi9yyXE1OCmGmJq7g==';
const oauthDigest = 'sha512-8li4flI5QVWQn0SbtbnfAA/tvtVmL/pRMq/tzaWR2G/kBAvT+aSM/irLZdDHJySSctDL5azm2Azr8tRT+oF2jA==';
const instance = { pluginId, packageDigest: digest };
const packageRecord = { pluginId, packageDigest: digest, provenance: { kind: 'local-archive' } };
const declaration = { protocolVersion: 2, id: 'codex-app-server' };
const loader = async () => assert.fail('unapproved launch reached the module');

test('only the pinned Windows Codex V2 archive may register the canary', async () => {
  const resolve = createCodexV2CanaryTransport();
  for (const [candidate, adapter] of [
    [{ instance: { ...instance, pluginId: 'local.unrelated' }, packageRecord }, declaration],
    [{ instance: { ...instance, packageDigest: 'different' }, packageRecord }, declaration],
    [{ instance, packageRecord: { ...packageRecord, packageDigest: 'different' } }, declaration],
    [{ instance, packageRecord: { ...packageRecord, provenance: { kind: 'local-directory' } } }, declaration],
    [
      { instance, packageRecord },
      { ...declaration, id: 'another-adapter' },
    ],
    [
      { instance, packageRecord },
      { ...declaration, protocolVersion: 1 },
    ],
  ]) {
    assert.equal(resolve(candidate, adapter, loader), undefined);
  }
  const selected = resolve({ instance, packageRecord }, declaration, loader);
  if (process.platform !== 'win32') {
    assert.equal(selected, undefined);
    return;
  }
  assert.equal(typeof selected, 'function');
  assert.equal(selected.sessionLifetime, 'turn');
  assert.equal(selected.windowsProviderHosts, true);
  assert.equal(selected.usesSessionInstructions, true);
  assert.equal(
    typeof resolve(
      {
        instance: { ...instance, packageDigest: importDigest },
        packageRecord: { ...packageRecord, packageDigest: importDigest },
      },
      declaration,
      loader,
    ),
    'function',
  );
  assert.equal(
    resolve({ instance: { ...instance, packageDigest: importDigest }, packageRecord }, declaration, loader),
    undefined,
  );
  const oauth = resolve(
    {
      instance: { ...instance, packageDigest: oauthDigest },
      packageRecord: { ...packageRecord, packageDigest: oauthDigest },
    },
    declaration,
    loader,
  );
  assert.equal(typeof oauth, 'function');
  await assert.rejects(
    oauth('openSession', { sessionId: 'turn', instructions: 'Role' }, new AbortController().signal, {
      action: 'openSession',
      invocationId: 'turn',
      executionAccount: { authType: 'oauth' },
    }),
    /Job unavailable/,
  );
  assert.deepEqual(
    await selected('openSession', {}, new AbortController().signal, {
      action: 'openSession',
      nativeLaunch: { codexImportedHistory: { nativeSessionId: 'fixture-native', published: true } },
    }),
    { ok: false, code: 'resume_unavailable', reason: 'Update the Codex adapter to resume imported history' },
  );
  await assert.rejects(
    selected('openSession', { sessionId: 'not-an-admitted-invocation' }, new AbortController().signal),
    /Codex V2 canary/,
  );
});

test('managed OAuth rejects MCP present in any configuration layer before App Server launch', async () => {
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
    assert.ok(plan.args.includes('features.hooks=false') && plan.args.includes('approval_policy="never"'));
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

test('a Codex OAuth native ID needs a matching private Host receipt', async () => {
  if (process.platform !== 'win32') return;
  const root = await mkdtemp(join(tmpdir(), 'codex-v2-oauth-receipt-'));
  const oldData = process.env.CAT_CAFE_DATA_DIR;
  try {
    process.env.CAT_CAFE_DATA_DIR = root;
    const oldId = '019a643b-2c83-7d82-81fc-b1b6498e2f8a';
    const newId = '019a643b-2c83-7d82-81fc-b1b6498e2f8b';
    assert.equal(await codexV2OAuthReceipt('old-thread-scope', oldId, false), false);
    assert.equal(await codexV2OAuthReceipt('successor-thread-scope', newId, true), true);
    assert.equal(await codexV2OAuthReceipt('successor-thread-scope', newId, false), true);
    assert.equal(await codexV2OAuthReceipt('different-account-or-workspace', newId, false), false);
    assert.equal(await codexV2OAuthReceipt('successor-thread-scope', oldId, false), false);
  } finally {
    if (oldData === undefined) delete process.env.CAT_CAFE_DATA_DIR;
    else process.env.CAT_CAFE_DATA_DIR = oldData;
    await rm(root, { recursive: true, force: true });
  }
});

test('the canary rejects stale invocation, missing explicit role, and pre-authorized image use before Worker dispatch', async () => {
  if (process.platform !== 'win32') return;
  const resolve = createCodexV2CanaryTransport();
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
  await assert.rejects(selected('openSession', open, signal, context), /saved role is not an active canary/);
  await assert.rejects(
    selected('openSession', open, signal, { ...context, cwd: 'elsewhere' }),
    /frozen execution coordinates/,
  );
  assert.deepEqual(await selected('input', { ...open, images: ['not-admitted.png'] }, signal), {
    status: 'rejected',
    reason: 'invalid_input',
  });
});
