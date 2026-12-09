import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { resolveAgyProfileHome } from '../../dist/config/native-accounts/agy-profile-home.js';

test('saved AGY login and quota resolve the same isolated member profile', (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agy-profile-home-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const profile = {
    enabled: true,
    carrier: 'native',
    model: 'fixture-model',
    homeRoot: root,
    profileId: 'saved-member',
  };
  const expected = join(root, 'saved-member');
  assert.equal(resolveAgyProfileHome('role', profile, true), expected);
  assert.equal(existsSync(expected), false);
  assert.equal(resolveAgyProfileHome('role', profile), expected);
  assert.equal(existsSync(join(expected, '.gemini/antigravity-cli')), true);
  assert.equal(existsSync(join(expected, '.gemini/antigravity-cli/settings.json')), false);
  assert.throws(() => resolveAgyProfileHome('role', { ...profile, model: '' }), /Explicit AGY profile model/);
});

test('existing linked settings and the operator HOME are refused before profile setup', (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agy-profile-links-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const target = join(root, 'workspace');
  const profile = { enabled: true, carrier: 'acp', model: 'fixture-model', homeRoot: root };
  mkdirSync(target);
  mkdirSync(join(root, 'member'));
  symlinkSync(target, join(root, 'member', '.gemini'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => resolveAgyProfileHome('member', profile), /symlink/);
  assert.equal(existsSync(join(target, 'antigravity-cli')), false);
  const home = realpathSync(homedir());
  assert.throws(() => resolveAgyProfileHome(basename(home), { ...profile, homeRoot: dirname(home) }), /real user HOME/);
});
