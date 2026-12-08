import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  AGY_OAUTH_FILE,
  agyOAuthFile,
  assertAgyCredentialHome,
  inspectAgyLogin,
  prepareAgyAccount,
} from '../dist/config/agy-account.js';
import {
  areWin32DirectoriesAclPrivate,
  canonicalWin32Path,
  escapePowerShellSingleQuotedLiteral,
  hardenWin32PrivateDirectoryAcl,
  hasOnlyControlledWin32Hardlinks,
  isWin32AclSnapshotPrivate,
  listWin32Hardlinks,
  windowsPowerShellEnv,
  windowsPowerShellPath,
} from '../dist/config/win32-fs-security.js';
import {
  AGY_NATIVE_CREDENTIAL_DIR,
  prepareAgyNativeCredentialFile,
} from '../dist/domains/cats/services/agents/providers/agy-native/agy-native-credential-file.js';
import { materializeAgyNativeEffectGuard } from '../dist/domains/cats/services/agents/providers/agy-native/agy-native-effect-guard.js';
import { prepareAgyNativeLaunch } from '../dist/domains/cats/services/agents/providers/agy-native/agy-native-launch.js';
import { acquireAgyNativeProfileTurn } from '../dist/domains/cats/services/agents/providers/agy-native/agy-native-profile-turn.js';
import { createAgyNativeRunProfile } from '../dist/domains/cats/services/agents/providers/agy-native/agy-native-run-profile.js';
import { parseNativeTurnOwner } from '../dist/domains/cats/services/agents/providers/agy-native/profile-turn/store.js';
import {
  evaluateWin32NativeTurnRetirement,
  isWin32NativeTurnRetired,
} from '../dist/domains/cats/services/agents/providers/agy-native/profile-turn/win32-process-identity.js';
import { prepareAgyAccountDataView } from '../dist/domains/cats/services/agents/providers/agy-native/run/agy-account-data-view.js';

function makeOAuthToken(accessToken) {
  return JSON.stringify({
    auth_method: 'consumer',
    token: {
      access_token: accessToken,
      refresh_token: `refresh-${accessToken}`,
      expiry: new Date(Date.now() + 3600_000).toISOString(),
    },
  });
}

describe('Gemini 4 Neon + xhigh & Windows AGY Native compatibility', () => {
  it('enforces AGY Native effort precedence (thread override > explicit member > model suffix) including clear override and unsupported models', async (t) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'neon-xhigh-launch-')));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const workspace = join(root, 'workspace');
    const homeRoot = join(root, 'profiles');
    mkdirSync(workspace, { recursive: true });
    mkdirSync(homeRoot, { recursive: true });

    const prepare = async (invocationId, model, opts = {}) => {
      const plan = await prepareAgyNativeLaunch({
        catId: 'gemini-neon',
        model,
        workspace,
        profileConfig: {
          enabled: true,
          carrier: 'native',
          autoApprove: true,
          model,
          profileId: 'gemini-neon',
          homeRoot,
          trustedWorkspaces: [workspace],
        },
        prompt: 'hi',
        body: '# L0',
        command: process.execPath,
        options: {
          invocationId,
          ...(opts.override ? { reasoningEffortOverride: opts.override } : {}),
          ...(opts.memberEffort || opts.effortSource
            ? {
                executionPreferences: {
                  configurationSource: 'managed_account',
                  model,
                  effort: opts.memberEffort ?? 'high',
                  effortSource: opts.effortSource ?? 'member',
                  nativeAuthentication: false,
                },
              }
            : {}),
          spawnCliOverride: async function* () {},
        },
      });
      try {
        const modelIdx = plan.cliOptions.args.indexOf('--model');
        const effortIdx = plan.cliOptions.args.indexOf('--effort');
        return {
          effectiveModel: plan.effectiveModel,
          bindingModel: plan.binding.model,
          cliModel: plan.cliOptions.args[modelIdx + 1],
          cliEffort: effortIdx >= 0 ? plan.cliOptions.args[effortIdx + 1] : undefined,
        };
      } finally {
        await plan.disposeCredentials?.();
      }
    };

    // 1. Member low + thread override xhigh -> override wins
    const memberLowOverrideXhigh = await prepare('inv-1', 'gemini-4-neon-high', {
      memberEffort: 'low',
      effortSource: 'member',
      override: 'xhigh',
    });
    assert.deepEqual(memberLowOverrideXhigh, {
      effectiveModel: 'gemini-4-neon-xhigh',
      bindingModel: 'gemini-4-neon-xhigh',
      cliModel: 'gemini-4-neon-xhigh',
      cliEffort: 'xhigh',
    });

    // 2. Clear thread override -> falls back to explicit member low
    const memberLowCleared = await prepare('inv-2', 'gemini-4-neon-high', {
      memberEffort: 'low',
      effortSource: 'member',
    });
    assert.deepEqual(memberLowCleared, {
      effectiveModel: 'gemini-4-neon-low',
      bindingModel: 'gemini-4-neon-low',
      cliModel: 'gemini-4-neon-low',
      cliEffort: 'low',
    });

    // 3. Explicit member xhigh rewrites gemini-4-neon-high -> gemini-4-neon-xhigh
    const memberXhigh = await prepare('inv-3', 'gemini-4-neon-high', {
      memberEffort: 'xhigh',
      effortSource: 'member',
    });
    assert.deepEqual(memberXhigh, {
      effectiveModel: 'gemini-4-neon-xhigh',
      bindingModel: 'gemini-4-neon-xhigh',
      cliModel: 'gemini-4-neon-xhigh',
      cliEffort: 'xhigh',
    });

    // 4. Platform default preserves model suffix gemini-4-neon-xhigh without downgrading
    const platformDefault = await prepare('inv-4', 'gemini-4-neon-xhigh', {
      memberEffort: 'xhigh',
      effortSource: 'platform_default',
    });
    assert.deepEqual(platformDefault, {
      effectiveModel: 'gemini-4-neon-xhigh',
      bindingModel: 'gemini-4-neon-xhigh',
      cliModel: 'gemini-4-neon-xhigh',
      cliEffort: undefined,
    });

    // 5. Downgrade override low rewrites gemini-4-neon-xhigh -> gemini-4-neon-low
    const overrideLow = await prepare('inv-5', 'gemini-4-neon-xhigh', { override: 'low' });
    assert.deepEqual(overrideLow, {
      effectiveModel: 'gemini-4-neon-low',
      bindingModel: 'gemini-4-neon-low',
      cliModel: 'gemini-4-neon-low',
      cliEffort: 'low',
    });

    // 6. Switch to model that does NOT support xhigh (gemini-4-argon-high):
    //    (a) incompatible thread override xhigh + valid member low -> falls back to member low
    const argonMemberLow = await prepare('inv-6a', 'gemini-4-argon-high', {
      memberEffort: 'low',
      effortSource: 'member',
      override: 'xhigh',
    });
    assert.deepEqual(argonMemberLow, {
      effectiveModel: 'gemini-4-argon-low',
      bindingModel: 'gemini-4-argon-low',
      cliModel: 'gemini-4-argon-low',
      cliEffort: 'low',
    });

    //    (b) incompatible thread override xhigh + no member effort -> keeps model suffix, omits --effort
    const argonOverrideXhigh = await prepare('inv-6b', 'gemini-4-argon-high', { override: 'xhigh' });
    assert.deepEqual(argonOverrideXhigh, {
      effectiveModel: 'gemini-4-argon-high',
      bindingModel: 'gemini-4-argon-high',
      cliModel: 'gemini-4-argon-high',
      cliEffort: undefined,
    });

    //    (c) incompatible explicit member effort xhigh on gemini-4-argon-high -> rejected, keeps suffix
    const argonMemberXhigh = await prepare('inv-6c', 'gemini-4-argon-high', {
      memberEffort: 'xhigh',
      effortSource: 'member',
    });
    assert.deepEqual(argonMemberXhigh, {
      effectiveModel: 'gemini-4-argon-high',
      bindingModel: 'gemini-4-argon-high',
      cliModel: 'gemini-4-argon-high',
      cliEffort: undefined,
    });

    //    (d) model with no effort tiers at all (gemini-2.5-pro) + override xhigh -> untouched, no --effort
    const legacyPro = await prepare('inv-6d', 'gemini-2.5-pro', { override: 'xhigh' });
    assert.deepEqual(legacyPro, {
      effectiveModel: 'gemini-2.5-pro',
      bindingModel: 'gemini-2.5-pro',
      cliModel: 'gemini-2.5-pro',
      cliEffort: undefined,
    });
  });

  it('fails closed on Windows turn retirement for birth-read errors, live children without --gemini_dir, missing kernel job, and PID reuse', () => {
    const home = join('C:', 'Users', 'tester', '.cat-cafe', 'agy-profile');
    const runHome = join(home, '.cat-cafe-native-runs', 'run-abc123');
    const ownerBase = {
      identity: { pid: 4000, ppid: 100, pgid: 0, startedAt: '2026-01-01T00:00:00.0000000Z' },
      dataRoot: join('C:', 'Users', 'tester', '.cat-cafe', 'data'),
      invocationId: 'inv-win-retire',
      runHome,
      windowsJob: { jobName: 'Local\\ClowderApiJob-11111111-1111-1111-1111-111111111111', sessionId: 1 },
    };
    const verifiedJob = { status: 'verified_absent', jobCount: 1 };

    // 1. Birth-time read failure on owner PID + no marker in snapshot -> MUST stay unverified (fail closed)
    const birthReadFailed = evaluateWin32NativeTurnRetirement(
      ownerBase,
      home,
      [{ pid: 4000, ppid: 100, startedAt: null, commandLine: null }],
      verifiedJob,
    );
    assert.equal(birthReadFailed.retired, false);
    assert.equal(birthReadFailed.reason, 'owner_birth_unreadable');

    // 2. CIM snapshot failure -> fail closed
    assert.equal(evaluateWin32NativeTurnRetirement(ownerBase, home, null, verifiedJob).retired, false);

    // 3. Owner exited, live child tool still running WITHOUT --gemini_dir (or even null CommandLine) -> fail closed
    const liveChildNoMarker = evaluateWin32NativeTurnRetirement(
      ownerBase,
      home,
      [{ pid: 4500, ppid: 4000, startedAt: '2026-01-01T00:00:05.0000000Z', commandLine: 'node.exe helper.js' }],
      verifiedJob,
    );
    assert.equal(liveChildNoMarker.retired, false);
    assert.equal(liveChildNoMarker.reason, 'owner_descendant_alive');

    const liveChildNullCmd = evaluateWin32NativeTurnRetirement(
      ownerBase,
      home,
      [{ pid: 4501, ppid: 4000, startedAt: '2026-01-01T00:00:05.0000000Z', commandLine: null }],
      verifiedJob,
    );
    assert.equal(liveChildNullCmd.retired, false);
    assert.equal(liveChildNullCmd.reason, 'owner_descendant_alive');

    // 4. Non-preparation turn with NO kernel job proof -> fail closed (protects against orphaned grandchildren)
    const noJobProof = evaluateWin32NativeTurnRetirement(ownerBase, home, [], { status: 'none' });
    assert.equal(noJobProof.retired, false);
    assert.equal(noJobProof.reason, 'windows_job_evidence_missing');

    // 5. Non-preparation turn with live/unknown kernel job -> fail closed
    const presentJob = evaluateWin32NativeTurnRetirement(ownerBase, home, [], {
      status: 'unverified',
      reason: 'job_present:job_still_owns_members',
    });
    assert.equal(presentJob.retired, false);

    // 6. PID reuse where dead owner STILL has a live descendant born before PID reuse -> fail closed
    const pidReuseWithOrphan = evaluateWin32NativeTurnRetirement(
      ownerBase,
      home,
      [
        { pid: 4000, ppid: 1, startedAt: '2026-01-01T00:05:00.0000000Z', commandLine: 'unrelated.exe' },
        { pid: 4600, ppid: 4000, startedAt: '2026-01-01T00:00:10.0000000Z', commandLine: 'tool.exe --no-marker' },
      ],
      verifiedJob,
    );
    assert.equal(pidReuseWithOrphan.retired, false);
    assert.equal(pidReuseWithOrphan.reason, 'owner_descendant_alive');

    // 7. PID reuse where ONLY the new process and its own post-reuse child exist + closed kernel job -> RETIRED
    const pidReuseVerifiedClean = evaluateWin32NativeTurnRetirement(
      ownerBase,
      home,
      [
        { pid: 4000, ppid: 1, startedAt: '2026-01-01T00:05:00.0000000Z', commandLine: 'unrelated.exe' },
        { pid: 4601, ppid: 4000, startedAt: '2026-01-01T00:05:00.0500000Z', commandLine: 'unrelated-child.exe' },
      ],
      verifiedJob,
    );
    assert.equal(pidReuseVerifiedClean.retired, true);
    assert.equal(pidReuseVerifiedClean.reason, 'retired_verified');

    // 8. Preparation turn with PID reuse and no pre-reuse children -> RETIRED (no job required for host prep)
    const prepPidReuse = evaluateWin32NativeTurnRetirement(
      { ...ownerBase, preparation: true, windowsJob: undefined },
      home,
      [{ pid: 4000, ppid: 1, startedAt: '2026-01-01T00:05:00.0000000Z', commandLine: 'unrelated.exe' }],
      { status: 'none' },
    );
    assert.equal(prepPidReuse.retired, true);

    // 9. parseNativeTurnOwner rejects malformed windowsJob evidence
    assert.throws(
      () =>
        parseNativeTurnOwner(
          JSON.stringify({ ...ownerBase, windowsJob: { jobName: 'Foreign\\Job', sessionId: 1 } }),
          home,
        ),
      /invalid Windows job ownership/,
    );
  });

  it(
    'refuses to preempt or delete orphan credentials on Windows when parent exits but child without --gemini_dir is still alive',
    { skip: process.platform !== 'win32' },
    async (t) => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), 'neon-win-retire-live-')));
      const home = join(root, 'profile');
      const runHome = join(home, '.cat-cafe-native-runs', 'run-livechild1');
      const credDir = join(runHome, '.gemini', 'config', 'cat-cafe-credentials');
      mkdirSync(credDir, { recursive: true });
      const credFile = join(credDir, `${randomUUID()}.json`);
      writeFileSync(credFile, '{"callbackToken":"do-not-delete"}');

      const turnModuleUrl = new URL(
        '../dist/domains/cats/services/agents/providers/agy-native/agy-native-profile-turn.js',
        import.meta.url,
      ).href;

      let childPid;
      t.after(() => {
        if (childPid) {
          try {
            process.kill(childPid, 'SIGKILL');
          } catch {}
        }
        rmSync(root, { recursive: true, force: true });
      });

      const parent = spawn(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `
            import { spawn } from 'node:child_process';
            import { acquireAgyNativeProfileTurn } from ${JSON.stringify(turnModuleUrl)};
            acquireAgyNativeProfileTurn(${JSON.stringify(home)}, 'inv-orphan-child', {
              conversationId: 'conv-child-alive',
              runHome: ${JSON.stringify(runHome)},
            });
            // Spawn child WITHOUT --gemini_dir or HOME marker in argv.
            const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
              detached: true,
              stdio: 'ignore',
              windowsHide: true,
            });
            child.unref();
            process.stdout.write(JSON.stringify({ childPid: child.pid }) + '\\n');
            process.exit(0);
          `,
        ],
        { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
      );
      const [chunk] = await once(parent.stdout, 'data');
      childPid = JSON.parse(chunk.toString().trim()).childPid;
      await once(parent, 'exit');

      assert.throws(
        () =>
          acquireAgyNativeProfileTurn(home, 'inv-successor', {
            conversationId: 'conv-child-alive',
          }),
        /Another native turn/,
      );
      assert.equal(existsSync(credFile), true, 'orphan credential must NOT be deleted when retirement is unverified');

      // Preparation lease left by an exited parent without live children CAN be cleanly reclaimed.
      const prepParent = spawn(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `
            import { acquireAgyNativeProfileTurn } from ${JSON.stringify(turnModuleUrl)};
            acquireAgyNativeProfileTurn(${JSON.stringify(home)}, 'inv-prep-dead', { preparation: true });
            process.exit(0);
          `,
        ],
        { stdio: 'ignore', windowsHide: true },
      );
      await once(prepParent, 'exit');
      const releasePrep = acquireAgyNativeProfileTurn(home, 'inv-prep-next', { preparation: true });
      releasePrep();
    },
  );

  it('enforces Windows ACL and controlled hardlink invariants plus fail-closed EXDEV cross-volume handling', (t) => {
    // 1. Pure ACL evaluator checks
    assert.equal(
      isWin32AclSnapshotPrivate({
        currentUserSid: 'S-1-5-21-1000-2000-3000-1001',
        ownerSid: 'S-1-5-21-1000-2000-3000-1001',
        allowSids: ['S-1-5-18', 'S-1-5-32-544', 'S-1-5-21-1000-2000-3000-1001'],
      }),
      true,
    );
    for (const badSid of ['S-1-1-0', 'S-1-5-11', 'S-1-5-32-545', 'S-1-5-21-1000-2000-3000-1002']) {
      assert.equal(
        isWin32AclSnapshotPrivate({
          currentUserSid: 'S-1-5-21-1000-2000-3000-1001',
          ownerSid: 'S-1-5-21-1000-2000-3000-1001',
          allowSids: ['S-1-5-18', 'S-1-5-21-1000-2000-3000-1001', badSid],
        }),
        false,
        `Allow ACE for ${badSid} must be rejected`,
      );
    }
    assert.equal(
      isWin32AclSnapshotPrivate({
        currentUserSid: 'S-1-5-21-1000-2000-3000-1001',
        ownerSid: 'S-1-5-21-1000-2000-3000-1002',
        allowSids: ['S-1-5-21-1000-2000-3000-1001'],
      }),
      false,
    );
    assert.equal(isWin32AclSnapshotPrivate(null), false);

    // 2. Deterministic cross-volume EXDEV check (runs on all platforms)
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'neon-exdev-')));
    const prevGlobalRoot = process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT;
    process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = root;
    t.after(() => {
      if (prevGlobalRoot === undefined) delete process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT;
      else process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = prevGlobalRoot;
      rmSync(root, { recursive: true, force: true });
    });
    const profileHome = join(root, 'profile');
    mkdirSync(join(profileHome, '.gemini', 'antigravity-cli'), { recursive: true });
    const prepared = prepareAgyAccount(root, `agy-${randomUUID()}`);
    writeFileSync(agyOAuthFile(prepared.credentialHome), makeOAuthToken('tok-cross-vol'), { mode: 0o600 });

    assert.throws(
      () =>
        prepareAgyAccountDataView(profileHome, prepared.credentialHome, {
          forceWin32HardlinkFallback: true,
          linkSyncFn: () => {
            throw Object.assign(new Error('EXDEV: cross-device link not permitted'), { code: 'EXDEV' });
          },
        }),
      /agy_account_view_cross_volume_unsupported/,
    );
    // Never fall back to copying token bytes into the view!
    const expectedViewDir = join(
      profileHome,
      '.cat-cafe-account-views',
      createHash('sha256').update(realpathSync(prepared.credentialHome)).digest('hex'),
    );
    assert.equal(
      existsSync(join(expectedViewDir, AGY_OAUTH_FILE)),
      false,
      'EXDEV must fail closed without copying tokens',
    );

    // 3. Controlled hardlink validator rejects extra uncontrolled aliases (including 8.3 short-path canonicalization)
    if (process.platform === 'win32') {
      const oauthPath = agyOAuthFile(prepared.credentialHome);
      const canonicalRel = realpathSync.native(oauthPath).slice(2);
      assert.equal(
        hasOnlyControlledWin32Hardlinks(oauthPath, (p) => p.includes('\\.cat-cafe-account-views\\'), {
          expectedNlink: 2,
          listLinks: () => [canonicalRel, '\\outside\\leaked-token'],
        }),
        false,
      );
      assert.equal(
        hasOnlyControlledWin32Hardlinks(oauthPath, () => true, {
          expectedNlink: 2,
          listLinks: () => null,
        }),
        false,
      );
    }
  });

  it(
    'recovers Windows hardlink views for first DB creation and canonical OAuth inode replacement, and rejects permissive ACLs & extra hardlinks',
    { skip: process.platform !== 'win32' },
    (t) => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), 'neon-acct-win-real-')));
      const prevGlobalRoot = process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT;
      const prevPsModulePath = process.env.PSModulePath;
      process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = root;
      // Emulate a PowerShell 7 (`pwsh`) parent shell (e.g. GitHub Actions windows-latest)
      // whose PSModulePath must never break Windows PowerShell 5.1 ACL inspection.
      process.env.PSModulePath = 'C:\\Program Files\\PowerShell\\7\\Modules';
      t.after(() => {
        if (prevGlobalRoot === undefined) delete process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT;
        else process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = prevGlobalRoot;
        if (prevPsModulePath === undefined) delete process.env.PSModulePath;
        else process.env.PSModulePath = prevPsModulePath;
        rmSync(root, { recursive: true, force: true });
      });
      const profileHome = join(root, 'profile');
      mkdirSync(join(profileHome, '.gemini', 'antigravity-cli'), { recursive: true });
      const accountA = prepareAgyAccount(root, `agy-${randomUUID()}`);
      const accountB = prepareAgyAccount(root, `agy-${randomUUID()}`);
      assert.equal(inspectAgyLogin(accountA.credentialHome), 'not_logged_in');

      const oauthA = agyOAuthFile(accountA.credentialHome);
      const oauthB = agyOAuthFile(accountB.credentialHome);
      writeFileSync(oauthA, makeOAuthToken('tok-v1'), { mode: 0o600 });
      writeFileSync(oauthB, makeOAuthToken('tok-b'), { mode: 0o600 });
      assert.equal(inspectAgyLogin(accountA.credentialHome), 'ready');

      // 1. First DB creation: canonical conversation_summaries.db does NOT exist yet on first prepare
      const viewA = prepareAgyAccountDataView(profileHome, accountA.credentialHome, {
        forceWin32HardlinkFallback: true,
      });
      const canonicalDb = join(profileHome, '.gemini', 'antigravity-cli', 'conversation_summaries.db');
      const viewADb = join(viewA, 'conversation_summaries.db');
      assert.equal(existsSync(canonicalDb), false);
      assert.equal(existsSync(viewADb), false);

      // Simulate AGY CLI creating conversation_summaries.db inside the view
      writeFileSync(viewADb, 'sqlite-first-db-v1');

      // Second prepare must promote viewADb -> canonicalDb and hardlink viewADb back (NO agy_account_view_link_changed!)
      const viewAAgain = prepareAgyAccountDataView(profileHome, accountA.credentialHome, {
        forceWin32HardlinkFallback: true,
      });
      assert.equal(viewAAgain, viewA);
      assert.equal(existsSync(canonicalDb), true);
      assert.equal(readFileSync(canonicalDb, 'utf8'), 'sqlite-first-db-v1');
      assert.equal(lstatSync(canonicalDb).ino, lstatSync(viewADb).ino);
      assert.equal(lstatSync(canonicalDb).nlink, 2);

      // Account B view links to the SAME promoted canonical DB (nlink === 3)
      const viewB = prepareAgyAccountDataView(profileHome, accountB.credentialHome, {
        forceWin32HardlinkFallback: true,
      });
      const viewBDb = join(viewB, 'conversation_summaries.db');
      assert.equal(lstatSync(viewBDb).ino, lstatSync(canonicalDb).ino);
      assert.equal(lstatSync(canonicalDb).nlink, 3);
      assert.equal(readFileSync(viewBDb, 'utf8'), 'sqlite-first-db-v1');

      // Controlled nlink === 2 on oauthA (canonical + viewA) MUST still inspect as 'ready'
      assert.equal(lstatSync(oauthA).nlink, 2);
      assert.equal(inspectAgyLogin(accountA.credentialHome), 'ready');

      // 2. Canonical OAuth inode replacement (re-login writes temp file + rename -> new inode)
      const viewAOAuth = join(viewA, AGY_OAUTH_FILE);
      const oldIno = lstatSync(oauthA).ino;
      assert.equal(lstatSync(viewAOAuth).ino, oldIno);
      const reloginTmp = `${oauthA}.relogin-${randomUUID()}`;
      writeFileSync(reloginTmp, makeOAuthToken('tok-v2-relogin'), { mode: 0o600 });
      renameSync(reloginTmp, oauthA);
      const newIno = lstatSync(oauthA).ino;
      assert.notEqual(newIno, oldIno, 'atomic rename must produce a new canonical inode');

      // Next prepare recovers by atomically re-linking viewA to the new canonical inode (zero token copy)
      prepareAgyAccountDataView(profileHome, accountA.credentialHome, {
        forceWin32HardlinkFallback: true,
      });
      assert.equal(lstatSync(viewAOAuth).ino, newIno);
      assert.match(readFileSync(viewAOAuth, 'utf8'), /tok-v2-relogin/);
      assert.equal(inspectAgyLogin(accountA.credentialHome), 'ready');

      // 3. Extra uncontrolled hardlink outside the controlled view -> rejected!
      const leakedOAuth = join(root, 'leaked-oauth-link');
      linkSync(oauthA, leakedOAuth);
      assert.equal(inspectAgyLogin(accountA.credentialHome), 'unreadable');
      assert.throws(
        () => prepareAgyAccountDataView(profileHome, accountA.credentialHome, { forceWin32HardlinkFallback: true }),
        /agy_shared_session_file_unsafe/,
      );
      rmSync(leakedOAuth, { force: true });
      assert.equal(inspectAgyLogin(accountA.credentialHome), 'ready');

      const leakedDb = join(root, 'leaked-db-link');
      linkSync(canonicalDb, leakedDb);
      assert.throws(
        () => prepareAgyAccountDataView(profileHome, accountA.credentialHome, { forceWin32HardlinkFallback: true }),
        /agy_shared_session_file_unsafe/,
      );
      rmSync(leakedDb, { force: true });

      // 4. Tampered directory replacing file slot in view still fails with agy_account_view_link_changed
      const strayDirView = join(viewB, 'installation_id');
      mkdirSync(strayDirView);
      assert.throws(
        () => prepareAgyAccountDataView(profileHome, accountB.credentialHome, { forceWin32HardlinkFallback: true }),
        /agy_account_view_link_changed/,
      );
      rmSync(strayDirView, { recursive: true, force: true });

      // 5. Permissive credential root ACL (grant Everyone:Read via S-1-1-0) -> rejected!
      const grant = spawnSync('icacls.exe', [accountA.credentialHome, '/grant', '*S-1-1-0:(OI)(CI)R'], {
        encoding: 'utf8',
        windowsHide: true,
      });
      assert.equal(grant.status, 0, grant.stderr || grant.stdout);
      assert.throws(() => assertAgyCredentialHome(accountA.credentialHome), /agy_account_directory_unsafe/);
      assert.equal(inspectAgyLogin(accountA.credentialHome), 'unreadable');

      // 6. Real cross-volume check if a second drive (e.g. D: when temp is on C:) is writable
      const currentDrive = root.slice(0, 2).toUpperCase();
      const otherDrive = currentDrive === 'C:' ? 'D:' : 'C:';
      const otherBase = join(`${otherDrive}\\`, 'CatWorkSpace');
      if (existsSync(otherBase)) {
        const otherProfile = mkdtempSync(join(otherBase, 'neon-xvol-profile-'));
        t.after(() => rmSync(otherProfile, { recursive: true, force: true }));
        mkdirSync(join(otherProfile, '.gemini', 'antigravity-cli'), { recursive: true });
        assert.throws(
          () =>
            prepareAgyAccountDataView(otherProfile, accountB.credentialHome, {
              forceWin32HardlinkFallback: true,
            }),
          /agy_account_view_cross_volume_unsupported/,
        );
      }
    },
  );

  it('executes materialized effect guard hooks through real cmd.exe (including /v:on delayed expansion) with spaces, Chinese, curly quotes, &, %TEMP%, and !BANG!', (t) => {
    // Cross-platform check: all five Windows PowerShell 5.1 single-quote delimiters must be doubled.
    assert.equal(
      escapePowerShellSingleQuotedLiteral("a'b\u2018c\u2019d\u201Ae\u201Bf"),
      "'a''b\u2018\u2018c\u2019\u2019d\u201A\u201Ae\u201B\u201Bf'",
    );

    const root = realpathSync(mkdtempSync(join(tmpdir(), 'neon-hook-')));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    if (process.platform !== 'win32') {
      const profileHome = join(root, 'run-home');
      const workspaceRoot = join(root, 'workspace');
      mkdirSync(join(profileHome, '.gemini', 'config'), { recursive: true });
      mkdirSync(workspaceRoot, { recursive: true });
      const hooksPath = materializeAgyNativeEffectGuard({
        profileHome,
        runtimeRoot: process.cwd(),
        workspaceRoot,
        readOnly: false,
      });
      const command = JSON.parse(readFileSync(hooksPath, 'utf8'))['cat-cafe-native-effect'].PreToolUse[0].hooks[0]
        .command;
      assert.ok(command.startsWith("'"), `Expected POSIX single-quoted hook command, got: ${command}`);
      return;
    }

    // Real Windows NTFS directory names containing spaces, Chinese, Unicode right single quote
    // (U+2019 — a PowerShell 5.1 single-quote delimiter), &, literal %TEMP%, and !BANG!
    const trickyDir = join(root, 'User\u2019s dir 中文 & %TEMP% !BANG!');
    const profileHome = join(trickyDir, 'profile\u2019s 中文 & !BANG!');
    const workspaceRoot = join(trickyDir, 'ws\u2019s 中文 & %TEMP% !BANG!');
    const outsideDir = join(trickyDir, 'outside dir');
    mkdirSync(join(profileHome, '.gemini', 'config'), { recursive: true });
    mkdirSync(workspaceRoot, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    const sampleFile = join(workspaceRoot, 'hello\u2019s 中文.txt');
    writeFileSync(sampleFile, 'hello');

    // Verify BOTH win32-fs-security PowerShell helpers (hardlinks + ACLs) survive U+2019 without quote breakout.
    const hardlinks = listWin32Hardlinks(sampleFile);
    assert.ok(Array.isArray(hardlinks) && hardlinks.length >= 1, 'Expected hardlink list for curly-quote path');
    const curlyPrivateDir = join(trickyDir, 'private\u2019s-acl-check');
    mkdirSync(curlyPrivateDir, { recursive: true });
    hardenWin32PrivateDirectoryAcl(curlyPrivateDir);
    assert.equal(
      areWin32DirectoriesAclPrivate([curlyPrivateDir]),
      true,
      'ACL probe must succeed cleanly on hardened curly-quote path',
    );

    const runGuardViaCmd = (command, payload, delayedExpansion) => {
      const args = delayedExpansion ? ['/d', '/v:on', '/c', command] : ['/d', '/c', command];
      const result = spawnSync('cmd.exe', args, {
        input: JSON.stringify(payload),
        encoding: 'utf8',
        windowsHide: true,
        timeout: 15_000,
        env: {
          ...process.env,
          BANG: 'EXPANDED_SHOULD_NOT_HAPPEN',
          TEMP: join(root, 'decoy-temp-expansion'),
        },
      });
      assert.equal(result.error, undefined, String(result.error));
      assert.equal(result.status, 0, `cmd.exe (${args.slice(0, -1).join(' ')}) failed: ${result.stderr}`);
      return JSON.parse(result.stdout.trim());
    };

    // 1. Normal mode with requireApproval + allowWorkspaceWrites:
    //    proves workspaceRoot (argv[5]) & profileHome (argv[4]) arrive byte-for-byte intact
    //    through BOTH cmd /d /c AND cmd /d /v:on /c without expanding %TEMP%, !BANG!, or breaking on U+2019.
    const hooksPath = materializeAgyNativeEffectGuard({
      profileHome,
      runtimeRoot: process.cwd(),
      workspaceRoot,
      readOnly: false,
      requireApproval: true,
      allowWorkspaceWrites: true,
    });
    const normalCommand = JSON.parse(readFileSync(hooksPath, 'utf8'))['cat-cafe-native-effect'].PreToolUse[0].hooks[0]
      .command;
    const expectedPsPrefix = `${windowsPowerShellPath()} -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand `;
    assert.ok(
      normalCommand.startsWith(expectedPsPrefix),
      `Expected explicit System32 WinPS 5.1 EncodedCommand wrapper on Windows, got: ${normalCommand}`,
    );

    for (const delayed of [false, true]) {
      const allowRead = runGuardViaCmd(
        normalCommand,
        {
          hookEventName: 'PreToolUse',
          workspacePaths: [workspaceRoot],
          toolCall: { name: 'read_file', args: { Path: sampleFile } },
        },
        delayed,
      );
      assert.equal(allowRead.decision, 'allow', JSON.stringify(allowRead));

      // In-workspace write succeeds ONLY if argv[5] workspaceRoot matched the exact unexpanded path!
      const allowInWorkspaceWrite = runGuardViaCmd(
        normalCommand,
        {
          hookEventName: 'PreToolUse',
          workspacePaths: [workspaceRoot],
          toolCall: { name: 'write_to_file', args: { TargetFile: join(workspaceRoot, 'in-ws 中文.txt') } },
        },
        delayed,
      );
      assert.equal(allowInWorkspaceWrite.decision, 'allow', JSON.stringify(allowInWorkspaceWrite));

      // Out-of-workspace write MUST be denied
      const denyOutside = runGuardViaCmd(
        normalCommand,
        {
          hookEventName: 'PreToolUse',
          workspacePaths: [workspaceRoot],
          toolCall: { name: 'write_to_file', args: { TargetFile: join(outsideDir, 'escape.txt') } },
        },
        delayed,
      );
      assert.equal(denyOutside.decision, 'deny', JSON.stringify(denyOutside));

      // Control-plane write (.agents/hooks.json and profile hooks.json) MUST be denied
      const denyControlAgents = runGuardViaCmd(
        normalCommand,
        {
          hookEventName: 'PreToolUse',
          workspacePaths: [workspaceRoot],
          toolCall: { name: 'write_to_file', args: { TargetFile: join(workspaceRoot, '.agents', 'hooks.json') } },
        },
        delayed,
      );
      assert.equal(denyControlAgents.decision, 'deny', JSON.stringify(denyControlAgents));

      const denyControlProfile = runGuardViaCmd(
        normalCommand,
        {
          hookEventName: 'PreToolUse',
          workspacePaths: [workspaceRoot],
          toolCall: { name: 'write_to_file', args: { TargetFile: hooksPath } },
        },
        delayed,
      );
      assert.equal(denyControlProfile.decision, 'deny', JSON.stringify(denyControlProfile));
    }

    // 2. Toggle to read-only mode on the same profileHome (verifies mode-change check works with EncodedCommand)
    materializeAgyNativeEffectGuard({
      profileHome,
      runtimeRoot: process.cwd(),
      workspaceRoot,
      readOnly: true,
      requireApproval: true,
      allowWorkspaceWrites: true,
    });
    const readOnlyCommand = JSON.parse(readFileSync(hooksPath, 'utf8'))['cat-cafe-native-effect'].PreToolUse[0].hooks[0]
      .command;
    const denyReadOnlyWrite = runGuardViaCmd(
      readOnlyCommand,
      {
        hookEventName: 'PreToolUse',
        workspacePaths: [workspaceRoot],
        toolCall: { name: 'write_to_file', args: { TargetFile: join(workspaceRoot, 'mutated.txt') } },
      },
      true,
    );
    assert.equal(denyReadOnlyWrite.decision, 'deny', JSON.stringify(denyReadOnlyWrite));
    assert.match(denyReadOnlyWrite.reason ?? '', /read-only/i);
  });

  it(
    'hardens cat-cafe-credentials and run profile ACLs on Windows, rejects Everyone-readable credentials, strips PSModulePath in async job retirement, and canonicalizes 8.3 short paths symmetrically',
    { skip: process.platform !== 'win32' },
    async (t) => {
      const root = canonicalWin32Path(mkdtempSync(join(tmpdir(), 'neon-win-sec-hardening-')));
      const prevGlobalRoot = process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT;
      const prevPsModulePath = process.env.PSModulePath;
      process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = root;
      process.env.PSModulePath = 'C:\\Program Files\\PowerShell\\7\\Modules';
      t.after(() => {
        if (prevGlobalRoot === undefined) delete process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT;
        else process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = prevGlobalRoot;
        if (prevPsModulePath === undefined) delete process.env.PSModulePath;
        else process.env.PSModulePath = prevPsModulePath;
        rmSync(root, { recursive: true, force: true });
      });

      // 1. P1: createAgyNativeRunProfile + prepareAgyNativeCredentialFile harden Windows ACLs
      //    and reject an Everyone-readable cat-cafe-credentials directory (fail closed).
      const profileRoot = join(root, 'very-long-profile-home-root');
      mkdirSync(profileRoot, { recursive: true });
      const runProfile = createAgyNativeRunProfile(profileRoot);
      t.after(() => runProfile.dispose());
      const callbackEnv = {
        CAT_CAFE_API_URL: 'http://127.0.0.1:3012/',
        CAT_CAFE_INVOCATION_ID: 'inv-cred-acl',
        CAT_CAFE_CALLBACK_TOKEN: 'tok-cred-acl',
      };
      const binding = prepareAgyNativeCredentialFile(runProfile.home, callbackEnv);
      const credDir = join(runProfile.geminiDir, 'config', AGY_NATIVE_CREDENTIAL_DIR);
      assert.equal(
        areWin32DirectoriesAclPrivate([
          join(profileRoot, '.cat-cafe-native-runs'),
          runProfile.home,
          join(runProfile.geminiDir, 'config'),
          credDir,
        ]),
        true,
        'run profile and cat-cafe-credentials directories must have private Windows ACLs',
      );
      binding.dispose();

      // Grant Everyone:Read (*S-1-1-0:(OI)(CI)R) to cat-cafe-credentials -> MUST fail closed
      const grantEveryone = spawnSync('icacls.exe', [credDir, '/grant', '*S-1-1-0:(OI)(CI)R'], {
        encoding: 'utf8',
        windowsHide: true,
      });
      assert.equal(grantEveryone.status, 0, grantEveryone.stderr || grantEveryone.stdout);
      assert.throws(
        () => prepareAgyNativeCredentialFile(runProfile.home, callbackEnv),
        /AGY native credential directory must be owner-only/,
      );

      // 2. P2: async isWin32NativeTurnRetired strips poisoned PSModulePath when querying Windows Job stop evidence
      const sidResult = spawnSync(
        windowsPowerShellPath(),
        ['-NoProfile', '-NonInteractive', '-Command', '[System.Diagnostics.Process]::GetCurrentProcess().SessionId'],
        { encoding: 'utf8', windowsHide: true, env: windowsPowerShellEnv() },
      );
      assert.equal(sidResult.status, 0, sidResult.stderr || sidResult.stdout);
      const currentSessionId = Number.parseInt(sidResult.stdout.trim(), 10);
      assert.ok(Number.isSafeInteger(currentSessionId), `Expected numeric sessionId, got ${sidResult.stdout}`);
      const retiredAsync = await isWin32NativeTurnRetired(
        {
          identity: { pid: 999_999, ppid: 1, pgid: 0, startedAt: '2026-01-01T00:00:00.0000000Z' },
          dataRoot: root,
          invocationId: 'inv-async-job-clean',
          runHome: runProfile.home,
          windowsJob: {
            jobName: `Local\\ClowderApiJob-${randomUUID()}`,
            sessionId: currentSessionId,
          },
        },
        profileRoot,
      );
      assert.equal(retiredAsync, true, 'async job stop query must succeed under poisoned pwsh PSModulePath');

      // 3. P2: Windows 8.3 short-path vs long-path symmetry across prepareAgyAccount, prepareAgyAccountDataView, and inspectAgyLogin
      const longBase = join(root, 'very-long-account-parent-directory');
      mkdirSync(longBase, { recursive: true });
      process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = longBase;
      const acct = prepareAgyAccount(longBase, `agy-${randomUUID()}`);
      assert.equal(acct.credentialHome, canonicalWin32Path(acct.credentialHome));
      writeFileSync(agyOAuthFile(acct.credentialHome), makeOAuthToken('tok-83-symmetry'), { mode: 0o600 });

      const resolveWin32ShortPath = (targetPath) => {
        const res = spawnSync('cmd.exe', ['/d', '/c', `for %I in ("${targetPath}") do @echo %~sI`], {
          encoding: 'utf8',
          windowsHide: true,
          windowsVerbatimArguments: true,
        });
        const candidate = res.status === 0 ? res.stdout.trim().replace(/^"|"$/g, '') : '';
        return candidate && existsSync(candidate) ? candidate : targetPath;
      };
      const shortAccountHome = resolveWin32ShortPath(acct.credentialHome);
      const shortProfileRoot = resolveWin32ShortPath(profileRoot);
      // Create the view FIRST with the 8.3 short paths, then inspect & re-prepare via the expanded long paths.
      const shortView = prepareAgyAccountDataView(shortProfileRoot, shortAccountHome, {
        forceWin32HardlinkFallback: true,
      });
      assert.equal(inspectAgyLogin(acct.credentialHome), 'ready');
      assert.equal(inspectAgyLogin(shortAccountHome), 'ready');
      const longView = prepareAgyAccountDataView(profileRoot, acct.credentialHome, {
        forceWin32HardlinkFallback: true,
      });
      assert.equal(shortView, longView, 'short and long credentialHome inputs must hash to the same canonical view');
    },
  );
});
