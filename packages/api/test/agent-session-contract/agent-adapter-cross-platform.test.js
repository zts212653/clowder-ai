import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { homedir, tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { agentAdapterDetection } from '@clowder-ai/agent-contract';
import { getWin32LocalGroupSid as resolveWin32LocalGroupSid } from '../../dist/config/win32-fs-security.js';
import {
  createUnixProviderHostScope,
  isPrivateDirectorySecure,
  launchPlatformAgentAdapterProcess,
} from '../../dist/domains/plugin/declared/agent-adapter/launch/agent-adapter-platform-process.js';
import { inspectAgentExistingProfile } from '../../dist/domains/plugin/declared/agent-adapter/launch/agent-existing-profile-acl.js';
import { findDshAdapterDesktop } from '../../dist/utils/dsh-desktop-launch.js';
import { makePrivateAgentTestDirectory } from '../helpers/private-agent-test-directory.js';

test('agentAdapterDetection schema accepts optional reason field', () => {
  const ready = agentAdapterDetection.parse({ status: 'ready', version: '2.4.4' });
  assert.equal(ready.status, 'ready');
  assert.equal(ready.reason, undefined);

  const blocked = agentAdapterDetection.parse({ status: 'unavailable', reason: 'dsh_windows_only' });
  assert.equal(blocked.status, 'unavailable');
  assert.equal(blocked.reason, 'dsh_windows_only');
});

for (const code of [0, 2]) {
  test(`native process exit ${code} keeps stderr and reports detail only for failures`, async () => {
    const dir = makePrivateAgentTestDirectory('native-host-');
    const scope = createUnixProviderHostScope({
      execution: {
        executionId: 'exec-unix-1',
        invocationId: 'inv-unix-1',
        userId: 'user-1',
        threadId: 'thread-1',
        catId: 'cat-1',
      },
      dataDir: dir,
    });
    try {
      assert.equal(isPrivateDirectorySecure([dir]), true);

      const host = await scope.take();
      const failures = [];
      const childProc = launchPlatformAgentAdapterProcess(
        host,
        {
          command: process.execPath,
          args: ['-e', `process.stderr.write("fixture stderr\\n"); process.exit(${code});`],
          cwd: dir,
          env: { ...process.env },
        },
        { onFailure: (detail) => failures.push(detail) },
      );

      const stderrChunks = [];
      childProc.stderr.on('data', (chunk) => stderrChunks.push(String(chunk)));
      let exitStatus;
      for await (const status of childProc.exit) {
        exitStatus = status;
      }
      assert.equal(exitStatus?.code, code);
      assert.deepEqual(failures, code === 0 ? [] : [{ message: 'fixture stderr' }]);
      assert.match(stderrChunks.join(''), /fixture stderr/);
    } finally {
      await scope.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
}

test('findDshAdapterDesktop reports dsh_windows_only gracefully on non-win32 platforms', async () => {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
  try {
    const detected = await findDshAdapterDesktop();
    assert.deepEqual(detected, { state: { status: 'unavailable', reason: 'dsh_windows_only' } });
  } finally {
    if (original) Object.defineProperty(process, 'platform', original);
  }
});

function inspectWorkspaceProfile(profile, cwd) {
  return inspectAgentExistingProfile({
    profile,
    profileFiles: [join(profile, 'settings.json'), join(profile, 'login.json')],
    cwd,
    workspaceConfigDirectory: '.adapter',
    workspaceFiles: ['settings.json'],
    allowLocalReader: true,
  });
}

test('Windows separates profile ACL verdicts from failed checks', { skip: process.platform !== 'win32' }, async (t) => {
  const replies = [
    [null, 'profile_not_private'],
    [null, 'workspace_unsafe'],
    [Object.assign(new Error('timed out'), { code: null, killed: true, signal: 'SIGTERM' }), ''],
    [Object.assign(new Error('cannot start'), { code: 'ENOENT' }), ''],
    [null, 'unrecognized result'],
  ];
  const exec = t.mock.method(childProcess, 'execFile', (_command, _args, _options, callback) => {
    queueMicrotask(() => callback(...replies.shift()));
    return {};
  });
  syncBuiltinESMExports();
  try {
    const outcomes = [];
    while (replies.length) outcomes.push(await inspectWorkspaceProfile('profile', 'workspace'));
    assert.deepEqual(outcomes, [
      'profile_not_private',
      'workspace_unsafe',
      'profile_acl_probe_timeout',
      'profile_acl_probe_failed',
      'profile_acl_probe_failed',
    ]);
  } finally {
    exec.mock.restore();
    syncBuiltinESMExports();
  }
});

test(
  'Windows local group SID resolution caches the local group result',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const exec = t.mock.method(childProcess, 'execFile', (_command, _args, _options, callback) => {
      queueMicrotask(() => callback(null, 'S-1-5-21-1-2-3-1001', ''));
      return {};
    });
    syncBuiltinESMExports();
    try {
      assert.equal(await resolveWin32LocalGroupSid('S1-2-Fixture-Group'), 'S-1-5-21-1-2-3-1001');
      assert.equal(await resolveWin32LocalGroupSid('s1-2-fixture-group'), 'S-1-5-21-1-2-3-1001');
      assert.equal(exec.mock.callCount(), 1);
    } finally {
      exec.mock.restore();
      syncBuiltinESMExports();
    }
  },
);

test(
  'Windows local group lookup rejects a user or an absent account',
  { skip: process.platform !== 'win32' },
  async () => {
    assert.equal(await resolveWin32LocalGroupSid(userInfo().username), null);
    assert.equal(await resolveWin32LocalGroupSid('Clowder.NoSuchLocalGroup'), null);
  },
);

test(
  'Windows existing-profile inspection passes a resolved group SID to the ACL probe',
  {
    skip: process.platform !== 'win32',
  },
  async (t) => {
    const requests = [];
    let call = 0;
    const exec = t.mock.method(childProcess, 'execFile', (_command, _args, _options, callback) => {
      call += 1;
      const result = {
        stdin: {
          on() {},
          end(body) {
            requests.push(JSON.parse(body));
          },
        },
      };
      queueMicrotask(() => callback(null, call === 1 ? 'S-1-5-21-1-2-3-1002' : 'profile_not_private', ''));
      return result;
    });
    syncBuiltinESMExports();
    try {
      assert.equal(
        await inspectAgentExistingProfile({
          profile: 'profile',
          profileFiles: [],
          cwd: 'workspace',
          workspaceConfigDirectory: '.adapter',
          workspaceFiles: [],
          allowLocalReader: true,
          localReadOnlyGroup: 'S1-2-ACL-Fixture',
        }),
        'profile_not_private',
      );
      assert.equal(requests[0]?.localReadOnlyGroupSid, 'S-1-5-21-1-2-3-1002');
    } finally {
      exec.mock.restore();
      syncBuiltinESMExports();
    }
  },
);

test('POSIX refuses a linked workspace settings directory', { skip: process.platform === 'win32' }, async (t) => {
  const parent = await realpath(process.env.RUNNER_TEMP ?? tmpdir());
  const root = await mkdtemp(join(parent, 'claude-profile-owner-'));
  const previousHome = process.env.HOME;
  process.env.HOME = root;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    return rm(root, { recursive: true, force: true });
  });
  assert.equal(homedir(), root);
  const profile = join(root, 'profile');
  const workspace = join(root, 'workspace');
  const empty = join(root, 'empty');
  await Promise.all([mkdir(profile, { mode: 0o700 }), mkdir(workspace), mkdir(empty)]);
  assert.equal(await inspectWorkspaceProfile(profile, workspace), 'user,project,local');
  await symlink(empty, join(workspace, '.adapter'));
  assert.equal(await inspectWorkspaceProfile(profile, workspace), 'workspace_unsafe');
});
