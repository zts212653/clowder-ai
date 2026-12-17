'use strict';
const assert = require('node:assert/strict');
const { existsSync, readFileSync, statSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.join(__dirname, '..');
const builder = JSON.parse(readFileSync(path.join(root, 'desktop/package.json'), 'utf8'));
const themeDir = path.join(root, 'packages/web/public/pdl/themes/dsh-system');

test('the installer ships the built-in dsh-system theme package', () => {
  assert.ok(existsSync(path.join(themeDir, 'theme.yaml')), 'dsh-system/theme.yaml must exist');
  assert.ok(statSync(path.join(themeDir, 'components/dsh-system')).isDirectory(), 'its components must ship');
  const manifest = readFileSync(path.join(themeDir, 'theme.yaml'), 'utf8');
  assert.match(manifest, /^id:\s*dsh-system$/m);
  assert.match(manifest, /^defaultSelected:\s*true$/m);
});

test('extraResources place the Web deploy at resources/packages/web with the workspace marker', () => {
  const resources = builder.build.extraResources;
  assert.ok(Array.isArray(resources) && resources.length > 0, 'extraResources must be declared');
  assert.ok(
    resources.some((entry) => entry.from === '../bundled/deploy/web' && entry.to === 'packages/web'),
    'deploy/web must materialize as packages/web so the API entrypoint finds public/pdl/themes',
  );
  assert.ok(
    resources.some((entry) => entry.from === '../pnpm-workspace.yaml' && entry.to === 'pnpm-workspace.yaml'),
    'the workspace marker must sit at the resources root for findMonorepoRoot',
  );
});
