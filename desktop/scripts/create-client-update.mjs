#!/usr/bin/env node

// Release helper for the two-track client updater.
//
// It writes a standard update-manifest.json for GitHub Releases or a generic
// static mirror. A fast-runtime archive is only produced when --runtime-dir is
// given; otherwise the manifest publishes a single full-installer track.
// Outputs are never overwritten.

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import clientPolicy from '../client-update-policy.js';
import updateChecker from '../update-checker.js';
import archiveTools from './fast-runtime-archive.cjs';

const { compareSemver, parseVersion } = updateChecker;
const { resolveTar, assertAssetName, fileSha256, validateEntryFile, createFastRuntimeArchive } = archiveTools;

const DEFAULT_ENTRY = 'packages/api/dist/index.js';
const REQUIRED_RUNTIME_FILES = Object.freeze(['packages/web/.next/BUILD_ID', 'packages/mcp-server/dist/index.js']);
const DEPLOY_DIRS = Object.freeze(['api', 'dependencies', 'mcp-server', 'web']);
const BUILD_COMMITS = Object.freeze(['api/dist/.build-commit', 'web/.next/.build-commit']);
const CHANNELS = new Set(['stable', 'beta']);
const MAX_INSTALLER_BYTES = 4 * 1024 * 1024 * 1024;
const { isPrivateUpdateHost, MAX_MANIFEST_BYTES } = clientPolicy;
const MANIFEST_NAME = 'update-manifest.json';

const OPTIONS = {
  'runtime-dir': { type: 'string' },
  installer: { type: 'string' },
  'out-dir': { type: 'string' },
  version: { type: 'string' },
  channel: { type: 'string' },
  'release-notes': { type: 'string' },
  'release-notes-file': { type: 'string' },
  'published-at': { type: 'string' },
  'base-url': { type: 'string' },
  'runtime-url': { type: 'string' },
  'installer-url': { type: 'string' },
  platform: { type: 'string' },
  arch: { type: 'string' },
  'min-shell': { type: 'string' },
  'max-shell': { type: 'string' },
  entry: { type: 'string' },
  'runtime-name': { type: 'string' },
  'installer-name': { type: 'string' },
  'copy-installer': { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
};

function usage() {
  return `Usage:
  node desktop/scripts/create-client-update.mjs --installer <file> --out-dir <dir> \\
    --version <semver> --channel stable|beta --base-url <url> [options]

Options:
  --runtime-dir <dir>   Publish a fast-runtime track from a runtime tree
                        (packages/api, packages/web, packages/mcp-server) or a
                        bundled/deploy build (api, web, mcp-server, dependencies).
  --min-shell <semver>  Fast-runtime shell compatibility range (with --runtime-dir).
  --max-shell <semver>
  --entry <path>        Fast-runtime entry file (default ${DEFAULT_ENTRY}).
  --runtime-name <asset> --installer-name <asset> --installer-url <url> --runtime-url <url>
  --release-notes <text> | --release-notes-file <file>
  --published-at <ISO8601> --platform <name> --arch <name>
  --copy-installer      Copy the installer into --out-dir.
  --help`;
}

function parseCliArgs(argv) {
  return parseArgs({ args: argv, options: OPTIONS, strict: true, allowPositionals: false }).values;
}

function required(values, name) {
  const value = values[name];
  if (typeof value !== 'string' || !value.trim()) throw new Error(`Missing required option --${name}`);
  return value.trim();
}

function assertReleaseVersion(value, label) {
  if (typeof value !== 'string' || value.startsWith('v') || !parseVersion(value)) {
    throw new Error(`Invalid ${label}: expected a semver version without a "v" prefix`);
  }
  return value;
}

function resolvePlainDirectory(value, label, { create = false } = {}) {
  const resolved = path.resolve(value);
  let stat;
  try {
    stat = fs.lstatSync(resolved);
  } catch {
    if (!create) throw new Error(`${label} does not exist: ${resolved}`);
    fs.mkdirSync(resolved, { recursive: true });
    return resolved;
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error(`${label} must be a plain directory: ${resolved}`);
  }
  return resolved;
}

function resolveInstaller(value) {
  const file = path.resolve(value);
  let stat;
  try {
    stat = fs.lstatSync(file);
  } catch {
    throw new Error(`Installer does not exist: ${file}`);
  }
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`Installer must be a regular file: ${file}`);
  if (stat.size <= 0) throw new Error(`Installer is empty: ${file}`);
  if (stat.size > MAX_INSTALLER_BYTES) throw new Error(`Installer exceeds the ${MAX_INSTALLER_BYTES}-byte limit`);
  return { file, size: stat.size, assetName: assertAssetName(path.basename(file), 'installer asset name') };
}

function parseUpdateUrl(value, label, { directory = false } = {}) {
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`Invalid ${label}: ${value}`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`${label} must use https (http is only allowed for localhost or private networks)`);
  }
  if (parsed.username || parsed.password) throw new Error(`${label} must not embed credentials`);
  if (parsed.protocol === 'http:' && !isPrivateUpdateHost(parsed.hostname)) {
    throw new Error(`${label} must use https outside localhost or a private network`);
  }
  if (parsed.href.length > 2048 || parsed.hash || (directory && parsed.search)) {
    throw new Error(`${label} must be a valid update URL (max 2048 characters, no fragments or directory queries)`);
  }
  return parsed;
}

function assetUrl(baseUrl, assetName, label) {
  if (!baseUrl) throw new Error(`Provide --base-url or an explicit ${label}`);
  const directory = new URL(baseUrl.toString());
  if (!directory.pathname.endsWith('/')) directory.pathname += '/';
  // Append as an encoded segment so a '#' or '?' in an asset name cannot
  // silently change the published URL's query or fragment.
  directory.pathname += encodeURIComponent(assetName);
  return parseUpdateUrl(directory.toString(), label);
}

function readReleaseNotes(values) {
  const inline = values['release-notes'];
  const file = values['release-notes-file'];
  if (inline !== undefined && file !== undefined) {
    throw new Error('Use either --release-notes or --release-notes-file, not both');
  }
  if (file === undefined) return inline ?? '';
  const resolved = path.resolve(file);
  let stat;
  try {
    stat = fs.lstatSync(resolved);
  } catch {
    throw new Error(`Release notes file does not exist: ${resolved}`);
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error(`Release notes file must be a regular file: ${resolved}`);
  }
  if (stat.size > MAX_MANIFEST_BYTES) throw new Error('Manifest exceeds the 512 KiB limit');
  return fs.readFileSync(resolved, 'utf8');
}

function assertIsoTimestamp(value) {
  if (
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value) ||
    !Number.isFinite(Date.parse(value))
  ) {
    throw new Error(`Invalid publishedAt timestamp: ${value}`);
  }
  return value;
}

function requiredDeployFile(root, relative) {
  const absolute = path.join(root, ...relative.split('/'));
  let stat;
  try {
    stat = fs.lstatSync(absolute);
  } catch {
    throw new Error(`Deploy runtime is incomplete: ${relative} is missing`);
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size <= 0) {
    throw new Error(`Deploy runtime is incomplete: ${relative} must be a non-empty file`);
  }
  return absolute;
}

function readBuildCommit(root, relative) {
  const value = fs.readFileSync(requiredDeployFile(root, relative), 'utf8').trim();
  if (!/^[a-f0-9]{40}$/.test(value)) throw new Error(`Invalid build commit in ${relative}`);
  return value;
}

function assertDeployRuntime(dir) {
  // frozen-runtime-deploy.mjs records the source workspace here, never ship that path.
  const receipt = JSON.parse(fs.readFileSync(requiredDeployFile(dir, 'frozen-install.json'), 'utf8'));
  if (!/^[0-9a-f]{64}$/.test(receipt.lockHash)) throw new Error('Invalid frozen-install lockHash');
  const entries = fs
    .readdirSync(dir)
    .filter((name) => name !== 'frozen-install.json')
    .sort();
  if (entries.join(',') !== DEPLOY_DIRS.join(',')) {
    throw new Error(`runtime-dir deploy layout must contain exactly ${DEPLOY_DIRS.join(', ')}`);
  }
  for (const name of DEPLOY_DIRS) {
    const stat = fs.lstatSync(path.join(dir, name));
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new Error(`runtime-dir ${name} must be a plain directory`);
    }
    const lock = JSON.parse(fs.readFileSync(requiredDeployFile(dir, name + '/.runtime-lock.json'), 'utf8'));
    if (lock.lockHash !== receipt.lockHash) throw new Error('Mismatched runtime lockHash for ' + name);
  }
  requiredDeployFile(dir, 'api/dist/index.desktop.js');
  if (readBuildCommit(dir, BUILD_COMMITS[0]) !== readBuildCommit(dir, BUILD_COMMITS[1])) {
    throw new Error('API and Web .build-commit stamps must match');
  }
}

function runtimeLayout(dir) {
  const names = new Set(fs.readdirSync(dir));
  const hasPackages = names.has('packages');
  const hasDeploy = DEPLOY_DIRS.some((name) => names.has(name));
  if (hasPackages && hasDeploy) throw new Error('runtime-dir must not mix packages/ with a bundled/deploy layout');
  if (hasPackages) return 'packages';
  if (hasDeploy) return 'deploy';
  throw new Error('runtime-dir must be a runtime tree (packages/) or a bundled/deploy layout');
}

function copyPlainTree(from, to) {
  const stat = fs.lstatSync(from);
  if (stat.isSymbolicLink()) throw new Error(`Staged runtime must not contain links: ${from}`);
  if (stat.isDirectory()) {
    fs.mkdirSync(to);
    for (const name of fs.readdirSync(from)) copyPlainTree(path.join(from, name), path.join(to, name));
    return;
  }
  if (!stat.isFile()) throw new Error(`Staged runtime contains an unsupported entry: ${from}`);
  fs.copyFileSync(from, to);
}

function stageDeployRuntime(deployDir, stagingDir) {
  fs.mkdirSync(path.join(stagingDir, 'packages'));
  for (const name of ['api', 'web', 'mcp-server']) {
    copyPlainTree(path.join(deployDir, name), path.join(stagingDir, 'packages', name));
  }
  copyPlainTree(path.join(deployDir, 'dependencies'), path.join(stagingDir, 'node_modules'));
}

function resolveRuntime(values, version, platformKey, entryValue) {
  if (values['runtime-dir'] === undefined) {
    for (const name of ['min-shell', 'max-shell', 'runtime-url', 'runtime-name', 'entry']) {
      if (values[name] !== undefined) throw new Error(`--${name} requires --runtime-dir`);
    }
    return null;
  }
  const sourceDir = resolvePlainDirectory(required(values, 'runtime-dir'), 'runtime-dir');
  const layout = runtimeLayout(sourceDir);
  const entry = entryValue ?? DEFAULT_ENTRY;
  if (entry !== DEFAULT_ENTRY) throw new Error('Unsupported runtime entry');
  const minShellVersion = assertReleaseVersion(required(values, 'min-shell'), 'min-shell');
  const maxShellVersion = assertReleaseVersion(required(values, 'max-shell'), 'max-shell');
  if (compareSemver(minShellVersion, maxShellVersion) > 0) throw new Error('--min-shell must not exceed --max-shell');
  const common = {
    entry,
    minShellVersion,
    maxShellVersion,
    assetName: assertAssetName(
      values['runtime-name'] ?? `clowder-fast-runtime-${version}-${platformKey}.tar.gz`,
      'runtime asset name',
    ),
  };
  if (layout === 'deploy') {
    assertDeployRuntime(sourceDir);
    return { ...common, deployDir: sourceDir };
  }
  validateEntryFile(sourceDir, entry);
  for (const file of REQUIRED_RUNTIME_FILES) validateEntryFile(sourceDir, file);
  return { ...common, runtimeDir: sourceDir };
}

function assertDistinctOutputs(installer, runtime) {
  const names = [installer.assetName, runtime?.assetName].filter(Boolean);
  if (names.includes(MANIFEST_NAME)) throw new Error('Asset names must not collide with update-manifest.json');
  if (runtime && runtime.assetName === installer.assetName) {
    throw new Error('Runtime and installer asset names must differ');
  }
}

export async function run(argv) {
  const values = parseCliArgs(argv ?? []);
  if (values.help) {
    process.stdout.write(`${usage()}\n`);
    return null;
  }

  const version = assertReleaseVersion(required(values, 'version'), 'version');
  const channel = required(values, 'channel');
  if (channel === 'stable' && parseVersion(version).prerelease) throw new Error('Prereleases require --channel beta');
  if (!CHANNELS.has(channel)) throw new Error('--channel must be stable or beta');
  const platform = values.platform ?? process.platform;
  const arch = values.arch ?? process.arch;
  if (!/^[a-z0-9]{1,32}$/.test(platform) || !/^[a-z0-9]{1,32}$/.test(arch)) {
    throw new Error('--platform and --arch must be lowercase alphanumeric');
  }
  const platformKey = `${platform}-${arch}`;
  const outDir = resolvePlainDirectory(required(values, 'out-dir'), 'out-dir', { create: true });
  const installer = resolveInstaller(required(values, 'installer'));
  const runtime = resolveRuntime(values, version, platformKey, values.entry);
  if (values['installer-name'] !== undefined) {
    installer.assetName = assertAssetName(values['installer-name'], 'installer asset name');
  }
  if (platform === 'win32' && !installer.assetName.toLowerCase().endsWith('.exe'))
    throw new Error('Expected a .exe installer');
  if (runtime) {
    const relative = path.relative(runtime.deployDir ?? runtime.runtimeDir, outDir);
    if (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep)) {
      throw new Error('--out-dir must be outside --runtime-dir');
    }
  }
  if (runtime && !runtime.assetName.toLowerCase().endsWith('.tar.gz')) throw new Error('Expected a .tar.gz runtime');
  const copyInstaller = values['copy-installer'] === true;
  assertDistinctOutputs(installer, runtime);

  const baseUrl =
    values['base-url'] === undefined ? null : parseUpdateUrl(values['base-url'], 'base-url', { directory: true });
  const installerUrl =
    values['installer-url'] === undefined
      ? assetUrl(baseUrl, installer.assetName, 'installer URL via --installer-url')
      : parseUpdateUrl(values['installer-url'], 'installer URL');
  const runtimeUrl = !runtime
    ? null
    : values['runtime-url'] === undefined
      ? assetUrl(baseUrl, runtime.assetName, 'runtime URL via --runtime-url')
      : parseUpdateUrl(values['runtime-url'], 'runtime URL');
  if (
    runtimeUrl &&
    (runtimeUrl.origin !== installerUrl.origin || !runtimeUrl.pathname.toLowerCase().endsWith('.tar.gz'))
  ) {
    throw new Error('The runtime .tar.gz and installer must use the same origin');
  }
  if (baseUrl && installerUrl.origin !== baseUrl.origin) throw new Error('Assets must use the same origin as base-url');
  const publishedAt = assertIsoTimestamp(values['published-at'] ?? new Date().toISOString());
  const releaseNotes = readReleaseNotes(values);

  const manifestPath = path.join(outDir, MANIFEST_NAME);
  const archivePath = runtime ? path.join(outDir, runtime.assetName) : null;
  const installerAssetPath = copyInstaller ? path.join(outDir, installer.assetName) : installer.file;
  const copiesInstaller = copyInstaller && path.resolve(installerAssetPath) !== installer.file;
  for (const output of [manifestPath, archivePath, copiesInstaller ? installerAssetPath : null].filter(Boolean)) {
    if (fs.existsSync(output)) throw new Error(`Refusing to overwrite existing output: ${output}`);
  }

  let archive = null;
  if (runtime) {
    let stagingDir = null;
    try {
      let runtimeDir = runtime.runtimeDir;
      if (runtime.deployDir) {
        // Materialize the deploy layout as a real runtime tree so the existing
        // archive primitive stays the only path that writes the archive.
        stagingDir = fs.mkdtempSync(path.join(outDir, '.fast-runtime-staging-'));
        stageDeployRuntime(runtime.deployDir, stagingDir);
        validateEntryFile(stagingDir, runtime.entry);
        for (const file of REQUIRED_RUNTIME_FILES) validateEntryFile(stagingDir, file);
        requiredDeployFile(stagingDir, 'packages/api/dist/index.desktop.js');
        runtimeDir = stagingDir;
      }
      archive = await createFastRuntimeArchive({ runtimeDir, file: archivePath, tar: resolveTar() });
    } finally {
      if (stagingDir) fs.rmSync(stagingDir, { recursive: true, force: true, maxRetries: 3 });
    }
  }
  if (copiesInstaller) fs.copyFileSync(installer.file, installerAssetPath, fs.constants.COPYFILE_EXCL);
  const installerSha256 = await fileSha256(installerAssetPath);
  const installerSize = fs.statSync(installerAssetPath).size;
  const archiveSha256 = archive ? await fileSha256(archivePath) : null;

  const manifest = { version, publishedAt, releaseNotes, channel };
  if (runtime && archive) {
    manifest.fastRuntime = {
      [platformKey]: {
        minShellVersion: runtime.minShellVersion,
        maxShellVersion: runtime.maxShellVersion,
        url: runtimeUrl.toString(),
        sha256: archiveSha256,
        size: archive.bytes,
        assetName: runtime.assetName,
        entry: runtime.entry,
      },
    };
  }
  manifest.fullInstaller = {
    [platformKey]: {
      url: installerUrl.toString(),
      sha256: installerSha256,
      size: installerSize,
      assetName: installer.assetName,
    },
  };

  const contents = JSON.stringify(manifest, null, 2) + '\n';
  if (Buffer.byteLength(contents) > MAX_MANIFEST_BYTES) throw new Error('Manifest exceeds the 512 KiB limit');
  fs.writeFileSync(manifestPath, contents, { flag: 'wx' });

  const runtimeArchive =
    runtime && archive
      ? {
          path: archivePath,
          assetName: runtime.assetName,
          sha256: archiveSha256,
          size: archive.bytes,
        }
      : null;
  return {
    manifestPath,
    manifest,
    platformKey,
    runtimeArchive,
    installer: {
      path: installerAssetPath,
      assetName: installer.assetName,
      sha256: installerSha256,
      size: installerSize,
    },
  };
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (invokedDirectly) {
  run(process.argv.slice(2)).then(
    (result) => {
      if (result) process.stdout.write(`${JSON.stringify(result)}\n`);
    },
    (error) => {
      process.stderr.write(`create-client-update: ${error.message}\n`);
      process.exitCode = 1;
    },
  );
}

export { usage, parseCliArgs };
