import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { catRegistry } from '@cat-cafe/shared';
import { getEncoding } from 'js-tiktoken';
import { readAccountRoutingCapacity } from '../dist/config/account-routing-capacity.js';
import { agyOAuthFile, prepareAgyAccount } from '../dist/config/agy-account.js';
import { resolveAgyQuotaExecutionOwner } from '../dist/config/agy-quota-identity.js';
import { recordAgyQuota } from '../dist/config/agy-quota-store.js';
import { resolveKimiQuotaExecutionOwner } from '../dist/config/kimi-quota-identity.js';
import { recordKimiQuota } from '../dist/config/kimi-quota-store.js';
import {
  buildRoutingExecutionBindingProof,
  freezeExecutionAccountBinding,
} from '../dist/domains/cats/services/agents/invocation/execution-account-binding.js';
import { AgyNativeAgentService } from '../dist/domains/cats/services/agents/providers/agy-native/AgyNativeAgentService.js';
import { KimiAgentService } from '../dist/domains/cats/services/agents/providers/KimiAgentService.js';
import { routeParallel } from '../dist/domains/cats/services/agents/routing/route-parallel.js';
import { routeSerial } from '../dist/domains/cats/services/agents/routing/route-serial.js';
import { buildRoutingSignalDecisionProjection } from '../dist/domains/routing-context/preflight/RoutingSignalDecisionProjection.js';
import { RoutingContextResolver } from '../dist/domains/routing-context/RoutingContextResolver.js';
import { RuntimeRoutingDispatchPreflight } from '../dist/domains/routing-context/RoutingDispatchPreflightPort.js';
import { RoutingPreflightService } from '../dist/domains/routing-context/RoutingPreflightService.js';
import { routingSelectionFacts } from '../dist/domains/routing-context/selection/RoutingSelectionFacts.js';
import { RuntimeRoutingCandidateCatalogSource } from '../dist/domains/routing-context/selection/RuntimeRoutingCandidateCatalogSource.js';
import { routingJourneyDeps } from './helpers/routing-journey-deps.js';

function writeAgyToken(credentialHome, { acc, ref, email }) {
  writeFileSync(
    agyOAuthFile(credentialHome),
    JSON.stringify({
      auth_method: 'consumer',
      ...(email ? { id_token_email: email } : {}),
      token: {
        access_token: acc,
        refresh_token: ref,
        expiry: '2099-01-01T00:00:00Z',
      },
    }),
    { mode: 0o600 },
  );
  chmodSync(agyOAuthFile(credentialHome), 0o600);
}

function writeKimiHome(homeDir, secretToken) {
  mkdirSync(join(homeDir, 'credentials'), { recursive: true });
  writeFileSync(
    join(homeDir, 'config.toml'),
    [
      'default_model = "kimi-code/k3.1-pro"',
      '[providers."managed:kimi-code"]',
      'type = "kimi"',
      '[providers."managed:kimi-code".oauth]',
      'storage = "file"',
      'key = "oauth/kimi-code"',
      '[models."kimi-code/k3.1-pro"]',
      'provider = "managed:kimi-code"',
      'model = "k3.1-pro"',
      '',
    ].join('\n'),
  );
  writeFileSync(join(homeDir, 'credentials', 'kimi-code.json'), JSON.stringify({ access_token: secretToken }), {
    mode: 0o600,
  });
}

const AGY_PRIMARY_REF = 'agy-00000000-0000-4000-8000-000000000001';
const AGY_SPARE_REF = 'agy-00000000-0000-4000-8000-000000000002';

async function createFixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'f293-agy-kimi-')));
  const envKeys = [
    'CAT_CAFE_GLOBAL_CONFIG_ROOT',
    'CAT_CAFE_CONFIG_ROOT',
    'CAT_CAFE_WORKSPACE_ROOT',
    'CAT_CAFE_RUNTIME_ROOT',
    'DEFAULT_OWNER_USER_ID',
    'HOME',
    'KIMI_CODE_HOME',
    'SSH_TTY',
    'SSH_CLIENT',
    'SSH_CONNECTION',
  ];
  const saved = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
  process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = root;
  process.env.CAT_CAFE_CONFIG_ROOT = root;
  process.env.CAT_CAFE_WORKSPACE_ROOT = root;
  delete process.env.CAT_CAFE_RUNTIME_ROOT;
  process.env.DEFAULT_OWNER_USER_ID = 'owner';
  process.env.HOME = join(root, 'empty-home');
  delete process.env.KIMI_CODE_HOME;
  process.env.SSH_TTY = 'test-file-auth';
  mkdirSync(join(root, 'empty-home'), { recursive: true });
  mkdirSync(join(root, '.cat-cafe'), { recursive: true });
  t.after(() => {
    for (const key of envKeys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    rmSync(root, { recursive: true, force: true });
  });

  const agyPrimary = await prepareAgyAccount(root, AGY_PRIMARY_REF);
  const agySpare = await prepareAgyAccount(root, AGY_SPARE_REF);
  writeAgyToken(agyPrimary.credentialHome, {
    acc: 'agy-acc-primary-secret',
    ref: 'agy-ref-primary-secret',
    email: 'primary@example.invalid',
  });
  writeAgyToken(agySpare.credentialHome, {
    acc: 'agy-acc-spare-secret',
    ref: 'agy-ref-spare-secret',
    email: 'spare@example.invalid',
  });

  const kimiPrimaryHome = join(root, 'kimi-primary-home');
  const kimiSpareHome = join(root, 'kimi-spare-home');
  writeKimiHome(kimiPrimaryHome, 'kimi-secret-token-primary');
  writeKimiHome(kimiSpareHome, 'kimi-secret-token-spare');

  const accounts = {
    [AGY_PRIMARY_REF]: {
      clientId: 'google',
      authType: 'oauth',
      displayName: 'AGY 主号',
      agy: agyPrimary,
    },
    [AGY_SPARE_REF]: {
      clientId: 'google',
      authType: 'oauth',
      displayName: 'AGY 备用号',
      agy: agySpare,
    },
    'google-cloud-private-ref': {
      clientId: 'google',
      authType: 'oauth',
      displayName: 'Google Cloud',
      googleCloud: { kind: 'adc', projectId: 'demo-proj' },
    },
    'kimi-primary-private-ref': {
      clientId: 'kimi',
      authType: 'oauth',
      displayName: 'Kimi 主号',
      envVars: { KIMI_CODE_HOME: kimiPrimaryHome },
    },
    'kimi-spare-private-ref': {
      clientId: 'kimi',
      authType: 'oauth',
      displayName: 'Kimi 备用号',
      envVars: { KIMI_CODE_HOME: kimiSpareHome },
    },
  };
  const saveAccounts = () => writeFileSync(join(root, '.cat-cafe', 'accounts.json'), JSON.stringify(accounts));
  saveAccounts();

  const agyCat = (id, model, accountRef = AGY_PRIMARY_REF) => ({
    id,
    clientId: 'google',
    carrier: 'cli',
    defaultModel: model,
    ...(accountRef ? { accountRef } : {}),
    agyProfile: { enabled: true, carrier: 'native', profileId: id, model },
  });
  const kimiCat = (id, accountRef = 'kimi-primary-private-ref', extra = {}) => ({
    id,
    clientId: 'kimi',
    carrier: 'acp',
    defaultModel: 'kimi-code/k3.1-pro',
    ...(accountRef ? { accountRef } : {}),
    ...extra,
  });

  const now = Date.parse('2026-11-23T12:00:00Z');
  return {
    root,
    now,
    accounts,
    saveAccounts,
    agyPrimary,
    agySpare,
    kimiPrimaryHome,
    kimiSpareHome,
    agyCat,
    kimiCat,
  };
}

test('AGY separates Gemini and Claude/GPT pools by cat model, isolates spares per pool, and strips identity', async (t) => {
  const f = await createFixture(t);
  const primaryOwner = await resolveAgyQuotaExecutionOwner(f.root, AGY_PRIMARY_REF);
  const spareOwner = await resolveAgyQuotaExecutionOwner(f.root, AGY_SPARE_REF);
  assert.ok(primaryOwner?.snapshot.credentialVersion);
  assert.ok(spareOwner?.snapshot.credentialVersion);

  assert.equal(
    await recordAgyQuota({
      root: f.root,
      account: primaryOwner.snapshot,
      observedAt: f.now - 60_000,
      items: [
        {
          label: 'Gemini · 每周使用限额',
          usedPercent: 52.88,
          percentKind: 'remaining',
          poolId: 'agy-gemini',
          resetsAt: '2026-11-29T05:52:18Z',
        },
        {
          label: 'Gemini · 5小时使用限额',
          usedPercent: 86.95,
          percentKind: 'remaining',
          poolId: 'agy-gemini',
          resetsAt: '2026-11-23T16:52:18Z',
        },
        {
          label: 'Claude / GPT · 每周使用限额',
          usedPercent: 96.96,
          percentKind: 'remaining',
          poolId: 'agy-claude-gpt',
          resetsAt: '2026-11-29T05:53:03Z',
        },
        {
          label: 'Claude / GPT · 5小时使用限额',
          usedPercent: 100,
          percentKind: 'remaining',
          poolId: 'agy-claude-gpt',
          resetsAt: '2026-11-23T16:48:17Z',
        },
      ],
    }),
    'stored',
  );
  assert.equal(
    await recordAgyQuota({
      root: f.root,
      account: spareOwner.snapshot,
      observedAt: f.now - 30_000,
      items: [
        {
          label: 'Gemini · 每周使用限额',
          usedPercent: 60.99,
          percentKind: 'remaining',
          poolId: 'agy-gemini',
          resetsAt: '2026-11-28T08:48:22Z',
        },
        {
          label: 'Gemini · 5小时使用限额',
          usedPercent: 100,
          percentKind: 'remaining',
          poolId: 'agy-gemini',
          resetsAt: '2026-11-23T16:48:21Z',
        },
        {
          label: 'Claude / GPT · 每周使用限额',
          usedPercent: 0,
          percentKind: 'remaining',
          poolId: 'agy-claude-gpt',
          resetsAt: '2026-11-25T01:17:56Z',
        },
      ],
    }),
    'stored',
  );

  const configs = {
    'gemini-argon': f.agyCat('gemini-argon', 'gemini-4-argon-high'),
    'gemini-carbon': f.agyCat('gemini-carbon', 'gemini-4-carbon-high'),
    'gemini-hydrogen': f.agyCat('gemini-hydrogen', 'gemini-4-hydrogen-high'),
    'gemini-neon': f.agyCat('gemini-neon', 'gemini-4-neon-high'),
    'agy-opus55': f.agyCat('agy-opus55', 'claude-opus-5-5-high'),
  };
  const source = new RuntimeRoutingCandidateCatalogSource({ getConfigs: () => configs, projectRoot: f.root });
  const catalog = await source.load({ ownerId: 'owner', observedAt: f.now });

  const neon = catalog.candidates.find((c) => c.catId === 'gemini-neon');
  const yinyin = catalog.candidates.find((c) => c.catId === 'agy-opus55');
  assert.deepEqual(neon.provenQuotaPools, []);
  assert.deepEqual(yinyin.provenQuotaPools, []);

  assert.equal(neon.capacityFacts.current.state, 'fresh');
  assert.equal(neon.capacityFacts.current.accountLabel, 'AGY 主号');
  assert.deepEqual(
    neon.capacityFacts.current.windows.map((w) => [w.poolKind, w.kind, w.remainingPercent]),
    [
      ['agy-gemini', 'seven_day', 52.88],
      ['agy-gemini', 'five_hour', 86.95],
    ],
  );
  assert.ok(neon.capacityFacts.current.windows.every((w) => w.applicability === 'unknown'));
  assert.equal(neon.capacityFacts.switchRequired.length, 1);
  assert.deepEqual(
    neon.capacityFacts.switchRequired[0].windows.map((w) => [w.poolKind, w.kind, w.remainingPercent]),
    [
      ['agy-gemini', 'seven_day', 60.99],
      ['agy-gemini', 'five_hour', 100],
    ],
  );

  assert.equal(yinyin.capacityFacts.current.state, 'fresh');
  assert.deepEqual(
    yinyin.capacityFacts.current.windows.map((w) => [w.poolKind, w.kind, w.remainingPercent]),
    [
      ['agy-claude-gpt', 'seven_day', 96.96],
      ['agy-claude-gpt', 'five_hour', 100],
    ],
  );
  assert.equal(yinyin.capacityFacts.switchRequired.length, 1);
  assert.deepEqual(
    yinyin.capacityFacts.switchRequired[0].windows.map((w) => [w.poolKind, w.kind, w.remainingPercent]),
    [['agy-claude-gpt', 'seven_day', 0]],
  );
  assert.notEqual(
    neon.capacityFacts.switchRequired[0].evidenceRef,
    yinyin.capacityFacts.switchRequired[0].evidenceRef,
    'distinct AGY pools on the same spare account must not collide in selection grouping',
  );

  const serialized = JSON.stringify(catalog);
  for (const secret of [
    AGY_PRIMARY_REF,
    AGY_SPARE_REF,
    'primary@example.invalid',
    'spare@example.invalid',
    'agy-acc-primary-secret',
    'agy-ref-primary-secret',
    f.root,
  ]) {
    assert.ok(!serialized.includes(secret), `private value leaked: ${secret}`);
  }
});

test('AGY isolates per-pool staleness, rejects missing pool/model/non-native cats as unknown, and keeps unbound accounts as switchRequired', async (t) => {
  const f = await createFixture(t);
  const primaryOwner = await resolveAgyQuotaExecutionOwner(f.root, AGY_PRIMARY_REF);
  await recordAgyQuota({
    root: f.root,
    account: primaryOwner.snapshot,
    observedAt: f.now - 60_000,
    items: [
      {
        label: 'Gemini · 每周使用限额',
        usedPercent: 52.88,
        percentKind: 'remaining',
        poolId: 'agy-gemini',
        resetsAt: '2026-11-29T05:52:18Z',
      },
      {
        label: 'Gemini · 5小时使用限额',
        usedPercent: 86.95,
        percentKind: 'remaining',
        poolId: 'agy-gemini',
        resetsAt: '2026-11-23T11:55:00Z', // elapsed before f.now
      },
      {
        label: 'Claude / GPT · 每周使用限额',
        usedPercent: 96.96,
        percentKind: 'remaining',
        poolId: 'agy-claude-gpt',
        resetsAt: '2026-11-29T05:53:03Z',
      },
    ],
  });

  const configs = {
    'gemini-neon': f.agyCat('gemini-neon', 'gemini-4-neon-high'),
    'agy-opus55': f.agyCat('agy-opus55', 'claude-opus-5-5-high'),
    'agy-unknown-model': f.agyCat('agy-unknown-model', 'mystery-v1'),
    'agy-unbound': f.agyCat('agy-unbound', 'gemini-4-neon-high', null),
    'google-acp': {
      id: 'google-acp',
      clientId: 'google',
      carrier: 'acp',
      defaultModel: 'gemini-4-neon-high',
      accountRef: AGY_PRIMARY_REF,
    },
    'agy-spare-only': f.agyCat('agy-spare-only', 'gemini-4-neon-high', AGY_SPARE_REF),
  };
  const result = await readAccountRoutingCapacity({ projectRoot: f.root, configs, observedAt: f.now });

  // Gemini 5h elapsed -> stale(reset_elapsed); Claude/GPT still active -> fresh!
  const neon = result.get('gemini-neon').capacityFacts.current;
  assert.equal(neon.state, 'stale');
  assert.equal(neon.reason, 'reset_elapsed');
  assert.equal(neon.windows.find((w) => w.kind === 'seven_day').freshness, 'fresh');
  assert.equal(neon.windows.find((w) => w.kind === 'five_hour').freshness, 'stale');
  assert.equal(result.get('agy-opus55').capacityFacts.current.state, 'fresh');

  // Unknown model -> unknown, never guesses a pool
  const mystery = result.get('agy-unknown-model').capacityFacts;
  assert.equal(mystery.current.state, 'unknown');
  assert.equal(mystery.current.reason, 'no_supported_pool');
  assert.deepEqual(mystery.switchRequired, []);

  // Unbound cat -> current unknown, observed AGY account stays switchRequired only
  const unbound = result.get('agy-unbound').capacityFacts;
  assert.equal(unbound.current.state, 'unknown');
  assert.equal(unbound.current.reason, 'binding_unknown');
  assert.equal(unbound.switchRequired.length, 1);
  assert.equal(unbound.switchRequired[0].accountLabel, 'AGY 主号');

  // Non-native ACP google cat cannot claim AGY file quota
  const acp = result.get('google-acp').capacityFacts;
  assert.equal(acp.current.state, 'unknown');
  assert.deepEqual(acp.switchRequired, []);

  // Missing reading on spare account -> unknown(observation_missing), never 0
  const noReading = result.get('agy-spare-only').capacityFacts.current;
  assert.equal(noReading.state, 'unknown');
  assert.equal(noReading.reason, 'observation_missing');
  assert.deepEqual(noReading.windows, []);

  // Observation > 10m old -> stale(observation_stale) for Claude/GPT too
  const aged = await readAccountRoutingCapacity({
    projectRoot: f.root,
    configs: { 'agy-opus55': configs['agy-opus55'] },
    observedAt: f.now + 11 * 60_000,
  });
  assert.equal(aged.get('agy-opus55').capacityFacts.current.state, 'stale');
  assert.equal(aged.get('agy-opus55').capacityFacts.current.reason, 'observation_stale');
});

test('Kimi projects 5h, 7d and monthly windows separately as remaining %, isolates spares, and guards auth overrides & rotation', async (t) => {
  const f = await createFixture(t);
  const primaryOwner = resolveKimiQuotaExecutionOwner(f.root, 'kimi-primary-private-ref');
  const spareOwner = resolveKimiQuotaExecutionOwner(f.root, 'kimi-spare-private-ref');
  assert.ok(primaryOwner?.snapshot.credentialVersion);
  assert.ok(spareOwner?.snapshot.credentialVersion);

  assert.equal(
    recordKimiQuota({
      root: f.root,
      account: primaryOwner.snapshot,
      observedAt: f.now - 30_000,
      items: [
        {
          label: '5小时使用限额',
          usedPercent: 0,
          percentKind: 'used',
          poolId: 'kimi-rate-limit',
          resetsAt: '2026-11-23T16:39:24Z',
        },
        {
          label: '每周使用限额',
          usedPercent: 84,
          percentKind: 'used',
          poolId: 'kimi-weekly',
          resetsAt: '2026-11-27T14:39:24Z',
        },
        {
          label: '每月使用限额',
          usedPercent: 25,
          percentKind: 'used',
          poolId: 'kimi-monthly',
          resetsAt: '2026-12-01T00:00:00Z',
        },
      ],
    }),
    true,
  );
  assert.equal(
    recordKimiQuota({
      root: f.root,
      account: spareOwner.snapshot,
      observedAt: f.now - 20_000,
      items: [
        {
          label: '5小时使用限额',
          usedPercent: 10,
          percentKind: 'used',
          poolId: 'kimi-rate-limit',
          resetsAt: '2026-11-23T16:39:24Z',
        },
        {
          label: '每周使用限额',
          usedPercent: 5,
          percentKind: 'used',
          poolId: 'kimi-weekly',
          resetsAt: '2026-11-27T14:39:24Z',
        },
      ],
    }),
    true,
  );

  const configs = {
    'kimi31-pro': f.kimiCat('kimi31-pro'),
    'kimi-override': f.kimiCat('kimi-override', 'kimi-primary-private-ref', {
      env: { KIMI_CODE_HOME: f.kimiSpareHome },
    }),
    'kimi-unbound': f.kimiCat('kimi-unbound', null),
  };
  const result = await readAccountRoutingCapacity({ projectRoot: f.root, configs, observedAt: f.now });

  const kimi = result.get('kimi31-pro').capacityFacts;
  assert.equal(kimi.current.state, 'fresh');
  assert.equal(kimi.current.accountLabel, 'Kimi 主号');
  assert.deepEqual(
    kimi.current.windows.map((w) => [w.poolKind, w.kind, w.remainingPercent]),
    [
      ['kimi-subscription', 'five_hour', 100],
      ['kimi-subscription', 'seven_day', 16],
      ['kimi-subscription', 'monthly', 75],
    ],
  );
  assert.ok(kimi.current.windows.every((w) => w.applicability === 'unknown'));
  assert.equal(kimi.switchRequired.length, 1);
  assert.equal(kimi.switchRequired[0].accountLabel, 'Kimi 备用号');
  assert.deepEqual(
    kimi.switchRequired[0].windows.map((w) => w.remainingPercent),
    [90, 95],
  );

  assert.equal(result.get('kimi-override').capacityFacts.current.state, 'unknown');
  assert.equal(result.get('kimi-override').capacityFacts.current.reason, 'principal_unverified');
  assert.equal(result.get('kimi-unbound').capacityFacts.current.state, 'unknown');
  assert.equal(result.get('kimi-unbound').capacityFacts.switchRequired.length, 2);

  const serialized = JSON.stringify([...result]);
  for (const secret of [
    'kimi-primary-private-ref',
    'kimi-spare-private-ref',
    'kimi-secret-token-primary',
    'kimi-secret-token-spare',
    f.root,
  ]) {
    assert.ok(!serialized.includes(secret), `private value leaked: ${secret}`);
  }

  // Credential rotation hides old reading
  writeKimiHome(f.kimiPrimaryHome, 'kimi-secret-token-rotated');
  const rotated = await readAccountRoutingCapacity({
    projectRoot: f.root,
    configs: { 'kimi31-pro': configs['kimi31-pro'] },
    observedAt: f.now,
  });
  assert.equal(rotated.get('kimi31-pro').capacityFacts.current.state, 'unknown');
  assert.equal(rotated.get('kimi31-pro').capacityFacts.current.reason, 'observation_missing');
});

test('frozen execution bindings for AGY and Kimi survive account switch and reject credential rotation at C', async (t) => {
  const f = await createFixture(t);
  const agyPrimaryOwner = await resolveAgyQuotaExecutionOwner(f.root, AGY_PRIMARY_REF);
  const agySpareOwner = await resolveAgyQuotaExecutionOwner(f.root, AGY_SPARE_REF);
  const kimiPrimaryOwner = resolveKimiQuotaExecutionOwner(f.root, 'kimi-primary-private-ref');
  const kimiSpareOwner = resolveKimiQuotaExecutionOwner(f.root, 'kimi-spare-private-ref');

  await recordAgyQuota({
    root: f.root,
    account: agyPrimaryOwner.snapshot,
    observedAt: f.now,
    items: [{ label: 'Gemini · 每周使用限额', usedPercent: 40, percentKind: 'remaining', poolId: 'agy-gemini' }],
  });
  await recordAgyQuota({
    root: f.root,
    account: agySpareOwner.snapshot,
    observedAt: f.now,
    items: [{ label: 'Gemini · 每周使用限额', usedPercent: 95, percentKind: 'remaining', poolId: 'agy-gemini' }],
  });
  recordKimiQuota({
    root: f.root,
    account: kimiPrimaryOwner.snapshot,
    observedAt: f.now,
    items: [{ label: '每周使用限额', usedPercent: 70, percentKind: 'used', poolId: 'kimi-weekly' }],
  });
  recordKimiQuota({
    root: f.root,
    account: kimiSpareOwner.snapshot,
    observedAt: f.now,
    items: [{ label: '每周使用限额', usedPercent: 10, percentKind: 'used', poolId: 'kimi-weekly' }],
  });

  const workspace = { usesDefaultWorkspace: false, workingProjectRoot: f.root };
  const neonConfig = f.agyCat('gemini-neon', 'gemini-4-neon-high', AGY_PRIMARY_REF);
  const kimiConfig = f.kimiCat('kimi31-pro', 'kimi-primary-private-ref');

  const frozenAgy = await freezeExecutionAccountBinding({ catId: 'gemini-neon', catConfig: neonConfig, workspace });
  const frozenKimi = await freezeExecutionAccountBinding({ catId: 'kimi31-pro', catConfig: kimiConfig, workspace });
  assert.equal(frozenAgy.executionAccount.accountRevision, agyPrimaryOwner.snapshot.accountRevision);
  assert.equal(frozenAgy.executionAccount.credentialVersion, agyPrimaryOwner.snapshot.credentialVersion);
  assert.equal(frozenKimi.executionAccount.accountRevision, kimiPrimaryOwner.snapshot.accountRevision);
  assert.equal(frozenKimi.executionAccount.credentialVersion, kimiPrimaryOwner.snapshot.credentialVersion);

  // Switch catalog to spare accounts while frozen runs remain bound to primaries
  const switchedConfigs = {
    'gemini-neon': f.agyCat('gemini-neon', 'gemini-4-neon-high', AGY_SPARE_REF),
    'kimi31-pro': f.kimiCat('kimi31-pro', 'kimi-spare-private-ref'),
  };
  const atC = await readAccountRoutingCapacity({
    projectRoot: f.root,
    configs: switchedConfigs,
    observedAt: f.now,
    executionBindings: [
      buildRoutingExecutionBindingProof('gemini-neon', frozenAgy),
      buildRoutingExecutionBindingProof('kimi31-pro', frozenKimi),
    ],
  });
  assert.equal(atC.get('gemini-neon').capacityFacts.current.windows[0].remainingPercent, 40);
  assert.equal(atC.get('gemini-neon').capacityFacts.switchRequired[0].windows[0].remainingPercent, 95);
  assert.equal(atC.get('kimi31-pro').capacityFacts.current.windows[0].remainingPercent, 30);
  assert.equal(atC.get('kimi31-pro').capacityFacts.switchRequired[0].windows[0].remainingPercent, 90);

  // Rotate credentials -> frozen proof must fail closed to execution_binding_changed
  writeAgyToken(f.agyPrimary.credentialHome, {
    acc: 'agy-acc-rotated',
    ref: 'agy-ref-rotated',
    email: 'primary@example.invalid',
  });
  writeKimiHome(f.kimiPrimaryHome, 'kimi-secret-rotated');
  const afterRotation = await readAccountRoutingCapacity({
    projectRoot: f.root,
    configs: { 'gemini-neon': neonConfig, 'kimi31-pro': kimiConfig },
    observedAt: f.now,
    executionBindings: [
      buildRoutingExecutionBindingProof('gemini-neon', frozenAgy),
      buildRoutingExecutionBindingProof('kimi31-pro', frozenKimi),
    ],
  });
  assert.equal(afterRotation.get('gemini-neon').capacityFacts.current.state, 'unknown');
  assert.equal(afterRotation.get('kimi31-pro').capacityFacts.current.state, 'unknown');
});

test('routingSelectionFacts renders AGY Gemini, AGY Claude/GPT and Kimi pools compactly within ~300 tokens', () => {
  const obs = Date.parse('2026-11-23T11:48:00Z');
  const win = (poolKind, kind, left, reset) => ({
    poolId: `p-${poolKind}-${kind}`,
    poolKind,
    kind,
    applicability: 'unknown',
    freshness: 'fresh',
    remainingPercent: left,
    resetAt: Date.parse(reset),
  });
  const agyGeminiMain = {
    accountLabel: 'as01086314931',
    state: 'fresh',
    observedAt: obs,
    evidenceRef: 'ev-agy-main-gemini',
    windows: [
      win('agy-gemini', 'seven_day', 52.88, '2026-11-29T05:52:00Z'),
      win('agy-gemini', 'five_hour', 86.95, '2026-11-23T16:52:00Z'),
    ],
  };
  const agyGeminiSpare = {
    accountLabel: 'Gemini (OAuth)',
    state: 'fresh',
    observedAt: obs,
    evidenceRef: 'ev-agy-spare-gemini',
    windows: [
      win('agy-gemini', 'seven_day', 60.99, '2026-11-28T08:48:00Z'),
      win('agy-gemini', 'five_hour', 100, '2026-11-23T16:48:00Z'),
    ],
  };
  const agyClaudeMain = {
    accountLabel: 'as01086314931',
    state: 'fresh',
    observedAt: obs,
    evidenceRef: 'ev-agy-main-claude',
    windows: [
      win('agy-claude-gpt', 'seven_day', 96.96, '2026-11-29T05:53:00Z'),
      win('agy-claude-gpt', 'five_hour', 100, '2026-11-23T16:48:00Z'),
    ],
  };
  const agyClaudeSpare = {
    accountLabel: 'Gemini (OAuth)',
    state: 'fresh',
    observedAt: obs,
    evidenceRef: 'ev-agy-spare-claude',
    windows: [win('agy-claude-gpt', 'seven_day', 0, '2026-11-25T01:17:00Z')],
  };
  const kimiMain = {
    accountLabel: 'Kimi Code Native',
    state: 'fresh',
    observedAt: obs,
    evidenceRef: 'ev-kimi-main',
    windows: [
      win('kimi-subscription', 'five_hour', 100, '2026-11-23T16:39:00Z'),
      win('kimi-subscription', 'seven_day', 16, '2026-11-27T14:39:00Z'),
    ],
  };

  const candidates = [
    ...['gemini-argon', 'gemini-carbon', 'gemini-hydrogen', 'gemini-neon'].map((catId) => ({
      binding: { catId, capacityFacts: { current: agyGeminiMain, switchRequired: [agyGeminiSpare] } },
      availability: 'available',
      reasons: [],
    })),
    {
      binding: { catId: 'agy-opus55', capacityFacts: { current: agyClaudeMain, switchRequired: [agyClaudeSpare] } },
      availability: 'available',
      reasons: [],
    },
    {
      binding: { catId: 'kimi31-pro', capacityFacts: { current: kimiMain, switchRequired: [] } },
      availability: 'available',
      reasons: [],
    },
  ];

  const facts = routingSelectionFacts({ resolution: { state: 'fresh', snapshot: { candidates } } });
  for (const expected of [
    'AGY-Gemini[7d|5h]',
    'AGY-ClaudeGPT[7d|5h]',
    'Kimi[5h|7d]',
    '52.88%',
    '86.95%',
    '96.96%',
    '16%',
    '需切号才能用(G1)',
    '60.99%',
    '需切号才能用(agy-opus55)',
    '0%',
  ]) {
    assert.ok(facts.includes(expected), `expected "${expected}" in:\n${facts}`);
  }
  assert.ok(getEncoding('o200k_base').encode(facts).length <= 310, facts);
});

test('unassigned builtin gemini account surfaces as switchRequired per pool, missing pool and email labels fail closed', async (t) => {
  const f = await createFixture(t);
  // Set up an unassigned default "gemini" native profile via SSH file auth + catalog, while active cats use AGY_PRIMARY_REF.
  const nativeHomeRoot = join(f.root, 'native-profiles');
  const neonNativeHome = join(nativeHomeRoot, 'gemini-neon');
  mkdirSync(join(neonNativeHome, '.gemini', 'antigravity-cli'), { recursive: true, mode: 0o700 });
  writeAgyToken(neonNativeHome, {
    acc: 'agy-acc-native-default',
    ref: 'agy-ref-native-default',
    email: 'default-native@example.invalid',
  });
  writeFileSync(
    join(f.root, '.cat-cafe', 'cat-catalog.json'),
    JSON.stringify({
      version: 2,
      breeds: [
        {
          id: 'siamese',
          catId: 'gemini-neon',
          name: '暹罗猫',
          displayName: '暹罗猫',
          avatar: '/avatars/gemini.png',
          color: { primary: '#2563eb', secondary: '#93c5fd' },
          mentionPatterns: ['@gemini-neon'],
          roleDescription: 'fixture',
          defaultVariantId: 'gemini-neon-default',
          variants: [
            {
              id: 'gemini-neon-default',
              catId: 'gemini-neon',
              carrier: 'cli',
              clientId: 'google',
              defaultModel: 'gemini-4-neon-high',
              mcpSupport: true,
              accountRef: AGY_PRIMARY_REF,
              mentionPatterns: ['@gemini-neon'],
              cli: { command: 'agy', outputFormat: 'stream-json' },
              agyProfile: {
                enabled: true,
                carrier: 'native',
                profileId: 'gemini-neon',
                homeRoot: nativeHomeRoot,
                model: 'gemini-4-neon-high',
                autoApprove: true,
                trustedWorkspaces: [],
              },
            },
          ],
        },
      ],
      roster: {
        'gemini-neon': {
          family: 'siamese',
          roles: ['assistant'],
          lead: false,
          available: true,
          evaluation: 'fixture',
        },
      },
      reviewPolicy: {
        requireDifferentFamily: false,
        preferActiveInThread: false,
        preferLead: false,
        excludeUnavailable: true,
      },
      coCreator: { name: 'Owner', aliases: ['Owner'], mentionPatterns: ['@owner'] },
    }),
  );

  // Email-like displayName must be stripped from accountLabel (AC-QF4)
  f.accounts[AGY_PRIMARY_REF].displayName = 'leaked-user@example.com';
  f.saveAccounts();

  const primaryOwner = await resolveAgyQuotaExecutionOwner(f.root, AGY_PRIMARY_REF);
  const defaultOwner = await resolveAgyQuotaExecutionOwner(f.root, 'gemini');
  assert.ok(primaryOwner?.snapshot.credentialVersion);
  assert.ok(defaultOwner?.snapshot.credentialVersion);

  // Primary has ONLY agy-gemini items (no agy-claude-gpt)
  assert.equal(
    await recordAgyQuota({
      root: f.root,
      account: primaryOwner.snapshot,
      observedAt: f.now,
      items: [{ label: 'Gemini · 每周使用限额', usedPercent: 55, percentKind: 'remaining', poolId: 'agy-gemini' }],
    }),
    'stored',
  );
  // Unassigned default "gemini" has both pools
  assert.equal(
    await recordAgyQuota({
      root: f.root,
      account: defaultOwner.snapshot,
      observedAt: f.now,
      items: [
        { label: 'Gemini · 每周使用限额', usedPercent: 72, percentKind: 'remaining', poolId: 'agy-gemini' },
        { label: 'Claude / GPT · 每周使用限额', usedPercent: 88, percentKind: 'remaining', poolId: 'agy-claude-gpt' },
      ],
    }),
    'stored',
  );

  const configs = {
    'gemini-neon': f.agyCat('gemini-neon', 'gemini-4-neon-high'),
    'agy-opus55': f.agyCat('agy-opus55', 'claude-opus-5-5-high'),
  };
  const result = await readAccountRoutingCapacity({ projectRoot: f.root, configs, observedAt: f.now });

  // Neon sees primary agy-gemini (without email label) + unassigned builtin gemini as switchRequired
  const neon = result.get('gemini-neon').capacityFacts;
  assert.equal(neon.current.state, 'fresh');
  assert.equal(neon.current.accountLabel, undefined, 'email displayName must never enter accountLabel');
  assert.equal(neon.current.windows[0].remainingPercent, 55);
  assert.equal(neon.switchRequired.length, 1);
  assert.equal(neon.switchRequired[0].windows[0].remainingPercent, 72);

  // Yinyin's bound primary lacks agy-claude-gpt -> unknown(no_supported_pool), never 0%; default gemini still spare
  const yinyin = result.get('agy-opus55').capacityFacts;
  assert.equal(yinyin.current.state, 'unknown');
  assert.equal(yinyin.current.reason, 'no_supported_pool');
  assert.deepEqual(yinyin.current.windows, []);
  assert.equal(yinyin.switchRequired.length, 1);
  assert.equal(yinyin.switchRequired[0].windows[0].poolKind, 'agy-claude-gpt');
  assert.equal(yinyin.switchRequired[0].windows[0].remainingPercent, 88);
});

test('AGY C preflight uses frozen execution pool when catalog switches model on same account, and fails closed without pool proof', async (t) => {
  const f = await createFixture(t);
  const primaryOwner = await resolveAgyQuotaExecutionOwner(f.root, AGY_PRIMARY_REF);
  assert.ok(primaryOwner?.snapshot.credentialVersion);
  assert.equal(
    await recordAgyQuota({
      root: f.root,
      account: primaryOwner.snapshot,
      observedAt: f.now - 10_000,
      items: [
        { label: 'Gemini · 每周使用限额', usedPercent: 21, percentKind: 'remaining', poolId: 'agy-gemini' },
        { label: 'Claude / GPT · 每周使用限额', usedPercent: 93, percentKind: 'remaining', poolId: 'agy-claude-gpt' },
      ],
    }),
    'stored',
  );

  const workspace = { usesDefaultWorkspace: false, workingProjectRoot: f.root };
  const frozenGeminiConfig = f.agyCat('gemini-neon', 'gemini-4-neon-high', AGY_PRIMARY_REF);
  const frozenBinding = await freezeExecutionAccountBinding({
    catId: 'gemini-neon',
    catConfig: frozenGeminiConfig,
    workspace,
  });

  // Live catalog switches the SAME AGY account from Gemini (21%) to Claude (93%)
  const switchedCatalogConfigs = {
    'gemini-neon': f.agyCat('gemini-neon', 'claude-opus-5-5-high', AGY_PRIMARY_REF),
  };
  const proof = buildRoutingExecutionBindingProof('gemini-neon', frozenBinding);
  assert.equal(proof.agyPool, 'agy-gemini');
  assert.equal(proof.model, 'gemini-4-neon-high');

  const source = new RuntimeRoutingCandidateCatalogSource({
    getConfigs: () => switchedCatalogConfigs,
    projectRoot: f.root,
  });
  const resolver = new RoutingContextResolver({
    signalStore: {
      getOwnerRevision: async () => 0,
      readDecisionProjection: async () =>
        buildRoutingSignalDecisionProjection({ ownerId: 'owner', revision: 0, events: [] }),
      listByOwner: async () => [],
    },
    preferenceStore: { listByOwner: async () => [] },
    profileRevisionSource: { load: async () => ({ status: 'fresh', profiles: [] }) },
  });
  const preflight = new RuntimeRoutingDispatchPreflight({
    catalogSource: source,
    preflightService: new RoutingPreflightService({ resolver }),
    now: () => f.now,
  });

  const decision = await preflight.preflight({
    ownerId: 'owner',
    targetCatIds: ['gemini-neon'],
    executionBindings: [proof],
  });
  assert.equal(decision.resolverState, 'fresh');
  const current = decision.targets[0].capacityFacts.current;
  assert.equal(current.state, 'fresh');
  assert.deepEqual(
    current.windows.map((w) => [w.poolKind, w.remainingPercent]),
    [['agy-gemini', 21]],
    'C preflight must read the frozen Gemini pool (21%), not the live catalog Claude pool (93%)',
  );

  // Without frozen model/pool proof at C -> fail closed to unknown
  const unproven = await readAccountRoutingCapacity({
    projectRoot: f.root,
    configs: switchedCatalogConfigs,
    observedAt: f.now,
    executionBindings: [
      {
        catId: 'gemini-neon',
        providerId: 'google',
        accountRevision: frozenBinding.executionAccount.accountRevision,
        credentialVersion: frozenBinding.executionAccount.credentialVersion,
      },
    ],
  });
  assert.equal(unproven.get('gemini-neon').capacityFacts.current.state, 'unknown');
  assert.equal(unproven.get('gemini-neon').capacityFacts.current.reason, 'execution_binding_changed');

  // Real routeSerial and routeParallel with pinned AgyNativeAgentService locked to Gemini
  // while live catalog switches the same account to Claude -> both must preflight Gemini pool (21%).
  const originalConfigs = catRegistry.getAllConfigs();
  catRegistry.reset();
  catRegistry.register('gemini-neon', switchedCatalogConfigs['gemini-neon']);
  t.after(() => {
    catRegistry.reset();
    for (const [id, cfg] of Object.entries(originalConfigs)) catRegistry.register(id, cfg);
  });

  const pinnedAgyService = new AgyNativeAgentService({
    catId: 'gemini-neon',
    profile: frozenGeminiConfig.agyProfile,
  });
  pinnedAgyService.injectsL0Natively = () => false;
  pinnedAgyService.invoke = async function* () {
    yield { type: 'text', catId: 'gemini-neon', content: 'ok', timestamp: Date.now() };
    yield { type: 'done', catId: 'gemini-neon', timestamp: Date.now() };
  };

  for (const mode of ['serial', 'parallel']) {
    const terminals = [];
    const { deps } = routingJourneyDeps(
      preflight,
      { observeTerminal: async (evidence) => terminals.push(evidence) },
      pinnedAgyService,
    );
    deps.services = { 'gemini-neon': pinnedAgyService };
    deps.invocationDeps.threadStore = {
      get: async (id) => ({ id, projectPath: f.root, createdBy: 'owner' }),
    };
    const stream =
      mode === 'serial'
        ? routeSerial(deps, ['gemini-neon'], 'check pool', 'owner', `t-${mode}`, {})
        : routeParallel(deps, ['gemini-neon'], 'check pool', 'owner', `t-${mode}`, {});
    const events = [];
    for await (const event of stream) {
      events.push(event);
    }
    assert.equal(terminals.length, 1, `${mode} route must emit one terminal; events=${JSON.stringify(events)}`);
    const targetCurrent = terminals[0].preflightDecision.targets[0].capacityFacts.current;
    assert.equal(targetCurrent.state, 'fresh', `${mode} route preflight must stay fresh`);
    assert.deepEqual(
      targetCurrent.windows.map((w) => [w.poolKind, w.remainingPercent]),
      [['agy-gemini', 21]],
      `${mode} route must project pinned Gemini pool (21%), not live Claude pool (93%)`,
    );
  }
});

test('Kimi fails closed to unknown at A and C when --model, defaultModel, config flags, or ACP default_model selects another provider', async (t) => {
  const f = await createFixture(t);
  // Write a Kimi home with TWO OAuth providers: managed:kimi-code and other-oauth
  mkdirSync(join(f.kimiPrimaryHome, 'credentials'), { recursive: true });
  writeFileSync(
    join(f.kimiPrimaryHome, 'config.toml'),
    [
      'default_model = "kimi-code/k3.1-pro"',
      '[providers."managed:kimi-code"]',
      'type = "kimi"',
      '[providers."managed:kimi-code".oauth]',
      'storage = "file"',
      'key = "oauth/kimi-code"',
      '[providers."other-oauth"]',
      'type = "kimi"',
      '[providers."other-oauth".oauth]',
      'storage = "file"',
      'key = "oauth/other-oauth"',
      '[models."kimi-code/k3.1-pro"]',
      'provider = "managed:kimi-code"',
      'model = "k3.1-pro"',
      '[models."other-oauth/k3.1-pro"]',
      'provider = "other-oauth"',
      'model = "k3.1-pro"',
      '',
    ].join('\n'),
  );
  writeFileSync(
    join(f.kimiPrimaryHome, 'credentials', 'other-oauth.json'),
    JSON.stringify({ access_token: 'other-oauth-secret-token' }),
    { mode: 0o600 },
  );

  // Second Kimi home where config.toml default_model points to other-oauth (testing ACP default fallback)
  writeFileSync(
    join(f.kimiSpareHome, 'config.toml'),
    [
      'default_model = "other-oauth/k3.1-pro"',
      '[providers."managed:kimi-code"]',
      'type = "kimi"',
      '[providers."managed:kimi-code".oauth]',
      'storage = "file"',
      'key = "oauth/kimi-code"',
      '[providers."other-oauth"]',
      'type = "kimi"',
      '[providers."other-oauth".oauth]',
      'storage = "file"',
      'key = "oauth/other-oauth"',
      '[models."kimi-code/k3.1-pro"]',
      'provider = "managed:kimi-code"',
      'model = "k3.1-pro"',
      '[models."other-oauth/k3.1-pro"]',
      'provider = "other-oauth"',
      'model = "k3.1-pro"',
      '',
    ].join('\n'),
  );

  const primaryOwner = resolveKimiQuotaExecutionOwner(f.root, 'kimi-primary-private-ref');
  const spareOwner = resolveKimiQuotaExecutionOwner(f.root, 'kimi-spare-private-ref');
  assert.ok(primaryOwner?.snapshot.credentialVersion);
  assert.ok(spareOwner?.snapshot.credentialVersion);
  assert.equal(
    recordKimiQuota({
      root: f.root,
      account: primaryOwner.snapshot,
      observedAt: f.now - 10_000,
      items: [{ label: '每周使用限额', usedPercent: 17, percentKind: 'used', poolId: 'kimi-weekly' }],
    }),
    true,
  );
  assert.equal(
    recordKimiQuota({
      root: f.root,
      account: spareOwner.snapshot,
      observedAt: f.now - 10_000,
      items: [{ label: '每周使用限额', usedPercent: 20, percentKind: 'used', poolId: 'kimi-weekly' }],
    }),
    true,
  );

  const configs = {
    'kimi-valid': f.kimiCat('kimi-valid', 'kimi-primary-private-ref', {
      carrier: 'cli',
      cliConfigArgs: ['--model', 'kimi-code/k3.1-pro'],
    }),
    'kimi-flag-other': f.kimiCat('kimi-flag-other', 'kimi-primary-private-ref', {
      carrier: 'cli',
      cliConfigArgs: ['--model', 'other-oauth/k3.1-pro'],
    }),
    'kimi-short-flag-other': f.kimiCat('kimi-short-flag-other', 'kimi-primary-private-ref', {
      carrier: 'cli',
      cliConfigArgs: ['-mother-oauth/k3.1-pro'],
    }),
    'kimi-default-other': f.kimiCat('kimi-default-other', 'kimi-primary-private-ref', {
      carrier: 'cli',
      defaultModel: 'other-oauth/k3.1-pro',
    }),
    'kimi-config-override': f.kimiCat('kimi-config-override', 'kimi-primary-private-ref', {
      carrier: 'cli',
      cliConfigArgs: ['--config-file', '/tmp/other.toml'],
    }),
    'kimi-acp-default-other': f.kimiCat('kimi-acp-default-other', 'kimi-spare-private-ref', {
      carrier: 'acp',
      defaultModel: 'kimi-code/k3.1-pro',
    }),
  };

  // Selection A
  const atA = await readAccountRoutingCapacity({ projectRoot: f.root, configs, observedAt: f.now });
  assert.equal(atA.get('kimi-valid').capacityFacts.current.state, 'fresh');
  assert.equal(atA.get('kimi-valid').capacityFacts.current.windows[0].remainingPercent, 83);
  for (const id of [
    'kimi-flag-other',
    'kimi-short-flag-other',
    'kimi-default-other',
    'kimi-config-override',
    'kimi-acp-default-other',
  ]) {
    assert.equal(
      atA.get(id).capacityFacts.current.state,
      'unknown',
      `Selection A must fail closed to unknown for ${id}`,
    );
  }

  // Execution C
  const workspace = { usesDefaultWorkspace: false, workingProjectRoot: f.root };
  const frozenValid = await freezeExecutionAccountBinding({
    catId: 'kimi-valid',
    catConfig: configs['kimi-valid'],
    workspace,
  });
  const frozenOther = await freezeExecutionAccountBinding({
    catId: 'kimi-flag-other',
    catConfig: configs['kimi-flag-other'],
    workspace,
  });
  assert.ok(frozenValid.executionAccount.credentialVersion);
  assert.equal(frozenOther.executionAccount.credentialVersion, undefined);

  const atC = await readAccountRoutingCapacity({
    projectRoot: f.root,
    configs,
    observedAt: f.now,
    executionBindings: [
      buildRoutingExecutionBindingProof('kimi-valid', frozenValid),
      buildRoutingExecutionBindingProof('kimi-flag-other', frozenOther),
    ],
  });
  assert.equal(atC.get('kimi-valid').capacityFacts.current.state, 'fresh');
  assert.equal(atC.get('kimi-valid').capacityFacts.current.windows[0].remainingPercent, 83);
  assert.equal(atC.get('kimi-flag-other').capacityFacts.current.state, 'unknown');
});

test('slow AGY keychain degrades within bounded budget without stalling other providers preflight', async (t) => {
  const f = await createFixture(t);
  // Set up an unassigned default "gemini" native profile whose keychain takes 350ms then fails
  const nativeHomeRoot = join(f.root, 'native-profiles');
  const neonNativeHome = join(nativeHomeRoot, 'gemini-neon');
  mkdirSync(join(neonNativeHome, 'Library', 'Keychains'), { recursive: true, mode: 0o700 });
  writeFileSync(join(neonNativeHome, 'Library', 'Keychains', 'cat-cafe.keychain-db'), 'stub-keychain', { mode: 0o600 });
  writeFileSync(
    join(f.root, '.cat-cafe', 'cat-catalog.json'),
    JSON.stringify({
      version: 2,
      breeds: [
        {
          id: 'siamese',
          catId: 'gemini-neon',
          name: '暹罗猫',
          displayName: '暹罗猫',
          avatar: '/avatars/gemini.png',
          color: { primary: '#2563eb', secondary: '#93c5fd' },
          mentionPatterns: ['@gemini-neon'],
          roleDescription: 'fixture',
          defaultVariantId: 'gemini-neon-default',
          variants: [
            {
              id: 'gemini-neon-default',
              catId: 'gemini-neon',
              carrier: 'cli',
              clientId: 'google',
              defaultModel: 'gemini-4-neon-high',
              mcpSupport: true,
              accountRef: AGY_PRIMARY_REF,
              mentionPatterns: ['@gemini-neon'],
              cli: { command: 'agy', outputFormat: 'stream-json' },
              agyProfile: {
                enabled: true,
                carrier: 'native',
                profileId: 'gemini-neon',
                homeRoot: nativeHomeRoot,
                model: 'gemini-4-neon-high',
                autoApprove: true,
                trustedWorkspaces: [],
              },
            },
          ],
        },
      ],
      roster: {
        'gemini-neon': {
          family: 'siamese',
          roles: ['assistant'],
          lead: false,
          available: true,
          evaluation: 'fixture',
        },
      },
      reviewPolicy: {
        requireDifferentFamily: false,
        preferActiveInThread: false,
        preferLead: false,
        excludeUnavailable: true,
      },
      coCreator: { name: 'Owner', aliases: ['Owner'], mentionPatterns: ['@owner'] },
    }),
  );

  // Record fresh quota on file-backed AGY primary and Kimi primary
  const primaryOwner = await resolveAgyQuotaExecutionOwner(f.root, AGY_PRIMARY_REF);
  await recordAgyQuota({
    root: f.root,
    account: primaryOwner.snapshot,
    observedAt: f.now - 10_000,
    items: [{ label: 'Gemini · 每周使用限额', usedPercent: 64, percentKind: 'remaining', poolId: 'agy-gemini' }],
  });
  const kimiOwner = resolveKimiQuotaExecutionOwner(f.root, 'kimi-primary-private-ref');
  recordKimiQuota({
    root: f.root,
    account: kimiOwner.snapshot,
    observedAt: f.now - 10_000,
    items: [{ label: '每周使用限额', usedPercent: 25, percentKind: 'used', poolId: 'kimi-weekly' }],
  });

  // Add a fresh Codex account + Codex cat to verify Codex-only RuntimeRoutingDispatchPreflight stays fast and fresh
  const codexHome = join(f.root, 'codex-main-home');
  mkdirSync(codexHome, { recursive: true });
  const codexIdentity = { userId: 'codex-u1', workspaceId: 'codex-ws1', planType: 'plus' };
  const codexClaims = {
    'https://api.openai.com/auth': {
      chatgpt_user_id: codexIdentity.userId,
      chatgpt_account_id: codexIdentity.workspaceId,
    },
  };
  writeFileSync(
    join(codexHome, 'auth.json'),
    JSON.stringify({
      tokens: {
        id_token: 'x.' + Buffer.from(JSON.stringify(codexClaims)).toString('base64url') + '.x',
        account_id: codexIdentity.workspaceId,
      },
    }),
  );
  f.accounts['codex-main-ref'] = {
    clientId: 'openai',
    authType: 'oauth',
    displayName: 'Codex 主号',
    codex: {
      kind: 'managed',
      layoutVersion: 1,
      credentialHome: codexHome,
      stateRoot: codexHome,
      sqliteHome: codexHome,
      prepared: true,
      identity: codexIdentity,
    },
    quota: {
      owner: { accountRef: 'codex-main-ref', ...codexIdentity },
      source: 'codex_official_readonly',
      status: 'ok',
      observedAt: f.now - 10_000,
      items: [
        {
          label: '5小时使用限额',
          poolId: 'codex-main',
          usedPercent: 30,
          percentKind: 'used',
          resetsAt: new Date(f.now + 3600_000).toISOString(),
        },
      ],
    },
  };
  f.saveAccounts();

  const configs = {
    codex: { id: 'codex', clientId: 'openai', defaultModel: 'gpt-6.2-sol', accountRef: 'codex-main-ref' },
    'gemini-neon': f.agyCat('gemini-neon', 'gemini-4-neon-high', AGY_PRIMARY_REF),
    'gemini-default': f.agyCat('gemini-default', 'gemini-4-neon-high', 'gemini'),
    'kimi31-pro': f.kimiCat('kimi31-pro', 'kimi-primary-private-ref'),
  };

  const slowTimers = [];
  t.after(() => {
    for (const timer of slowTimers) clearTimeout(timer);
  });
  const slowSecurityExec = () =>
    new Promise((_resolve, reject) => {
      slowTimers.push(setTimeout(() => reject(new Error('agy_keychain_exec_failed')), 350));
    });
  const agyOwnerOptions = { platform: 'darwin', env: {}, securityExec: slowSecurityExec };

  const startedAt = performance.now();
  const result = await readAccountRoutingCapacity({
    projectRoot: f.root,
    configs,
    observedAt: f.now,
    agyOwnerOptions,
  });
  const elapsedMs = performance.now() - startedAt;

  assert.ok(
    elapsedMs < 200,
    `slow AGY keychain (350ms) must degrade within bounded budget, took ${elapsedMs.toFixed(1)}ms`,
  );
  // Codex, Kimi, and file-backed AGY remain fresh; only slow default gemini keychain degrades
  assert.equal(result.get('codex').capacityFacts.current.state, 'fresh');
  assert.equal(result.get('codex').capacityFacts.current.windows[0].remainingPercent, 70);
  assert.equal(result.get('kimi31-pro').capacityFacts.current.state, 'fresh');
  assert.equal(result.get('kimi31-pro').capacityFacts.current.windows[0].remainingPercent, 75);
  assert.equal(result.get('gemini-neon').capacityFacts.current.state, 'fresh');
  assert.equal(result.get('gemini-neon').capacityFacts.current.windows[0].remainingPercent, 64);
  assert.equal(result.get('gemini-default').capacityFacts.current.state, 'unknown');
  assert.equal(result.get('gemini-default').capacityFacts.current.reason, 'source_unavailable');

  // End-to-end RuntimeRoutingDispatchPreflight for Codex target with slow AGY keychain in full catalog
  const source = new RuntimeRoutingCandidateCatalogSource({
    getConfigs: () => configs,
    projectRoot: f.root,
    agyOwnerOptions,
  });
  const resolver = new RoutingContextResolver({
    signalStore: {
      getOwnerRevision: async () => 0,
      readDecisionProjection: async () =>
        buildRoutingSignalDecisionProjection({ ownerId: 'owner', revision: 0, events: [] }),
      listByOwner: async () => [],
    },
    preferenceStore: { listByOwner: async () => [] },
    profileRevisionSource: { load: async () => ({ status: 'fresh', profiles: [] }) },
  });
  const preflight = new RuntimeRoutingDispatchPreflight({
    catalogSource: source,
    preflightService: new RoutingPreflightService({ resolver }),
    now: () => f.now,
  });
  const preflightStartedAt = performance.now();
  const decision = await preflight.preflight({ ownerId: 'owner', targetCatIds: ['codex'] });
  const preflightElapsedMs = performance.now() - preflightStartedAt;
  assert.ok(
    preflightElapsedMs < 200,
    `Codex-only preflight must not be stalled by 350ms AGY keychain, took ${preflightElapsedMs.toFixed(1)}ms`,
  );
  assert.equal(decision.resolverState, 'fresh');
  assert.equal(decision.targets[0].capacityFacts.current.state, 'fresh');
  assert.equal(decision.targets[0].capacityFacts.current.windows[0].remainingPercent, 70);
});

test('Kimi member env HOME / Windows USERPROFILE diverts unpinned OAuth launch to unknown at A and C while pinned KIMI_CODE_HOME stays fresh', async (t) => {
  const f = await createFixture(t);

  // Two distinct Kimi login homes with the exact same managed:kimi-code model but different credentials.
  const sampledHostHome = join(f.root, 'kimi-host-home');
  const memberAltHome = join(f.root, 'kimi-member-alt-home');
  writeKimiHome(join(sampledHostHome, '.kimi-code'), 'kimi-sampled-host-secret');
  writeKimiHome(join(memberAltHome, '.kimi-code'), 'kimi-member-alt-secret');

  // Unpinned OAuth account (no KIMI_CODE_HOME in account envVars) + pinned OAuth account (explicit KIMI_CODE_HOME).
  f.accounts['kimi-unpinned-oauth'] = {
    clientId: 'kimi',
    authType: 'oauth',
    displayName: 'Kimi Unpinned OAuth',
    envVars: {},
  };
  f.accounts['kimi-pinned-oauth'] = {
    clientId: 'kimi',
    authType: 'oauth',
    displayName: 'Kimi Pinned OAuth',
    envVars: { KIMI_CODE_HOME: join(sampledHostHome, '.kimi-code') },
  };
  f.saveAccounts();

  const savedRef = process.env.KIMI_TEST_MEMBER_HOME_REF;
  process.env.HOME = sampledHostHome;
  delete process.env.KIMI_CODE_HOME;
  process.env.KIMI_TEST_MEMBER_HOME_REF = memberAltHome;
  t.after(() => {
    if (savedRef === undefined) delete process.env.KIMI_TEST_MEMBER_HOME_REF;
    else process.env.KIMI_TEST_MEMBER_HOME_REF = savedRef;
  });

  const unpinnedOwner = resolveKimiQuotaExecutionOwner(f.root, 'kimi-unpinned-oauth');
  const pinnedOwner = resolveKimiQuotaExecutionOwner(f.root, 'kimi-pinned-oauth');
  assert.ok(unpinnedOwner?.snapshot.credentialVersion);
  assert.ok(pinnedOwner?.snapshot.credentialVersion);
  assert.equal(unpinnedOwner.shareDir, realpathSync(join(sampledHostHome, '.kimi-code')));
  assert.equal(pinnedOwner.shareDir, realpathSync(join(sampledHostHome, '.kimi-code')));

  for (const owner of [unpinnedOwner, pinnedOwner]) {
    assert.equal(
      recordKimiQuota({
        root: f.root,
        account: owner.snapshot,
        observedAt: f.now - 10_000,
        items: [{ label: '每周使用限额', usedPercent: 17, percentKind: 'used', poolId: 'kimi-weekly' }],
      }),
      true,
    );
  }

  const configs = {
    'kimi-unpinned-home-override': f.kimiCat('kimi-unpinned-home-override', 'kimi-unpinned-oauth', {
      carrier: 'cli',
      env: { HOME: memberAltHome },
    }),
    'kimi-unpinned-home-template': f.kimiCat('kimi-unpinned-home-template', 'kimi-unpinned-oauth', {
      carrier: 'cli',
      env: { HOME: '${KIMI_TEST_MEMBER_HOME_REF}' },
    }),
    'kimi-unpinned-same-home': f.kimiCat('kimi-unpinned-same-home', 'kimi-unpinned-oauth', {
      carrier: 'cli',
      env: { HOME: sampledHostHome },
    }),
    'kimi-pinned-with-member-home': f.kimiCat('kimi-pinned-with-member-home', 'kimi-pinned-oauth', {
      carrier: 'cli',
      env: { HOME: memberAltHome },
    }),
  };

  // Real KimiAgentService launch proof: unpinned account with member HOME launches into memberAltHome/.kimi-code,
  // whereas pinned KIMI_CODE_HOME stays in sampledHostHome/.kimi-code.
  const workspace = { usesDefaultWorkspace: false, workingProjectRoot: f.root };
  const frozenUnpinned = await freezeExecutionAccountBinding({
    catId: 'kimi-unpinned-home-override',
    catConfig: configs['kimi-unpinned-home-override'],
    workspace,
  });
  const frozenPinned = await freezeExecutionAccountBinding({
    catId: 'kimi-pinned-with-member-home',
    catConfig: configs['kimi-pinned-with-member-home'],
    workspace,
  });
  const unpinnedService = new KimiAgentService({
    catId: 'kimi-unpinned-home-override',
    model: 'kimi-code/k3.1-pro',
    mcpServerPath: '',
  });
  const pinnedService = new KimiAgentService({
    catId: 'kimi-pinned-with-member-home',
    model: 'kimi-code/k3.1-pro',
    mcpServerPath: '',
  });
  const unpinnedCapture = await unpinnedService.captureInvocationOptions({
    accountEnv: frozenUnpinned.accountEnv,
    workingDirectory: f.root,
    mcpSupport: true,
  });
  const pinnedCapture = await pinnedService.captureInvocationOptions({
    accountEnv: frozenPinned.accountEnv,
    workingDirectory: f.root,
    mcpSupport: true,
  });
  assert.equal(
    realpathSync(unpinnedCapture.frozenKimiMcpConfig.nativeDirectory),
    realpathSync(join(memberAltHome, '.kimi-code')),
    'real KimiAgentService launches into member HOME directory when account has no KIMI_CODE_HOME',
  );
  assert.equal(
    realpathSync(pinnedCapture.frozenKimiMcpConfig.nativeDirectory),
    realpathSync(join(sampledHostHome, '.kimi-code')),
    'real KimiAgentService stays in account KIMI_CODE_HOME when account pins it',
  );

  // Selection A
  const atA = await readAccountRoutingCapacity({ projectRoot: f.root, configs, observedAt: f.now });
  assert.equal(
    atA.get('kimi-unpinned-home-override').capacityFacts.current.state,
    'unknown',
    'Selection A must degrade to unknown when member HOME diverts unpinned OAuth account',
  );
  assert.equal(
    atA.get('kimi-unpinned-home-override').capacityFacts.switchRequired.length,
    0,
    'Selection A must not leak the same sampled host credential back via switchRequired',
  );
  assert.equal(
    atA.get('kimi-unpinned-home-template').capacityFacts.current.state,
    'unknown',
    'Selection A must expand ${VAR} member HOME templates and degrade to unknown',
  );
  assert.equal(
    atA.get('kimi-unpinned-same-home').capacityFacts.current.state,
    'fresh',
    'Selection A stays fresh when member HOME resolves to the exact same sampled directory and credential',
  );
  assert.equal(atA.get('kimi-unpinned-same-home').capacityFacts.current.windows[0].remainingPercent, 83);
  assert.equal(
    atA.get('kimi-pinned-with-member-home').capacityFacts.current.state,
    'fresh',
    'Selection A stays fresh when account pins KIMI_CODE_HOME despite member HOME override',
  );
  assert.equal(atA.get('kimi-pinned-with-member-home').capacityFacts.current.windows[0].remainingPercent, 83);

  // Freeze & Preflight C (with frozenKimiMcpConfig captured from real KimiAgentService)
  const frozenUnpinnedWithMcp = await freezeExecutionAccountBinding({
    catId: 'kimi-unpinned-home-override',
    catConfig: configs['kimi-unpinned-home-override'],
    workspace,
    providerOptions: unpinnedCapture,
  });
  const frozenPinnedWithMcp = await freezeExecutionAccountBinding({
    catId: 'kimi-pinned-with-member-home',
    catConfig: configs['kimi-pinned-with-member-home'],
    workspace,
    providerOptions: pinnedCapture,
  });
  assert.equal(frozenUnpinnedWithMcp.executionAccount.credentialVersion, undefined);
  assert.equal(frozenPinnedWithMcp.executionAccount.credentialVersion, pinnedOwner.snapshot.credentialVersion);

  const atC = await readAccountRoutingCapacity({
    projectRoot: f.root,
    configs,
    observedAt: f.now,
    executionBindings: [
      buildRoutingExecutionBindingProof('kimi-unpinned-home-override', frozenUnpinnedWithMcp),
      buildRoutingExecutionBindingProof('kimi-pinned-with-member-home', frozenPinnedWithMcp),
    ],
  });
  assert.equal(
    atC.get('kimi-unpinned-home-override').capacityFacts.current.state,
    'unknown',
    'Preflight C must degrade to unknown when member HOME diverts unpinned OAuth account',
  );
  assert.equal(atC.get('kimi-pinned-with-member-home').capacityFacts.current.state, 'fresh');
  assert.equal(atC.get('kimi-pinned-with-member-home').capacityFacts.current.windows[0].remainingPercent, 83);

  // Same entry point for Windows USERPROFILE (without KIMI_CODE_HOME) and pinned KIMI_CODE_HOME on win32
  const winHostEnv = { USERPROFILE: sampledHostHome };
  const winConfigs = {
    'kimi-win-unpinned-userprofile': f.kimiCat('kimi-win-unpinned-userprofile', 'kimi-unpinned-oauth', {
      carrier: 'cli',
      env: { USERPROFILE: memberAltHome },
    }),
    'kimi-win-unpinned-userprofile-case': f.kimiCat('kimi-win-unpinned-userprofile-case', 'kimi-unpinned-oauth', {
      carrier: 'cli',
      env: { UserProfile: memberAltHome },
    }),
    'kimi-win-pinned-userprofile': f.kimiCat('kimi-win-pinned-userprofile', 'kimi-pinned-oauth', {
      carrier: 'cli',
      env: { USERPROFILE: memberAltHome },
    }),
  };
  const atWinA = await readAccountRoutingCapacity({
    projectRoot: f.root,
    configs: winConfigs,
    observedAt: f.now,
    kimiOwnerOptions: { hostEnv: winHostEnv, platform: 'win32' },
  });
  assert.equal(
    atWinA.get('kimi-win-unpinned-userprofile').capacityFacts.current.state,
    'unknown',
    'win32 USERPROFILE override must degrade unpinned OAuth account to unknown',
  );
  assert.equal(
    atWinA.get('kimi-win-unpinned-userprofile-case').capacityFacts.current.state,
    'unknown',
    'win32 case-variant UserProfile override must degrade unpinned OAuth account to unknown',
  );
  assert.equal(
    atWinA.get('kimi-win-pinned-userprofile').capacityFacts.current.state,
    'fresh',
    'win32 account with pinned KIMI_CODE_HOME must remain fresh despite member USERPROFILE override',
  );
  assert.equal(atWinA.get('kimi-win-pinned-userprofile').capacityFacts.current.windows[0].remainingPercent, 83);

  // Same entry point for Windows USERPROFILE at Preflight C
  const winUnpinnedOwner = resolveKimiQuotaExecutionOwner(f.root, 'kimi-unpinned-oauth', winHostEnv, 'win32');
  const winPinnedOwner = resolveKimiQuotaExecutionOwner(f.root, 'kimi-pinned-oauth', winHostEnv, 'win32');
  assert.ok(winUnpinnedOwner?.snapshot.credentialVersion);
  assert.ok(winPinnedOwner?.snapshot.credentialVersion);
  const atWinC = await readAccountRoutingCapacity({
    projectRoot: f.root,
    configs: winConfigs,
    observedAt: f.now,
    kimiOwnerOptions: { hostEnv: winHostEnv, platform: 'win32' },
    executionBindings: [
      {
        catId: 'kimi-win-unpinned-userprofile',
        providerId: 'kimi',
        accountRevision: winUnpinnedOwner.snapshot.accountRevision,
        credentialVersion: winUnpinnedOwner.snapshot.credentialVersion,
        carrier: 'cli',
        model: 'kimi-code/k3.1-pro',
        memberEnv: { USERPROFILE: memberAltHome },
        kimiLaunchEnv: { USERPROFILE: memberAltHome },
      },
      {
        catId: 'kimi-win-pinned-userprofile',
        providerId: 'kimi',
        accountRevision: winPinnedOwner.snapshot.accountRevision,
        credentialVersion: winPinnedOwner.snapshot.credentialVersion,
        carrier: 'cli',
        model: 'kimi-code/k3.1-pro',
        memberEnv: { USERPROFILE: memberAltHome },
        kimiLaunchEnv: { USERPROFILE: memberAltHome, KIMI_CODE_HOME: join(sampledHostHome, '.kimi-code') },
      },
    ],
  });
  assert.equal(
    atWinC.get('kimi-win-unpinned-userprofile').capacityFacts.current.state,
    'unknown',
    'win32 Preflight C must degrade unpinned OAuth account with USERPROFILE override to unknown',
  );
  assert.equal(atWinC.get('kimi-win-pinned-userprofile').capacityFacts.current.state, 'fresh');
  assert.equal(atWinC.get('kimi-win-pinned-userprofile').capacityFacts.current.windows[0].remainingPercent, 83);
});

test('Kimi relative KIMI_CODE_HOME and relative HOME-derived dirs fail closed at A and C across distinct API vs thread cwd while absolute KIMI_CODE_HOME stays fresh', async (t) => {
  const f = await createFixture(t);
  const apiCwd = join(f.root, 'api-cwd');
  const threadWs = join(f.root, 'thread-workspace');
  mkdirSync(apiCwd, { recursive: true });
  mkdirSync(threadWs, { recursive: true });

  // Put identically configured managed:kimi-code homes in BOTH apiCwd (83%) and threadWs (29%) with different credentials.
  writeKimiHome(join(apiCwd, 'kimi-rel-home'), 'kimi-api-rel-code-secret');
  writeKimiHome(join(threadWs, 'kimi-rel-home'), 'kimi-thread-rel-code-secret');
  writeKimiHome(join(apiCwd, 'rel-user-home', '.kimi-code'), 'kimi-api-rel-user-secret');
  writeKimiHome(join(threadWs, 'rel-user-home', '.kimi-code'), 'kimi-thread-rel-user-secret');

  const absApiKimiHome = join(apiCwd, 'kimi-rel-home');
  f.accounts['kimi-rel-code-home'] = {
    clientId: 'kimi',
    authType: 'oauth',
    displayName: 'Kimi Relative Code Home',
    envVars: { KIMI_CODE_HOME: './kimi-rel-home' },
  };
  f.accounts['kimi-rel-account-home'] = {
    clientId: 'kimi',
    authType: 'oauth',
    displayName: 'Kimi Relative Account Home',
    envVars: { HOME: './rel-user-home' },
  };
  f.accounts['kimi-unpinned-rel-member'] = {
    clientId: 'kimi',
    authType: 'oauth',
    displayName: 'Kimi Unpinned For Relative Member Home',
    envVars: {},
  };
  f.accounts['kimi-abs-code-home'] = {
    clientId: 'kimi',
    authType: 'oauth',
    displayName: 'Kimi Absolute Code Home',
    envVars: { KIMI_CODE_HOME: absApiKimiHome },
  };
  f.saveAccounts();

  const savedCwd = process.cwd();
  process.chdir(apiCwd);
  process.env.HOME = join(apiCwd, 'rel-user-home');
  delete process.env.KIMI_CODE_HOME;
  t.after(() => {
    process.chdir(savedCwd);
  });

  // Sample in API cwd (all four resolve under apiCwd and record 83%)
  const relCodeOwner = resolveKimiQuotaExecutionOwner(f.root, 'kimi-rel-code-home');
  const relAccountHomeOwner = resolveKimiQuotaExecutionOwner(f.root, 'kimi-rel-account-home');
  const unpinnedOwner = resolveKimiQuotaExecutionOwner(f.root, 'kimi-unpinned-rel-member');
  const absOwner = resolveKimiQuotaExecutionOwner(f.root, 'kimi-abs-code-home');
  for (const owner of [relCodeOwner, relAccountHomeOwner, unpinnedOwner, absOwner]) {
    assert.ok(owner?.snapshot.credentialVersion);
    assert.equal(
      recordKimiQuota({
        root: f.root,
        account: owner.snapshot,
        observedAt: f.now - 10_000,
        items: [{ label: '每周使用限额', usedPercent: 17, percentKind: 'used', poolId: 'kimi-weekly' }],
      }),
      true,
    );
  }

  const configs = {
    'kimi-rel-code': f.kimiCat('kimi-rel-code', 'kimi-rel-code-home', { carrier: 'cli' }),
    'kimi-rel-acc-home': f.kimiCat('kimi-rel-acc-home', 'kimi-rel-account-home', { carrier: 'cli' }),
    'kimi-rel-member-home': f.kimiCat('kimi-rel-member-home', 'kimi-unpinned-rel-member', {
      carrier: 'cli',
      env: { HOME: './rel-user-home' },
    }),
    'kimi-abs-pinned': f.kimiCat('kimi-abs-pinned', 'kimi-abs-code-home', {
      carrier: 'cli',
      env: { HOME: './rel-user-home' },
    }),
  };

  // Verify real KimiAgentService launch resolves relative nativeDirectory against threadWs,
  // while absolute KIMI_CODE_HOME stays pinned to apiCwd/kimi-rel-home.
  const threadWorkspace = {
    usesDefaultWorkspace: false,
    workingDirectory: threadWs,
    workingProjectRoot: threadWs,
  };
  const frozenRelCodePre = await freezeExecutionAccountBinding({
    catId: 'kimi-rel-code',
    catConfig: configs['kimi-rel-code'],
    workspace: threadWorkspace,
  });
  const frozenAbsPre = await freezeExecutionAccountBinding({
    catId: 'kimi-abs-pinned',
    catConfig: configs['kimi-abs-pinned'],
    workspace: threadWorkspace,
  });
  const relCapture = await new KimiAgentService({
    catId: 'kimi-rel-code',
    model: 'kimi-code/k3.1-pro',
    mcpServerPath: '',
  }).captureInvocationOptions({
    accountEnv: frozenRelCodePre.accountEnv,
    workingDirectory: threadWs,
    mcpSupport: true,
  });
  const absCapture = await new KimiAgentService({
    catId: 'kimi-abs-pinned',
    model: 'kimi-code/k3.1-pro',
    mcpServerPath: '',
  }).captureInvocationOptions({
    accountEnv: frozenAbsPre.accountEnv,
    workingDirectory: threadWs,
    mcpSupport: true,
  });
  assert.equal(
    realpathSync(resolve(threadWs, relCapture.frozenKimiMcpConfig.nativeDirectory)),
    realpathSync(join(threadWs, 'kimi-rel-home')),
    'real KimiAgentService relative KIMI_CODE_HOME resolves under threadWs when child runs in threadWs',
  );
  assert.equal(
    realpathSync(resolve(threadWs, absCapture.frozenKimiMcpConfig.nativeDirectory)),
    realpathSync(absApiKimiHome),
    'real KimiAgentService absolute KIMI_CODE_HOME stays in apiCwd/kimi-rel-home regardless of threadWs',
  );

  // Selection A (no thread cwd available): all relative paths must fail closed to unknown; absolute stays fresh 83%.
  const atA = await readAccountRoutingCapacity({ projectRoot: f.root, configs, observedAt: f.now });
  for (const id of ['kimi-rel-code', 'kimi-rel-acc-home', 'kimi-rel-member-home']) {
    assert.equal(
      atA.get(id).capacityFacts.current.state,
      'unknown',
      `Selection A must degrade relative launch dir to unknown for ${id}`,
    );
  }
  assert.equal(atA.get('kimi-abs-pinned').capacityFacts.current.state, 'fresh');
  assert.equal(atA.get('kimi-abs-pinned').capacityFacts.current.windows[0].remainingPercent, 83);

  // Freeze & Preflight C with threadWs !== apiCwd: all relative paths resolve under threadWs != apiCwd -> unknown.
  const frozenRelCode = await freezeExecutionAccountBinding({
    catId: 'kimi-rel-code',
    catConfig: configs['kimi-rel-code'],
    workspace: threadWorkspace,
    providerOptions: relCapture,
  });
  const frozenRelAccHome = await freezeExecutionAccountBinding({
    catId: 'kimi-rel-acc-home',
    catConfig: configs['kimi-rel-acc-home'],
    workspace: threadWorkspace,
  });
  const frozenRelMemberHome = await freezeExecutionAccountBinding({
    catId: 'kimi-rel-member-home',
    catConfig: configs['kimi-rel-member-home'],
    workspace: threadWorkspace,
  });
  const frozenAbs = await freezeExecutionAccountBinding({
    catId: 'kimi-abs-pinned',
    catConfig: configs['kimi-abs-pinned'],
    workspace: threadWorkspace,
    providerOptions: absCapture,
  });
  assert.equal(frozenRelCode.executionAccount.credentialVersion, undefined);
  assert.equal(frozenRelAccHome.executionAccount.credentialVersion, undefined);
  assert.equal(frozenRelMemberHome.executionAccount.credentialVersion, undefined);
  assert.equal(frozenAbs.executionAccount.credentialVersion, absOwner.snapshot.credentialVersion);

  const atC = await readAccountRoutingCapacity({
    projectRoot: f.root,
    configs,
    observedAt: f.now,
    executionBindings: [
      buildRoutingExecutionBindingProof('kimi-rel-code', frozenRelCode),
      buildRoutingExecutionBindingProof('kimi-rel-acc-home', frozenRelAccHome),
      buildRoutingExecutionBindingProof('kimi-rel-member-home', frozenRelMemberHome),
      buildRoutingExecutionBindingProof('kimi-abs-pinned', frozenAbs),
    ],
  });
  for (const id of ['kimi-rel-code', 'kimi-rel-acc-home', 'kimi-rel-member-home']) {
    assert.equal(
      atC.get(id).capacityFacts.current.state,
      'unknown',
      `Preflight C must degrade relative launch dir in threadWs to unknown for ${id}`,
    );
  }
  assert.equal(atC.get('kimi-abs-pinned').capacityFacts.current.state, 'fresh');
  assert.equal(atC.get('kimi-abs-pinned').capacityFacts.current.windows[0].remainingPercent, 83);

  // Windows relative USERPROFILE at Selection A also fails closed to unknown
  const winRelAtA = await readAccountRoutingCapacity({
    projectRoot: f.root,
    configs: {
      'kimi-win-rel-up': f.kimiCat('kimi-win-rel-up', 'kimi-unpinned-rel-member', {
        carrier: 'cli',
        env: { USERPROFILE: 'rel-user-home' },
      }),
    },
    observedAt: f.now,
    kimiOwnerOptions: { hostEnv: { USERPROFILE: join(apiCwd, 'rel-user-home') }, platform: 'win32' },
  });
  assert.equal(winRelAtA.get('kimi-win-rel-up').capacityFacts.current.state, 'unknown');
});
