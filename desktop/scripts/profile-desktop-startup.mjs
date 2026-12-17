import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isStartupProgramPath } from '../api-startup-read-ahead.mjs';
import { withFrozenDependencyResolution } from './frozen-dependency-resolution.mjs';

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  if ([3001, 3002, 3003, 3004, 6399].includes(port)) return freePort();
  return port;
}

function collectManifest(frozenRoot, profileRoot) {
  const urls = JSON.parse(fs.readFileSync(path.join(profileRoot, 'files.json'), 'utf8'));
  const temporaryApi = path.join(profileRoot, 'app/packages/api');
  const files = new Map();
  let excludedFiles = 0;
  for (const url of urls) {
    const file = fs.realpathSync(fileURLToPath(url));
    let relative;
    if (file.startsWith(temporaryApi + path.sep))
      relative = path.join('packages/api', path.relative(temporaryApi, file));
    else {
      const original = path.relative(frozenRoot, file);
      if (original.startsWith('..') || path.isAbsolute(original))
        throw new Error('Startup trace escaped the frozen program tree');
      const [layout, ...parts] = original.split(path.sep);
      if (!['dependencies', 'api', 'web', 'mcp-server'].includes(layout))
        throw new Error('Unknown frozen program layout');
      relative = path.join(layout === 'dependencies' ? 'node_modules' : `packages/${layout}`, ...parts);
    }
    if (!/\.(?:[cm]?js|json)$/.test(relative)) throw new Error('Non-program input in startup trace');
    relative = relative.split(path.sep).join('/');
    // A complete trace may include shipped source helpers. Hints intentionally
    // cover only dist and dependency programs; share the runtime's exact policy.
    if (!isStartupProgramPath(relative)) {
      excludedFiles++;
      continue;
    }
    files.set(relative, fs.statSync(file).size);
  }
  if (!files.size || files.size > 2048 || [...files.values()].reduce((sum, size) => sum + size, 0) > 64 * 1024 * 1024)
    throw new Error('Startup trace exceeds its read budget');
  return {
    version: 1,
    excludedFiles,
    entrySha256: createHash('sha256')
      .update(fs.readFileSync(path.join(frozenRoot, 'api/dist/index.desktop.js')))
      .digest('hex'),
    files: [...files].sort(([a], [b]) => a.localeCompare(b, 'en')).map(([relative, bytes]) => ({ relative, bytes })),
  };
}

const PROFILE_CLEANUP_ATTEMPTS = 3;

/**
 * Remove a managed scratch tree without letting a transient Windows file lock
 * turn a successful packaging run into a failure. Callers keep the returned
 * path when removal fails so the leftover can be reclaimed later.
 */
async function cleanupManagedProfileRoot(profileRoot, { removeDirectory, retryDelayMs }) {
  let lastError;
  for (let attempt = 1; attempt <= PROFILE_CLEANUP_ATTEMPTS; attempt += 1) {
    try {
      removeDirectory(profileRoot, { recursive: true, force: true });
      return { removed: true, attempts: attempt };
    } catch (error) {
      lastError = error;
      if (attempt < PROFILE_CLEANUP_ATTEMPTS && retryDelayMs > 0)
        await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    }
  }
  return {
    removed: false,
    attempts: PROFILE_CLEANUP_ATTEMPTS,
    ...(typeof lastError?.code === 'string' ? { errorCode: lastError.code } : {}),
  };
}

/**
 * Build-time only: no client credentials, model calls, Redis or UI are started.
 * A managed scratch tree is removed as soon as its trace has been captured, so
 * repeated builds cannot accumulate temporary profiles under the system temp
 * directory. Callers that must inspect the tree (tests, evidence collection)
 * either pass `profileRoot` or opt in with `retainProfileRoot`.
 * `removeDirectory` / `cleanupRetryDelayMs` are test seams for cleanup failures.
 */
export async function profileDesktopStartup(
  sourceRoot,
  frozenRoot,
  {
    profileRoot,
    timeoutMs = 90000,
    retainProfileRoot = false,
    removeDirectory = fs.rmSync,
    cleanupRetryDelayMs = 100,
  } = {},
) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 90000)
    throw new Error('Invalid profile deadline');
  sourceRoot = fs.realpathSync(sourceRoot);
  frozenRoot = fs.realpathSync(frozenRoot);
  // Only the path this call invents is ours to remove; a caller-supplied root is
  // evidence that outlives the build, and tests assert on its contents.
  const managedProfileRoot = profileRoot === undefined && !retainProfileRoot;
  // A fresh installed project must not inherit the surrounding source Git repo.
  profileRoot ??= path.join(os.tmpdir(), `clowder-startup-profile-${randomUUID()}`);
  profileRoot = path.resolve(profileRoot);
  if (fs.existsSync(profileRoot)) throw new Error('Preserve previous startup profile evidence');
  fs.mkdirSync(profileRoot);
  profileRoot = fs.realpathSync(profileRoot);
  const ports = new Set();
  while (ports.size < 3) ports.add(await freePort());
  const [frontendPort, apiPort, redisPort] = ports;
  const options = path.join(profileRoot, 'options.json');
  fs.writeFileSync(
    options,
    JSON.stringify({ sourceRoot, frozenRoot, profileRoot, frontendPort, apiPort, redisPort, timeoutMs }),
  );
  const env = {};
  for (const key of ['PATH', 'Path', 'SystemRoot', 'WINDIR', 'COMSPEC', 'PATHEXT', 'TEMP', 'TMP'])
    if (process.env[key]) env[key] = process.env[key];
  const logPath = path.join(profileRoot, 'build.log');
  const log = fs.openSync(logPath, 'wx');
  try {
    await withFrozenDependencyResolution(
      frozenRoot,
      () =>
        new Promise((resolve, reject) => {
          const child = spawn(
            process.execPath,
            [fileURLToPath(new URL('./profile-desktop-startup-runner.cjs', import.meta.url)), options],
            {
              env,
              stdio: ['ignore', log, log],
              windowsHide: true,
            },
          );
          child.once('error', reject);
          child.once('exit', (code, signal) => {
            if (code === 0) return resolve();
            // This isolated build child has no client credentials. Keep the
            // bounded failure in CI output as well as its retained source log.
            const detail = fs.readFileSync(logPath, 'utf8').slice(-8000);
            reject(new Error(`Frozen startup profile failed (${code}, ${signal}); log=${logPath}\n${detail}`));
          });
        }),
    );
  } finally {
    fs.closeSync(log);
  }
  const manifest = path.join(frozenRoot, 'api/dist/.startup-read-ahead.json');
  let contents;
  try {
    contents = collectManifest(frozenRoot, profileRoot);
    fs.writeFileSync(manifest, JSON.stringify(contents));
  } catch (error) {
    // Failures before the manifest exists keep the tree because build.log is the
    // only copy of the failing trace; the error must point at it.
    if (error instanceof Error) error.message += `\nStartup profile retained for inspection: ${profileRoot}`;
    throw error;
  }
  const receipt = {
    manifest,
    profileRoot: managedProfileRoot ? null : profileRoot,
    apiPort,
    files: contents.files.length,
    bytes: contents.files.reduce((sum, file) => sum + file.bytes, 0),
  };
  if (!managedProfileRoot) return receipt;
  // The manifest is the shipped artifact. Try to remove the managed scratch
  // tree, but a locked file must not fail packaging: keep the path in the
  // receipt so the leftover can be reclaimed later.
  const cleanup = await cleanupManagedProfileRoot(profileRoot, {
    removeDirectory,
    retryDelayMs: cleanupRetryDelayMs,
  });
  return {
    ...receipt,
    profileRoot: cleanup.removed ? null : profileRoot,
    profileCleanup: cleanup,
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]))
  console.log(JSON.stringify(await profileDesktopStartup(process.argv[2], process.argv[3])));
