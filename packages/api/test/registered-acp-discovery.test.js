import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { catRegistry } from '@cat-cafe/shared';
import './helpers/setup-cat-registry.js';
import { bootstrapCatCatalog } from '../dist/config/cat-catalog-store.js';
import { toAllCatConfigs } from '../dist/config/cat-config-loader.js';
import { createRuntimeCat } from '../dist/config/runtime-cat-catalog.js';
import { readRegisteredAcpCandidates } from '../dist/routes/agent-adapters/registered-acp-discovery.js';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'registered-acp-discovery-'));
  const template = join(root, 'cat-template.json');
  copyFileSync(process.env.CAT_TEMPLATE_PATH, template);
  bootstrapCatCatalog(root, template);
  const originalRegistry = catRegistry.getAllConfigs();
  catRegistry.reset();
  t.after(() => {
    catRegistry.reset();
    for (const [id, config] of Object.entries(originalRegistry)) catRegistry.register(id, config);
    rmSync(root, { recursive: true, force: true });
  });

  const acp = { command: process.execPath, startupArgs: [] };
  const register = (id, variant = {}) => {
    const next = createRuntimeCat(root, {
      catId: id,
      name: id,
      displayName: id,
      avatar: '/avatars/default.png',
      color: { primary: '#101010', secondary: '#eeeeee' },
      mentionPatterns: ['@' + id],
      roleDescription: 'Recorded ACP fixture',
      clientId: 'acp',
      carrier: 'acp',
      defaultModel: '',
      mcpSupport: false,
      acp,
      ...variant,
    });
    catRegistry.register(id, toAllCatConfigs(next)[id]);
  };
  return { root, register, acp };
}

test('registered ACP discovery publishes only saved unbound custom launchers and redacts private inputs', (t) => {
  const { root, register, acp } = fixture(t);
  register('saved-custom');
  register('sensitive-custom', {
    acp: { ...acp, startupArgs: ['--token=synthetic'] },
    env: { PRIVATE_TOKEN: 'synthetic' },
  });
  register('retired-icode', { acp: { ...acp, protocolAdapter: 'icode' } });
  register('retired-pi', { acp: { ...acp, startupArgs: ['C:/fixtures/pi-acp-bridge.js'] } });
  register('bound-adapter', { acp: { ...acp, agentProvider: 'plugin:fixture.acp/adapter' } });
  register('official-implicit', { clientId: 'kimi' });

  const candidates = readRegisteredAcpCandidates(root);
  assert.deepEqual(candidates.map(({ id }) => id).sort(), ['acp:saved-custom', 'acp:sensitive-custom']);
  assert.equal(candidates[0].installed, true);
  assert.equal(candidates[0].acp.command, process.execPath);
  assert.equal(candidates[1].installed, true);
  assert.equal('acp' in candidates[1], false);
  assert.equal('env' in candidates[1], false);
  assert.ok(!JSON.stringify(candidates).includes('synthetic'));
});

test('a partial older ACP record does not hide other registered candidates', (t) => {
  const { root, register } = fixture(t);
  register('valid-acp');
  register('incomplete-acp', { acp: { command: process.execPath } });
  assert.deepEqual(
    readRegisteredAcpCandidates(root).map(({ id }) => id),
    ['acp:valid-acp'],
  );
});

test('saved DSH profiles retain passive readiness evidence without advertising an invalid launcher', (t) => {
  const { root, register } = fixture(t);
  const good = join(root, 'good-dsh-home');
  const bad = join(root, 'bad-dsh-home');
  for (const [home, bundles] of [
    [good, ['@deepseek-ai/dsh-acp-app']],
    [bad, ['wrong-fixture-bundle']],
  ]) {
    const profile = join(home, 'profiles', 'acp');
    mkdirSync(profile, { recursive: true });
    writeFileSync(join(profile, 'package.json'), JSON.stringify({ dsh: { profile: { bundles } } }));
  }
  const oldHome = process.env.DSH_HOME;
  process.env.DSH_HOME = good;
  t.after(() => {
    if (oldHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = oldHome;
  });
  const packageRoot = join(root, 'dsh-fixture');
  const entry = join(packageRoot, 'lib', 'bin.js');
  mkdirSync(join(packageRoot, 'lib'), { recursive: true });
  writeFileSync(join(packageRoot, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh' }));
  writeFileSync(entry, '');
  const startup = [entry, '--profile', 'acp'];
  register('invalid-dsh-profile', {
    acp: { command: process.execPath, startupArgs: startup },
    env: { DSH_HOME: bad },
  });
  const patched = [...startup, '--patch', join(root, 'fixture.patch.yml')];
  register('saved-dsh-patch', {
    acp: { command: process.execPath, startupArgs: patched },
    env: { DSH_HOME: good },
  });
  const candidates = readRegisteredAcpCandidates(root);
  const invalid = candidates.find(({ id }) => id === 'acp:invalid-dsh-profile');
  assert.equal(invalid.discoveryStatus, 'acp_profile_invalid');
  assert.equal(invalid.onboardingEligible, false);
  assert.equal(invalid.acp, undefined);
  const supported = candidates.find(({ id }) => id === 'acp:saved-dsh-patch');
  assert.equal(supported.dshSetupSupported, true);
  assert.equal(supported.onboardingEligible, false);
  assert.deepEqual(supported.acp.startupArgs, patched);
});
