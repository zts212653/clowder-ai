const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { pathToFileURL } = require('node:url');

const { resolveExternalNodeEntry } = require('./subprocess-entry');

test('keeps external Node entry paths loadable from development and packaged Electron', () => {
  const sourceDir = path.resolve('build', 'desktop');
  const resourcesDir = path.resolve('install', 'resources');

  assert.equal(
    resolveExternalNodeEntry('runtime-web-server.js', sourceDir),
    path.join(sourceDir, 'runtime-web-server.js'),
  );
  assert.equal(
    resolveExternalNodeEntry('runtime-web-server.js', path.join(resourcesDir, 'app.asar')),
    path.join(resourcesDir, 'app.asar.unpacked', 'runtime-web-server.js'),
  );
});

test('unpacks scripts executed by the standalone Node runtime', () => {
  const packageJson = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8'));
  const unpackPatterns = packageJson.build.asarUnpack;

  for (const entry of [
    'api-startup-probe.mjs',
    'api-startup-read-ahead.mjs',
    'runtime-web-server.js',
    'runtime-web-config.js',
    'startup-timing.js',
  ]) {
    assert.ok(
      unpackPatterns.some((pattern) => pattern === entry || pattern === `**/${entry}`),
      `${entry} must be unpacked because system Node cannot execute an app.asar virtual path`,
    );
  }
});

test('unpacked JavaScript keeps its local require/import closure unpacked', () => {
  const packageJson = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8'));
  const patterns = packageJson.build.asarUnpack ?? [];
  const matchesUnpack = (file) =>
    patterns.some((pattern) => {
      if (pattern === file) return true;
      if (pattern === `**/${file}`) return true;
      if (pattern.startsWith('**/') && !pattern.slice(3).includes('*')) return pattern.slice(3) === path.basename(file);
      return false;
    });
  const pending = (packageJson.build.files ?? []).filter((file) => /\.(?:c|m)?js$/.test(file) && matchesUnpack(file));
  const visited = new Set();
  const missing = [];
  while (pending.length > 0) {
    const relativeFile = pending.shift();
    if (visited.has(relativeFile)) continue;
    visited.add(relativeFile);
    const source = fs.readFileSync(path.join(__dirname, relativeFile), 'utf8');
    const specifiers = [...source.matchAll(/(?:require\(|from\s+|import\()\s*['"](\.[^'"]+)['"]/g)].map(
      (match) => match[1],
    );
    for (const specifier of specifiers) {
      let dependency = path.posix.normalize(
        path.posix.join(path.posix.dirname(relativeFile.replaceAll('\\', '/')), specifier),
      );
      if (!path.posix.extname(dependency)) dependency += '.js';
      if (!matchesUnpack(dependency)) {
        missing.push(`${relativeFile} -> ${dependency}`);
        continue;
      }
      pending.push(dependency);
    }
  }
  assert.deepEqual(missing, [], 'unpacked scripts must not require a sibling that stays inside app.asar');
});

test('every explicitly unpacked script loads from a blank directory without MODULE_NOT_FOUND', (t) => {
  const packageJson = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8'));
  const entries = (packageJson.build.asarUnpack ?? [])
    .filter((pattern) => /\.(?:c|m)?js$/.test(pattern))
    .map((pattern) => pattern.replace(/^\*\*\//, ''))
    .filter((entry) => !entry.includes('*'));
  assert.equal(entries.length, 10, 'expected the ten unpacked JavaScript entry files');

  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'unpacked-load-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  for (const entry of entries) fs.copyFileSync(path.join(__dirname, entry), path.join(directory, entry));

  for (const entry of entries) {
    const target = path.join(directory, entry);
    const loader = entry.endsWith('.mjs')
      ? `import(${JSON.stringify(pathToFileURL(target).href)}).then(() => {}).catch((error) => { console.error(error); process.exit(2); })`
      : `require(${JSON.stringify(target)})`;
    const result = spawnSync(process.execPath, ['-e', loader, 'x'], {
      cwd: directory,
      encoding: 'utf8',
      timeout: 20_000,
      windowsHide: true,
      env: { ...process.env, CAT_CAFE_DESKTOP_STARTUP_ID: '' },
    });
    assert.equal(result.status, 0, `${entry} failed to load from the blank unpacked directory: ${result.stderr}`);
    assert.doesNotMatch(result.stderr, /MODULE_NOT_FOUND|ERR_MODULE_NOT_FOUND/);
  }
});
