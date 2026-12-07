import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { decideAgyNativeHookPayload } from '../../../scripts/agy-native-effect-guard.mjs';
import { prepareAgyNativeKeychain } from '../dist/domains/cats/services/agents/providers/agy-native/agy-native-keychain.js';
import { prepareAgyNativeLaunch } from '../dist/domains/cats/services/agents/providers/agy-native/agy-native-launch.js';

describe('keychain', () => {
  function fixture(t) {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'f325-private-keychain-')));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const profileHome = join(root, 'profile');
    mkdirSync(profileHome);
    const keychain = join(profileHome, 'Library/Keychains/cat-cafe.keychain-db');
    const plist = join(profileHome, 'Library/Preferences/com.apple.security.plist');
    const calls = [];
    let currentDefault = [];
    let search = [];
    const execute = async (home, args) => {
      assert.equal(home, profileHome);
      calls.push(args);
      const operation = args[0];
      if (operation === 'create-keychain') writeFileSync(args.at(-1), 'synthetic keychain fixture');
      if (operation === 'default-keychain' && args.includes('-s')) currentDefault = [args.at(-1)];
      if (operation === 'list-keychains' && args.includes('-s')) search = [args.at(-1)];
      if (args.includes('-s')) writeFileSync(plist, 'synthetic preferences');
      if (operation === 'default-keychain') return currentDefault.map(JSON.stringify).join('\n');
      if (operation === 'list-keychains') return search.map(JSON.stringify).join('\n');
      return '';
    };
    return { root, profileHome, keychain, plist, calls, execute, platform: 'darwin' };
  }

  test('creates only profile-owned keychain and preferences, preserving OAuth fallback data', async (t) => {
    const f = fixture(t);
    const oauth = join(f.profileHome, '.gemini/antigravity-cli/antigravity-oauth-token');
    mkdirSync(join(oauth, '..'), { recursive: true });
    writeFileSync(oauth, 'existing synthetic OAuth fixture');
    await prepareAgyNativeKeychain(f);
    assert.equal(statSync(f.keychain).mode & 0o777, 0o600);
    assert.equal(statSync(f.plist).mode & 0o777, 0o600);
    assert.equal(statSync(join(f.profileHome, 'Library/Keychains')).mode & 0o777, 0o700);
    assert.equal(readFileSync(oauth, 'utf8'), 'existing synthetic OAuth fixture');
    assert.equal(f.calls.filter(([op]) => op === 'create-keychain').length, 1);
    await prepareAgyNativeKeychain(f);
    assert.equal(f.calls.filter(([op]) => op === 'create-keychain').length, 1, 'Never recreate an existing store');
    assert.equal(readFileSync(f.keychain, 'utf8'), 'synthetic keychain fixture');
    assert.equal(readFileSync(oauth, 'utf8'), 'existing synthetic OAuth fixture');
  });

  for (const relative of [
    'Library',
    'Library/Keychains',
    'Library/Preferences',
    'Library/Keychains/cat-cafe.keychain-db',
    'Library/Preferences/com.apple.security.plist',
  ]) {
    test(`refuses redirected profile storage at ${relative} before invoking security`, async (t) => {
      const f = fixture(t);
      const foreign = join(f.root, 'foreign');
      mkdirSync(foreign);
      const target = join(f.profileHome, relative);
      mkdirSync(join(target, '..'), { recursive: true });
      symlinkSync(foreign, target);
      await assert.rejects(prepareAgyNativeKeychain(f), /must not redirect or share/);
      assert.equal(f.calls.length, 0);
    });
  }

  test('refuses a shared keychain inode before unlocking or changing it', async (t) => {
    const f = fixture(t);
    const foreign = join(f.root, 'foreign.keychain-db');
    writeFileSync(foreign, 'other profile');
    mkdirSync(join(f.keychain, '..'), { recursive: true });
    linkSync(foreign, f.keychain);
    await assert.rejects(prepareAgyNativeKeychain(f), /must not redirect or share/);
    assert.equal(f.calls.length, 0);
    assert.equal(readFileSync(foreign, 'utf8'), 'other profile');
  });

  for (const operation of ['default-keychain', 'list-keychains']) {
    test(`does not replace an operator-provided ${operation}`, async (t) => {
      const f = fixture(t);
      await assert.rejects(
        prepareAgyNativeKeychain({
          ...f,
          execute: async (home, args) =>
            args[0] === operation ? JSON.stringify('/operator/login.keychain-db') : f.execute(home, args),
        }),
        /not private; refusing/,
      );
      assert.equal(existsSync(f.keychain), false);
      assert.equal(
        f.calls.some(([op]) => op === 'create-keychain'),
        false,
      );
    });
  }

  test('a private store unlock failure stops before redirecting keychain preferences', async (t) => {
    const f = fixture(t);
    await assert.rejects(
      prepareAgyNativeKeychain({
        ...f,
        execute: async (home, args) => {
          if (args[0] === 'unlock-keychain') throw new Error('private store password does not match');
          return f.execute(home, args);
        },
      }),
      /password does not match/,
    );
    assert.equal(
      f.calls.some((args) => args.includes('-s')),
      false,
    );
  });

  test('never provisions the operator HOME and does nothing on other platforms', async (t) => {
    const f = fixture(t);
    await assert.rejects(prepareAgyNativeKeychain({ ...f, profileHome: homedir() }), /operator HOME/);
    for (const platform of ['linux', 'win32']) await prepareAgyNativeKeychain({ ...f, platform });
    assert.equal(f.calls.length, 0);
    assert.equal(existsSync(join(f.profileHome, 'Library')), false);
  });
});

describe('keychain-guard', () => {
  const profileHome = '/tmp/f325-private-profile';
  const cwd = '/tmp/f325-ordinary-project';
  const options = { profileHome, selfHost: () => ({ confidence: 'none' }) };
  const command = (CommandLine) =>
    decideAgyNativeHookPayload(
      {
        toolCall: { name: 'run_command', args: { CommandLine, Cwd: cwd } },
        workspacePaths: [cwd],
      },
      options,
    );

  test('the native model cannot replace its private credential store or keychain preferences', () => {
    for (const suffix of [
      'Library',
      'Library/Keychains',
      'Library/Keychains/cat-cafe.keychain-db',
      'Library/Preferences',
      'Library/Preferences/com.apple.security.plist',
      '.gemini/antigravity-cli/antigravity-oauth-token',
    ]) {
      const path = `${profileHome}/${suffix}`;
      assert.equal(
        decideAgyNativeHookPayload(
          { toolCall: { name: 'write_to_file', args: { TargetFile: path } }, workspacePaths: [cwd] },
          options,
        ).decision,
        'deny',
        suffix,
      );
      assert.equal(command(`rm -rf '${path}'`).decision, 'deny', suffix);
    }
  });

  test('managed account file and stable data view keep the native control boundary', () => {
    const credentialHome = '/tmp/f320-selected-account';
    const managed = { ...options, credentialHome };
    for (const path of [
      `${credentialHome}/.gemini/antigravity-cli/antigravity-oauth-token`,
      `${profileHome}/.cat-cafe-account-views/${'a'.repeat(64)}/antigravity-oauth-token`,
      `${profileHome}/.cat-cafe-account-views/${'a'.repeat(64)}/settings.json`,
      `${profileHome}/.cat-cafe-account-views`,
    ]) {
      assert.equal(
        decideAgyNativeHookPayload(
          { toolCall: { name: 'write_file', args: { Path: path, Content: 'foreign' } }, workspacePaths: [cwd] },
          managed,
        ).decision,
        'deny',
        path,
      );
      assert.equal(
        decideAgyNativeHookPayload(
          {
            toolCall: { name: 'run_command', args: { CommandLine: `rm -rf '${path}'`, Cwd: cwd } },
            workspacePaths: [cwd],
          },
          managed,
        ).decision,
        'deny',
        path,
      );
    }
  });

  test('implicit keychain operations cannot change the host-owned authentication plane', () => {
    for (const text of [
      'security login-keychain -d user -s /tmp/foreign.keychain-db',
      'security add-certificates /tmp/fixture.pem',
      'security delete-identity -c fixture',
      'security add-trusted-cert /tmp/fixture.pem',
      'security create-keypair -n fixture',
      'security set-identity-preference -s fixture',
      'security remove-trusted-cert /tmp/fixture.pem',
      'security user-trust-settings-enable -e',
      'security trust-settings-import /tmp/fixture.plist',
      'security authorizationdb write fixture allow',
      'security execute-with-privileges /tmp/fixture-command',
      'security smartcards token -d fixture',
      'security future-control-operation',
      'security default-keychain -d user -s /tmp/other.keychain',
      'security default-keychain -s/tmp/other.keychain',
      'security list-keychains -hs /tmp/other.keychain',
      'security default-keychain -d user --unknown-option',
      'env /usr/bin/security list-keychains -d user -s /tmp/other.keychain',
      'security delete-keychain',
      'security unlock-keychain -p empty',
      'security add-generic-password -s gemini -a antigravity -w attacker',
      'security find-generic-password -s gemini -a antigravity -w',
      'security dump-keychain -d',
      'security export -t all',
      'security -i',
    ]) {
      assert.equal(command(text).decision, 'deny', text);
    }
  });

  test('security control operations stay protected through shell wrappers and expansions', () => {
    for (const text of [
      'command /usr/bin/security login-keychain -s /tmp/other.keychain',
      'env /usr/bin/security add-certificates /tmp/fixture.pem',
      "sh -c 'security delete-identity -c fixture'",
      'operation=add-trusted-cert; security "$operation" /tmp/fixture.pem',
      'tool=/usr/bin/security; "$tool" trust-settings-import /tmp/fixture.plist',
      'security help > "$HOME/Library/Preferences/com.apple.security.plist"',
    ])
      assert.equal(command(text).decision, 'deny', text);
  });

  test('read-only keychain metadata and ordinary project work remain available', () => {
    for (const text of [
      'security default-keychain -d user',
      'security list-keychains -d user',
      'security login-keychain -d user',
      'security default-keychain -duser',
      'security list-keychains -h',
      'security show-keychain-info',
      `security show-keychain-info '${profileHome}/Library/Keychains/cat-cafe.keychain-db'`,
      'security help',
      'security help add-certificates',
      'security -h',
      'security error -25300',
      'node --test project.test.mjs',
      'printf "security delete-keychain"',
      'printf ok > report.txt',
    ]) {
      assert.equal(command(text).decision, 'allow', text);
    }
  });
});

describe('macos-keychain', () => {
  function security(home, args) {
    return execFileSync('/usr/bin/security', args, {
      env: { HOME: home, PATH: '/usr/bin:/bin' },
      encoding: 'utf8',
      timeout: 5000,
    });
  }

  function hostSnapshot() {
    const result = {};
    for (const command of ['default-keychain', 'list-keychains']) {
      const r = spawnSync('/usr/bin/security', [command, '-d', 'user'], {
        env: { HOME: homedir(), PATH: '/usr/bin:/bin' },
        encoding: 'utf8',
        timeout: 5000,
      });
      result[command] = { status: r.status, stdout: r.stdout };
    }
    const plist = join(homedir(), 'Library/Preferences/com.apple.security.plist');
    result.preferences = existsSync(plist) ? readFileSync(plist).toString('base64') : null;
    const login = join(homedir(), 'Library/Keychains/login.keychain-db');
    if (existsSync(login)) {
      const s = statSync(login);
      result.loginMetadata = { size: s.size, mtimeMs: s.mtimeMs };
    }
    return result;
  }

  test(
    'real Native preparation isolates macOS default credentials without changing operator preferences',
    {
      skip: process.platform !== 'darwin',
    },
    async () => {
      const before = hostSnapshot();
      const root = realpathSync(mkdtempSync(join(tmpdir(), 'f325-keychain-native-')));
      const workspace = join(root, 'workspace');
      mkdirSync(workspace);
      const plans = [];
      try {
        for (const id of ['profile-a', 'profile-b']) {
          const plan = await prepareAgyNativeLaunch({
            catId: 'gemini38',
            model: 'gemini-3.8-flash-high',
            command: '/usr/bin/true',
            workspace,
            prompt: 'No provider is launched.',
            body: '# Identity\nIsolated preparation only.',
            profileConfig: {
              enabled: true,
              profileId: id,
              homeRoot: join(root, 'profiles'),
              model: 'gemini-3.8-flash-high',
              autoApprove: true,
              trustedWorkspaces: [workspace],
            },
          });
          plans.push(plan);
          const home = plan.cliOptions.env.HOME;
          const keychain = join(home, 'Library/Keychains/cat-cafe.keychain-db');
          assert.equal(realpathSync(JSON.parse(security(home, ['default-keychain', '-d', 'user']).trim())), keychain);
          assert.deepEqual(
            security(home, ['list-keychains', '-d', 'user'])
              .trim()
              .split('\n')
              .map((x) => JSON.parse(x.trim())),
            [keychain],
          );
          assert.equal(plan.cliOptions.env.GEMINI_HOME, join(home, '.gemini'));
          // These are literal synthetic fixtures in temporary private stores.
          security(home, ['add-generic-password', '-s', 'f325-test-only', '-a', 'same-account', '-w', id, keychain]);
        }
        for (const [index, plan] of plans.entries()) {
          const home = plan.cliOptions.env.HOME;
          assert.equal(
            security(home, ['find-generic-password', '-s', 'f325-test-only', '-a', 'same-account', '-w']).trim(),
            ['profile-a', 'profile-b'][index],
          );
        }
      } finally {
        for (const plan of plans) {
          const home = plan.cliOptions.env.HOME;
          security(home, ['delete-keychain', join(home, 'Library/Keychains/cat-cafe.keychain-db')]);
          await plan.disposeCredentials?.();
        }
        rmSync(root, { recursive: true, force: true });
      }
      assert.deepEqual(
        hostSnapshot(),
        before,
        'Operator default/search/preferences/login metadata must remain unchanged',
      );
    },
  );
});
