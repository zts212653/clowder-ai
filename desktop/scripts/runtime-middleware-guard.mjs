import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SHA256 = /^[a-f0-9]{64}$/i;
const SEMVER = /^\d+\.\d+\.\d+$/;
const SAVE_PAIRS = [
  ['3600', '1'],
  ['300', '100'],
  ['60', '10000'],
];

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
}

function hashFile(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

export function parseRedisVersion(output) {
  const match = /Redis server v=(\d+)\.(\d+)\.(\d+)(?:\.(\d+))?/i.exec(String(output));
  if (!match) throw new Error(`Could not parse Redis server version from: ${String(output).trim()}`);
  const version = match[4] ? `${match[1]}.${match[2]}.${match[3]}.${match[4]}` : `${match[1]}.${match[2]}.${match[3]}`;
  return { version, major: Number(match[1]) };
}

export function normalizeNodeVersion(output) {
  const value = String(output).trim().replace(/^v/i, '');
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(value);
  if (!match) throw new Error(`Could not parse Node.js version from: ${String(output).trim()}`);
  return { version: `${match[1]}.${match[2]}.${match[3]}`, major: Number(match[1]) };
}

export function validateMiddlewareLock(lock) {
  assert(lock && typeof lock === 'object', 'runtime-middleware.json must be an object');
  assert(lock.schemaVersion === 1, 'runtime-middleware.json schemaVersion must be 1');
  const redis = lock.redis;
  assert(redis && typeof redis === 'object', 'runtime-middleware.json redis is required');
  assert(SEMVER.test(String(redis.version)), 'redis.version must be a three-part version');
  assert(Number.isInteger(redis.minMajor) && redis.minMajor >= 1, 'redis.minMajor must be a positive integer');
  assert(Number(redis.version.split('.')[0]) >= redis.minMajor, 'redis.version must satisfy redis.minMajor');
  assert(
    typeof redis.releaseTag === 'string' && redis.releaseTag && !/latest/i.test(redis.releaseTag),
    'redis.releaseTag must be a fixed tag',
  );
  assert(
    typeof redis.archiveFile === 'string' && redis.archiveFile.endsWith('.zip') && !/[\\/]/.test(redis.archiveFile),
    'redis.archiveFile must be a zip basename',
  );
  assert(Number.isSafeInteger(redis.archiveBytes) && redis.archiveBytes > 0, 'redis.archiveBytes must be positive');
  assert(SHA256.test(String(redis.archiveSha256)), 'redis.archiveSha256 must be a SHA-256 hex digest');
  assert(SHA256.test(String(redis.binarySha256)), 'redis.binarySha256 must be a SHA-256 hex digest');
  assert(
    typeof redis.binaryPath === 'string' && redis.binaryPath.endsWith('redis-server.exe'),
    'redis.binaryPath must name redis-server.exe',
  );
  assert(!redis.binaryPath.split('/').includes('..'), 'redis.binaryPath must stay inside the archive');
  assert(
    typeof redis.downloadUrl === 'string' && /^https:\/\//.test(redis.downloadUrl),
    'redis.downloadUrl must be HTTPS',
  );
  assert(!/\/releases\/latest(?:\/|$)/i.test(redis.downloadUrl), 'redis.downloadUrl must not use /releases/latest');
  assert(
    redis.downloadUrl.includes(`/releases/download/${redis.releaseTag}/`) &&
      redis.downloadUrl.endsWith(`/${redis.archiveFile}`),
    'redis.downloadUrl must point at the locked release tag and archive file',
  );
  const node = lock.node;
  assert(node && Number.isInteger(node.minMajor) && node.minMajor >= 1, 'node.minMajor must be a positive integer');
  assert(typeof node.versionRule === 'string' && node.versionRule.length > 0, 'node.versionRule is required');
  if (node.archiveFile !== undefined || node.archiveSha256 !== undefined || node.version !== undefined) {
    assert(
      typeof node.version === 'string' && /^\d+\.\d+\.\d+$/.test(node.version),
      'node.version must be a three-part version',
    );
    assert(
      typeof node.releaseTag === 'string' && node.releaseTag === `v${node.version}`,
      'node.releaseTag must match node.version',
    );
    assert(
      typeof node.archiveFile === 'string' && node.archiveFile === `node-v${node.version}-win-x64.zip`,
      'node.archiveFile must name the locked Node zip',
    );
    assert(Number.isSafeInteger(node.archiveBytes) && node.archiveBytes > 0, 'node.archiveBytes must be positive');
    assert(SHA256.test(String(node.archiveSha256)), 'node.archiveSha256 must be a SHA-256 hex digest');
    assert(
      typeof node.downloadUrl === 'string' &&
        node.downloadUrl === `https://nodejs.org/dist/v${node.version}/${node.archiveFile}`,
      'node.downloadUrl must point at the locked Node release',
    );
  }
  const electron = lock.electron;
  assert(electron && typeof electron.package === 'string' && electron.package, 'electron.package is required');
  assert(
    typeof electron.lockFile === 'string' && electron.lockFile.endsWith('package-lock.json'),
    'electron.lockFile must name package-lock.json',
  );
  return lock;
}

export function readMiddlewareLock(lockPath) {
  return validateMiddlewareLock(readJson(lockPath));
}

export function assertRedisIdentity(lock, actual) {
  const redis = lock.redis;
  const issues = [];
  if (String(actual.version).toLowerCase() !== redis.version.toLowerCase()) {
    issues.push(`version ${actual.version} != locked ${redis.version}`);
  }
  if (Number(actual.major) < redis.minMajor) {
    issues.push(`major ${actual.major} < minMajor ${redis.minMajor}`);
  }
  if (String(actual.sha256).toLowerCase() !== redis.binarySha256.toLowerCase()) {
    issues.push(`SHA-256 ${actual.sha256} != locked ${redis.binarySha256}`);
  }
  if (issues.length > 0) {
    throw new Error(`Redis middleware gate rejected this binary: ${issues.join('; ')}`);
  }
  return {
    version: redis.version,
    minMajor: redis.minMajor,
    binarySha256: String(actual.sha256).toLowerCase(),
  };
}

function readRedisVersion(binaryPath) {
  const result = spawnSync(binaryPath, ['--version'], {
    encoding: 'utf8',
    timeout: 15000,
    windowsHide: true,
  });
  const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`.trim();
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`redis-server --version failed (exit ${result.status}): ${output}`);
  }
  return parseRedisVersion(output);
}

export function verifyRedisBinary(lock, binaryPath) {
  assert(fs.existsSync(binaryPath), `Redis binary is missing: ${binaryPath}`);
  const parsed = readRedisVersion(binaryPath);
  return assertRedisIdentity(lock, {
    version: parsed.version,
    major: parsed.major,
    sha256: hashFile(binaryPath),
  });
}

export function assertArchiveIdentity(lock, actual) {
  const redis = lock.redis;
  const issues = [];
  if (Number(actual.bytes) !== redis.archiveBytes) {
    issues.push(`bytes ${actual.bytes} != locked ${redis.archiveBytes}`);
  }
  if (String(actual.sha256).toLowerCase() !== redis.archiveSha256.toLowerCase()) {
    issues.push(`SHA-256 ${actual.sha256} != locked ${redis.archiveSha256}`);
  }
  if (issues.length > 0) {
    throw new Error(`Redis archive gate rejected ${actual.file ?? 'archive'}: ${issues.join('; ')}`);
  }
  return {
    file: redis.archiveFile,
    bytes: redis.archiveBytes,
    sha256: redis.archiveSha256,
  };
}

export function verifyArchiveFile(lock, archivePath) {
  assert(fs.existsSync(archivePath), `Redis archive is missing: ${archivePath}`);
  assert(
    path.basename(archivePath) === lock.redis.archiveFile,
    `Redis archive filename must be ${lock.redis.archiveFile}`,
  );
  return assertArchiveIdentity(lock, {
    file: archivePath,
    bytes: fs.statSync(archivePath).size,
    sha256: hashFile(archivePath),
  });
}

export function assertNodeIdentity(lock, actual, buildNodeVersion) {
  const build = normalizeNodeVersion(buildNodeVersion);
  const issues = [];
  if (actual.major < lock.node.minMajor) {
    issues.push(`major ${actual.major} < minMajor ${lock.node.minMajor}`);
  }
  if (actual.major !== build.major) {
    issues.push(`major ${actual.major} != build-machine major ${build.major}`);
  }
  if (issues.length > 0) {
    throw new Error(`Node middleware gate rejected this runtime: ${issues.join('; ')}`);
  }
  return {
    version: actual.version,
    minMajor: lock.node.minMajor,
    sha256: String(actual.sha256).toLowerCase(),
  };
}

export function verifyNodeBinary(lock, nodeExe, buildNodeVersion) {
  assert(fs.existsSync(nodeExe), `Bundled Node.js is missing: ${nodeExe}`);
  const result = spawnSync(nodeExe, ['--version'], { encoding: 'utf8', timeout: 15000, windowsHide: true });
  if (result.status !== 0) throw new Error(`Bundled Node.js --version failed: ${result.stderr ?? result.stdout}`);
  const parsed = normalizeNodeVersion(result.stdout);
  return assertNodeIdentity(lock, { ...parsed, sha256: hashFile(nodeExe) }, buildNodeVersion);
}

export function resolveElectronVersion(lock, projectRoot, installedPath, allowMissing = false) {
  const lockPath = path.join(projectRoot, lock.electron.lockFile);
  assert(fs.existsSync(lockPath), `Electron lock file is missing: ${lockPath}`);
  const lockFile = readJson(lockPath);
  const declared = lockFile.packages?.['']?.devDependencies?.[lock.electron.package];
  const resolved = lockFile.packages?.[`node_modules/${lock.electron.package}`]?.version;
  assert(typeof declared === 'string' && declared, `Electron must be declared in ${lock.electron.lockFile}`);
  assert(typeof resolved === 'string' && resolved, `Electron must be resolved in ${lock.electron.lockFile}`);
  assert(declared === resolved, `Electron declaration ${declared} != locked ${resolved}`);
  if (installedPath) {
    if (!fs.existsSync(installedPath) && !allowMissing) {
      throw new Error(`Installed Electron package is missing: ${installedPath}`);
    }
    if (fs.existsSync(installedPath)) {
      const installed = readJson(installedPath).version;
      assert(installed === resolved, `Installed Electron ${installed} != locked ${resolved}`);
    }
  }
  return resolved;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function waitForPort(port, child, output, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Redis exited before accepting connections (exit ${child.exitCode}): ${output()}`);
    }
    try {
      await new Promise((resolve, reject) => {
        const socket = net.connect({ port, host: '127.0.0.1' });
        socket.setTimeout(1000);
        socket.once('connect', () => {
          socket.destroy();
          resolve();
        });
        socket.once('timeout', () => {
          socket.destroy();
          reject(new Error('timeout'));
        });
        socket.once('error', reject);
      });
      return;
    } catch {
      await sleep(100);
    }
  }
  throw new Error(`Redis did not accept connections on port ${port}: ${output()}`);
}

function sendRedisCommand(port, command, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ port, host: '127.0.0.1' });
    let data = '';
    let settled = false;
    let quietTimer;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(quietTimer);
      clearTimeout(hardTimer);
      socket.destroy();
      resolve(data);
    };
    const fail = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(quietTimer);
      clearTimeout(hardTimer);
      socket.destroy();
      reject(error);
    };
    const hardTimer = setTimeout(() => {
      if (command.startsWith('SHUTDOWN')) finish();
      else fail(new Error(`Redis command timed out: ${command}`));
    }, timeoutMs);
    socket.setTimeout(timeoutMs);
    socket.on('data', (chunk) => {
      data += chunk.toString('utf8');
      if (command === 'PING' && data.includes('+PONG')) {
        finish();
        return;
      }
      clearTimeout(quietTimer);
      quietTimer = setTimeout(finish, 100);
    });
    socket.once('timeout', () => {
      if (command.startsWith('SHUTDOWN')) finish();
      else fail(new Error(`Redis command timed out: ${command}`));
    });
    socket.once('error', (error) => {
      if (command.startsWith('SHUTDOWN')) {
        finish();
      } else {
        fail(error);
      }
    });
    socket.once('end', finish);
    socket.once('close', finish);
    socket.once('connect', () => socket.write(`${command}\r\n`));
  });
}

export async function smokeRedis(lock, binaryPath, options = {}) {
  const startedAt = Date.now();
  const identity = verifyRedisBinary(lock, binaryPath);
  const port = options.port ?? (await freePort());
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clowder-redis-smoke-'));
  const args = [
    '--port',
    String(port),
    '--bind',
    '127.0.0.1',
    '--dir',
    workDir,
    '--save',
    '3600',
    '1',
    '--save',
    '300',
    '100',
    '--save',
    '60',
    '10000',
    '--appendonly',
    'no',
    '--maxclients',
    '512',
    '--protected-mode',
    'no',
  ];
  let output = '';
  const child = spawn(binaryPath, args, {
    cwd: path.dirname(binaryPath),
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (chunk) => {
    output = (output + chunk.toString('utf8')).slice(-20000);
  });
  child.stderr.on('data', (chunk) => {
    output = (output + chunk.toString('utf8')).slice(-20000);
  });
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  try {
    await waitForPort(port, child, () => output);
    const ping = await sendRedisCommand(port, 'PING');
    if (!ping.includes('+PONG')) throw new Error(`Redis PING did not return PONG: ${ping.trim()}`);
    const save = await sendRedisCommand(port, 'CONFIG GET save');
    for (const [seconds, changes] of SAVE_PAIRS) {
      if (!save.includes(`${seconds} ${changes}`)) {
        throw new Error(`Redis CONFIG GET save missing "${seconds} ${changes}": ${save.trim()}`);
      }
    }
    try {
      await sendRedisCommand(port, 'SHUTDOWN NOSAVE', 2000);
    } catch {
      // A successful SHUTDOWN closes the socket without a reply.
    }
    const stopped = await Promise.race([exited, sleep(5000).then(() => null)]);
    if (!stopped) {
      child.kill();
      await Promise.race([exited, sleep(3000)]);
    }
    return {
      ...identity,
      port,
      ping: 'PONG',
      save: SAVE_PAIRS.map(([seconds, changes]) => `${seconds} ${changes}`).join(' '),
      elapsedMs: Date.now() - startedAt,
    };
  } finally {
    if (child.exitCode === null) {
      child.kill();
      await Promise.race([exited, sleep(3000)]);
    }
    fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}

function parseArgs(argv) {
  const command = argv[0];
  const options = {};
  for (let index = 1; index < argv.length; index++) {
    const arg = argv[index];
    if (!arg.startsWith('--')) continue;
    const key = arg.slice(2);
    const next = argv[index + 1];
    if (next !== undefined && !next.startsWith('--')) {
      options[key] = next;
      index++;
    } else {
      options[key] = true;
    }
  }
  return { command, options };
}

async function main() {
  const { command, options } = parseArgs(process.argv.slice(2));
  const lockPath = options.lock ?? path.join(process.cwd(), 'desktop', 'runtime-middleware.json');
  const lock = readMiddlewareLock(lockPath);
  let result;
  switch (command) {
    case 'verify-lock':
      result = { ok: true, lock: path.resolve(lockPath), redis: lock.redis.version, nodeMinMajor: lock.node.minMajor };
      break;
    case 'verify-binary':
      result = { ok: true, ...verifyRedisBinary(lock, options.binary) };
      break;
    case 'verify-archive':
      result = { ok: true, ...verifyArchiveFile(lock, options.archive) };
      break;
    case 'verify-node':
      result = { ok: true, ...verifyNodeBinary(lock, options.node, options['build-node']) };
      break;
    case 'verify-electron':
      result = {
        ok: true,
        version: resolveElectronVersion(
          lock,
          options['project-root'] ?? process.cwd(),
          options.installed,
          options['allow-missing'] === true,
        ),
      };
      break;
    case 'smoke':
      result = {
        ok: true,
        ...(await smokeRedis(lock, options.binary, { port: options.port ? Number(options.port) : undefined })),
      };
      break;
    default:
      throw new Error(
        'Usage: runtime-middleware-guard.mjs <verify-lock|verify-binary|verify-archive|verify-node|verify-electron|smoke> [options]',
      );
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}

export { hashFile, readJson, SAVE_PAIRS };
