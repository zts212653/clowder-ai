import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { agentAdapterDetection } from '../dist/domains/plugin/declared/agent-adapter/agent-adapter-contract.js';
import {
  approvedLocalContentArchives,
  resolveApprovedAgentArchive,
} from '../dist/domains/plugin/declared/agent-adapter-archive-identity.js';
import {
  canonicalPackageContentDigestSync,
  createUnixProviderHostScope,
  hardenPrivateDirectory,
  isPrivateDirectorySecure,
  launchPlatformAgentAdapterProcess,
} from '../dist/domains/plugin/declared/agent-adapter-native/agent-adapter-platform-process.js';
import { claudeNativeWorkspaceSettings } from '../dist/domains/plugin/declared/agent-adapter-native/agent-adapter-claude-native-acl.js';
import { scopedCodexExecDigest } from '../dist/domains/plugin/declared/agent-adapter-official-clients.js';
import { findDesktop } from '../dist/domains/plugin/declared/official-dsh-adapter.js';

test('agentAdapterDetection schema accepts optional reason field', () => {
  const ready = agentAdapterDetection.parse({ status: 'ready', version: '2.4.4' });
  assert.equal(ready.status, 'ready');
  assert.equal(ready.reason, undefined);

  const blocked = agentAdapterDetection.parse({ status: 'unavailable', reason: 'dsh_windows_only' });
  assert.equal(blocked.status, 'unavailable');
  assert.equal(blocked.reason, 'dsh_windows_only');
});

test('canonicalPackageContentDigest is identical across identical directory copies and sensitive to content changes', async () => {
  const rootA = await mkdtemp(join(tmpdir(), 'pkg-digest-a-'));
  const rootB = await mkdtemp(join(tmpdir(), 'pkg-digest-b-'));
  try {
    await mkdir(join(rootA, 'src'), { recursive: true });
    await writeFile(join(rootA, 'package.json'), '{"name":"demo","version":"1.0.0"}\n', 'utf8');
    await writeFile(join(rootA, 'src', 'index.mjs'), 'export default 1;\n', 'utf8');

    // Create files in reverse order in rootB.
    await mkdir(join(rootB, 'src'), { recursive: true });
    await writeFile(join(rootB, 'src', 'index.mjs'), 'export default 1;\n', 'utf8');
    await writeFile(join(rootB, 'package.json'), '{"name":"demo","version":"1.0.0"}\n', 'utf8');

    const asyncA = canonicalPackageContentDigestSync(rootA);
    const asyncB = canonicalPackageContentDigestSync(rootB);
    assert.ok(asyncA.startsWith('sha512-'));
    assert.equal(asyncA, asyncB);

    await writeFile(join(rootB, 'src', 'index.mjs'), 'export default 2;\n', 'utf8');
    const changed = canonicalPackageContentDigestSync(rootB);
    assert.notEqual(changed, asyncA);
  } finally {
    await rm(rootA, { recursive: true, force: true });
    await rm(rootB, { recursive: true, force: true });
  }
});

test('native archive identity requires matching unpacked content and plugin owner', () => {
  const ref = { pluginId: 'official.agent-codex', contributionId: 'codex' };
  const contentDigest = 'sha512-test-cross-zlib-content-digest==';

  const knownArchive = scopedCodexExecDigest;
  approvedLocalContentArchives.set(contentDigest, { pluginId: ref.pluginId, archiveDigest: knownArchive });
  try {
    assert.equal(resolveApprovedAgentArchive(ref.pluginId, 'sha512-other-zlib==', contentDigest), knownArchive);
    assert.equal(
      resolveApprovedAgentArchive('official.agent-agy', 'sha512-other-zlib==', contentDigest),
      'sha512-other-zlib==',
    );
  } finally {
    approvedLocalContentArchives.delete(contentDigest);
  }
});

test('launchPlatformAgentAdapterProcess captures stderr non-destructively on unix scope failure', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'unix-host-')));
  const scope = createUnixProviderHostScope({
    execution: {
      invocationId: 'inv-unix-1',
      userId: 'user-1',
      threadId: 'thread-1',
      catId: 'cat-1',
      startedAt: Date.now(),
    },
    dataDir: dir,
  });
  try {
    hardenPrivateDirectory(dir);
    assert.equal(isPrivateDirectorySecure([dir]), true);

    const host = await scope.take();
    const failures = [];
    const childProc = launchPlatformAgentAdapterProcess(
      host,
      {
        command: process.execPath,
        args: ['-e', 'process.stderr.write("fatal: config broken\\n"); process.exit(2);'],
        cwd: dir,
        env: { ...process.env },
      },
      {
        enforceJobAbsent: false,
        onFailure: (detail) => failures.push(detail),
      },
    );

    const stderrChunks = [];
    childProc.stderr.on('data', (chunk) => stderrChunks.push(String(chunk)));
    let exitStatus;
    for await (const status of childProc.exit) {
      exitStatus = status;
    }
    assert.equal(exitStatus?.code, 2);
    assert.equal(failures.length, 1);
    assert.match(failures[0].message, /config broken/);
    assert.match(stderrChunks.join(''), /config broken/);
  } finally {
    await scope.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('findDshAdapterDesktop reports dsh_windows_only gracefully on non-win32 platforms', async () => {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
  try {
    const detected = await findDesktop();
    assert.deepEqual(detected, { state: { status: 'unavailable', reason: 'dsh_windows_only' } });
  } finally {
    if (original) Object.defineProperty(process, 'platform', original);
  }
});

test(
  'POSIX Claude refuses a workspace settings directory redirected by a symlink',
  { skip: process.platform === 'win32' },
  async (t) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'claude-profile-owner-')));
    t.after(() => rm(root, { recursive: true, force: true }));
    t.mock.method(process, 'env', process.env);
    const profile = join(root, 'profile');
    const workspace = join(root, 'workspace');
    const outside = join(root, 'outside');
    await mkdir(profile, { mode: 0o700 });
    await mkdir(workspace);
    await mkdir(outside);
    assert.equal(await claudeNativeWorkspaceSettings(profile, workspace, true), 'user,project,local');
    await symlink(outside, join(workspace, '.claude'));
    assert.equal(await claudeNativeWorkspaceSettings(profile, workspace, true), 'workspace_unsafe');
  },
);
