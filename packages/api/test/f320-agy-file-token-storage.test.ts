import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import type { CatId } from '@cat-cafe/shared';
import { hasInheritedSshAuthEnv } from '../src/config/agy-quota-identity.js';
import { AgyNativeAgentService } from '../src/domains/cats/services/agents/providers/agy-native/AgyNativeAgentService.js';
import { verifyAgyNativeAccountLogin } from '../src/domains/cats/services/agents/providers/agy-native/launch/agy-native-account-login.js';
import type { AgentMessage } from '../src/domains/cats/services/types.js';
import { buildAgyUsageProcessEnv } from '../src/routes/accounts-agy-quota.js';
import { prepareAgyAccountLogin } from '../src/scripts/agy-account-login.js';

// 2026-11-25: AGY 1.5.16 stopped honouring SSH_TTY as the file-store selector and read the
// member profile keychain first, so members bound to one account silently ran on another.
let root: string;
let saved: NodeJS.ProcessEnv;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'f320-agy-file-store-')));
  saved = { ...process.env };
  process.env.CAT_CAFE_DATA_DIR = join(root, 'data');
});
afterEach(() => {
  process.env = saved;
  rmSync(root, { recursive: true, force: true });
});

function accountHome(id: string, email?: string): string {
  const home = join(root, id);
  const dir = join(home, '.gemini/antigravity-cli');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(dir, 'antigravity-oauth-token'),
    JSON.stringify({
      auth_method: 'consumer',
      ...(email ? { id_token_email: email } : {}),
      token: { access_token: `fake-${id}`, refresh_token: 'fake-refresh', expiry: '2099-01-01T00:00:00Z' },
    }),
    { mode: 0o600 },
  );
  return home;
}

function argValue(args: readonly string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i < 0 ? undefined : args[i + 1];
}

function oauthLine(email: string): string {
  return `I1125 08:30:03.778308       1 server_oauth.go:226] OAuth: authenticated successfully as ${email}\n`;
}

interface FakeLaunch {
  readonly env: Record<string, string | null | undefined>;
  readonly args: readonly string[];
  readonly appData: string;
  resumedAfterInit: boolean;
}

/** A fake carrier that logs its OAuth identity like the official CLI does before init. */
async function invokeBound(credentialHome: string | undefined, loggedInAs: string | null) {
  const workspace = join(root, 'workspace');
  mkdirSync(workspace, { recursive: true });
  const launches: FakeLaunch[] = [];
  const service = new AgyNativeAgentService({
    catId: 'gemini38' as CatId,
    command: '/usr/bin/true',
    profile: {
      enabled: true,
      carrier: 'native',
      profileId: 'member',
      homeRoot: join(root, 'profiles'),
      model: 'gemini-4-argon-high',
      trustedWorkspaces: [workspace],
    },
    l0CompilerFn: async () => '# Identity\nYou are the fixture member.',
  });
  const messages: AgentMessage[] = [];
  for await (const message of service.invoke('Continue.', {
    workingDirectory: workspace,
    ...(credentialHome ? { agyAccount: { storage: 'cli_file' as const, credentialHome } } : {}),
    spawnCliOverride: async function* (launch) {
      const gemini = launch.args.find((arg) => arg.startsWith('--gemini_dir='))!.slice('--gemini_dir='.length);
      const appData = resolve(
        gemini,
        launch.args.find((arg) => arg.startsWith('--app_data_dir='))!.slice('--app_data_dir='.length),
      );
      const record: FakeLaunch = { env: { ...launch.env }, args: [...launch.args], appData, resumedAfterInit: false };
      launches.push(record);
      const logFile = argValue(launch.args, '--log-file');
      if (logFile && loggedInAs) appendFileSync(logFile, oauthLine(loggedInAs));
      yield {
        event: 'init',
        conversation_id: 'fixture-conversation',
        init: {
          cwd: launch.cwd!,
          model: 'gemini-4-argon-high',
          agent: launch.args[launch.args.indexOf('--agent') + 1],
          permission_mode: 'request-review',
          tools: [],
        },
      };
      record.resumedAfterInit = true;
      yield {
        event: 'result',
        result: {
          conversation_id: 'fixture-conversation',
          status: 'SUCCESS',
          response: 'billed-reply',
          denied_actions: [],
          num_turns: 1,
        },
      };
    },
  }))
    messages.push(message);
  return { messages, launches };
}

test('a bound AGY run forces the official file token store and logs its login to its own file', async () => {
  const home = accountHome('bound', 'Bound@Example.invalid');
  const { messages, launches } = await invokeBound(home, 'bound@example.invalid');
  assert.equal(messages.at(-1)?.errorCode, undefined, JSON.stringify(messages));
  assert.equal(launches.length, 1);
  const [launch] = launches;
  assert.equal(launch.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, '1');
  assert.equal(launch.env.SSH_TTY, 'cat-cafe-file-auth', 'older carriers still select the file store via SSH');
  const logFile = argValue(launch.args, '--log-file');
  assert.ok(logFile, 'a bound run must name its own CLI log so its login can be checked');
  assert.equal(dirname(logFile), join(launch.appData, 'log'), 'diagnostics stay beside the account view logs');
});

test('a bound AGY run that logs into another account stops at init instead of billing it', async () => {
  const home = accountHome('bound', 'bound@example.invalid');
  const { messages, launches } = await invokeBound(home, 'other@example.invalid');
  const error = messages.find((message) => message.type === 'error');
  assert.equal(error?.errorCode, 'AGY_NATIVE_PREFLIGHT', JSON.stringify(messages));
  assert.match(String(error?.error), /不一致/);
  assert.doesNotMatch(String(error?.error), /@/, 'account emails never reach the thread');
  assert.equal(launches[0].resumedAfterInit, false, 'the mismatched carrier must not continue the turn');
  assert.ok(!JSON.stringify(messages).includes('billed-reply'));
});

test('a bound AGY run whose login cannot be confirmed stops instead of assuming the bound account', async () => {
  const home = accountHome('bound', 'bound@example.invalid');
  const logFile = join(root, 'cli.log');
  writeFileSync(logFile, 'I1125 keyring.go:64] keyringAuth: loaded token\n');
  await assert.rejects(verifyAgyNativeAccountLogin({ logFile, credentialHome: home, timeoutMs: 50 }), /无法确认/);
  const unnamed = accountHome('unnamed');
  appendFileSync(logFile, oauthLine('bound@example.invalid'));
  await assert.rejects(verifyAgyNativeAccountLogin({ logFile, credentialHome: unnamed, timeoutMs: 50 }), /无法核对/);
  await verifyAgyNativeAccountLogin({ logFile, credentialHome: home, timeoutMs: 50 });
});

test('an unbound member keeps its own profile login; no file-store override is added', async () => {
  delete process.env.SSH_TTY;
  delete process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE;
  const { messages, launches } = await invokeBound(undefined, null);
  assert.equal(messages.at(-1)?.errorCode, undefined, JSON.stringify(messages));
  assert.equal(launches[0].env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, undefined);
  assert.equal(launches[0].env.SSH_TTY, undefined);
});

test('an unbound member strips inherited Clowder AI file-store overrides while preserving a real SSH session', async () => {
  process.env.SSH_TTY = 'cat-cafe-file-auth';
  process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = '1';
  const fromBoundHost = await invokeBound(undefined, null);
  assert.equal(fromBoundHost.messages.at(-1)?.errorCode, undefined, JSON.stringify(fromBoundHost.messages));
  assert.equal(fromBoundHost.launches[0].env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, undefined);
  assert.equal(fromBoundHost.launches[0].env.SSH_TTY, undefined);

  process.env.SSH_TTY = '/dev/pts/1';
  const fromRealSsh = await invokeBound(undefined, null);
  assert.equal(fromRealSsh.messages.at(-1)?.errorCode, undefined, JSON.stringify(fromRealSsh.messages));
  assert.equal(fromRealSsh.launches[0].env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, undefined);
  assert.equal(fromRealSsh.launches[0].env.SSH_TTY, '/dev/pts/1');

  assert.equal(hasInheritedSshAuthEnv({ SSH_TTY: 'cat-cafe-file-auth' }), false);
  assert.equal(hasInheritedSshAuthEnv({ SSH_TTY: '/dev/pts/1' }), true);
});

test('account login and account quota select the file store the same way; profile keychain quota does not', async () => {
  const home = accountHome('bound', 'bound@example.invalid');
  const login = await prepareAgyAccountLogin(home, '/usr/bin/true');
  assert.equal(login.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, '1');
  assert.equal(login.env.SSH_TTY, 'cat-cafe-file-auth');
  const file = buildAgyUsageProcessEnv({ kind: 'cli_file', homePath: home, usesKeychain: false });
  assert.equal(file.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, '1');
  const keychain = buildAgyUsageProcessEnv({ kind: 'native_profile', homePath: home, usesKeychain: true });
  assert.equal(keychain.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, undefined);
  assert.equal(keychain.SSH_TTY, undefined);
});
