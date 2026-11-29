import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { validateRuntimeProviderBinding } from '../src/config/account-resolver.js';
import { updateRuntimeCat } from '../src/config/runtime-cat-catalog.js';
import { useClaudeBindingFixture } from './helpers/f320-claude-binding-fixture.js';

const { root, path, raw, member, seed, binding, patch } = useClaudeBindingFixture();

test('All switches compatible overrides but preserves gateway sources, models and environment', async () => {
  const before = ['gateway-model', 'gateway-bare'].map((id) => JSON.stringify(member(id)));
  const preview = await binding('preview');
  assert.equal(preview.statusCode, 200, preview.body);
  assert.deepEqual(
    preview.json().targets.map((v: { catId: string }) => v.catId),
    ['compatible-override', 'official'],
  );
  for (const id of ['gateway-model', 'gateway-bare']) {
    const kept = preview.json().exceptions.find((v: { catId: string }) => v.catId === id);
    assert.equal(kept.canSwitch, false);
    assert.ok(kept.reason);
  }
  const commit = await binding('commit', { previewToken: preview.json().previewToken });
  assert.equal(commit.statusCode, 200, commit.body);
  assert.equal(member('official').accountRef, 'official-alt');
  assert.equal(member('compatible-override').accountBindingMode, 'follow');
  assert.deepEqual(
    ['gateway-model', 'gateway-bare'].map((id) => JSON.stringify(member(id))),
    before,
  );
});

test('explicit cat/family and member edits reject gateway model on an official account before writing', async () => {
  const before = readFileSync(path(), 'utf8');
  for (const scope of ['cat', 'family']) {
    const result = await binding('preview', { scope, catId: 'gateway-model' });
    assert.equal(result.statusCode, 409, result.body);
    assert.match(result.json().error, /claude_model_requires_gateway_account/);
  }
  const result = await patch('gateway-model', { accountRef: 'official-alt' });
  assert.equal(result.statusCode, 400, result.body);
  assert.equal(readFileSync(path(), 'utf8'), before);
});

test('reactivation validates inherited selected Claude account before writing', async () => {
  seed('gateway');
  const p = await binding('preview', { includeOverrides: false });
  assert.equal(p.statusCode, 200, p.body);
  assert.equal(
    (await binding('commit', { includeOverrides: false, previewToken: p.json().previewToken })).statusCode,
    200,
  );
  assert.equal(raw().selectedAccountRefs.anthropic, 'official-alt');
  const before = readFileSync(path(), 'utf8');
  const result = await patch('sleepy', { available: true });
  assert.equal(result.statusCode, 400, result.body);
  assert.match(result.json().error, /claude_model_requires_gateway_account/);
  assert.equal(readFileSync(path(), 'utf8'), before);
});

test('direct catalog reactivation cannot bypass the final effective-account guard', async () => {
  seed('gateway');
  const p = await binding('preview', { includeOverrides: false });
  assert.equal(
    (await binding('commit', { includeOverrides: false, previewToken: p.json().previewToken })).statusCode,
    200,
  );
  const before = readFileSync(path(), 'utf8');
  assert.throws(() => updateRuntimeCat(root(), 'sleepy', { available: true }), /claude_model_requires_gateway_account/);
  assert.equal(readFileSync(path(), 'utf8'), before);
});

test('an explicitly bound compatible gateway follower rejoins the selected pool on reactivation', async () => {
  seed('gateway');
  const catalog = raw();
  catalog.breeds[0].variants.find((v: { catId: string }) => v.catId === 'sleepy').defaultModel = 'claude-opus-4-6';
  writeFileSync(path(), JSON.stringify(catalog));
  const p = await binding('preview', { includeOverrides: false });
  assert.equal(
    (await binding('commit', { includeOverrides: false, previewToken: p.json().previewToken })).statusCode,
    200,
  );
  const result = await patch('sleepy', { available: true });
  assert.equal(result.statusCode, 200, result.body);
  assert.equal(member('sleepy').accountRef, 'official-alt');
});

test('compatible inactive followers still inherit the selection and restore-follow refuses incompatible models', async () => {
  const config = raw();
  config.breeds[0].variants.find((v: { catId: string }) => v.catId === 'sleepy').defaultModel = 'claude-opus-4-6';
  config.breeds[0].variants.find((v: { catId: string }) => v.catId === 'sleepy').accountRef = 'claude';
  writeFileSync(path(), JSON.stringify(config));
  const p = await binding('preview');
  assert.equal((await binding('commit', { previewToken: p.json().previewToken })).statusCode, 200);
  const active = await patch('sleepy', { available: true });
  assert.equal(active.statusCode, 200, active.body);
  assert.equal(member('sleepy').accountRef, 'official-alt');
  const before = readFileSync(path(), 'utf8');
  const follow = await patch('gateway-model', { accountRef: 'official-alt', accountBindingMode: 'follow' });
  assert.equal(follow.statusCode, 400, follow.body);
  assert.equal(readFileSync(path(), 'utf8'), before);
});

test('a model change invalidates a pending All preview, without changing the model to force compatibility', async () => {
  const p = await binding('preview');
  const config = raw();
  config.breeds[0].variants.find((v: { catId: string }) => v.catId === 'official').defaultModel = 'custom-gateway/only';
  writeFileSync(path(), JSON.stringify(config));
  const before = readFileSync(path(), 'utf8');
  const commit = await binding('commit', { previewToken: p.json().previewToken });
  assert.equal(commit.statusCode, 409, commit.body);
  assert.equal(readFileSync(path(), 'utf8'), before);
});

test('official OAuth and API use the same model boundary; compatible API and third-party models remain supported', () => {
  for (const authType of ['oauth', 'api_key'] as const) {
    const account = { id: 'fixture-account', authType, client: 'anthropic' as const };
    assert.equal(validateRuntimeProviderBinding('anthropic', account, 'claude-future-model'), null);
    assert.match(
      validateRuntimeProviderBinding('anthropic', account, 'custom-gateway/claude-future-model') ?? '',
      /claude_model_requires_gateway_account/,
    );
    assert.equal(
      validateRuntimeProviderBinding(
        'anthropic',
        { ...account, baseUrl: 'https://gateway.example.test' },
        'custom-gateway/claude-future-model',
      ),
      null,
    );
  }
});

test('an expired official source can still switch to a healthy official account', async () => {
  const credentialPath = join(root(), '.cat-cafe/credentials.json');
  const credentials = JSON.parse(readFileSync(credentialPath, 'utf8'));
  credentials['official-alt'].expiresAt = 1;
  writeFileSync(credentialPath, JSON.stringify(credentials));
  const preview = await binding('preview', {}, 'claude');
  assert.equal(preview.statusCode, 200, preview.body);
  assert.ok(preview.json().targets.some((v: { catId: string }) => v.catId === 'compatible-override'));
  const commit = await binding('commit', { previewToken: preview.json().previewToken }, 'claude');
  assert.equal(commit.statusCode, 200, commit.body);
  assert.equal(member('compatible-override').accountRef, 'claude');
});
