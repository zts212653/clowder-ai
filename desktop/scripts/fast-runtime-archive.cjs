'use strict';

// Shared safe-archive primitives for the A/B fast-runtime slots and the
// release CLI. Archives are untrusted input: only regular files and
// directories below the documented runtime tree are accepted, every path is
// re-derived below the caller-provided root, and tar itself is loaded only
// from a trusted node/npm installation (never from a downloaded payload).

const crypto = require('node:crypto');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');

const RUNTIME_PACKAGES = Object.freeze(['api', 'web', 'mcp-server']);
const RUNTIME_DIRS = Object.freeze(RUNTIME_PACKAGES.map((name) => `packages/${name}`));
const MAX_ARCHIVE_ENTRIES = 200_000;
const MAX_EXTRACTED_BYTES = 8 * 1024 * 1024 * 1024;
const MAX_RELATIVE_PATH = 1024;

const fail = (code, message) => Object.assign(new Error(message), { code });

function trustedNpmCli(installRoot) {
  const execDir = path.dirname(process.execPath);
  const candidates = [];
  if (installRoot) {
    candidates.push(path.join(path.resolve(installRoot), 'node', 'node_modules', 'npm', 'bin', 'npm-cli.js'));
  }
  candidates.push(
    path.join(execDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(execDir, 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(execDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  );
  return candidates;
}

function resolveTar({ installRoot } = {}) {
  for (const candidate of new Set(trustedNpmCli(installRoot))) {
    if (!fs.existsSync(candidate)) continue;
    try {
      const tar = createRequire(candidate)('tar');
      if (tar && ['c', 'x', 't'].every((method) => typeof tar[method] === 'function')) return tar;
    } catch {}
  }
  throw fail('TAR_UNAVAILABLE', 'No trusted node/npm tar implementation was found');
}

function assertAssetName(value, label = 'assetName') {
  if (typeof value !== 'string' || !value || value.length > 255) {
    throw fail('INVALID_ASSET_NAME', `Invalid ${label}`);
  }
  if (value === '.' || value === '..' || /[\\/:*?"<>|\r\n\0]/.test(value)) {
    throw fail('INVALID_ASSET_NAME', `Invalid ${label}`);
  }
  return value;
}

function normalizeArchivePath(raw) {
  if (typeof raw !== 'string' || !raw || raw.length > MAX_RELATIVE_PATH) {
    throw fail('UNSAFE_ARCHIVE_PATH', 'Unsafe archive path');
  }
  if (/[\0\r\n\\]/.test(raw)) throw fail('UNSAFE_ARCHIVE_PATH', `Unsafe archive path: ${raw}`);
  let value = raw;
  while (value.startsWith('./')) value = value.slice(2);
  if (value === '.' || value === '') return '';
  if (value.startsWith('/') || /^[A-Za-z]:/.test(value)) {
    throw fail('UNSAFE_ARCHIVE_PATH', `Archive entry is absolute: ${raw}`);
  }
  // tar.c emits directory entries without a trailing slash; tolerate one.
  const segments = value.replace(/\/$/, '').split('/');
  const normalized = [];
  for (const segment of segments) {
    if (segment === '' || segment === '.' || /[:<>|?*"]|[. ]$/.test(segment)) {
      throw fail('UNSAFE_ARCHIVE_PATH', `Archive entry has an illegal path segment: ${raw}`);
    }
    if (segment === '..') throw fail('UNSAFE_ARCHIVE_PATH', `Archive entry escapes the runtime directory: ${raw}`);
    normalized.push(segment);
  }
  const result = normalized.join('/');
  if (!result || result.length > MAX_RELATIVE_PATH) {
    throw fail('UNSAFE_ARCHIVE_PATH', `Unsafe archive path: ${raw}`);
  }
  return result;
}

function isAllowedRuntimePath(relativePath) {
  if (!relativePath) return false;
  if (relativePath === 'packages' || relativePath === 'node_modules') return true;
  if (relativePath.startsWith('node_modules/')) return true;
  return relativePath.startsWith('packages/') && RUNTIME_PACKAGES.includes(relativePath.split('/')[1]);
}

// One open per file: the hash and the size come from the same read pass, so a
// separate stat() would only add a second path lookup and could disagree with
// the bytes that were actually hashed.
function fileSha256Sync(file, buffer) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    let read;
    let bytes = 0;
    do {
      read = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (read > 0) {
        hash.update(buffer.subarray(0, read));
        bytes += read;
      }
    } while (read > 0);
    return { sha256: hash.digest('hex'), bytes };
  } finally {
    fs.closeSync(fd);
  }
}

function fileSha256(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(file);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function readArchiveEntries(archive, tar) {
  return new Promise((resolve, reject) => {
    const seen = new Set();
    const entries = [];
    let admissionError;
    let bytes = 0;
    tar
      .t({
        file: archive,
        strict: true,
        onReadEntry: (entry) => {
          try {
            if (!['File', 'Directory'].includes(entry.type)) {
              throw fail('UNSAFE_ARCHIVE_ENTRY', `Unsupported archive entry type: ${entry.type}`);
            }
            const relativePath = normalizeArchivePath(entry.path);
            if (!relativePath) return;
            if (!isAllowedRuntimePath(relativePath)) {
              throw fail('UNSAFE_ARCHIVE_ENTRY', `Unsupported runtime archive path: ${relativePath}`);
            }
            const key = relativePath.toLowerCase();
            if (seen.has(key)) throw fail('UNSAFE_ARCHIVE_ENTRY', `Duplicate runtime archive path: ${relativePath}`);
            seen.add(key);
            if (entries.length >= MAX_ARCHIVE_ENTRIES) {
              throw fail('ARCHIVE_TOO_LARGE', 'Runtime archive has too many entries');
            }
            if (entry.type === 'File') {
              if (!Number.isSafeInteger(entry.size) || entry.size < 0) {
                throw fail('UNSAFE_ARCHIVE_ENTRY', `Invalid archive entry size: ${relativePath}`);
              }
              bytes += entry.size;
              if (bytes > MAX_EXTRACTED_BYTES) {
                throw fail('ARCHIVE_TOO_LARGE', 'Runtime archive expands beyond the safety limit');
              }
            }
            entries.push({ path: relativePath, type: entry.type, size: entry.type === 'File' ? entry.size : 0 });
          } catch (error) {
            admissionError ??= error;
          }
        },
      })
      .then(
        () => {
          if (admissionError) reject(admissionError);
          else if (!entries.length) reject(fail('EMPTY_ARCHIVE', 'Runtime archive is empty'));
          else resolve({ entries, bytes });
        },
        (error) => {
          // A hostile header can make tar fail before the listing completes; the
          // admission error is the actionable reason and still fails closed.
          reject(admissionError ?? error);
        },
      );
  });
}

function walkTree(root) {
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  const files = [];
  const dirs = [];
  const pending = [{ absolute: path.resolve(root), relative: '' }];
  while (pending.length) {
    const current = pending.pop();
    for (const entry of fs.readdirSync(current.absolute, { withFileTypes: true })) {
      const absolute = path.join(current.absolute, entry.name);
      const relative = current.relative ? `${current.relative}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) throw fail('UNSAFE_RUNTIME_TREE', `Runtime tree contains a link: ${relative}`);
      if (entry.isDirectory()) {
        dirs.push(relative);
        pending.push({ absolute, relative });
      } else if (entry.isFile()) {
        const { sha256, bytes } = fileSha256Sync(absolute, buffer);
        files.push({ path: relative, size: bytes, sha256 });
      } else {
        throw fail('UNSAFE_RUNTIME_TREE', `Runtime tree contains an unsupported entry: ${relative}`);
      }
    }
  }
  files.sort((a, b) => a.path.localeCompare(b.path));
  dirs.sort((a, b) => a.localeCompare(b));
  return { files, dirs, bytes: files.reduce((total, file) => total + file.size, 0) };
}

function hashInventory(inventory) {
  const canonical = JSON.stringify({
    files: inventory.files.map(({ path: file, size, sha256 }) => ({ path: file, size, sha256 })),
    dirs: inventory.dirs,
  });
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

function assertNoLinks(root) {
  const pending = [path.resolve(root)];
  while (pending.length) {
    const current = pending.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const absolute = path.join(current, entry.name);
      if (entry.isSymbolicLink()) {
        throw fail('UNSAFE_RUNTIME_TREE', `Runtime payload contains a link: ${path.relative(root, absolute)}`);
      }
      if (entry.isDirectory()) pending.push(absolute);
      else if (!entry.isFile()) {
        throw fail('UNSAFE_RUNTIME_TREE', `Runtime payload contains an unsupported entry: ${entry.name}`);
      }
    }
  }
}

function assertRuntimeTree(root) {
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (entry.isSymbolicLink() || !entry.isDirectory() || !['packages', 'node_modules'].includes(entry.name)) {
      throw fail('UNSAFE_RUNTIME_TREE', `Unsupported runtime root entry: ${entry.name}`);
    }
  }
  const packagesRoot = path.join(root, 'packages');
  if (fs.existsSync(packagesRoot)) {
    for (const entry of fs.readdirSync(packagesRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || !RUNTIME_PACKAGES.includes(entry.name)) {
        throw fail('UNSAFE_RUNTIME_TREE', `Unsupported runtime package: ${entry.name}`);
      }
    }
  }
  for (const directory of RUNTIME_DIRS) {
    const absolute = path.join(root, ...directory.split('/'));
    if (!fs.existsSync(absolute) || !fs.lstatSync(absolute).isDirectory()) {
      throw fail('INCOMPLETE_RUNTIME', `Runtime archive is incomplete: ${directory} is missing`);
    }
  }
  return walkTree(root);
}

async function extractRuntimeArchive({ archive, destination, tar, expectedSha256 }) {
  const listing = await readArchiveEntries(archive, tar);
  fs.mkdirSync(destination, { recursive: true });
  const input = fs.createReadStream(archive);
  const hash = crypto.createHash('sha256');
  input.on('data', (chunk) => hash.update(chunk));
  await pipeline(
    input,
    tar.x({
      cwd: destination,
      strict: true,
      preservePaths: false,
      filter: (entryPath, entry) => {
        const relativePath = normalizeArchivePath(entryPath);
        if (!relativePath) return false;
        if (!['File', 'Directory'].includes(entry.type) || !isAllowedRuntimePath(relativePath)) {
          throw fail('UNSAFE_ARCHIVE_ENTRY', `Unsupported archive entry: ${relativePath}`);
        }
        return true;
      },
    }),
  );
  if (expectedSha256 && hash.digest('hex') !== expectedSha256) {
    throw fail('ARCHIVE_CHECKSUM_MISMATCH', 'Runtime archive changed during extraction');
  }
  return { ...listing, tree: assertRuntimeTree(destination) };
}

function validateEntryFile(root, entry) {
  const relativePath = normalizeArchivePath(entry);
  if (!isAllowedRuntimePath(relativePath)) throw fail('INVALID_ENTRY', `Unsupported runtime entry: ${entry}`);
  const absolute = path.join(root, ...relativePath.split('/'));
  let stat;
  try {
    stat = fs.lstatSync(absolute);
  } catch {
    throw fail('INCOMPLETE_RUNTIME', `Runtime entry is missing: ${relativePath}`);
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw fail('INCOMPLETE_RUNTIME', `Runtime entry is not a regular file: ${relativePath}`);
  }
  if (stat.size <= 0) throw fail('INCOMPLETE_RUNTIME', `Runtime entry is empty: ${relativePath}`);
  return relativePath;
}

async function createFastRuntimeArchive({ runtimeDir, file, tar, includeNodeModules = true }) {
  const root = path.resolve(runtimeDir);
  let rootStat;
  try {
    rootStat = fs.lstatSync(root);
  } catch {
    throw fail('RUNTIME_DIR_MISSING', `Runtime directory does not exist: ${root}`);
  }
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw fail('RUNTIME_DIR_MISSING', `Runtime directory is not a plain directory: ${root}`);
  }
  const entries = [...RUNTIME_DIRS];
  const assertPlainDirectory = (absolute, label) => {
    let stat;
    try {
      stat = fs.lstatSync(absolute);
    } catch {
      throw fail('INCOMPLETE_RUNTIME', `Runtime directory is incomplete: ${label} is missing`);
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw fail('UNSAFE_RUNTIME_TREE', `Runtime directory is not a plain directory: ${label}`);
    }
  };
  for (const directory of RUNTIME_DIRS) assertPlainDirectory(path.join(root, ...directory.split('/')), directory);
  const nodeModules = path.join(root, 'node_modules');
  if (includeNodeModules && fs.existsSync(nodeModules)) {
    assertPlainDirectory(nodeModules, 'node_modules');
    entries.push('node_modules');
  }
  const output = path.resolve(file);
  if (fs.existsSync(output)) throw fail('OUTPUT_EXISTS', `Archive output already exists: ${output}`);
  for (const entry of entries) assertNoLinks(path.join(root, ...entry.split('/')));
  fs.mkdirSync(path.dirname(output), { recursive: true });
  const temporary = `${output}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  try {
    await tar.c({ file: temporary, cwd: root, portable: true, gzip: { level: 9 }, jobs: 1, follow: false }, entries);
    const listing = await readArchiveEntries(temporary, tar);
    if (fs.existsSync(output)) throw fail('OUTPUT_EXISTS', `Archive output already exists: ${output}`);
    fs.renameSync(temporary, output);
    return {
      archive: output,
      bytes: fs.statSync(output).size,
      entries: listing.entries.length,
      expandedBytes: listing.bytes,
    };
  } finally {
    try {
      if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
    } catch {}
  }
}

module.exports = {
  RUNTIME_DIRS,
  MAX_EXTRACTED_BYTES,
  resolveTar,
  assertAssetName,
  normalizeArchivePath,
  isAllowedRuntimePath,
  fileSha256,
  extractRuntimeArchive,
  walkTree,
  hashInventory,
  validateEntryFile,
  createFastRuntimeArchive,
};
