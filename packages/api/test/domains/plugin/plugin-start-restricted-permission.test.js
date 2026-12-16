/**
 * Regression for DEF-011/012: a builtin plugin that declares a skill used to fail startup with a
 * bare `ERR_ACCESS_DENIED` whenever the Host's fs-write fence was narrower than full fs.write.
 * Node's permission model refuses `fs.symlink` (needed to publish provider skill mounts) unless
 * fs.write is unrestricted, so that optional projection must degrade instead of stranding the
 * runtime. The child below reproduces the exact fence UAT starts the API under.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { safeErrorProjection } from '../../../dist/domains/plugin/diagnostics/safe-error-projection.js';

const API_DIST = fileURLToPath(new URL('../../../dist', import.meta.url));
const FIXTURE = fileURLToPath(new URL('./fixtures/plugin-start-permission.fixture.mjs', import.meta.url));

function permissionEnvironment(run) {
  const env = {
    ...process.env,
    NODE_OPTIONS: '',
    HOME: join(run, 'home'),
    USERPROFILE: join(run, 'home'),
    TEMP: join(run, 'tmp'),
    TMP: join(run, 'tmp'),
    CAT_CAFE_CONFIG_ROOT: join(run, 'state/project'),
    CAT_CAFE_WORKSPACE_ROOT: join(run, 'state/project'),
    CAT_CAFE_DATA_DIR: join(run, 'state/project/.cat-cafe'),
    CAT_CAFE_DISABLE_SHARED_STATE_PREFLIGHT: '1',
    LOG_DIR: join(run, 'tmp/logs'),
    AUDIT_LOG_DIR: join(run, 'tmp/audit'),
    EVIDENCE_DB: join(run, 'tmp/evidence.sqlite'),
    EVENT_MEMORY_DB: join(run, 'tmp/event-memory.sqlite'),
    UPLOAD_DIR: join(run, 'tmp/uploads'),
    TRANSCRIPT_DATA_DIR: join(run, 'tmp/transcripts'),
    CLI_RAW_ARCHIVE_DIR: join(run, 'tmp/cli-raw-archive'),
    CONNECTOR_MEDIA_DIR: join(run, 'tmp/connector-media'),
    API_DIST,
    PERMISSION_RUN: run,
  };
  return env;
}

function runFixture(run, timeoutMs = 30_000) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        '--permission',
        '--allow-fs-read=*',
        `--allow-fs-write=${run}/*`,
        '--allow-addons',
        '--allow-worker',
        '--allow-child-process',
        FIXTURE,
      ],
      { env: permissionEnvironment(run), stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`fixture timed out after ${timeoutMs}ms\n${stdout}\n${stderr}`));
    }, timeoutMs);
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

test('a permission-model denial keeps the real message and system detail without arbitrary text', () => {
  const permission = Object.assign(new Error('fs.symlink API requires full fs.read and fs.write permissions.'), {
    code: 'ERR_ACCESS_DENIED',
    syscall: 'symlink',
    path: 'G:\\run\\state\\project\\.claude\\skills\\persistent-skill',
    errno: -4092,
  });
  const projected = safeErrorProjection(permission);
  assert.equal(projected.origin, 'unverified');
  assert.equal(projected.code, 'ERR_ACCESS_DENIED');
  assert.equal(projected.message, 'fs.symlink API requires full fs.read and fs.write permissions.');
  assert.equal(projected.syscall, 'symlink');
  assert.equal(projected.path, 'G:\\run\\state\\project\\.claude\\skills\\persistent-skill');
  assert.equal(projected.errno, -4092);

  const deniedPath = '\\\\?\\G:\\run\\state\\agent\\profile';
  const mkdirDenied = Object.assign(
    new Error('Access to this API has been restricted. Use --allow-fs-write to manage permissions.'),
    { code: 'ERR_ACCESS_DENIED', permission: 'FileSystemWrite', resource: deniedPath },
  );
  assert.equal(safeErrorProjection(mkdirDenied).permission, 'FileSystemWrite');
  assert.equal(safeErrorProjection(mkdirDenied).path, deniedPath);
  assert.equal(safeErrorProjection(Object.assign(mkdirDenied, { resource: 'FAKE_DEF011_SECRET' })).path, undefined);

  const spoofed = Object.assign(new Error('token=FAKE_DEF011_SECRET'), { code: 'ERR_ACCESS_DENIED' });
  assert.equal(safeErrorProjection(spoofed).message, undefined, 'only the fixed Node permission text is kept');
  assert.doesNotMatch(JSON.stringify(safeErrorProjection(spoofed)), /FAKE_DEF011_SECRET/);

  const system = Object.assign(new Error('ENOENT: no such file or directory, open G:\\run\\x'), {
    code: 'ENOENT',
    syscall: 'open',
    path: 'G:\\run\\x',
    errno: -4058,
  });
  assert.deepEqual((({ syscall, path, errno }) => ({ syscall, path, errno }))(safeErrorProjection(system)), {
    syscall: 'open',
    path: 'G:\\run\\x',
    errno: -4058,
  });

  const windowsFrame = new Error('windows frame');
  windowsFrame.stack = 'Error: windows frame\n    at Object.<anonymous> (G:\\run\\plugin.js:3:4)';
  assert.deepEqual(safeErrorProjection(windowsFrame).at, ['G:\\run\\plugin.js:3:4']);

  // Node's internal errors bracket the code in the stack header (`Error [ERR_X]: ...`), which
  // still has to yield the throw site rather than silently dropping every frame.
  const nodeStyle = new Error('fs.symlink API requires full fs.read and fs.write permissions.');
  nodeStyle.code = 'ERR_ACCESS_DENIED';
  nodeStyle.stack =
    'Error [ERR_ACCESS_DENIED]: fs.symlink API requires full fs.read and fs.write permissions.\n' +
    '    at Module.symlink (node:internal/fs/promises:997:11)\n' +
    '    at G:\\run\\plugin-start.js:12:3';
  assert.deepEqual(safeErrorProjection(nodeStyle).at, [
    'node:internal/fs/promises:997:11',
    'G:\\run\\plugin-start.js:12:3',
  ]);
});

test('declared skill publication degrades instead of failing plugin activation under the UAT fs-write fence', async (t) => {
  if (Number(process.versions.node.split('.')[0]) < 24) {
    t.skip('the --permission fence requires Node 24 in this suite');
    return;
  }
  const run = await mkdtemp(join(tmpdir(), 'cat-cafe-plugin-permission-'));
  t.after(() => rm(run, { recursive: true, force: true }));
  await mkdir(join(run, 'state/project'), { recursive: true });
  await mkdir(join(run, 'home'), { recursive: true });
  await mkdir(join(run, 'tmp/logs'), { recursive: true });
  const { code, stdout, stderr } = await runFixture(run);
  assert.equal(code, 0, `skill activation failed under the fence\nstdout:\n${stdout}\nstderr:\n${stderr}`);
  assert.match(stdout, /SKILL_ACTIVATION_DEGRADED_OK ERR_ACCESS_DENIED/);
});
