import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { basename, join, posix, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PREWARM_MARKER, RELEASE, WIN_CODE_SIGN_SHA512 } from './prewarm-win-codesign.mjs';

const DEFAULT_ELECTRON_MIRROR = 'https://github.com/electron/electron/releases/download/';
const versionPattern = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

function assertVersion(value) {
  if (!versionPattern.test(value || '')) throw new Error(`Invalid version: ${value ?? '(missing)'}`);
  return value;
}

export function electronFileName(version) {
  return `electron-v${assertVersion(version)}-win32-x64.zip`;
}

export function electronDownloadUrl(version, env = process.env) {
  const mirror = (
    env.ELECTRON_MIRROR ||
    env.npm_config_electron_mirror ||
    env.NPM_CONFIG_ELECTRON_MIRROR ||
    DEFAULT_ELECTRON_MIRROR
  ).replace(/\/+$/, '');
  const customDir = (
    env.ELECTRON_CUSTOM_DIR ||
    env.npm_config_electron_custom_dir ||
    env.NPM_CONFIG_ELECTRON_CUSTOM_DIR ||
    `v${version}`
  )
    .replace(/\{\{\s*version\s*\}\}/g, version)
    .replace(/^\/+|\/+$/g, '');
  return `${mirror}/${customDir}/${electronFileName(version)}`;
}

// Matches @electron/get's Cache.getCacheDirectory(): remove search/hash and
// replace the artifact path with its directory before hashing the URL.
export function electronCacheKeyForUrl(downloadUrl) {
  const parsed = new URL(downloadUrl);
  parsed.pathname = posix.dirname(parsed.pathname || '/electron');
  parsed.search = '';
  parsed.hash = '';
  return createHash('sha256').update(parsed.toString()).digest('hex');
}

export function electronCacheKey(version, env = process.env) {
  return electronCacheKeyForUrl(electronDownloadUrl(version, env));
}

export function sha256File(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

function readChecksums(file) {
  if (!file) return null;
  if (!existsSync(file)) return null;
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(`Invalid checksums file ${file}: ${error.message}`);
  }
  return parsed;
}

function tarExecutable() {
  return process.env.TAR_EXE || (process.platform === 'win32' ? 'tar.exe' : 'tar');
}

function verifyZipStructure(zipPath, version) {
  let entries;
  try {
    entries = execFileSync(tarExecutable(), ['-tf', zipPath], {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true,
    }).split(/\r?\n/);
  } catch (error) {
    throw new Error(`Electron archive is not a readable zip: ${error.message}`);
  }
  if (!entries.includes('electron.exe') || !entries.includes('version')) {
    throw new Error('Electron archive is missing electron.exe or version');
  }
  let actualVersion;
  try {
    actualVersion = execFileSync(tarExecutable(), ['-xOf', zipPath, 'version'], {
      encoding: 'utf8',
      windowsHide: true,
    }).trim();
  } catch (error) {
    throw new Error(`Could not read Electron archive version: ${error.message}`);
  }
  if (actualVersion !== version) {
    throw new Error(`Electron archive version mismatch: expected ${version}, got ${actualVersion}`);
  }
}

export function verifyElectronArchive({ version, zipPath, checksumsPath, env = process.env }) {
  assertVersion(version);
  if (!existsSync(zipPath)) throw new Error(`Electron archive is missing: ${zipPath}`);
  const checksums = readChecksums(checksumsPath);
  const expected = checksums ? checksums.electron : null;
  if (checksums && !expected) {
    throw new Error(`checksums.json has no electron entry: ${checksumsPath}`);
  }
  const sizeBytes = statSync(zipPath).size;
  const sha256 = sha256File(zipPath);
  if (expected) {
    if (expected.version && expected.version !== version) {
      throw new Error(`Electron checksum version mismatch: expected ${version}, got ${expected.version}`);
    }
    if (expected.file && expected.file !== basename(zipPath)) {
      throw new Error(`Electron checksum file mismatch: expected ${expected.file}, got ${basename(zipPath)}`);
    }
    if (expected.sizeBytes !== undefined && Number(expected.sizeBytes) !== sizeBytes) {
      throw new Error(`Electron archive size mismatch: expected ${expected.sizeBytes}, got ${sizeBytes}`);
    }
    if (String(expected.sha256 || '').toLowerCase() !== sha256) {
      throw new Error(`Electron archive SHA-256 mismatch: expected ${expected.sha256}, got ${sha256}`);
    }
  }
  verifyZipStructure(zipPath, version);
  const key = electronCacheKey(version, env);
  return {
    version,
    file: basename(zipPath),
    sizeBytes,
    sha256,
    cacheKey: key,
    cacheRelativePath: `${key}\\${basename(zipPath)}`,
    checksumSource: expected ? 'checksums.json' : 'zip-structure',
  };
}

export function seedElectronArchive({ version, zipPath, cacheRoot, checksumsPath, env = process.env }) {
  const verified = verifyElectronArchive({ version, zipPath, checksumsPath, env });
  const targetDir = join(cacheRoot, verified.cacheKey);
  const target = join(targetDir, verified.file);
  mkdirSync(targetDir, { recursive: true });
  if (existsSync(target) && statSync(target).size === verified.sizeBytes && sha256File(target) === verified.sha256) {
    return { ...verified, seeded: false, cachePath: target };
  }
  const temporary = join(targetDir, `.${verified.file}.${process.pid}.${Date.now()}.tmp`);
  try {
    copyFileSync(zipPath, temporary);
    if (sha256File(temporary) !== verified.sha256) throw new Error('Seeded Electron archive failed verification');
    if (existsSync(target)) rmSync(target, { force: true });
    renameSync(temporary, target);
  } finally {
    rmSync(temporary, { force: true });
  }
  return { ...verified, seeded: true, cachePath: target };
}

function parseOptions(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    if (!argument.startsWith('--')) throw new Error(`Unexpected argument: ${argument}`);
    const value = argv[++index];
    if (!value || value.startsWith('--')) throw new Error(`Missing value for ${argument}`);
    options[argument.slice(2)] = value;
  }
  return options;
}

function printHelp() {
  process.stdout.write(
    [
      'Usage: node offline-cache.mjs <command> [options]',
      '  electron-key --version <version>',
      '  verify-electron --version <version> --zip <file> [--checksums <file>]',
      '  seed-electron --version <version> --zip <file> --cache-root <dir> [--checksums <file>]',
      '  win-codesign-info',
      '',
    ].join('\n'),
  );
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const [command, ...argv] = process.argv.slice(2);
    const options = parseOptions(argv);
    if (command === 'electron-key') {
      process.stdout.write(`${electronCacheKey(assertVersion(options.version))}\n`);
    } else if (command === 'verify-electron') {
      const result = verifyElectronArchive({
        version: assertVersion(options.version),
        zipPath: resolve(options.zip),
        checksumsPath: options.checksums ? resolve(options.checksums) : undefined,
      });
      process.stdout.write(`${JSON.stringify(result)}\n`);
    } else if (command === 'seed-electron') {
      if (!options['cache-root']) throw new Error('--cache-root is required');
      const result = seedElectronArchive({
        version: assertVersion(options.version),
        zipPath: resolve(options.zip),
        cacheRoot: resolve(options['cache-root']),
        checksumsPath: options.checksums ? resolve(options.checksums) : undefined,
      });
      process.stdout.write(`${JSON.stringify(result)}\n`);
    } else if (command === 'win-codesign-info') {
      process.stdout.write(
        `${JSON.stringify({ release: RELEASE, sha512: WIN_CODE_SIGN_SHA512, marker: PREWARM_MARKER })}\n`,
      );
    } else if (command === '--help' || command === '-h' || command === undefined) {
      printHelp();
    } else {
      throw new Error(`Unknown command: ${command}`);
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
