import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { validateRuntimeProviderBinding } from '../src/config/account-resolver.js';
import { prepareAcpProcessEnv } from '../src/domains/cats/services/agents/providers/acp/acp-spawn-env.js';
import { useClaudeBindingFixture } from './helpers/f320-claude-binding-fixture.js';

const { root, path, raw, member, binding, patch, legacySource, runtimeSource } = useClaudeBindingFixture();

test('All preserves an unbound legacy installer gateway using the actual runtime source', async () => {
  legacySource();
  assert.equal(runtimeSource('gateway-bare')?.id, 'installer-anthropic');
  const before = JSON.stringify(member('gateway-bare'));
  const preview = await binding('preview');
  assert.equal(preview.statusCode, 200, preview.body);
  assert.ok(!preview.json().targets.some((v: { catId: string }) => v.catId === 'gateway-bare'));
  const retained = preview.json().exceptions.find((v: { catId: string }) => v.catId === 'gateway-bare');
  assert.equal(retained.previousAccountRef, 'installer-anthropic');
  assert.equal(retained.canSwitch, false);
  assert.equal((await binding('commit', { previewToken: preview.json().previewToken })).statusCode, 200);
  assert.equal(JSON.stringify(member('gateway-bare')), before);
  assert.equal(runtimeSource('gateway-bare')?.id, 'installer-anthropic');
});

test('reactivation cannot silently replace an unbound installer gateway with the same builtin ref fallback', async () => {
  legacySource('sleepy');
  assert.equal(runtimeSource('sleepy')?.id, 'installer-anthropic');
  const before = readFileSync(path(), 'utf8');
  const result = await patch('sleepy', { available: true });
  assert.equal(result.statusCode, 400, result.body);
  assert.match(result.json().error, /claude_gateway_kept_separate/);
  assert.equal(readFileSync(path(), 'utf8'), before);
});

test('a native-tool override remains switchable through the explicit include-overrides choice', async () => {
  legacySource('gateway-bare', true, true);
  assert.equal(runtimeSource('gateway-bare'), null);
  const defaultPreview = await binding('preview', { includeOverrides: false });
  assert.equal(defaultPreview.statusCode, 200, defaultPreview.body);
  const exception = defaultPreview.json().exceptions.find((v: { catId: string }) => v.catId === 'gateway-bare');
  assert.notEqual(exception.canSwitch, false);
  const preview = await binding('preview');
  assert.equal(preview.statusCode, 200, preview.body);
  assert.ok(preview.json().targets.some((v: { catId: string }) => v.catId === 'gateway-bare'));
  assert.equal((await binding('commit', { previewToken: preview.json().previewToken })).statusCode, 200);
  assert.equal(member('gateway-bare').configurationSource, 'native_tool');
  assert.equal(member('gateway-bare').accountRef, 'official-alt');
  assert.equal(runtimeSource('gateway-bare')?.id, 'official-alt');
});

for (const includeOverrides of [false, true]) {
  test(`native-onboarding Claude members accept the explicit tool selection (includeOverrides=${includeOverrides})`, async () => {
    legacySource('official', includeOverrides, true);
    legacySource('compatible-override', includeOverrides, true);
    const catalog = raw();
    for (const cat of catalog.breeds[0].variants) {
      if (['official', 'compatible-override'].includes(cat.catId)) delete cat.accountBindingMode;
    }
    writeFileSync(path(), JSON.stringify(catalog));
    assert.equal(runtimeSource('official'), null);
    assert.equal(runtimeSource('compatible-override'), null);
    const preview = await binding('preview', { includeOverrides });
    assert.equal(preview.statusCode, 200, preview.body);
    assert.deepEqual(
      preview.json().targets.map((v: { catId: string }) => v.catId),
      ['compatible-override', 'official'],
    );
    const commit = await binding('commit', { includeOverrides, previewToken: preview.json().previewToken });
    assert.equal(commit.statusCode, 200, commit.body);
    for (const id of ['official', 'compatible-override']) {
      assert.equal(member(id).accountRef, 'official-alt');
      assert.equal(runtimeSource(id)?.id, 'official-alt');
    }
  });
}

test('explicit native-tool selection still refuses a gateway-only model on an official account', async () => {
  legacySource('gateway-model', false, true);
  const catalog = raw();
  catalog.breeds[0].variants.find((v: { catId: string }) => v.catId === 'gateway-model').defaultModel =
    'vendor/claude-model';
  writeFileSync(path(), JSON.stringify(catalog));
  const before = JSON.stringify(member('gateway-model'));
  const preview = await binding('preview');
  assert.equal(preview.statusCode, 200, preview.body);
  const retained = preview.json().exceptions.find((v: { catId: string }) => v.catId === 'gateway-model');
  assert.equal(retained.canSwitch, false);
  assert.equal(retained.reason, 'claude_model_requires_gateway_account');
  assert.equal((await binding('commit', { previewToken: preview.json().previewToken })).statusCode, 200);
  assert.equal(JSON.stringify(member('gateway-model')), before);
});

test('a legacy unbound official source still participates in a compatible subscription switch', async () => {
  legacySource('gateway-bare', false);
  assert.equal(runtimeSource('gateway-bare')?.id, 'claude');
  const preview = await binding('preview');
  assert.equal(preview.statusCode, 200, preview.body);
  assert.ok(preview.json().targets.some((v: { catId: string }) => v.catId === 'gateway-bare'));
  assert.equal((await binding('commit', { previewToken: preview.json().previewToken })).statusCode, 200);
  assert.equal(runtimeSource('gateway-bare')?.id, 'official-alt');
});

test('reactivation preserves an unbound installer gateway when there is no selected account to inherit', async () => {
  legacySource('sleepy');
  const catalog = raw();
  delete catalog.selectedAccountRefs;
  catalog.breeds[0].variants.find((v: { catId: string }) => v.catId === 'sleepy').defaultModel = 'vendor/claude-model';
  writeFileSync(path(), JSON.stringify(catalog));
  assert.equal(runtimeSource('sleepy')?.id, 'installer-anthropic');
  const result = await patch('sleepy', { available: true });
  assert.equal(result.statusCode, 200, result.body);
  assert.equal(member('sleepy').accountRef, undefined);
  assert.equal(runtimeSource('sleepy')?.id, 'installer-anthropic');
});

test('an explicitly selected compatible follow pool can switch gateway then official again', async () => {
  const gateway = await binding('preview', {}, 'gateway');
  assert.equal(gateway.statusCode, 200, gateway.body);
  assert.equal((await binding('commit', { previewToken: gateway.json().previewToken }, 'gateway')).statusCode, 200);
  const official = await binding('preview');
  assert.equal(official.statusCode, 200, official.body);
  assert.deepEqual(
    official.json().targets.map((v: { catId: string }) => v.catId),
    ['compatible-override', 'gateway-bare', 'official'],
  );
  assert.equal((await binding('commit', { previewToken: official.json().previewToken })).statusCode, 200);
  assert.equal(member('gateway-model').accountRef, 'gateway');
  assert.equal(member('gateway-model').accountBindingMode, 'override');
  assert.equal(member('official').accountRef, 'official-alt');
});

for (const baseUrl of [undefined, 'https://api.anthropic.com']) {
  test(`account env endpoint overrides remain gateways (baseUrl=${baseUrl ?? 'absent'})`, async () => {
    const accountPath = join(root(), '.cat-cafe/accounts.json');
    const accounts = JSON.parse(readFileSync(accountPath, 'utf8'));
    accounts.gateway.baseUrl = baseUrl;
    accounts.gateway.envVars = { ANTHROPIC_BASE_URL: 'https://gateway.example.test' };
    writeFileSync(accountPath, JSON.stringify(accounts));
    const account = runtimeSource('gateway-model');
    assert.ok(account);
    assert.equal(
      prepareAcpProcessEnv({ clientId: 'anthropic', account })?.ANTHROPIC_BASE_URL,
      'https://gateway.example.test',
    );
    assert.equal(validateRuntimeProviderBinding('anthropic', account, 'vendor/claude-model'), null);
    const preview = await binding('preview');
    assert.equal(preview.statusCode, 200, preview.body);
    const retained = preview.json().exceptions.find((v: { catId: string }) => v.catId === 'gateway-bare');
    assert.equal(retained.canSwitch, false);
    assert.equal(retained.reason, 'claude_gateway_kept_separate');
    for (const endpoint of ['https://user:fixture@api.anthropic.com', 'https://api.openai.com']) {
      const error = validateRuntimeProviderBinding(
        'anthropic',
        { ...account, envVars: { ANTHROPIC_BASE_URL: endpoint } },
        'claude-sonnet-4-6',
      );
      assert.match(error ?? '', /userinfo|identity is incompatible/);
    }
  });
}
