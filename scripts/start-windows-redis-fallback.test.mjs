import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

const root = resolve(import.meta.dirname, '..');
const helpers = readFileSync(resolve(root, 'scripts/install-windows-helpers.ps1'), 'utf8');
const launcher = readFileSync(resolve(root, 'scripts/start-windows.ps1'), 'utf8');

test('the portable Redis resolver falls back to a checkout bundled/redis before declaring it missing', () => {
  const body = helpers.slice(
    helpers.indexOf('function Resolve-PortableRedisBinaries'),
    helpers.indexOf('function Resolve-GlobalRedisBinaries'),
  );
  // The installed layout stays authoritative, then the shipped checkout copy is used.
  assert.match(body, /Path = \$layout\.Current; Source = "project-local"/);
  assert.match(body, /Join-Path \$ProjectRoot "bundled\\redis"/);
  assert.match(body, /Source = "bundled"/);
  assert.match(launcher, /Resolve-PortableRedisBinaries -ProjectRoot \$ProjectRoot/);
  assert.match(launcher, /Redis is not installed\./);
});

test('every resolver candidate searches recursively for the actual redis-server executable', () => {
  assert.match(helpers, /Get-ChildItem \$candidate\.Path -Recurse -Filter "redis-server\.exe"/);
  assert.match(helpers, /Add-ProcessPathPrefix -Directory \$redisServer\.Directory\.FullName/);
});

test('the managed Redis keeps session history with AOF instead of default RDB snapshots', () => {
  assert.match(launcher, /"--appendonly",\s*"yes"/);
  assert.match(launcher, /"--appendfsync",\s*"everysec"/);
});
