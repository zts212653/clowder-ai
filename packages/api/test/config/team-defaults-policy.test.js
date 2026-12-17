import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import {
  defaultTeamDefaultsPolicyPath,
  loadTeamDefaultsPolicy,
  TEAM_DEFAULTS_POLICY_ENV,
  TEAM_DEFAULTS_POLICY_FILE_ENV,
} from '../../dist/config/defaults/team-defaults-policy.js';

const policy = {
  preferredClient: 'example-client',
  uniqueModels: true,
  modelTiers: [{ endsWith: 'ExampleModel' }],
  fallbackExcludeContains: ['Legacy'],
};

let root;
let env;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'team-defaults-policy-'));
  env = {};
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function writePolicyAt(relativePath, value) {
  const path = join(root, relativePath);
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, typeof value === 'string' ? value : JSON.stringify(value));
  return path;
}

test('loads the optional default file and also the frozen API package fallback location', async () => {
  const defaultPath = defaultTeamDefaultsPolicyPath(root);
  assert.equal(defaultPath, join(root, 'bundled', 'team-defaults-policy.json'));
  await writePolicyAt(join('bundled', 'team-defaults-policy.json'), policy);
  assert.deepEqual(await loadTeamDefaultsPolicy({ env, runtimeRoot: root }), policy);

  await rm(defaultPath);
  await writePolicyAt(join('packages', 'api', 'bundled', 'team-defaults-policy.json'), policy);
  assert.deepEqual(await loadTeamDefaultsPolicy({ env, runtimeRoot: root }), policy);
});

test('inline JSON overrides an explicit or default file without falling back when invalid', async () => {
  const file = await writePolicyAt('explicit.json', { preferredClient: 'from-file' });
  env[TEAM_DEFAULTS_POLICY_FILE_ENV] = file;
  env[TEAM_DEFAULTS_POLICY_ENV] = JSON.stringify({ preferredClient: '  from-env  ' });
  assert.deepEqual(await loadTeamDefaultsPolicy({ env, runtimeRoot: root }), { preferredClient: 'from-env' });

  env[TEAM_DEFAULTS_POLICY_ENV] = '{not json';
  assert.equal(await loadTeamDefaultsPolicy({ env, runtimeRoot: root }), undefined);
});

test('an explicit file wins over the default file and missing or invalid sources disable the policy', async () => {
  await writePolicyAt('bundled/team-defaults-policy.json', policy);
  env[TEAM_DEFAULTS_POLICY_FILE_ENV] = await writePolicyAt('explicit.json', {
    preferredClient: 'explicit',
  });
  assert.deepEqual(await loadTeamDefaultsPolicy({ env, runtimeRoot: root }), {
    preferredClient: 'explicit',
  });

  env[TEAM_DEFAULTS_POLICY_FILE_ENV] = join(root, 'missing.json');
  assert.equal(await loadTeamDefaultsPolicy({ env, runtimeRoot: root }), undefined);

  env[TEAM_DEFAULTS_POLICY_FILE_ENV] = await writePolicyAt('bad.json', '{bad');
  assert.equal(await loadTeamDefaultsPolicy({ env, runtimeRoot: root }), undefined);

  delete env[TEAM_DEFAULTS_POLICY_FILE_ENV];
  await writePolicyAt('bundled/team-defaults-policy.json', { modelTiers: 'not-an-array' });
  assert.equal(await loadTeamDefaultsPolicy({ env, runtimeRoot: root }), undefined);
});

test('accepts a UTF-8 BOM and trims a policy supplied inline', async () => {
  env[TEAM_DEFAULTS_POLICY_ENV] = `\uFEFF${JSON.stringify({ preferredClient: '  ExampleClient  ' })}`;
  assert.deepEqual(await loadTeamDefaultsPolicy({ env, runtimeRoot: root }), {
    preferredClient: 'ExampleClient',
  });
  await writePolicyAt('bundled/team-defaults-policy.json', `\uFEFF${JSON.stringify(policy)}`);
  assert.deepEqual(await loadTeamDefaultsPolicy({ env: {}, runtimeRoot: root }), policy);
});
