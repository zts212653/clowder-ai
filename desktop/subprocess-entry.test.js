const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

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
  const pending = (packageJson.build.files ?? []).filter(
    (file) => /\.(?:c|m)?js$/.test(file) && matchesUnpack(file),
  );
  const visited = new Set();
  const missing = [];
  while (pending.length > 0) {
    const relativeFile = pending.shift();
    if (visited.has(relativeFile)) continue;
    visited.add(relativeFile);
    const source = fs.readFileSync(path.join(__dirname, relativeFile), 'utf8');
    const specifiers = [
      ...source.matchAll(/(?:require\(|from\s+|import\()\s*['"](\.[^'"]+)['"]/g),
    ].map((match) => match[1]);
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
