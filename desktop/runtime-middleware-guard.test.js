const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const {
  assertArchiveIdentity,
  assertNodeIdentity,
  assertRedisIdentity,
  parseRedisVersion,
  resolveElectronVersion,
  smokeRedis,
  validateMiddlewareLock,
} = require('./scripts/runtime-middleware-guard.mjs');

const lock = JSON.parse(fs.readFileSync(path.join(__dirname, 'runtime-middleware.json'), 'utf8'));
const guard = path.join(__dirname, 'scripts/runtime-middleware-guard.mjs');
const windows = process.platform === 'win32';

test('runtime middleware lock is complete, pinned, and never uses releases/latest', () => {
  const validated = validateMiddlewareLock(lock);
  assert.equal(validated.redis.version, '8.12.2');
  assert.equal(validated.redis.minMajor, 7);
  assert.equal(validated.redis.releaseTag, '8.12.2');
  assert.equal(validated.redis.archiveFile, 'Redis-8.12.2-Windows-x64-msys2.zip');
  assert.match(validated.redis.downloadUrl, /\/releases\/download\/8\.12\.2\//);
  assert.doesNotMatch(validated.redis.downloadUrl, /releases\/latest/);
  assert.equal(validated.redis.binarySha256.length, 64);
  assert.equal(validated.redis.archiveSha256.length, 64);
  assert.equal(validated.node.minMajor, 24);
  assert.equal(validated.electron.lockFile, 'desktop/package-lock.json');
  assert.throws(
    () =>
      validateMiddlewareLock({
        ...lock,
        redis: { ...lock.redis, downloadUrl: 'https://github.com/org/repo/releases/latest/download/x.zip' },
      }),
    /releases\/latest/,
  );
});

test('Redis identity gate rejects the stale 5.x version and any wrong hash', () => {
  const accepted = assertRedisIdentity(lock, {
    version: '8.12.2',
    major: 8,
    sha256: lock.redis.binarySha256,
  });
  assert.equal(accepted.version, '8.12.2');
  assert.throws(
    () => assertRedisIdentity(lock, { version: '5.0.14.1', major: 5, sha256: lock.redis.binarySha256 }),
    /5\.0\.14\.1.*!= locked 8\.12\.2.*major 5 < minMajor 7/,
  );
  assert.throws(() => assertRedisIdentity(lock, { version: '8.12.2', major: 8, sha256: 'c'.repeat(64) }), /SHA-256/);
  assert.deepEqual(parseRedisVersion('Redis server v=8.12.2 sha=00000000:0 malloc=libc bits=64'), {
    version: '8.12.2',
    major: 8,
  });
  assert.deepEqual(parseRedisVersion('Redis server v=5.0.14.1 sha=00000000:0 malloc=libc bits=64'), {
    version: '5.0.14.1',
    major: 5,
  });
});

test('Redis archive gate rejects wrong bytes or a wrong archive hash', () => {
  assert.deepEqual(
    assertArchiveIdentity(lock, {
      file: lock.redis.archiveFile,
      bytes: lock.redis.archiveBytes,
      sha256: lock.redis.archiveSha256,
    }),
    { file: lock.redis.archiveFile, bytes: lock.redis.archiveBytes, sha256: lock.redis.archiveSha256 },
  );
  assert.throws(
    () =>
      assertArchiveIdentity(lock, {
        file: lock.redis.archiveFile,
        bytes: lock.redis.archiveBytes,
        sha256: 'd'.repeat(64),
      }),
    /SHA-256/,
  );
});

test('Node gate requires the build-machine major and the locked minimum major', () => {
  assert.deepEqual(assertNodeIdentity(lock, { version: '24.16.0', major: 24, sha256: 'e'.repeat(64) }, 'v24.16.0'), {
    version: '24.16.0',
    minMajor: 24,
    sha256: 'e'.repeat(64),
  });
  assert.throws(
    () => assertNodeIdentity(lock, { version: '22.12.0', major: 22, sha256: 'e'.repeat(64) }, 'v24.16.0'),
    /major 22 < minMajor 24.*major 22 != build-machine major 24/,
  );
});

test('Electron gate uses the package-lock version and rejects an installed mismatch', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'middleware-electron-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'desktop'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'desktop/package-lock.json'),
    JSON.stringify({
      packages: { '': { devDependencies: { electron: '35.7.5' } }, 'node_modules/electron': { version: '35.7.5' } },
    }),
  );
  const installed = path.join(root, 'desktop/node_modules/electron/package.json');
  fs.mkdirSync(path.dirname(installed), { recursive: true });
  fs.writeFileSync(installed, JSON.stringify({ version: '35.7.5' }));
  assert.equal(resolveElectronVersion(lock, root, installed), '35.7.5');
  fs.writeFileSync(installed, JSON.stringify({ version: '34.0.0' }));
  assert.throws(() => resolveElectronVersion(lock, root, installed), /Installed Electron 34\.0\.0 != locked 35\.7\.5/);
  assert.throws(() => resolveElectronVersion(lock, root, path.join(root, 'missing.json')), /missing/);
});

test('guard CLI exits non-zero with a clear error for an unverifiable Redis binary', { skip: !windows }, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'middleware-cli-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fake = path.join(root, 'redis-server.exe');
  fs.copyFileSync(path.join(process.env.SystemRoot, 'System32', 'whoami.exe'), fake);
  const result = spawnSync(
    process.execPath,
    [guard, 'verify-binary', '--lock', path.join(__dirname, 'runtime-middleware.json'), '--binary', fake],
    { encoding: 'utf8', windowsHide: true, timeout: 15000 },
  );
  assert.notEqual(result.status, 0);
  assert.match(`${result.stdout}\n${result.stderr}`, /redis-server|Could not parse/i);
});

test('guard CLI deterministically rejects a stale Redis 5.0.14.1 executable', { skip: !windows }, (t) => {
  const csc = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe';
  if (!fs.existsSync(csc)) return t.skip('csc.exe is not available');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'middleware-old-redis-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, 'old.cs');
  const fake = path.join(root, 'redis-server.exe');
  fs.writeFileSync(
    source,
    'using System; class OldRedis { static int Main(string[] args) { Console.WriteLine("Redis server v=5.0.14.1 sha=00000000:0 malloc=libc bits=64"); return 0; } }',
  );
  const compiled = spawnSync(csc, ['/nologo', '/target:exe', `/out:${fake}`, source], {
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(compiled.status, 0, compiled.stdout + compiled.stderr);
  const result = spawnSync(
    process.execPath,
    [guard, 'verify-binary', '--lock', path.join(__dirname, 'runtime-middleware.json'), '--binary', fake],
    { encoding: 'utf8', windowsHide: true, timeout: 15000 },
  );
  assert.notEqual(result.status, 0);
  assert.match(`${result.stdout}\n${result.stderr}`, /5\.0\.14\.1.*minMajor 7/);
});

test(
  'real Redis smoke verifies PING and the duplicate --save policy',
  { skip: !windows || !process.env.CAT_CAFE_REDIS_BINARY },
  async () => {
    const result = await smokeRedis(lock, process.env.CAT_CAFE_REDIS_BINARY);
    assert.equal(result.ping, 'PONG');
    assert.equal(result.save, '3600 1 300 100 60 10000');
    assert.equal(result.version, '8.12.2');
  },
);
