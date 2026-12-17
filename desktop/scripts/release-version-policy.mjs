import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const VERSION = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
}

function readVersion(file) {
  return readJson(file).version;
}

export function resolveReleaseVersion({ envVersion, desktopPackagePath }) {
  const desktop = readJson(desktopPackagePath);
  const version = String(envVersion && envVersion.trim() ? envVersion.trim() : desktop.version);
  if (!VERSION.test(version)) {
    throw new Error(`Release version must be a semver-like version, got: ${version}`);
  }
  return version;
}

export function stageRootPackage({ sourcePath, version, outputPath }) {
  if (!VERSION.test(version)) throw new Error(`Release version must be a semver-like version, got: ${version}`);
  const source = readJson(sourcePath);
  const staged = { ...source, version };
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, `${JSON.stringify(staged, null, 2)}\n`, 'utf8');
  return { outputPath, version, sourceVersion: source.version };
}

export function assertVersionProvenance({
  version,
  installerPath,
  portablePath,
  manifestPath,
  desktopConfigPath,
  installedPackagePath,
  stagedPackagePath,
  issPath,
}) {
  if (!VERSION.test(String(version))) throw new Error(`Release version must be a semver-like version, got: ${version}`);
  const issues = [];
  if (installerPath && path.basename(installerPath) !== `ClowderAI-Setup-${version}.exe`) {
    issues.push(`installer name ${path.basename(installerPath)} != ClowderAI-Setup-${version}.exe`);
  }
  if (portablePath && path.basename(portablePath) !== `ClowderAI-${version}.zip`) {
    issues.push(`portable name ${path.basename(portablePath)} != ClowderAI-${version}.zip`);
  }
  for (const [label, file] of [
    ['manifest', manifestPath],
    ['desktop-config', desktopConfigPath],
    ['installed package', installedPackagePath],
    ['staged package', stagedPackagePath],
  ]) {
    if (!file) continue;
    if (!fs.existsSync(file)) {
      issues.push(`${label} is missing: ${file}`);
      continue;
    }
    const actual = readVersion(file);
    if (actual !== version) issues.push(`${label} version ${actual} != ${version}`);
  }
  if (issPath) {
    const iss = fs.readFileSync(issPath, 'utf8');
    for (const [label, pattern] of [
      ['AppVersion', /^AppVersion=\{#[A-Za-z0-9_]+\}\s*$/m],
      ['OutputBaseFilename', /^OutputBaseFilename=ClowderAI-Setup-\{#[A-Za-z0-9_]+\}\s*$/m],
      ['desktop-config version', /generate-desktop-config\.ps1[^\r\n]*-Version\s+'\{#[A-Za-z0-9_]+\}'/m],
    ]) {
      if (!pattern.test(iss)) issues.push(`Inno ${label} does not use the single version define`);
    }
  }
  if (issues.length > 0) {
    throw new Error(`Release version provenance mismatch:\n- ${issues.join('\n- ')}`);
  }
  return { ok: true, version };
}

function parseArgs(argv) {
  const command = argv[0];
  const options = {};
  for (let index = 1; index < argv.length; index++) {
    if (!argv[index].startsWith('--')) continue;
    const key = argv[index].slice(2);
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

function main() {
  const { command, options } = parseArgs(process.argv.slice(2));
  let result;
  switch (command) {
    case 'resolve':
      result = resolveReleaseVersion({
        envVersion: process.env.CATCAFE_VERSION,
        desktopPackagePath: options['desktop-package'] ?? path.join(process.cwd(), 'desktop/package.json'),
      });
      break;
    case 'stage-package':
      result = stageRootPackage({
        sourcePath: options.source,
        version: options.version,
        outputPath: options.output,
      });
      break;
    case 'assert':
      result = assertVersionProvenance({
        version: options.version,
        installerPath: options.installer,
        portablePath: options.portable,
        manifestPath: options.manifest,
        desktopConfigPath: options['desktop-config'],
        installedPackagePath: options['installed-package'],
        stagedPackagePath: options['staged-package'],
        issPath: options.iss,
      });
      break;
    default:
      throw new Error('Usage: release-version-policy.mjs <resolve|stage-package|assert> [options]');
  }
  process.stdout.write(`${typeof result === 'string' ? result : JSON.stringify(result)}\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}

export { VERSION };
