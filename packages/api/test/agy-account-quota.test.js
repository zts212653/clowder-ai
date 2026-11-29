import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { Worker } from 'node:worker_threads';
import Fastify from 'fastify';
import { agyOAuthFile, prepareAgyAccount } from '../dist/config/agy-account.js';
import { resolveAgyQuotaExecutionOwner } from '../dist/config/agy-quota-identity.js';
import { writeCatalogAccount } from '../dist/config/catalog-accounts.js';
import { accountsRoutes } from '../dist/routes/accounts.js';
import * as agyQuotaRoute from '../dist/routes/accounts-agy-quota.js';
import { buildAgyUsageProcessEnv } from '../dist/routes/accounts-agy-quota.js';
import { parseAgyCliUsageOutput } from '../dist/routes/agy-cli-usage-parser.js';
import { invalidateCliCommand } from '../dist/utils/cli-resolve.js';

function encodeGoKeyringOAuth({ acc, ref, expiryIso, email }) {
  const payload = {
    auth_method: 'consumer',
    ...(email ? { id_token_email: email } : {}),
    token: {
      access_token: acc,
      refresh_token: ref,
      token_type: 'Bearer',
      expiry: expiryIso,
    },
  };
  return `go-keyring-base64:${Buffer.from(JSON.stringify(payload), 'utf8').toString('base64')}`;
}

function writePrivateMacKeychainItem(profileHome, secretValue) {
  const kcDir = join(profileHome, 'Library', 'Keychains');
  const prefDir = join(profileHome, 'Library', 'Preferences');
  mkdirSync(kcDir, { recursive: true, mode: 0o700 });
  mkdirSync(prefDir, { recursive: true, mode: 0o700 });
  const kcPath = join(kcDir, 'cat-cafe.keychain-db');
  const env = { HOME: profileHome, PATH: '/usr/bin:/bin' };
  try {
    execFileSync('/usr/bin/security', ['create-keychain', '-p', '', kcPath], { env, stdio: 'ignore' });
  } catch {
    // Already created
  }
  chmodSync(kcPath, 0o600);
  execFileSync('/usr/bin/security', ['unlock-keychain', '-p', '', kcPath], { env, stdio: 'ignore' });
  if (secretValue !== null) {
    execFileSync(
      '/usr/bin/security',
      ['add-generic-password', '-U', '-a', 'antigravity', '-s', 'gemini', '-w', secretValue, kcPath],
      { env, stdio: 'ignore' },
    );
  }
  return kcPath;
}

function writeAgyConsumerToken(credentialHome, { acc, ref, expiryIso, email }) {
  writeFileSync(
    agyOAuthFile(credentialHome),
    JSON.stringify({
      auth_method: 'consumer',
      ...(email ? { id_token_email: email } : {}),
      token: {
        access_token: acc,
        refresh_token: ref,
        expiry: expiryIso,
      },
    }),
    { mode: 0o600 },
  );
  chmodSync(agyOAuthFile(credentialHome), 0o600);
}

function writeCatCatalogWithAgyProfiles(projectRoot, profiles) {
  mkdirSync(join(projectRoot, '.cat-cafe'), { recursive: true });
  const catalog = {
    version: 2,
    breeds: [
      {
        id: 'siamese',
        catId: profiles[0]?.catId ?? 'gemini-carbon',
        name: '暹罗猫',
        displayName: '暹罗猫',
        avatar: '/avatars/gemini.png',
        color: { primary: '#2563eb', secondary: '#93c5fd' },
        mentionPatterns: profiles.map((p) => `@${p.catId}`),
        roleDescription: 'fixture',
        defaultVariantId: `${profiles[0]?.catId ?? 'gemini-carbon'}-default`,
        variants: profiles.map((p) => ({
          id: `${p.catId}-default`,
          catId: p.catId,
          carrier: 'cli',
          clientId: 'google',
          defaultModel: p.model,
          mcpSupport: true,
          accountRef: p.accountRef ?? 'gemini',
          mentionPatterns: [`@${p.catId}`],
          cli: { command: 'agy', outputFormat: 'stream-json' },
          ...(p.agyProfile === null
            ? {}
            : {
                agyProfile: {
                  enabled: true,
                  carrier: 'native',
                  profileId: p.profileId,
                  homeRoot: p.homeRoot,
                  model: p.model,
                  autoApprove: true,
                  trustedWorkspaces: [],
                },
              }),
        })),
      },
    ],
    roster: Object.fromEntries(
      profiles.map((p) => [
        p.catId,
        {
          family: p.family ?? 'siamese',
          roles: ['assistant'],
          lead: false,
          available: p.available !== false,
          evaluation: 'fixture',
        },
      ]),
    ),
    reviewPolicy: {
      requireDifferentFamily: false,
      preferActiveInThread: false,
      preferLead: false,
      excludeUnavailable: true,
    },
    coCreator: { name: 'Owner', aliases: ['Owner'], mentionPatterns: ['@owner'] },
  };
  writeFileSync(join(projectRoot, '.cat-cafe', 'cat-catalog.json'), JSON.stringify(catalog, null, 2));
  writeFileSync(join(projectRoot, 'cat-template.json'), JSON.stringify(catalog, null, 2));
}

describe('Official AGY CLI /usage JSON parser (parseAgyCliUsageOutput)', () => {
  it('separates Gemini Models and Claude/GPT Models into distinct poolIds and never fabricates missing or zero reset_time', () => {
    const rawJson = JSON.stringify({
      conversation_id: '',
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          groups: [
            {
              name: 'Gemini Models',
              buckets: [
                {
                  id: 'gemini-weekly',
                  name: 'Weekly Limit Remaining',
                  window: 'weekly',
                  remaining_fraction: 0.4866,
                  reset_time: '2026-11-20T23:28:16Z',
                },
                {
                  id: 'gemini-5h',
                  name: 'Five Hour Limit Remaining',
                  window: '5h',
                  remaining_fraction: 0.8298,
                  reset_time: '2026-11-17T08:52:21Z',
                },
              ],
            },
            {
              name: 'Claude and GPT models',
              buckets: [
                {
                  id: '3p-weekly',
                  name: 'Weekly Limit Remaining',
                  window: 'weekly',
                  remaining_fraction: 0.9797,
                  reset_time: '2026-11-20T03:25:36Z',
                },
                {
                  id: '3p-5h',
                  name: 'Five Hour Limit Remaining',
                  window: '5h',
                  remaining_fraction: 1,
                  // Unstarted window / Go zero time must NOT become a fake timestamp
                  reset_time: '0001-01-01T00:00:00Z',
                },
              ],
            },
          ],
        },
      },
    });

    const items = parseAgyCliUsageOutput(rawJson);
    assert.equal(items.length, 4);

    assert.deepEqual(items[0], {
      label: 'Gemini · 每周使用限额',
      usedPercent: 48.66,
      percentKind: 'remaining',
      poolId: 'agy-gemini',
      resetsAt: '2026-11-20T23:28:16Z',
    });
    assert.deepEqual(items[1], {
      label: 'Gemini · 5小时使用限额',
      usedPercent: 82.98,
      percentKind: 'remaining',
      poolId: 'agy-gemini',
      resetsAt: '2026-11-17T08:52:21Z',
    });
    assert.deepEqual(items[2], {
      label: 'Claude / GPT · 每周使用限额',
      usedPercent: 97.97,
      percentKind: 'remaining',
      poolId: 'agy-claude-gpt',
      resetsAt: '2026-11-20T03:25:36Z',
    });
    assert.deepEqual(items[3], {
      label: 'Claude / GPT · 5小时使用限额',
      usedPercent: 100,
      percentKind: 'remaining',
      poolId: 'agy-claude-gpt',
    });

    assert.deepEqual(parseAgyCliUsageOutput('{"status":"ERROR"}'), []);
    assert.deepEqual(parseAgyCliUsageOutput('not-json'), []);
  });
});

describe('Account-scoped AGY quota route (/api/accounts/:profileId/agy/quota)', () => {
  it('isolates managed account.agy observations, preserves credentialVersion across access_token auto-refresh, and rejects OAuth grant swaps in flight with 409', async (t) => {
    const sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'f051-agy-account-quota-')));
    const configRoot = join(sandbox, 'config-root');
    mkdirSync(join(configRoot, '.cat-cafe'), { recursive: true });

    const envKeys = [
      'CAT_CAFE_GLOBAL_CONFIG_ROOT',
      'HOME',
      'GOOGLE_API_KEY',
      'GEMINI_API_KEY',
      'SSH_TTY',
      'SSH_CLIENT',
      'SSH_CONNECTION',
    ];
    const savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
    process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = configRoot;
    process.env.HOME = sandbox;
    delete process.env.GOOGLE_API_KEY;
    delete process.env.GEMINI_API_KEY;
    delete process.env.SSH_TTY;
    delete process.env.SSH_CLIENT;
    delete process.env.SSH_CONNECTION;

    t.after(() => {
      for (const key of envKeys) {
        if (savedEnv[key] === undefined) delete process.env[key];
        else process.env[key] = savedEnv[key];
      }
      rmSync(sandbox, { recursive: true, force: true });
    });

    const agyRefA = 'agy-11111111-1111-4111-8111-111111111111';
    const agyRefB = 'agy-22222222-2222-4222-8222-222222222222';
    const agyRefUnlogged = 'agy-33333333-3333-4333-8333-333333333333';

    const layoutA = await prepareAgyAccount(configRoot, agyRefA);
    const layoutB = await prepareAgyAccount(configRoot, agyRefB);
    const layoutUnlogged = await prepareAgyAccount(configRoot, agyRefUnlogged);

    const now = Date.now();
    writeAgyConsumerToken(layoutA.credentialHome, {
      acc: 'fix-a1',
      ref: 'ref-a1',
      expiryIso: new Date(now + 3_600_000).toISOString(),
    });
    // Start B with an expired access_token + valid refresh_token ('refreshable')
    writeAgyConsumerToken(layoutB.credentialHome, {
      acc: 'fix-b1-old',
      ref: 'ref-b1-keep',
      expiryIso: new Date(now - 60_000).toISOString(),
    });

    writeCatalogAccount(configRoot, agyRefA, {
      authType: 'oauth',
      clientId: 'google',
      displayName: 'AGY 一号',
      agy: layoutA,
    });
    writeCatalogAccount(configRoot, agyRefB, {
      authType: 'oauth',
      clientId: 'google',
      displayName: 'AGY 二号',
      agy: layoutB,
    });
    writeCatalogAccount(configRoot, agyRefUnlogged, {
      authType: 'oauth',
      clientId: 'google',
      displayName: 'AGY 未登录号',
      agy: layoutUnlogged,
    });

    const seenTargets = [];
    let onSampleHook = null;
    const app = Fastify();
    t.after(async () => {
      await app.close();
    });

    await app.register(accountsRoutes, {
      agyQuotaSampler: async (target) => {
        seenTargets.push(target);
        if (onSampleHook) await onSampleHook(target);
        const observedAt = Date.UTC(2026, 10, 17, 8, 0, 0);
        return {
          observedAt,
          items: [
            {
              label: 'Gemini · 每周使用限额',
              usedPercent: 49,
              percentKind: 'remaining',
              poolId: 'agy-gemini',
              resetsAt: '2026-11-20T23:28:16Z',
            },
            {
              label: 'Claude / GPT · 每周使用限额',
              usedPercent: 98,
              percentKind: 'remaining',
              poolId: 'agy-claude-gpt',
              resetsAt: '2026-11-20T03:25:36Z',
            },
          ],
        };
      },
    });

    // 1. Unlogged AGY account fails closed without invoking sampler
    const unloggedRes = await app.inject({
      method: 'POST',
      url: `/api/accounts/${agyRefUnlogged}/agy/quota`,
      headers: { 'x-cat-cafe-user': 'dev' },
      payload: { projectPath: configRoot },
    });
    assert.equal(unloggedRes.statusCode, 503);
    assert.equal(seenTargets.length, 0);

    // 2. Refreshing agyRefB while 'refreshable' simulates official agy renewing access_token in-place (same refresh_token) -> must succeed!
    onSampleHook = async () => {
      writeAgyConsumerToken(layoutB.credentialHome, {
        acc: 'fix-b1-new',
        ref: 'ref-b1-keep',
        expiryIso: new Date(Date.now() + 3_600_000).toISOString(),
      });
    };
    const refreshB = await app.inject({
      method: 'POST',
      url: `/api/accounts/${agyRefB}/agy/quota`,
      headers: { 'x-cat-cafe-user': 'dev' },
      payload: { projectPath: configRoot },
    });
    onSampleHook = null;
    assert.equal(refreshB.statusCode, 200, refreshB.body);
    assert.equal(seenTargets.length, 1);
    assert.equal(seenTargets[0].kind, 'cli_file');
    assert.equal(seenTargets[0].homePath, layoutB.credentialHome);

    const listRes = await app.inject({
      method: 'GET',
      url: `/api/accounts?projectPath=${encodeURIComponent(configRoot)}`,
      headers: { 'x-cat-cafe-user': 'dev' },
    });
    assert.equal(listRes.statusCode, 200);
    const providers = listRes.json().providers;
    const viewA = providers.find((p) => p.id === agyRefA);
    const viewB = providers.find((p) => p.id === agyRefB);
    const viewUnlogged = providers.find((p) => p.id === agyRefUnlogged);

    assert.equal(viewA?.agyQuotaReady, true);
    assert.equal(viewA?.agyQuota, undefined, 'agy-b observation must never leak onto agy-a');
    assert.equal(viewUnlogged?.agyQuotaReady, false);
    assert.equal(viewB?.agyQuotaReady, true);
    assert.equal(viewB?.agyQuota?.owner?.accountRef, agyRefB);
    assert.equal(viewB?.agyQuota?.items?.length, 2);

    // Ensure raw SQLite file never contains raw tokens
    const rawSqlite = readFileSync(join(configRoot, '.cat-cafe', 'agy-quota.sqlite'), 'latin1');
    assert.equal(rawSqlite.includes('ref-b1-keep'), false);
    assert.equal(rawSqlite.includes('fix-b1-new'), false);

    // 3. Re-logging agyRefB with a NEW refresh_token in flight rejects stale write with 409
    let releaseSwap;
    let notifyEntered;
    const swapGate = new Promise((resolve) => {
      releaseSwap = resolve;
    });
    const enteredSample = new Promise((resolve) => {
      notifyEntered = resolve;
    });
    onSampleHook = async () => {
      notifyEntered();
      await swapGate;
    };
    const inFlight = app.inject({
      method: 'POST',
      url: `/api/accounts/${agyRefB}/agy/quota`,
      headers: { 'x-cat-cafe-user': 'dev' },
      payload: { projectPath: configRoot },
    });
    await enteredSample;
    writeAgyConsumerToken(layoutB.credentialHome, {
      acc: 'fix-b2-swap',
      ref: 'ref-b2-swap',
      expiryIso: new Date(Date.now() + 3_600_000).toISOString(),
    });
    releaseSwap();
    const swapRes = await inFlight;
    assert.equal(swapRes.statusCode, 409, swapRes.body);
    assert.equal(swapRes.json().error, 'agy_quota_credential_changed');

    const afterSwap = await app.inject({
      method: 'GET',
      url: `/api/accounts?projectPath=${encodeURIComponent(configRoot)}`,
      headers: { 'x-cat-cafe-user': 'dev' },
    });
    const viewBAfter = afterSwap.json().providers.find((p) => p.id === agyRefB);
    assert.equal(viewBAfter?.agyQuotaReady, true);
    assert.equal(viewBAfter?.agyQuota, undefined, 'swapped OAuth grant must not inherit previous account reading');
  });

  it('supports builtin gemini OAuth account when active AGY native profiles share one verified identity, and hides reading as unknown on identity conflict', async (t) => {
    const sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'f051-agy-native-gemini-')));
    const configRoot = join(sandbox, 'config-root');
    const profilesRoot = join(sandbox, 'agy-profiles');
    mkdirSync(profilesRoot, { recursive: true });

    const envKeys = [
      'CAT_CAFE_GLOBAL_CONFIG_ROOT',
      'HOME',
      'GOOGLE_API_KEY',
      'GEMINI_API_KEY',
      'SSH_TTY',
      'SSH_CLIENT',
      'SSH_CONNECTION',
    ];
    const savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
    const origPlatformDesc = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = configRoot;
    process.env.HOME = sandbox;
    delete process.env.GOOGLE_API_KEY;
    delete process.env.GEMINI_API_KEY;
    delete process.env.SSH_TTY;
    delete process.env.SSH_CLIENT;
    delete process.env.SSH_CONNECTION;

    t.after(() => {
      if (origPlatformDesc) Object.defineProperty(process, 'platform', origPlatformDesc);
      for (const key of envKeys) {
        if (savedEnv[key] === undefined) delete process.env[key];
        else process.env[key] = savedEnv[key];
      }
      rmSync(sandbox, { recursive: true, force: true });
    });

    for (const prof of ['gemini-argon', 'agy-opus55-native']) {
      mkdirSync(join(profilesRoot, prof, 'Library', 'Keychains'), { recursive: true, mode: 0o700 });
      writeFileSync(join(profilesRoot, prof, 'Library', 'Keychains', 'cat-cafe.keychain-db'), 'mock-keychain', {
        mode: 0o600,
      });
    }

    writeCatalogAccount(configRoot, 'gemini', {
      authType: 'oauth',
      displayName: 'Gemini (OAuth)',
    });
    writeCatCatalogWithAgyProfiles(configRoot, [
      {
        catId: 'gemini-carbon',
        profileId: 'gemini-argon',
        homeRoot: profilesRoot,
        model: 'gemini-4-carbon-high',
      },
      {
        catId: 'agy-opus55',
        profileId: 'agy-opus55-native',
        homeRoot: profilesRoot,
        model: 'claude-opus-5-5-high',
        family: 'ragdoll',
      },
    ]);

    let keychainIdentityByHome = new Map([
      [join(profilesRoot, 'gemini-argon'), 'acct-shared-owner'],
      [join(profilesRoot, 'agy-opus55-native'), 'acct-shared-owner'],
    ]);

    const app = Fastify();
    t.after(async () => {
      await app.close();
    });
    await app.register(accountsRoutes, {
      agyKeychainIdentityInspector: (profileHome) => keychainIdentityByHome.get(profileHome),
      agyQuotaSampler: async () => ({
        observedAt: Date.UTC(2026, 10, 17, 8, 5, 0),
        items: [
          {
            label: 'Gemini · 每周使用限额',
            usedPercent: 48.66,
            percentKind: 'remaining',
            poolId: 'agy-gemini',
            resetsAt: '2026-11-20T23:28:16Z',
          },
          {
            label: 'Claude / GPT · 每周使用限额',
            usedPercent: 97.97,
            percentKind: 'remaining',
            poolId: 'agy-claude-gpt',
            resetsAt: '2026-11-20T03:25:36Z',
          },
        ],
      }),
    });

    const refreshRes = await app.inject({
      method: 'POST',
      url: '/api/accounts/gemini/agy/quota',
      headers: { 'x-cat-cafe-user': 'dev' },
      payload: { projectPath: configRoot },
    });
    assert.equal(refreshRes.statusCode, 200, refreshRes.body);

    const okList = await app.inject({
      method: 'GET',
      url: `/api/accounts?projectPath=${encodeURIComponent(configRoot)}`,
      headers: { 'x-cat-cafe-user': 'dev' },
    });
    const geminiOk = okList.json().providers.find((p) => p.id === 'gemini');
    assert.equal(geminiOk?.agyQuotaReady, true);
    assert.equal(geminiOk?.agyQuota?.owner?.accountRef, 'gemini');
    assert.equal(geminiOk?.agyQuota?.items?.length, 2);

    // Ensure raw identity string never persisted into SQLite
    const rawSqlite = readFileSync(join(configRoot, '.cat-cafe', 'agy-quota.sqlite'), 'latin1');
    assert.equal(rawSqlite.includes('acct-shared-owner'), false);

    // Now simulate conflicting accounts across the two profiles -> ownership cannot be proven -> unknown!
    keychainIdentityByHome = new Map([
      [join(profilesRoot, 'gemini-argon'), 'acct-owner-one'],
      [join(profilesRoot, 'agy-opus55-native'), 'acct-owner-two'],
    ]);

    const conflictList = await app.inject({
      method: 'GET',
      url: `/api/accounts?projectPath=${encodeURIComponent(configRoot)}`,
      headers: { 'x-cat-cafe-user': 'dev' },
    });
    const geminiConflict = conflictList.json().providers.find((p) => p.id === 'gemini');
    assert.equal(geminiConflict?.agyQuotaReady, false);
    assert.equal(geminiConflict?.agyQuota, undefined);

    // Case B: Profile A verified, Profile B identity unknown -> cannot prove shared ownership -> must fail closed as unknown!
    keychainIdentityByHome = new Map([
      [join(profilesRoot, 'gemini-argon'), 'acct-shared-owner'],
      // agy-opus55-native intentionally missing / unknown
    ]);
    const partialUnknownList = await app.inject({
      method: 'GET',
      url: `/api/accounts?projectPath=${encodeURIComponent(configRoot)}`,
      headers: { 'x-cat-cafe-user': 'dev' },
    });
    const geminiPartialUnknown = partialUnknownList.json().providers.find((p) => p.id === 'gemini');
    assert.equal(
      geminiPartialUnknown?.agyQuotaReady,
      false,
      'must not accept Profile A identity when active Profile B identity is unknown',
    );
    assert.equal(geminiPartialUnknown?.agyQuota, undefined);

    const partialRefreshRes = await app.inject({
      method: 'POST',
      url: '/api/accounts/gemini/agy/quota',
      headers: { 'x-cat-cafe-user': 'dev' },
      payload: { projectPath: configRoot },
    });
    assert.equal(partialRefreshRes.statusCode, 503);
    assert.equal(partialRefreshRes.json().error, 'agy_quota_owner_unknown');

    // Case C: Profile A & B verified, plus a 3rd active cat whose profile directory does not exist -> must also fail closed!
    keychainIdentityByHome = new Map([
      [join(profilesRoot, 'gemini-argon'), 'acct-shared-owner'],
      [join(profilesRoot, 'agy-opus55-native'), 'acct-shared-owner'],
    ]);
    writeCatCatalogWithAgyProfiles(configRoot, [
      {
        catId: 'gemini-carbon',
        profileId: 'gemini-argon',
        homeRoot: profilesRoot,
        model: 'gemini-4-carbon-high',
      },
      {
        catId: 'agy-opus55',
        profileId: 'agy-opus55-native',
        homeRoot: profilesRoot,
        model: 'claude-opus-5-5-high',
        family: 'ragdoll',
      },
      {
        catId: 'gemini-hydrogen',
        profileId: 'missing-on-disk-profile',
        homeRoot: profilesRoot,
        model: 'gemini-4-hydrogen-high',
      },
    ]);
    const missingDirList = await app.inject({
      method: 'GET',
      url: `/api/accounts?projectPath=${encodeURIComponent(configRoot)}`,
      headers: { 'x-cat-cafe-user': 'dev' },
    });
    const geminiMissingDir = missingDirList.json().providers.find((p) => p.id === 'gemini');
    assert.equal(
      geminiMissingDir?.agyQuotaReady,
      false,
      'must not accept partial ownership when an active bound profile directory is missing',
    );
    assert.equal(geminiMissingDir?.agyQuota, undefined);

    // Case D: Production split topology (CAT_CAFE_WORKSPACE_ROOT has stale empty cat-catalog.json while CAT_CAFE_RUNTIME_ROOT owns active AGY native members)
    const workspaceRoot = join(sandbox, 'split-workspace');
    const runtimeRoot = join(sandbox, 'split-runtime');
    mkdirSync(join(workspaceRoot, '.cat-cafe'), { recursive: true });
    mkdirSync(join(runtimeRoot, '.cat-cafe'), { recursive: true });
    // Stale workspace catalog with zero Google cats
    writeFileSync(
      join(workspaceRoot, '.cat-cafe', 'cat-catalog.json'),
      JSON.stringify({ version: 2, breeds: [], roster: {} }),
    );
    writeCatalogAccount(workspaceRoot, 'gemini', {
      authType: 'oauth',
      displayName: 'Gemini (OAuth)',
    });
    // Live runtime catalog with verified shared AGY native profiles
    writeCatCatalogWithAgyProfiles(runtimeRoot, [
      {
        catId: 'gemini-carbon',
        profileId: 'gemini-argon',
        homeRoot: profilesRoot,
        model: 'gemini-4-carbon-high',
      },
      {
        catId: 'agy-opus55',
        profileId: 'agy-opus55-native',
        homeRoot: profilesRoot,
        model: 'claude-opus-5-5-high',
        family: 'ragdoll',
      },
    ]);

    const prevWs = process.env.CAT_CAFE_WORKSPACE_ROOT;
    const prevRt = process.env.CAT_CAFE_RUNTIME_ROOT;
    const prevCfg = process.env.CAT_CAFE_CONFIG_ROOT;
    const prevGlobal = process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT;
    delete process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT;
    process.env.CAT_CAFE_WORKSPACE_ROOT = workspaceRoot;
    process.env.CAT_CAFE_RUNTIME_ROOT = runtimeRoot;
    process.env.CAT_CAFE_CONFIG_ROOT = runtimeRoot;
    try {
      const splitList = await app.inject({
        method: 'GET',
        url: '/api/accounts',
        headers: { 'x-cat-cafe-user': 'dev' },
      });
      assert.equal(splitList.statusCode, 200, splitList.body);
      const splitGemini = splitList.json().providers.find((p) => p.id === 'gemini');
      assert.equal(
        splitGemini?.agyQuotaReady,
        true,
        'production split topology must read active AGY members from runtime root instead of stale workspace cat-catalog.json',
      );

      // Case E: Non-Darwin desktop host without SSH still fails closed at the HTTP route layer even when keychain inspector is wired
      Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
      const linuxList = await app.inject({
        method: 'GET',
        url: '/api/accounts',
        headers: { 'x-cat-cafe-user': 'dev' },
      });
      const linuxGemini = linuxList.json().providers.find((p) => p.id === 'gemini');
      assert.equal(linuxGemini?.agyQuotaReady, false);
      assert.equal(linuxGemini?.agyQuota, undefined);
      const linuxRefresh = await app.inject({
        method: 'POST',
        url: '/api/accounts/gemini/agy/quota',
        headers: { 'x-cat-cafe-user': 'dev' },
      });
      assert.equal(linuxRefresh.statusCode, 503);
      assert.equal(linuxRefresh.json().error, 'agy_quota_owner_unknown');
    } finally {
      Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
      if (prevWs === undefined) delete process.env.CAT_CAFE_WORKSPACE_ROOT;
      else process.env.CAT_CAFE_WORKSPACE_ROOT = prevWs;
      if (prevRt === undefined) delete process.env.CAT_CAFE_RUNTIME_ROOT;
      else process.env.CAT_CAFE_RUNTIME_ROOT = prevRt;
      if (prevCfg === undefined) delete process.env.CAT_CAFE_CONFIG_ROOT;
      else process.env.CAT_CAFE_CONFIG_ROOT = prevCfg;
      if (prevGlobal === undefined) delete process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT;
      else process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = prevGlobal;
    }
  });

  it(
    'inspects real private Keychain OAuth payloads instead of fixed slot name antigravity, rejects in-flight login swaps, and ignores leftover OAuth files in native mode',
    { skip: process.platform !== 'darwin' },
    async (t) => {
      const sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'f051-agy-real-kc-')));
      const configRoot = join(sandbox, 'config-root');
      const profilesRoot = join(sandbox, 'agy-profiles');
      mkdirSync(profilesRoot, { recursive: true, mode: 0o700 });

      const envKeys = [
        'CAT_CAFE_GLOBAL_CONFIG_ROOT',
        'HOME',
        'GOOGLE_API_KEY',
        'GEMINI_API_KEY',
        'SSH_TTY',
        'SSH_CLIENT',
        'SSH_CONNECTION',
      ];
      const savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
      process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = configRoot;
      process.env.HOME = sandbox;
      delete process.env.GOOGLE_API_KEY;
      delete process.env.GEMINI_API_KEY;
      delete process.env.SSH_TTY;
      delete process.env.SSH_CLIENT;
      delete process.env.SSH_CONNECTION;

      t.after(() => {
        for (const key of envKeys) {
          if (savedEnv[key] === undefined) delete process.env[key];
          else process.env[key] = savedEnv[key];
        }
        rmSync(sandbox, { recursive: true, force: true });
      });

      const homeA = join(profilesRoot, 'prof-a');
      const homeB = join(profilesRoot, 'prof-b');
      mkdirSync(join(homeA, '.gemini', 'antigravity-cli'), { recursive: true, mode: 0o700 });
      mkdirSync(join(homeB, '.gemini', 'antigravity-cli'), { recursive: true, mode: 0o700 });
      chmodSync(homeA, 0o700);
      chmodSync(homeB, 0o700);

      writeCatalogAccount(configRoot, 'gemini', {
        authType: 'oauth',
        displayName: 'Gemini (OAuth)',
      });

      // 1. P1-1a: Slot-only / non-OAuth value under acct="antigravity" must NOT count as a verified login!
      writeCatCatalogWithAgyProfiles(configRoot, [
        { catId: 'gemini-carbon', profileId: 'prof-a', homeRoot: profilesRoot, model: 'gemini-4-carbon-high' },
      ]);
      writePrivateMacKeychainItem(homeA, 'antigravity');
      const slotOnlyOwner = await resolveAgyQuotaExecutionOwner(configRoot, 'gemini');
      assert.equal(
        slotOnlyOwner?.snapshot.credentialVersion,
        undefined,
        'fixed slot name antigravity without valid OAuth grant must remain unknown',
      );

      // 2. P1-1b: Two profiles with same acct="antigravity" slot but DIFFERENT Google principals/grants must fail closed!
      writeCatCatalogWithAgyProfiles(configRoot, [
        { catId: 'gemini-carbon', profileId: 'prof-a', homeRoot: profilesRoot, model: 'gemini-4-carbon-high' },
        {
          catId: 'agy-opus55',
          profileId: 'prof-b',
          homeRoot: profilesRoot,
          model: 'claude-opus-5-5-high',
          family: 'ragdoll',
        },
      ]);
      const exp = new Date(Date.now() + 3_600_000).toISOString();
      writePrivateMacKeychainItem(
        homeA,
        encodeGoKeyringOAuth({ acc: 'fix-kc-a1', ref: 'ref-kc-a1', expiryIso: exp, email: 'one@fixture.invalid' }),
      );
      writePrivateMacKeychainItem(
        homeB,
        encodeGoKeyringOAuth({ acc: 'fix-kc-b1', ref: 'ref-kc-b1', expiryIso: exp, email: 'two@fixture.invalid' }),
      );
      const diffKeychainOwner = await resolveAgyQuotaExecutionOwner(configRoot, 'gemini');
      assert.equal(
        diffKeychainOwner?.snapshot.credentialVersion,
        undefined,
        'different Google accounts stored under identical acct="antigravity" slot must fail closed',
      );

      // 3. P1-2: Leftover OAuth file A in native profile homeA must NEVER override Keychain or satisfy missing Keychain!
      writeCatCatalogWithAgyProfiles(configRoot, [
        { catId: 'gemini-carbon', profileId: 'prof-a', homeRoot: profilesRoot, model: 'gemini-4-carbon-high' },
      ]);
      writeAgyConsumerToken(homeA, {
        acc: 'fix-leftover-file-a',
        ref: 'ref-leftover-file-a',
        expiryIso: exp,
      });
      // While Keychain in homeA holds Account B (`current-b@fixture.invalid`):
      writePrivateMacKeychainItem(
        homeA,
        encodeGoKeyringOAuth({
          acc: 'fix-current-kc-b',
          ref: 'ref-current-kc-b',
          expiryIso: exp,
          email: 'current-b@fixture.invalid',
        }),
      );
      const ownerWithLeftover = await resolveAgyQuotaExecutionOwner(configRoot, 'gemini');
      assert.equal(ownerWithLeftover?.target.kind, 'native_profile');
      assert.equal(
        ownerWithLeftover?.target.usesKeychain,
        true,
        'native profile on macOS must use Keychain rather than switching to leftover OAuth file',
      );
      assert.ok(ownerWithLeftover?.snapshot.credentialVersion);
      const cvBeforeFileMutate = ownerWithLeftover.snapshot.credentialVersion;
      // Mutating leftover file A must NOT change native profile credentialVersion!
      writeAgyConsumerToken(homeA, {
        acc: 'fix-leftover-file-a2',
        ref: 'ref-leftover-file-a2',
        expiryIso: exp,
      });
      const ownerAfterFileMutate = await resolveAgyQuotaExecutionOwner(configRoot, 'gemini');
      assert.equal(ownerAfterFileMutate?.snapshot.credentialVersion, cvBeforeFileMutate);

      // If Keychain has no gemini item while leftover OAuth file remains, native mode must still return unknown!
      rmSync(join(homeA, 'Library', 'Keychains', 'cat-cafe.keychain-db'), { force: true });
      writePrivateMacKeychainItem(homeA, null);
      const emptyKcWithFile = await resolveAgyQuotaExecutionOwner(configRoot, 'gemini');
      assert.equal(
        emptyKcWithFile?.snapshot.credentialVersion,
        undefined,
        'empty Keychain must not silently fall back to leftover OAuth file in native mode',
      );

      // 4. P1-1c: In-flight Keychain login swap during POST /api/accounts/gemini/agy/quota must reject stale sample with 409!
      writePrivateMacKeychainItem(
        homeA,
        encodeGoKeyringOAuth({
          acc: 'fix-kc-flight-1',
          ref: 'ref-kc-flight-1',
          expiryIso: exp,
          email: 'flight-1@fixture.invalid',
        }),
      );
      let onSample = null;
      const seenTargets = [];
      const app = Fastify();
      t.after(async () => {
        await app.close();
      });
      await app.register(accountsRoutes, {
        agyQuotaSampler: async (target) => {
          seenTargets.push(target);
          if (onSample) await onSample();
          return {
            observedAt: Date.UTC(2026, 10, 17, 9, 0, 0),
            items: [
              {
                label: 'Gemini · 每周使用限额',
                usedPercent: 52,
                percentKind: 'remaining',
                poolId: 'agy-gemini',
                resetsAt: '2026-11-20T23:28:16Z',
              },
            ],
          };
        },
      });

      onSample = async () => {
        writePrivateMacKeychainItem(
          homeA,
          encodeGoKeyringOAuth({
            acc: 'fix-kc-flight-2',
            ref: 'ref-kc-flight-2',
            expiryIso: exp,
            email: 'flight-2@fixture.invalid',
          }),
        );
      };
      const swapRes = await app.inject({
        method: 'POST',
        url: '/api/accounts/gemini/agy/quota',
        headers: { 'x-cat-cafe-user': 'dev' },
        payload: { projectPath: configRoot },
      });
      onSample = null;
      assert.equal(swapRes.statusCode, 409, swapRes.body);
      assert.equal(swapRes.json().error, 'agy_quota_credential_changed');
      assert.equal(seenTargets[0]?.usesKeychain, true);

      // And normal access_token renewal in Keychain (same refresh_token & email) succeeds with 200!
      onSample = async () => {
        writePrivateMacKeychainItem(
          homeA,
          encodeGoKeyringOAuth({
            acc: 'fix-kc-flight-2-renewed',
            ref: 'ref-kc-flight-2',
            expiryIso: new Date(Date.now() + 7_200_000).toISOString(),
            email: 'flight-2@fixture.invalid',
          }),
        );
      };
      const okRes = await app.inject({
        method: 'POST',
        url: '/api/accounts/gemini/agy/quota',
        headers: { 'x-cat-cafe-user': 'dev' },
        payload: { projectPath: configRoot },
      });
      assert.equal(okRes.statusCode, 200, okRes.body);
    },
  );

  it('enforces auth-source parity across darwin keychain, inherited SSH file mode, non-darwin desktop fail-closed, and buildAgyUsageProcessEnv', async (t) => {
    const sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'f051-agy-auth-parity-')));
    const configRoot = join(sandbox, 'config-root');
    const profilesRoot = join(sandbox, 'agy-profiles');
    const homeA = join(profilesRoot, 'prof-a');
    mkdirSync(join(homeA, 'Library', 'Keychains'), { recursive: true, mode: 0o700 });
    mkdirSync(join(homeA, '.gemini', 'antigravity-cli'), { recursive: true, mode: 0o700 });
    chmodSync(homeA, 0o700);
    writeFileSync(join(homeA, 'Library', 'Keychains', 'cat-cafe.keychain-db'), 'kc-bytes', { mode: 0o600 });

    const prevGlobal = process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT;
    const prevHome = process.env.HOME;
    process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = configRoot;
    process.env.HOME = sandbox;
    t.after(() => {
      if (prevGlobal === undefined) delete process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT;
      else process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = prevGlobal;
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      rmSync(sandbox, { recursive: true, force: true });
    });

    writeCatalogAccount(configRoot, 'gemini', { authType: 'oauth', displayName: 'Gemini (OAuth)' });
    writeCatCatalogWithAgyProfiles(configRoot, [
      { catId: 'gemini-carbon', profileId: 'prof-a', homeRoot: profilesRoot, model: 'gemini-4-carbon-high' },
    ]);

    const exp = new Date(Date.now() + 3_600_000).toISOString();
    writeAgyConsumerToken(homeA, { acc: 'fix-ssh-file', ref: 'ref-ssh-file', expiryIso: exp });

    // 1. Non-darwin without SSH env (e.g. Linux desktop with unmanaged D-Bus keyring) -> fails closed to unknown even if file exists!
    const linuxDesktop = await resolveAgyQuotaExecutionOwner(configRoot, 'gemini', {
      platform: 'linux',
      env: {},
    });
    assert.equal(linuxDesktop?.snapshot.credentialVersion, undefined);

    // 2. Inherited SSH session -> uses OAuth file (matching isolatedOAuthEnv inheritance in agy-native-launch) and never calls security!
    let securityCalls = 0;
    const sshOwner = await resolveAgyQuotaExecutionOwner(configRoot, 'gemini', {
      platform: 'darwin',
      env: { SSH_TTY: '/dev/pts/1' },
      securityExec: () => {
        securityCalls += 1;
        return '';
      },
    });
    assert.equal(securityCalls, 0);
    assert.equal(sshOwner?.target.usesKeychain, false);
    assert.ok(sshOwner?.snapshot.credentialVersion);

    // 3. Darwin without SSH -> uses Keychain via securityExec, ignoring leftover file, and rejects slot-only output!
    const slotOwner = await resolveAgyQuotaExecutionOwner(configRoot, 'gemini', {
      platform: 'darwin',
      env: {},
      securityExec: (_home, args) => (args[0] === 'find-generic-password' ? 'antigravity\n' : ''),
    });
    assert.equal(slotOwner?.snapshot.credentialVersion, undefined);

    const validKcPayload = encodeGoKeyringOAuth({
      acc: 'fix-kc-sim',
      ref: 'ref-kc-sim',
      expiryIso: exp,
      email: 'sim@fixture.invalid',
    });
    const kcOwner = await resolveAgyQuotaExecutionOwner(configRoot, 'gemini', {
      platform: 'darwin',
      env: {},
      securityExec: (_home, args) => (args[0] === 'find-generic-password' ? `${validKcPayload}\n` : ''),
    });
    assert.equal(kcOwner?.target.usesKeychain, true);
    assert.ok(kcOwner?.snapshot.credentialVersion);
    assert.notEqual(kcOwner?.snapshot.credentialVersion, sshOwner?.snapshot.credentialVersion);

    // 4. buildAgyUsageProcessEnv parity
    const kcEnv = buildAgyUsageProcessEnv({ kind: 'native_profile', homePath: homeA, usesKeychain: true });
    assert.equal(kcEnv.SSH_TTY, undefined);
    assert.equal(kcEnv.SSH_CLIENT, undefined);
    assert.equal(kcEnv.SSH_CONNECTION, undefined);

    const cliEnv = buildAgyUsageProcessEnv({ kind: 'cli_file', homePath: homeA, usesKeychain: false });
    assert.equal(cliEnv.SSH_TTY, 'cat-cafe-file-auth');
  });

  it(
    'keeps unrelated API requests responsive (<100ms) while GET /api/accounts awaits a slow private Keychain, without cross-request Promise sharing or stale caching',
    { skip: process.platform !== 'darwin' },
    async (t) => {
      const sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'f051-agy-nonblocking-kc-')));
      const configRoot = join(sandbox, 'config-root');
      const profilesRoot = join(sandbox, 'agy-profiles');
      const homeA = join(profilesRoot, 'prof-a');
      mkdirSync(join(homeA, '.gemini', 'antigravity-cli'), { recursive: true, mode: 0o700 });
      chmodSync(homeA, 0o700);

      const envKeys = [
        'CAT_CAFE_GLOBAL_CONFIG_ROOT',
        'HOME',
        'GOOGLE_API_KEY',
        'GEMINI_API_KEY',
        'SSH_TTY',
        'SSH_CLIENT',
        'SSH_CONNECTION',
      ];
      const savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
      process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = configRoot;
      process.env.HOME = sandbox;
      delete process.env.GOOGLE_API_KEY;
      delete process.env.GEMINI_API_KEY;
      delete process.env.SSH_TTY;
      delete process.env.SSH_CLIENT;
      delete process.env.SSH_CONNECTION;

      const exp = new Date(Date.now() + 3_600_000).toISOString();
      writeCatalogAccount(configRoot, 'gemini', { authType: 'oauth', displayName: 'Gemini (OAuth)' });
      writeCatCatalogWithAgyProfiles(configRoot, [
        { catId: 'gemini-carbon', profileId: 'prof-a', homeRoot: profilesRoot, model: 'gemini-4-carbon-high' },
      ]);
      writePrivateMacKeychainItem(
        homeA,
        encodeGoKeyringOAuth({
          acc: 'fix-nb-1',
          ref: 'ref-nb-1',
          expiryIso: exp,
          email: 'nb-1@fixture.invalid',
        }),
      );

      const require = createRequire(import.meta.url);
      const cp = require('node:child_process');
      const origExecFileSync = cp.execFileSync;
      const origExecFile = cp.execFile;
      let securityInvocations = 0;
      const delayMs = 200;

      cp.execFileSync = function patchedExecFileSync(file, args, options) {
        if (file === '/usr/bin/security') {
          securityInvocations += 1;
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs);
        }
        return origExecFileSync.call(this, file, args, options);
      };
      cp.execFile = function patchedExecFile(file, ...rest) {
        if (file === '/usr/bin/security') {
          securityInvocations += 1;
          const timer = setTimeout(() => {
            origExecFile.call(this, file, ...rest);
          }, delayMs);
          return timer;
        }
        return origExecFile.call(this, file, ...rest);
      };
      syncBuiltinESMExports();

      const app = Fastify();
      app.get('/health-ping', async () => ({ status: 'ok' }));
      await app.register(accountsRoutes);
      const baseUrl = await app.listen({ port: 0, host: '127.0.0.1' });

      t.after(async () => {
        cp.execFileSync = origExecFileSync;
        cp.execFile = origExecFile;
        syncBuiltinESMExports();
        await app.close();
        for (const key of envKeys) {
          if (savedEnv[key] === undefined) delete process.env[key];
          else process.env[key] = savedEnv[key];
        }
        rmSync(sandbox, { recursive: true, force: true });
      });

      const accountsUrl = `${baseUrl}/api/accounts?projectPath=${encodeURIComponent(configRoot)}`;
      const probeResult = await new Promise((resolve, reject) => {
        const worker = new Worker(
          `
          const { parentPort, workerData } = require('node:worker_threads');
          const { performance } = require('node:perf_hooks');
          (async () => {
            const accountsStart = performance.now();
            const accountsPromise = fetch(workerData.accountsUrl, { headers: { 'x-cat-cafe-user': 'dev' } });
            await new Promise((r) => setTimeout(r, 50));
            const healthStart = performance.now();
            const healthRes = await fetch(workerData.healthUrl);
            const healthMs = performance.now() - healthStart;
            const accountsRes = await accountsPromise;
            const accountsMs = performance.now() - accountsStart;
            const accountsJson = await accountsRes.json();
            parentPort.postMessage({
              healthStatus: healthRes.status,
              healthMs,
              accountsStatus: accountsRes.status,
              accountsMs,
              accountsJson,
            });
          })().catch((err) => {
            setImmediate(() => { throw err; });
          });
          `,
          { eval: true, workerData: { accountsUrl, healthUrl: `${baseUrl}/health-ping` } },
        );
        worker.once('message', resolve);
        worker.once('error', reject);
      });

      assert.equal(probeResult.healthStatus, 200);
      assert.equal(probeResult.accountsStatus, 200);
      const geminiRow = probeResult.accountsJson.providers.find((p) => p.id === 'gemini');
      assert.equal(geminiRow?.agyQuotaReady, true, 'production Keychain OAuth payload must resolve agyQuotaReady=true');
      assert.ok(
        probeResult.accountsMs >= 350,
        `expected slow Keychain accounts call >=350ms, got ${probeResult.accountsMs.toFixed(1)}ms`,
      );
      assert.ok(
        probeResult.healthMs < 100,
        `expected unrelated /health-ping <100ms during slow Keychain GET /api/accounts, got ${probeResult.healthMs.toFixed(2)}ms`,
      );
      assert.equal(
        securityInvocations,
        2,
        'single GET /api/accounts should run unlock-keychain + find-generic-password',
      );

      // Concurrent burst of 3 GET /api/accounts requests executes independently without cross-request Promise sharing (+6 security calls -> 8 total)
      const [r1, r2, r3] = await Promise.all([
        fetch(accountsUrl, { headers: { 'x-cat-cafe-user': 'dev' } }),
        fetch(accountsUrl, { headers: { 'x-cat-cafe-user': 'dev' } }),
        fetch(accountsUrl, { headers: { 'x-cat-cafe-user': 'dev' } }),
      ]);
      assert.equal(r1.status, 200);
      assert.equal(r2.status, 200);
      assert.equal(r3.status, 200);
      assert.equal(
        securityInvocations,
        8,
        'concurrent GET requests must run independent fresh Keychain reads without sharing older pending promises',
      );

      // Once settled, zero cross-request cache remains: clearing Keychain item immediately yields agyQuotaReady=false
      rmSync(join(homeA, 'Library', 'Keychains', 'cat-cafe.keychain-db'), { force: true });
      writePrivateMacKeychainItem(homeA, null);
      const afterClearRes = await fetch(accountsUrl, { headers: { 'x-cat-cafe-user': 'dev' } });
      assert.equal(afterClearRes.status, 200);
      const afterClearJson = await afterClearRes.json();
      const clearedGemini = afterClearJson.providers.find((p) => p.id === 'gemini');
      assert.equal(
        clearedGemini?.agyQuotaReady,
        false,
        'no stale Keychain identity cache may persist after in-flight request settles',
      );
    },
  );

  it(
    'forces a fresh post-sample Keychain read in recordAgyQuota instead of joining an older in-flight GET read across a login swap (409)',
    { skip: process.platform !== 'darwin' },
    async (t) => {
      const sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'f051-agy-coalesce-race-')));
      const configRoot = join(sandbox, 'config-root');
      const profilesRoot = join(sandbox, 'agy-profiles');
      const homeA = join(profilesRoot, 'prof-a');
      mkdirSync(join(homeA, '.gemini', 'antigravity-cli'), { recursive: true, mode: 0o700 });
      chmodSync(homeA, 0o700);

      const envKeys = [
        'CAT_CAFE_GLOBAL_CONFIG_ROOT',
        'HOME',
        'GOOGLE_API_KEY',
        'GEMINI_API_KEY',
        'SSH_TTY',
        'SSH_CLIENT',
        'SSH_CONNECTION',
      ];
      const savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
      process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = configRoot;
      process.env.HOME = sandbox;
      delete process.env.GOOGLE_API_KEY;
      delete process.env.GEMINI_API_KEY;
      delete process.env.SSH_TTY;
      delete process.env.SSH_CLIENT;
      delete process.env.SSH_CONNECTION;

      const exp = new Date(Date.now() + 3_600_000).toISOString();
      writeCatalogAccount(configRoot, 'gemini', { authType: 'oauth', displayName: 'Gemini (OAuth)' });
      writeCatCatalogWithAgyProfiles(configRoot, [
        { catId: 'gemini-carbon', profileId: 'prof-a', homeRoot: profilesRoot, model: 'gemini-4-carbon-high' },
      ]);
      writePrivateMacKeychainItem(
        homeA,
        encodeGoKeyringOAuth({
          acc: 'fix-race-a',
          ref: 'ref-race-a',
          expiryIso: exp,
          email: 'race-a@fixture.invalid',
        }),
      );

      const require = createRequire(import.meta.url);
      const cp = require('node:child_process');
      const nodeFs = require('node:fs');
      const origExecFile = cp.execFile;
      const origLstatSync = nodeFs.lstatSync;

      let onKeychainStatReached = null;
      nodeFs.lstatSync = function patchedLstatSync(targetPath, ...rest) {
        const res = origLstatSync.call(this, targetPath, ...rest);
        if (typeof targetPath === 'string' && targetPath.endsWith('cat-cafe.keychain-db') && onKeychainStatReached) {
          const cb = onKeychainStatReached;
          onKeychainStatReached = null;
          cb();
        }
        return res;
      };

      let holdNextFindPassword = false;
      let onCapturedHeldRead = null;
      let heldCallbackGate = Promise.resolve();

      cp.execFile = function patchedRaceExecFile(file, args, options, callback) {
        if (
          file === '/usr/bin/security' &&
          Array.isArray(args) &&
          args[0] === 'find-generic-password' &&
          holdNextFindPassword &&
          typeof callback === 'function'
        ) {
          holdNextFindPassword = false;
          const gate = heldCallbackGate;
          const notify = onCapturedHeldRead;
          return origExecFile.call(this, file, args, options, (err, stdout, stderr) => {
            if (notify) notify();
            gate.then(() => callback(err, stdout, stderr));
          });
        }
        return origExecFile.call(this, file, args, options, callback);
      };
      syncBuiltinESMExports();

      let onEnteredSampler = null;
      let samplerGate = Promise.resolve();

      const app = Fastify();
      await app.register(accountsRoutes, {
        agyQuotaSampler: async () => {
          if (onEnteredSampler) onEnteredSampler();
          await samplerGate;
          return {
            observedAt: Date.UTC(2026, 10, 17, 13, 0, 0),
            items: [
              {
                label: 'Gemini · 每周使用限额',
                usedPercent: 61,
                percentKind: 'remaining',
                poolId: 'agy-gemini',
                resetsAt: '2026-11-21T00:00:00Z',
              },
            ],
          };
        },
      });

      t.after(async () => {
        cp.execFile = origExecFile;
        nodeFs.lstatSync = origLstatSync;
        syncBuiltinESMExports();
        await app.close();
        for (const key of envKeys) {
          if (savedEnv[key] === undefined) delete process.env[key];
          else process.env[key] = savedEnv[key];
        }
        rmSync(sandbox, { recursive: true, force: true });
      });

      // Case A (POST write fence): Start POST /api/accounts/gemini/agy/quota; pre-sample owner = A, parks in sampler
      let releaseSampler = null;
      samplerGate = new Promise((resolve) => {
        releaseSampler = resolve;
      });
      const enteredSampler = new Promise((resolve) => {
        onEnteredSampler = resolve;
      });
      const postPromise = app.inject({
        method: 'POST',
        url: '/api/accounts/gemini/agy/quota',
        headers: { 'x-cat-cafe-user': 'dev' },
        payload: { projectPath: configRoot },
      });
      await enteredSampler;
      onEnteredSampler = null;

      // Concurrent GET /api/accounts reads Account A from Keychain and holds its callback in flight
      let releasePreSwapCallback = null;
      heldCallbackGate = new Promise((resolve) => {
        releasePreSwapCallback = resolve;
      });
      const capturedPreSwapRead = new Promise((resolve) => {
        onCapturedHeldRead = resolve;
      });
      holdNextFindPassword = true;
      const getPromise = app.inject({
        method: 'GET',
        url: `/api/accounts?projectPath=${encodeURIComponent(configRoot)}`,
        headers: { 'x-cat-cafe-user': 'dev' },
      });
      await capturedPreSwapRead;
      onCapturedHeldRead = null;

      // Swap Keychain login to Account B while GET's A read is still pending, then release sampler
      writePrivateMacKeychainItem(
        homeA,
        encodeGoKeyringOAuth({
          acc: 'fix-race-b',
          ref: 'ref-race-b',
          expiryIso: exp,
          email: 'race-b@fixture.invalid',
        }),
      );
      const reachedPostVerifyInspector = new Promise((resolve) => {
        onKeychainStatReached = resolve;
      });
      releaseSampler();
      await reachedPostVerifyInspector;
      releasePreSwapCallback();

      const [postRes, getRes] = await Promise.all([postPromise, getPromise]);
      assert.equal(getRes.statusCode, 200);
      assert.equal(
        postRes.statusCode,
        409,
        `expected 409 agy_quota_credential_changed when Keychain swapped to B before sample completed, got ${postRes.statusCode}: ${postRes.body}`,
      );
      assert.equal(postRes.json().error, 'agy_quota_credential_changed');

      // Verify subsequent GET sees Account B ready with NO leaked quota observation
      const afterGet = await app.inject({
        method: 'GET',
        url: `/api/accounts?projectPath=${encodeURIComponent(configRoot)}`,
        headers: { 'x-cat-cafe-user': 'dev' },
      });
      assert.equal(afterGet.statusCode, 200);
      const geminiAfter = afterGet.json().providers.find((p) => p.id === 'gemini');
      assert.equal(geminiAfter?.agyQuotaReady, true);
      assert.equal(geminiAfter?.agyQuota, undefined);

      // Case B (pure GET linearizability): Save quota for Account B, hold GET-1 on B, swap to Account C, fire GET-2 -> GET-2 must NOT return B's quota!
      samplerGate = Promise.resolve();
      const saveBRes = await app.inject({
        method: 'POST',
        url: '/api/accounts/gemini/agy/quota',
        headers: { 'x-cat-cafe-user': 'dev' },
        payload: { projectPath: configRoot },
      });
      assert.equal(saveBRes.statusCode, 200, saveBRes.body);
      const bCredentialVersion = saveBRes.json().agyQuota?.owner?.credentialVersion;
      assert.ok(bCredentialVersion);

      let releaseGet1Callback = null;
      heldCallbackGate = new Promise((resolve) => {
        releaseGet1Callback = resolve;
      });
      const capturedGet1Read = new Promise((resolve) => {
        onCapturedHeldRead = resolve;
      });
      holdNextFindPassword = true;
      const get1Promise = app.inject({
        method: 'GET',
        url: `/api/accounts?projectPath=${encodeURIComponent(configRoot)}`,
        headers: { 'x-cat-cafe-user': 'dev' },
      });
      await capturedGet1Read;
      onCapturedHeldRead = null;

      // Swap Keychain login to Account C (which has no stored quota), then issue new GET-2 BEFORE GET-1 settles
      writePrivateMacKeychainItem(
        homeA,
        encodeGoKeyringOAuth({
          acc: 'fix-race-c',
          ref: 'ref-race-c',
          expiryIso: exp,
          email: 'race-c@fixture.invalid',
        }),
      );
      const reachedGet2Inspector = new Promise((resolve) => {
        onKeychainStatReached = resolve;
      });
      const get2Promise = app.inject({
        method: 'GET',
        url: `/api/accounts?projectPath=${encodeURIComponent(configRoot)}`,
        headers: { 'x-cat-cafe-user': 'dev' },
      });
      await reachedGet2Inspector;
      releaseGet1Callback();

      const [get1Res, get2Res] = await Promise.all([get1Promise, get2Promise]);
      assert.equal(get1Res.statusCode, 200);
      assert.equal(get2Res.statusCode, 200);
      const geminiGet2 = get2Res.json().providers.find((p) => p.id === 'gemini');
      assert.equal(geminiGet2?.agyQuotaReady, true);
      assert.equal(
        geminiGet2?.agyQuota,
        undefined,
        `GET-2 started after login swap to C must not inherit pre-swap Account B quota (${JSON.stringify(geminiGet2?.agyQuota)})`,
      );
    },
  );

  it('does not coalesce in-flight POST /api/accounts/:profileId/agy/quota across a login swap so POST-2 never inherits pre-swap Account A quota', async (t) => {
    const sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'f051-agy-post-singleflight-race-')));
    const configRoot = join(sandbox, 'config-root');
    const profilesRoot = join(sandbox, 'agy-profiles');
    const homeA = join(profilesRoot, 'prof-a');
    mkdirSync(join(homeA, 'Library', 'Keychains'), { recursive: true, mode: 0o700 });
    mkdirSync(join(homeA, '.gemini', 'antigravity-cli'), { recursive: true, mode: 0o700 });
    chmodSync(homeA, 0o700);
    writeFileSync(join(homeA, 'Library', 'Keychains', 'cat-cafe.keychain-db'), 'kc-bytes', { mode: 0o600 });

    const envKeys = [
      'CAT_CAFE_GLOBAL_CONFIG_ROOT',
      'CAT_CAFE_CONFIG_ROOT',
      'CAT_CAFE_WORKSPACE_ROOT',
      'CAT_CAFE_RUNTIME_ROOT',
      'HOME',
      'GOOGLE_API_KEY',
      'GEMINI_API_KEY',
      'SSH_TTY',
      'SSH_CLIENT',
      'SSH_CONNECTION',
    ];
    const savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
    const origPlatformDesc = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = configRoot;
    process.env.CAT_CAFE_CONFIG_ROOT = configRoot;
    process.env.CAT_CAFE_WORKSPACE_ROOT = configRoot;
    process.env.CAT_CAFE_RUNTIME_ROOT = configRoot;
    process.env.HOME = sandbox;
    delete process.env.GOOGLE_API_KEY;
    delete process.env.GEMINI_API_KEY;
    delete process.env.SSH_TTY;
    delete process.env.SSH_CLIENT;
    delete process.env.SSH_CONNECTION;

    writeCatalogAccount(configRoot, 'gemini', { authType: 'oauth', displayName: 'Gemini (OAuth)' });
    writeCatCatalogWithAgyProfiles(configRoot, [
      { catId: 'gemini-carbon', profileId: 'prof-a', homeRoot: profilesRoot, model: 'gemini-4-carbon-high' },
    ]);

    let currentLogin = 'acct-post-login-a';
    let inspections = 0;
    let samplerCalls = 0;
    let notifyPost1PostVerify = null;
    let releasePost1PostVerify = null;
    let notifyPost2OwnInspection = null;
    const post1EnteredPostVerify = new Promise((resolve) => {
      notifyPost1PostVerify = resolve;
    });
    const post1PostVerifyGate = new Promise((resolve) => {
      releasePost1PostVerify = resolve;
    });
    const post2EnteredOwnInspection = new Promise((resolve) => {
      notifyPost2OwnInspection = resolve;
    });

    const targetPendingKey = JSON.stringify([configRoot, 'gemini']);
    const origMapGet = Map.prototype.get;
    let watchPendingLookup = false;
    let notifyPost2PendingLookup = null;
    const post2JoinedPendingLookup = new Promise((resolve) => {
      notifyPost2PendingLookup = resolve;
    });
    Map.prototype.get = function patchedPendingGet(key) {
      if (watchPendingLookup && key === targetPendingKey && notifyPost2PendingLookup) {
        watchPendingLookup = false;
        notifyPost2PendingLookup();
      }
      return origMapGet.call(this, key);
    };

    const app = Fastify();
    await app.register(accountsRoutes, {
      agyKeychainIdentityInspector: async () => {
        inspections += 1;
        const captured = currentLogin;
        if (inspections === 2) {
          notifyPost1PostVerify();
          await post1PostVerifyGate;
        } else if (inspections === 3 && notifyPost2OwnInspection) {
          notifyPost2OwnInspection();
        }
        return captured;
      },
      agyQuotaSampler: async () => {
        samplerCalls += 1;
        const isFirst = samplerCalls === 1;
        return {
          observedAt: Date.UTC(2026, 10, 17, 13, 30, samplerCalls),
          items: [
            {
              label: 'Gemini · 每周使用限额',
              usedPercent: isFirst ? 52 : 88,
              percentKind: 'remaining',
              poolId: 'agy-gemini',
              resetsAt: '2026-11-21T00:00:00Z',
            },
          ],
        };
      },
    });

    t.after(async () => {
      Map.prototype.get = origMapGet;
      if (origPlatformDesc) Object.defineProperty(process, 'platform', origPlatformDesc);
      await app.close();
      for (const key of envKeys) {
        if (savedEnv[key] === undefined) delete process.env[key];
        else process.env[key] = savedEnv[key];
      }
      rmSync(sandbox, { recursive: true, force: true });
    });

    const failIfSettledEarly = (label, promise) =>
      promise.then((res) => {
        throw new Error(`${label} settled early with ${res.statusCode}: ${res.body}`);
      });

    const post1Promise = app.inject({
      method: 'POST',
      url: '/api/accounts/gemini/agy/quota',
      headers: { 'x-cat-cafe-user': 'dev' },
      payload: { projectPath: configRoot },
    });
    await Promise.race([post1EnteredPostVerify, failIfSettledEarly('POST-1', post1Promise)]);

    // Login switches from A to B while POST-1 is awaiting its post-sample verification return
    currentLogin = 'acct-post-login-b';
    watchPendingLookup = true;

    const post2Promise = app.inject({
      method: 'POST',
      url: '/api/accounts/gemini/agy/quota',
      headers: { 'x-cat-cafe-user': 'dev' },
      payload: { projectPath: configRoot },
    });
    await Promise.race([
      post2JoinedPendingLookup,
      post2EnteredOwnInspection,
      failIfSettledEarly('POST-2', post2Promise),
    ]);

    releasePost1PostVerify();

    const [post1Res, post2Res] = await Promise.all([post1Promise, post2Promise]);
    assert.equal(post1Res.statusCode, 200, post1Res.body);
    assert.equal(post2Res.statusCode, 200, post2Res.body);

    const post1Quota = post1Res.json().agyQuota;
    const post2Quota = post2Res.json().agyQuota;
    assert.equal(post1Quota?.items?.[0]?.usedPercent, 52);
    assert.notEqual(
      post2Quota?.owner?.credentialVersion,
      post1Quota?.owner?.credentialVersion,
      'POST-2 issued after switching to Account B must not inherit Account A credentialVersion',
    );
    assert.equal(
      post2Quota?.items?.[0]?.usedPercent,
      88,
      `POST-2 issued after switching to Account B must sample Account B (88%) instead of reusing Account A (got ${post2Quota?.items?.[0]?.usedPercent}%)`,
    );
    assert.equal(samplerCalls, 2, 'POST-2 must execute its own quota sample rather than sharing POST-1 query');
    assert.equal(inspections, 4, 'POST-2 must execute its own pre-sample and post-sample ownership inspections');

    // Same-login out-of-order completion: older sample (t1, 41%) parks while newer sample (t2 > t1, 61%) commits first;
    // when older sample finishes under the SAME login B, it must NOT false-report 409 and SQLite must retain newer 61%!
    let holdOlderSample = null;
    let notifyOlderSampleEntered = null;
    const olderSampleEntered = new Promise((resolve) => {
      notifyOlderSampleEntered = resolve;
    });
    const olderSampleGate = new Promise((resolve) => {
      holdOlderSample = resolve;
    });

    const appSameLogin = Fastify();
    t.after(async () => {
      await appSameLogin.close();
    });
    let sameLoginSampleCalls = 0;
    let sameLoginInspections = 0;
    let returnInvalidObservedAt = false;
    await appSameLogin.register(accountsRoutes, {
      agyKeychainIdentityInspector: async () => {
        sameLoginInspections += 1;
        return 'acct-post-login-b';
      },
      agyQuotaSampler: async () => {
        if (returnInvalidObservedAt) {
          return {
            observedAt: Number.NaN,
            items: [
              {
                label: 'Gemini · 每周使用限额',
                usedPercent: 12,
                percentKind: 'remaining',
                poolId: 'agy-gemini',
              },
            ],
          };
        }
        sameLoginSampleCalls += 1;
        const callIndex = sameLoginSampleCalls;
        if (callIndex === 1) {
          notifyOlderSampleEntered();
          await olderSampleGate;
          return {
            observedAt: Date.UTC(2026, 10, 17, 14, 0, 1),
            items: [
              {
                label: 'Gemini · 每周使用限额',
                usedPercent: 41,
                percentKind: 'remaining',
                poolId: 'agy-gemini',
                resetsAt: '2026-11-21T00:00:00Z',
              },
            ],
          };
        }
        return {
          observedAt: Date.UTC(2026, 10, 17, 14, 0, 2),
          items: [
            {
              label: 'Gemini · 每周使用限额',
              usedPercent: 61,
              percentKind: 'remaining',
              poolId: 'agy-gemini',
              resetsAt: '2026-11-21T00:00:00Z',
            },
          ],
        };
      },
    });

    const olderPostPromise = appSameLogin.inject({
      method: 'POST',
      url: '/api/accounts/gemini/agy/quota',
      headers: { 'x-cat-cafe-user': 'dev' },
      payload: { projectPath: configRoot },
    });
    await Promise.race([olderSampleEntered, failIfSettledEarly('olderPost', olderPostPromise)]);

    const newerPostRes = await appSameLogin.inject({
      method: 'POST',
      url: '/api/accounts/gemini/agy/quota',
      headers: { 'x-cat-cafe-user': 'dev' },
      payload: { projectPath: configRoot },
    });
    assert.equal(newerPostRes.statusCode, 200, newerPostRes.body);
    assert.equal(newerPostRes.json().agyQuota?.items?.[0]?.usedPercent, 61);

    holdOlderSample();
    const olderPostRes = await olderPostPromise;
    assert.equal(
      olderPostRes.statusCode,
      200,
      `older same-login sample superseded by newer sample must return 200 instead of false 409, got ${olderPostRes.statusCode}: ${olderPostRes.body}`,
    );
    assert.equal(
      olderPostRes.json().agyQuota?.items?.[0]?.usedPercent,
      61,
      'older superseded POST must return the stored newer 61% observation without overwriting it with 41%',
    );
    assert.equal(sameLoginInspections, 4);

    // Validation failure (e.g. NaN observedAt) must still fail closed with 503 even when a valid 61% row already exists
    returnInvalidObservedAt = true;
    const invalidRes = await appSameLogin.inject({
      method: 'POST',
      url: '/api/accounts/gemini/agy/quota',
      headers: { 'x-cat-cafe-user': 'dev' },
      payload: { projectPath: configRoot },
    });
    assert.equal(invalidRes.statusCode, 503, invalidRes.body);
    assert.equal(invalidRes.json().error, 'agy_quota_reading_unavailable');
  });

  it('F320: passes --app_data_dir=antigravity-cli (relative to --gemini_dir), classifies CLI/empty errors without leaking secrets, and reports specific agyQuotaReason when unready', async (t) => {
    // 1. CLI args must point to antigravity-cli under $HOME/.gemini (NOT .gemini/antigravity-cli which resolves to $HOME/.gemini/.gemini/antigravity-cli and breaks cli_file accounts)
    assert.equal(typeof agyQuotaRoute.buildAgyUsageCommandArgs, 'function');
    const args = agyQuotaRoute.buildAgyUsageCommandArgs();
    assert.ok(args.includes('--app_data_dir=antigravity-cli'), `unexpected args: ${JSON.stringify(args)}`);
    assert.equal(args.includes('--app_data_dir=.gemini/antigravity-cli'), false);

    // 2. Error classifier maps real CLI failure modes to specific safe codes (never leaking OAuth URLs or stderr)
    assert.equal(typeof agyQuotaRoute.classifyAgyUsageExecError, 'function');
    assert.equal(
      agyQuotaRoute.classifyAgyUsageExecError(
        Object.assign(new Error('Command failed'), {
          stderr:
            'Authentication required. Please visit the URL to log in:\nhttps://accounts.google.com/o/oauth2/auth?code_challenge=SECRET',
        }),
      ),
      'agy_quota_auth_required',
    );
    assert.equal(
      agyQuotaRoute.classifyAgyUsageExecError(Object.assign(new Error('Command timed out'), { killed: true })),
      'agy_quota_timeout',
    );
    assert.equal(
      agyQuotaRoute.classifyAgyUsageExecError(Object.assign(new Error('spawn agy ENOENT'), { code: 'ENOENT' })),
      'agy_quota_cli_missing',
    );
    assert.equal(
      agyQuotaRoute.classifyAgyUsageExecError(
        Object.assign(new Error('connect ECONNREFUSED'), { stderr: 'dial tcp: connection refused' }),
      ),
      'agy_quota_network_failed',
    );
    assert.equal(
      agyQuotaRoute.classifyAgyUsageExecError(Object.assign(new Error('exit 1'), { stderr: 'unknown cli error' })),
      'agy_quota_cli_failed',
    );

    // 3. Route reports specific empty-usage error and GET /api/accounts reports specific agyQuotaReason when unready
    const sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'f320-agy-diagnostics-')));
    const configRoot = join(sandbox, 'config-root');
    mkdirSync(join(configRoot, '.cat-cafe'), { recursive: true });
    const envKeys = ['CAT_CAFE_GLOBAL_CONFIG_ROOT', 'HOME', 'SSH_TTY', 'SSH_CLIENT', 'SSH_CONNECTION'];
    const savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
    process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = configRoot;
    process.env.HOME = sandbox;
    delete process.env.SSH_TTY;
    delete process.env.SSH_CLIENT;
    delete process.env.SSH_CONNECTION;

    const app = Fastify();
    t.after(async () => {
      await app.close();
      for (const key of envKeys) {
        if (savedEnv[key] === undefined) delete process.env[key];
        else process.env[key] = savedEnv[key];
      }
      rmSync(sandbox, { recursive: true, force: true });
    });

    const agyReadyRef = 'agy-44444444-4444-4444-8444-444444444444';
    const agyUnloggedRef = 'agy-55555555-5555-4555-8555-555555555555';
    const agyBadFileRef = 'agy-66666666-6666-4666-8666-666666666666';
    const layoutReady = await prepareAgyAccount(configRoot, agyReadyRef);
    const layoutUnlogged = await prepareAgyAccount(configRoot, agyUnloggedRef);
    const layoutBadFile = await prepareAgyAccount(configRoot, agyBadFileRef);

    writeAgyConsumerToken(layoutReady.credentialHome, {
      acc: 'acc-ready',
      ref: 'ref-ready',
      expiryIso: new Date(Date.now() + 3_600_000).toISOString(),
    });
    writeFileSync(agyOAuthFile(layoutBadFile.credentialHome), '{not-valid-json', { mode: 0o600 });
    chmodSync(agyOAuthFile(layoutBadFile.credentialHome), 0o600);

    writeCatalogAccount(configRoot, agyReadyRef, {
      authType: 'oauth',
      clientId: 'google',
      displayName: 'AGY 正常号',
      agy: layoutReady,
    });
    writeCatalogAccount(configRoot, agyUnloggedRef, {
      authType: 'oauth',
      clientId: 'google',
      displayName: 'AGY 未登号',
      agy: layoutUnlogged,
    });
    writeCatalogAccount(configRoot, agyBadFileRef, {
      authType: 'oauth',
      clientId: 'google',
      displayName: 'AGY 损坏号',
      agy: layoutBadFile,
    });

    await app.register(accountsRoutes, {
      agyQuotaSampler: async () => ({ observedAt: Date.now(), items: [] }),
    });

    const emptyRes = await app.inject({
      method: 'POST',
      url: `/api/accounts/${agyReadyRef}/agy/quota`,
      headers: { 'x-cat-cafe-user': 'dev' },
      payload: { projectPath: configRoot },
    });
    assert.equal(emptyRes.statusCode, 503);
    assert.equal(emptyRes.json().error, 'agy_quota_empty_usage');

    const listRes = await app.inject({
      method: 'GET',
      url: `/api/accounts?projectPath=${encodeURIComponent(configRoot)}`,
      headers: { 'x-cat-cafe-user': 'dev' },
    });
    assert.equal(listRes.statusCode, 200);
    const providers = listRes.json().providers;
    assert.equal(providers.find((p) => p.id === agyUnloggedRef)?.agyQuotaReason, 'not_logged_in');
    assert.equal(providers.find((p) => p.id === agyBadFileRef)?.agyQuotaReason, 'login_unreadable');
    assert.match(providers.find((p) => p.id === agyReadyRef)?.agyQuotaCredentialVersion ?? '', /^[a-f0-9]{64}$/);
  });

  it('P1-2 review regression: executes real defaultAgyAccountQuotaSampler against a fake agy binary enforcing GEMINI_HOME-relative --app_data_dir and secret-free error mapping', async (t) => {
    const sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'f320-agy-real-default-sampler-')));
    const configRoot = join(sandbox, 'config-root');
    const fakeBinDir = join(sandbox, 'fake-bin');
    const modeFile = join(sandbox, 'fake-agy-mode.txt');
    const capturedLog = join(sandbox, 'fake-agy-invocations.jsonl');
    mkdirSync(join(configRoot, '.cat-cafe'), { recursive: true });
    mkdirSync(fakeBinDir, { recursive: true });
    writeFileSync(modeFile, 'ok', 'utf8');

    const fakeAgyPath = join(fakeBinDir, 'agy');
    const fakeAgyScript = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const mode = fs.readFileSync(${JSON.stringify(modeFile)}, 'utf8').trim();
const args = process.argv.slice(2);
const appDataFlag = args.find((a) => a.startsWith('--app_data_dir='));
const appDataDir = appDataFlag ? appDataFlag.slice('--app_data_dir='.length) : 'antigravity-cli';
fs.appendFileSync(
  ${JSON.stringify(capturedLog)},
  JSON.stringify({
    args,
    appDataDir,
    cwd: process.cwd(),
    home: process.env.HOME,
    geminiHome: process.env.GEMINI_HOME,
    sshTty: process.env.SSH_TTY,
  }) + '\\n',
);
if (path.isAbsolute(appDataDir)) {
  process.stderr.write('Failed to start: must not be absolute: ' + appDataDir + '\\n');
  process.exit(1);
}
if (process.env.SSH_TTY !== 'cat-cafe-file-auth') {
  process.stderr.write('Expected SSH_TTY file auth mode\\n');
  process.exit(1);
}
const geminiDir = process.env.GEMINI_HOME || path.join(process.env.HOME || '', '.gemini');
const tokenFile = path.join(geminiDir, appDataDir, 'antigravity-oauth-token');
if (!fs.existsSync(tokenFile) || mode === 'auth_required') {
  process.stderr.write(
    'Authentication required. Please visit the URL to log in:\\nhttps://accounts.google.com/o/oauth2/auth?code_challenge=FAKE_SECRET_DO_NOT_LEAK\\n',
  );
  process.exit(1);
}
if (mode === 'network_failed') {
  process.stderr.write('dial tcp 127.0.0.1:443: connect: connection refused\\n');
  process.exit(1);
}
if (mode === 'empty_json') {
  process.stdout.write(JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [] } } }) + '\\n');
  process.exit(0);
}
process.stdout.write(
  JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 1, reset_time: '2026-11-29T05:52:18Z' },
              { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 0.995, reset_time: '2026-11-22T10:52:18Z' },
            ],
          },
          {
            name: 'Claude and GPT models',
            buckets: [
              { id: '3p-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0.98, reset_time: '2026-11-29T05:53:03Z' },
              { id: '3p-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 1, reset_time: '2026-11-22T10:53:03Z' },
            ],
          },
        ],
      },
    },
  }) + '\\n',
);
`;
    writeFileSync(fakeAgyPath, fakeAgyScript, { mode: 0o755 });
    chmodSync(fakeAgyPath, 0o755);

    const envKeys = ['CAT_CAFE_GLOBAL_CONFIG_ROOT', 'HOME', 'PATH', 'SSH_TTY', 'SSH_CLIENT', 'SSH_CONNECTION'];
    const savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
    process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = configRoot;
    process.env.HOME = sandbox;
    process.env.PATH = `${fakeBinDir}:${savedEnv.PATH ?? '/usr/bin:/bin'}`;
    delete process.env.SSH_TTY;
    delete process.env.SSH_CLIENT;
    delete process.env.SSH_CONNECTION;
    invalidateCliCommand('agy');

    const app = Fastify();
    t.after(async () => {
      await app.close();
      for (const key of envKeys) {
        if (savedEnv[key] === undefined) delete process.env[key];
        else process.env[key] = savedEnv[key];
      }
      invalidateCliCommand('agy');
      rmSync(sandbox, { recursive: true, force: true });
    });

    const agyRef = 'agy-77777777-7777-4777-8777-777777777777';
    const layout = await prepareAgyAccount(configRoot, agyRef);
    writeAgyConsumerToken(layout.credentialHome, {
      acc: 'acc-real-sampler',
      ref: 'ref-real-sampler',
      expiryIso: new Date(Date.now() + 3_600_000).toISOString(),
    });
    writeCatalogAccount(configRoot, agyRef, {
      authType: 'oauth',
      clientId: 'google',
      displayName: 'AGY 默认采样实测号',
      agy: layout,
    });

    // Register WITHOUT injecting agyQuotaSampler so POST hits the real defaultAgyAccountQuotaSampler + execFileAsync!
    await app.register(accountsRoutes);

    const okRes = await app.inject({
      method: 'POST',
      url: `/api/accounts/${agyRef}/agy/quota`,
      headers: { 'x-cat-cafe-user': 'dev' },
      payload: { projectPath: configRoot },
    });
    assert.equal(okRes.statusCode, 200, okRes.body);
    assert.equal(okRes.json().agyQuota?.items?.length, 4);

    const invocations = readFileSync(capturedLog, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.equal(invocations.length, 1);
    assert.equal(invocations[0].appDataDir, 'antigravity-cli');
    assert.equal(invocations[0].home, layout.credentialHome);
    assert.equal(invocations[0].geminiHome, join(layout.credentialHome, '.gemini'));
    assert.equal(invocations[0].sshTty, 'cat-cafe-file-auth');

    // Auth error via real CLI stderr -> safe code, zero OAuth URL/secret leakage
    writeFileSync(modeFile, 'auth_required', 'utf8');
    const authRes = await app.inject({
      method: 'POST',
      url: `/api/accounts/${agyRef}/agy/quota`,
      headers: { 'x-cat-cafe-user': 'dev' },
      payload: { projectPath: configRoot },
    });
    assert.equal(authRes.statusCode, 503);
    assert.equal(authRes.json().error, 'agy_quota_auth_required');
    assert.equal(authRes.body.includes('FAKE_SECRET_DO_NOT_LEAK'), false);
    assert.equal(authRes.body.includes('accounts.google.com'), false);

    // Network error via real CLI stderr -> agy_quota_network_failed
    writeFileSync(modeFile, 'network_failed', 'utf8');
    const netRes = await app.inject({
      method: 'POST',
      url: `/api/accounts/${agyRef}/agy/quota`,
      headers: { 'x-cat-cafe-user': 'dev' },
      payload: { projectPath: configRoot },
    });
    assert.equal(netRes.statusCode, 503);
    assert.equal(netRes.json().error, 'agy_quota_network_failed');

    // Empty groups via real CLI stdout -> agy_quota_empty_usage
    writeFileSync(modeFile, 'empty_json', 'utf8');
    const emptyRes = await app.inject({
      method: 'POST',
      url: `/api/accounts/${agyRef}/agy/quota`,
      headers: { 'x-cat-cafe-user': 'dev' },
      payload: { projectPath: configRoot },
    });
    assert.equal(emptyRes.statusCode, 503);
    assert.equal(emptyRes.json().error, 'agy_quota_empty_usage');
  });

  it('F320 boot103 regression: resolves builtin gemini native quota when all active AGY native cats are bound to a managed file account and retired non-AGY cats remain on gemini', async (t) => {
    const sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'f320-boot103-unassigned-gemini-')));
    const configRoot = join(sandbox, 'config-root');
    const profilesRoot = join(sandbox, 'agy-profiles');
    mkdirSync(profilesRoot, { recursive: true });

    const envKeys = [
      'CAT_CAFE_GLOBAL_CONFIG_ROOT',
      'HOME',
      'GOOGLE_API_KEY',
      'GEMINI_API_KEY',
      'SSH_TTY',
      'SSH_CLIENT',
      'SSH_CONNECTION',
    ];
    const savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
    const origPlatformDesc = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = configRoot;
    process.env.HOME = sandbox;
    delete process.env.GOOGLE_API_KEY;
    delete process.env.GEMINI_API_KEY;
    delete process.env.SSH_TTY;
    delete process.env.SSH_CLIENT;
    delete process.env.SSH_CONNECTION;

    t.after(() => {
      if (origPlatformDesc) Object.defineProperty(process, 'platform', origPlatformDesc);
      for (const key of envKeys) {
        if (savedEnv[key] === undefined) delete process.env[key];
        else process.env[key] = savedEnv[key];
      }
      rmSync(sandbox, { recursive: true, force: true });
    });

    for (const prof of ['gemini-argon', 'agy-opus55-native', 'gemini38-retired']) {
      mkdirSync(join(profilesRoot, prof, 'Library', 'Keychains'), { recursive: true, mode: 0o700 });
      writeFileSync(join(profilesRoot, prof, 'Library', 'Keychains', 'cat-cafe.keychain-db'), 'mock-keychain', {
        mode: 0o600,
      });
    }

    const managedRef = 'agy-5d4da615-3c15-4ede-b505-f7664fe6bbe2';
    const layout = await prepareAgyAccount(configRoot, managedRef);
    writeAgyConsumerToken(layout.credentialHome, {
      acc: 'acc-managed-file',
      ref: 'ref-managed-file',
      expiryIso: new Date(Date.now() + 3_600_000).toISOString(),
    });
    writeCatalogAccount(configRoot, 'gemini', {
      authType: 'oauth',
      displayName: 'Gemini (OAuth)',
    });
    writeCatalogAccount(configRoot, managedRef, {
      authType: 'oauth',
      clientId: 'google',
      displayName: 'as01086314931',
      agy: layout,
    });

    let keychainIdentityByHome = new Map([
      [join(profilesRoot, 'gemini-argon'), 'acct-native-keychain-owner'],
      [join(profilesRoot, 'agy-opus55-native'), 'acct-native-keychain-owner'],
      [join(profilesRoot, 'gemini38-retired'), 'acct-retired-legacy-owner'],
    ]);
    const sampledTargets = [];

    const app = Fastify();
    t.after(async () => {
      await app.close();
    });
    await app.register(accountsRoutes, {
      agyKeychainIdentityInspector: (profileHome) => keychainIdentityByHome.get(profileHome),
      agyQuotaSampler: async (target) => {
        sampledTargets.push(target);
        const isRetired = target.homePath === join(profilesRoot, 'gemini38-retired');
        return {
          observedAt: Date.UTC(2026, 10, 22, 8, 25, 0),
          items: [
            {
              label: 'Gemini · 每周使用限额',
              usedPercent: isRetired ? 11 : 60.11,
              percentKind: 'remaining',
              poolId: 'agy-gemini',
              resetsAt: '2026-11-28T08:48:22Z',
            },
            {
              label: 'Gemini · 5小时使用限额',
              usedPercent: isRetired ? 12 : 52.37,
              percentKind: 'remaining',
              poolId: 'agy-gemini',
              resetsAt: '2026-11-22T09:48:22Z',
            },
          ],
        };
      },
    });

    // Mirror boot 103 production topology on a FRESH EMPTY LEDGER (zero pre-sampling):
    // - ALL active AGY Native cats are bound to the managed file account (managedRef)
    // - A retired AGY Native cat (gemini38) bound to 'gemini' holds a DIFFERENT legacy identity
    // - Retired legacy non-AGY cats (available: false, no agyProfile) also point at default 'gemini'
    writeCatCatalogWithAgyProfiles(configRoot, [
      {
        catId: 'gemini-argon',
        profileId: 'gemini-argon',
        homeRoot: profilesRoot,
        model: 'gemini-4-argon-high',
        accountRef: managedRef,
      },
      {
        catId: 'gemini-carbon',
        profileId: 'gemini-argon',
        homeRoot: profilesRoot,
        model: 'gemini-4-carbon-high',
        accountRef: managedRef,
      },
      {
        catId: 'agy-opus55',
        profileId: 'agy-opus55-native',
        homeRoot: profilesRoot,
        model: 'claude-opus-5-5-high',
        family: 'ragdoll',
        accountRef: managedRef,
      },
      {
        catId: 'gemini38',
        profileId: 'gemini38-retired',
        homeRoot: profilesRoot,
        model: 'gemini-3-8-pro',
        accountRef: 'gemini',
        available: false,
      },
      {
        catId: 'gemini',
        model: 'gemini-2.5-pro',
        accountRef: 'gemini',
        available: false,
        agyProfile: null,
      },
      {
        catId: 'gemini25',
        model: 'gemini-2.5-pro',
        accountRef: 'gemini',
        available: false,
        agyProfile: null,
      },
    ]);

    // 1. Unused builtin 'gemini' must succeed on FIRST READ with an empty ledger, preferring active native profiles
    //    over retired legacy profiles (and never using the managed file account).
    const beforeList = await app.inject({
      method: 'GET',
      url: `/api/accounts?projectPath=${encodeURIComponent(configRoot)}`,
      headers: { 'x-cat-cafe-user': 'dev' },
    });
    assert.equal(beforeList.statusCode, 200);
    const geminiBefore = beforeList.json().providers.find((p) => p.id === 'gemini');
    assert.equal(geminiBefore?.agyQuotaReady, true, JSON.stringify(geminiBefore));
    assert.equal(geminiBefore?.agyQuotaReason, undefined);
    assert.ok(geminiBefore?.agyQuotaCredentialVersion);

    const sampleRes = await app.inject({
      method: 'POST',
      url: '/api/accounts/gemini/agy/quota',
      headers: { 'x-cat-cafe-user': 'dev' },
      payload: { projectPath: configRoot },
    });
    assert.equal(sampleRes.statusCode, 200, sampleRes.body);
    assert.equal(sampledTargets.length, 1);
    assert.equal(sampledTargets[0].kind, 'native_profile');
    assert.equal(sampledTargets[0].usesKeychain, true);
    assert.notEqual(sampledTargets[0].homePath, layout.credentialHome);
    assert.notEqual(
      sampledTargets[0].homePath,
      join(profilesRoot, 'gemini38-retired'),
      'active native profiles must take priority over retired legacy profiles',
    );

    const afterList = await app.inject({
      method: 'GET',
      url: `/api/accounts?projectPath=${encodeURIComponent(configRoot)}`,
      headers: { 'x-cat-cafe-user': 'dev' },
    });
    const geminiAfter = afterList.json().providers.find((p) => p.id === 'gemini');
    const managedAfter = afterList.json().providers.find((p) => p.id === managedRef);
    assert.equal(geminiAfter?.agyQuotaReady, true);
    assert.equal(geminiAfter?.agyQuota?.owner?.accountRef, 'gemini');
    assert.equal(geminiAfter?.agyQuota?.items?.length, 2);
    assert.equal(geminiAfter?.agyQuota?.items?.[0]?.usedPercent, 60.11);
    assert.equal(managedAfter?.agyQuota, undefined, 'native gemini reading must never bleed into managed file account');

    // 2. Identity conflict across active native profiles must STILL fail closed even when all cats are on managedRef
    keychainIdentityByHome = new Map([
      [join(profilesRoot, 'gemini-argon'), 'acct-owner-one'],
      [join(profilesRoot, 'agy-opus55-native'), 'acct-owner-two'],
    ]);
    const conflictList = await app.inject({
      method: 'GET',
      url: `/api/accounts?projectPath=${encodeURIComponent(configRoot)}`,
      headers: { 'x-cat-cafe-user': 'dev' },
    });
    const geminiConflict = conflictList.json().providers.find((p) => p.id === 'gemini');
    assert.equal(geminiConflict?.agyQuotaReady, false);
    assert.equal(geminiConflict?.agyQuotaReason, 'identity_conflict');
    assert.equal(geminiConflict?.agyQuota, undefined);

    // 3. A newly-created active AGY native member directly bound to managedRef with an unlogged/uninitialized
    //    native profile (empty Keychain) must NOT degrade readable default 'gemini' quota into keychain_unavailable;
    //    whereas a genuinely unreadable Keychain file on an active native profile MUST still fail closed.
    keychainIdentityByHome = new Map([
      [join(profilesRoot, 'gemini-argon'), 'acct-native-keychain-owner'],
      [join(profilesRoot, 'agy-opus55-native'), 'acct-native-keychain-owner'],
    ]);
    writeCatCatalogWithAgyProfiles(configRoot, [
      {
        catId: 'gemini-argon',
        profileId: 'gemini-argon',
        homeRoot: profilesRoot,
        model: 'gemini-4-argon-high',
        accountRef: managedRef,
      },
      {
        catId: 'gemini-hydrogen',
        profileId: 'uninitialized-profile-dir',
        homeRoot: profilesRoot,
        model: 'gemini-4-hydrogen-high',
        accountRef: managedRef,
      },
    ]);
    const newMemberEmptyList = await app.inject({
      method: 'GET',
      url: `/api/accounts?projectPath=${encodeURIComponent(configRoot)}`,
      headers: { 'x-cat-cafe-user': 'dev' },
    });
    const geminiWithNewMember = newMemberEmptyList.json().providers.find((p) => p.id === 'gemini');
    assert.equal(
      geminiWithNewMember?.agyQuotaReady,
      true,
      `empty native profile on new member bound to managedRef must not break default gemini: ${JSON.stringify(geminiWithNewMember)}`,
    );
    assert.equal(geminiWithNewMember?.agyQuotaReason, undefined);

    // Now create an actual cat-cafe.keychain-db whose identity cannot be read -> must fail closed as keychain_unavailable
    mkdirSync(join(profilesRoot, 'corrupt-kc-profile', 'Library', 'Keychains'), { recursive: true, mode: 0o700 });
    writeFileSync(
      join(profilesRoot, 'corrupt-kc-profile', 'Library', 'Keychains', 'cat-cafe.keychain-db'),
      'unreadable-keychain',
      { mode: 0o600 },
    );
    writeCatCatalogWithAgyProfiles(configRoot, [
      {
        catId: 'gemini-argon',
        profileId: 'gemini-argon',
        homeRoot: profilesRoot,
        model: 'gemini-4-argon-high',
        accountRef: managedRef,
      },
      {
        catId: 'gemini-hydrogen',
        profileId: 'corrupt-kc-profile',
        homeRoot: profilesRoot,
        model: 'gemini-4-hydrogen-high',
        accountRef: managedRef,
      },
    ]);
    const unreadableKcList = await app.inject({
      method: 'GET',
      url: `/api/accounts?projectPath=${encodeURIComponent(configRoot)}`,
      headers: { 'x-cat-cafe-user': 'dev' },
    });
    const geminiUnreadable = unreadableKcList.json().providers.find((p) => p.id === 'gemini');
    assert.equal(geminiUnreadable?.agyQuotaReady, false);
    assert.equal(geminiUnreadable?.agyQuotaReason, 'keychain_unavailable');
    assert.equal(geminiUnreadable?.agyQuota, undefined);

    // 4. Only retired non-AGY cats remain (zero active AGY native cats) -> profile_missing
    writeCatCatalogWithAgyProfiles(configRoot, [
      {
        catId: 'gemini',
        model: 'gemini-2.5-pro',
        accountRef: 'gemini',
        available: false,
        agyProfile: null,
      },
    ]);
    const retiredOnlyList = await app.inject({
      method: 'GET',
      url: `/api/accounts?projectPath=${encodeURIComponent(configRoot)}`,
      headers: { 'x-cat-cafe-user': 'dev' },
    });
    const geminiRetiredOnly = retiredOnlyList.json().providers.find((p) => p.id === 'gemini');
    assert.equal(geminiRetiredOnly?.agyQuotaReady, false);
    assert.equal(geminiRetiredOnly?.agyQuotaReason, 'profile_missing');
  });

  it('resolves unbound builtin gemini from active native profiles on an empty ledger, prioritizes active over retired, and stays invariant to managed file login state', async (t) => {
    const sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'f320-gemini-native-launch-source-')));
    const configRoot = join(sandbox, 'config-root');
    const profilesRoot = join(sandbox, 'agy-profiles');
    mkdirSync(profilesRoot, { recursive: true, mode: 0o700 });

    const envKeys = [
      'CAT_CAFE_GLOBAL_CONFIG_ROOT',
      'HOME',
      'GOOGLE_API_KEY',
      'GEMINI_API_KEY',
      'SSH_TTY',
      'SSH_CLIENT',
      'SSH_CONNECTION',
    ];
    const savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
    const origPlatformDesc = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = configRoot;
    process.env.HOME = sandbox;
    delete process.env.GOOGLE_API_KEY;
    delete process.env.GEMINI_API_KEY;
    process.env.SSH_TTY = '/dev/pts/1';
    delete process.env.SSH_CLIENT;
    delete process.env.SSH_CONNECTION;

    t.after(() => {
      if (origPlatformDesc) Object.defineProperty(process, 'platform', origPlatformDesc);
      for (const key of envKeys) {
        if (savedEnv[key] === undefined) delete process.env[key];
        else process.env[key] = savedEnv[key];
      }
      rmSync(sandbox, { recursive: true, force: true });
    });

    const exp = new Date(Date.now() + 3_600_000).toISOString();
    const homeRetiredOld = join(profilesRoot, 'retired-old');
    const homeActive1 = join(profilesRoot, 'active-native-1');
    const homeActive2 = join(profilesRoot, 'active-native-2');
    for (const h of [homeRetiredOld, homeActive1, homeActive2]) {
      mkdirSync(join(h, '.gemini', 'antigravity-cli'), { recursive: true, mode: 0o700 });
      chmodSync(h, 0o700);
      chmodSync(join(h, '.gemini'), 0o700);
      chmodSync(join(h, '.gemini', 'antigravity-cli'), 0o700);
    }

    // Retired legacy member bound to 'gemini' holds a DIFFERENT old identity (37% quota)
    writeAgyConsumerToken(homeRetiredOld, {
      acc: 'acc-retired-old',
      ref: 'ref-retired-old',
      expiryIso: exp,
      email: 'retired-old@fixture.invalid',
    });
    // Two active AGY native members hold the SAME current native identity (88% quota)
    writeAgyConsumerToken(homeActive1, {
      acc: 'acc-active-native-1',
      ref: 'ref-active-native-1',
      expiryIso: exp,
      email: 'current-native@fixture.invalid',
    });
    writeAgyConsumerToken(homeActive2, {
      acc: 'acc-active-native-2',
      ref: 'ref-active-native-2',
      expiryIso: exp,
      email: 'current-native@fixture.invalid',
    });

    const managedRef = 'agy-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const layoutManaged = await prepareAgyAccount(configRoot, managedRef);
    writeAgyConsumerToken(layoutManaged.credentialHome, {
      acc: 'acc-managed-other',
      ref: 'ref-managed-other',
      expiryIso: exp,
      email: 'managed-other@fixture.invalid',
    });

    writeCatalogAccount(configRoot, 'gemini', {
      authType: 'oauth',
      displayName: 'Gemini (OAuth)',
    });
    writeCatalogAccount(configRoot, managedRef, {
      authType: 'oauth',
      clientId: 'google',
      displayName: 'Managed File Account',
      agy: layoutManaged,
    });

    const sampledHomes = [];
    const app = Fastify();
    t.after(async () => {
      await app.close();
    });
    await app.register(accountsRoutes, {
      agyQuotaSampler: async (target) => {
        sampledHomes.push(target.homePath);
        const pct = target.homePath === homeRetiredOld ? 37 : 88;
        return {
          observedAt: Date.UTC(2026, 10, 22, 9, 0, 0),
          items: [
            {
              label: 'Gemini · 每周使用限额',
              usedPercent: pct,
              percentKind: 'remaining',
              poolId: 'agy-gemini',
            },
          ],
        };
      },
    });

    // Zero active members bound to 'gemini', fresh EMPTY ledger, two consistent active native profiles,
    // plus a retired member holding a DIFFERENT old profile -> GET -> POST -> GET must sample active native (88%).
    writeCatCatalogWithAgyProfiles(configRoot, [
      {
        catId: 'active-cat-1',
        profileId: 'active-native-1',
        homeRoot: profilesRoot,
        model: 'gemini-4-carbon-high',
        accountRef: managedRef,
        available: true,
      },
      {
        catId: 'active-cat-2',
        profileId: 'active-native-2',
        homeRoot: profilesRoot,
        model: 'gemini-4-argon-high',
        accountRef: managedRef,
        available: true,
      },
      {
        catId: 'retired-legacy',
        profileId: 'retired-old',
        homeRoot: profilesRoot,
        model: 'gemini-3-8-pro',
        accountRef: 'gemini',
        available: false,
      },
    ]);

    const firstGet = await app.inject({
      method: 'GET',
      url: `/api/accounts?projectPath=${encodeURIComponent(configRoot)}`,
      headers: { 'x-cat-cafe-user': 'dev' },
    });
    assert.equal(firstGet.statusCode, 200);
    const geminiFirst = firstGet.json().providers.find((p) => p.id === 'gemini');
    assert.equal(geminiFirst?.agyQuotaReady, true, JSON.stringify(geminiFirst));
    assert.equal(geminiFirst?.agyQuotaReason, undefined);
    const initialCredentialVersion = geminiFirst?.agyQuotaCredentialVersion;
    assert.ok(initialCredentialVersion);

    const firstPost = await app.inject({
      method: 'POST',
      url: '/api/accounts/gemini/agy/quota',
      headers: { 'x-cat-cafe-user': 'dev' },
      payload: { projectPath: configRoot },
    });
    assert.equal(firstPost.statusCode, 200, firstPost.body);
    assert.equal(sampledHomes.length, 1);
    assert.ok(
      sampledHomes[0] === homeActive1 || sampledHomes[0] === homeActive2,
      `expected active native profile, got ${sampledHomes[0]}`,
    );
    assert.equal(firstPost.json().agyQuota?.items?.[0]?.usedPercent, 88);

    const secondGet = await app.inject({
      method: 'GET',
      url: `/api/accounts?projectPath=${encodeURIComponent(configRoot)}`,
      headers: { 'x-cat-cafe-user': 'dev' },
    });
    const geminiAfter = secondGet.json().providers.find((p) => p.id === 'gemini');
    assert.equal(geminiAfter?.agyQuotaReady, true);
    assert.equal(geminiAfter?.agyQuota?.owner?.accountRef, 'gemini');
    assert.equal(geminiAfter?.agyQuota?.items?.[0]?.usedPercent, 88);

    // Managed file account logged in with the SAME Google identity as the active native login
    // MUST NOT alter default builtin 'gemini' ownership or credentialVersion.
    writeAgyConsumerToken(layoutManaged.credentialHome, {
      acc: 'acc-managed-same-email',
      ref: 'ref-managed-same-email',
      expiryIso: exp,
      email: 'current-native@fixture.invalid',
    });
    const sameIdentityGet = await app.inject({
      method: 'GET',
      url: `/api/accounts?projectPath=${encodeURIComponent(configRoot)}`,
      headers: { 'x-cat-cafe-user': 'dev' },
    });
    const geminiWithSameManaged = sameIdentityGet.json().providers.find((p) => p.id === 'gemini');
    assert.equal(geminiWithSameManaged?.agyQuotaReady, true, JSON.stringify(geminiWithSameManaged));
    assert.equal(geminiWithSameManaged?.agyQuotaReason, undefined);
    assert.equal(geminiWithSameManaged?.agyQuotaCredentialVersion, initialCredentialVersion);

    // Managed file account logged OUT (token file removed) MUST NOT alter default builtin 'gemini' ownership.
    rmSync(agyOAuthFile(layoutManaged.credentialHome), { force: true });
    sampledHomes.length = 0;
    const afterLogoutGet = await app.inject({
      method: 'GET',
      url: `/api/accounts?projectPath=${encodeURIComponent(configRoot)}`,
      headers: { 'x-cat-cafe-user': 'dev' },
    });
    const managedAfterLogout = afterLogoutGet.json().providers.find((p) => p.id === managedRef);
    const geminiAfterLogout = afterLogoutGet.json().providers.find((p) => p.id === 'gemini');
    assert.equal(managedAfterLogout?.agyLoginStatus, 'not_logged_in');
    assert.equal(managedAfterLogout?.agyQuotaReason, 'not_logged_in');
    assert.equal(geminiAfterLogout?.agyQuotaReady, true, JSON.stringify(geminiAfterLogout));
    assert.equal(geminiAfterLogout?.agyQuotaCredentialVersion, initialCredentialVersion);

    const postAfterLogout = await app.inject({
      method: 'POST',
      url: '/api/accounts/gemini/agy/quota',
      headers: { 'x-cat-cafe-user': 'dev' },
      payload: { projectPath: configRoot },
    });
    assert.equal(postAfterLogout.statusCode, 200, postAfterLogout.body);
    assert.equal(sampledHomes.length, 1);
    assert.ok(sampledHomes[0] === homeActive1 || sampledHomes[0] === homeActive2);
    assert.equal(postAfterLogout.json().agyQuota?.items?.[0]?.usedPercent, 88);

    // Verify identical behavior in darwin Keychain mode (empty ledger, active > retired, invariant to managed file state)
    for (const h of [homeRetiredOld, homeActive1, homeActive2]) {
      mkdirSync(join(h, 'Library', 'Keychains'), { recursive: true, mode: 0o700 });
      writeFileSync(join(h, 'Library', 'Keychains', 'cat-cafe.keychain-db'), 'kc-stub', { mode: 0o600 });
    }
    const kcSecrets = new Map([
      [
        homeRetiredOld,
        encodeGoKeyringOAuth({
          acc: 'acc-kc-retired',
          ref: 'ref-kc-retired',
          expiryIso: exp,
          email: 'retired-old@fixture.invalid',
        }),
      ],
      [
        homeActive1,
        encodeGoKeyringOAuth({
          acc: 'acc-kc-active-1',
          ref: 'ref-kc-active-1',
          expiryIso: exp,
          email: 'current-native@fixture.invalid',
        }),
      ],
      [
        homeActive2,
        encodeGoKeyringOAuth({
          acc: 'acc-kc-active-2',
          ref: 'ref-kc-active-2',
          expiryIso: exp,
          email: 'current-native@fixture.invalid',
        }),
      ],
    ]);
    writeAgyConsumerToken(layoutManaged.credentialHome, {
      acc: 'acc-managed-same-kc',
      ref: 'ref-managed-same-kc',
      expiryIso: exp,
      email: 'current-native@fixture.invalid',
    });
    const kcWithSameManaged = await resolveAgyQuotaExecutionOwner(configRoot, 'gemini', {
      platform: 'darwin',
      env: {},
      securityExec: (home, args) => (args[0] === 'find-generic-password' ? (kcSecrets.get(home) ?? '') : ''),
    });
    assert.ok(kcWithSameManaged?.snapshot.credentialVersion);
    assert.ok(
      kcWithSameManaged?.target.homePath === homeActive1 || kcWithSameManaged?.target.homePath === homeActive2,
      `darwin keychain must choose active native over retired even when managed file holds same email: ${kcWithSameManaged?.target.homePath}`,
    );
    assert.equal(kcWithSameManaged?.target.usesKeychain, true);

    rmSync(agyOAuthFile(layoutManaged.credentialHome), { force: true });
    const kcAfterManagedLogout = await resolveAgyQuotaExecutionOwner(configRoot, 'gemini', {
      platform: 'darwin',
      env: {},
      securityExec: (home, args) => (args[0] === 'find-generic-password' ? (kcSecrets.get(home) ?? '') : ''),
    });
    assert.equal(kcAfterManagedLogout?.snapshot.credentialVersion, kcWithSameManaged?.snapshot.credentialVersion);

    // Real multi-identity conflict across active native profiles MUST fail closed with identity_conflict
    writeAgyConsumerToken(homeActive2, {
      acc: 'acc-active-different',
      ref: 'ref-active-different',
      expiryIso: exp,
      email: 'different-native@fixture.invalid',
    });
    sampledHomes.length = 0;
    const conflictGet = await app.inject({
      method: 'GET',
      url: `/api/accounts?projectPath=${encodeURIComponent(configRoot)}`,
      headers: { 'x-cat-cafe-user': 'dev' },
    });
    const geminiConflict = conflictGet.json().providers.find((p) => p.id === 'gemini');
    assert.equal(geminiConflict?.agyQuotaReady, false);
    assert.equal(geminiConflict?.agyQuotaReason, 'identity_conflict');
    assert.equal(geminiConflict?.agyQuota, undefined);

    const conflictPost = await app.inject({
      method: 'POST',
      url: '/api/accounts/gemini/agy/quota',
      headers: { 'x-cat-cafe-user': 'dev' },
      payload: { projectPath: configRoot },
    });
    assert.equal(conflictPost.statusCode, 503);
    assert.equal(conflictPost.json().error, 'agy_quota_owner_unknown');
    assert.deepEqual(sampledHomes, []);

    // R4 P1 regression: when active AGY native members exist and ALL active native logins are removed (clean
    // unlogged dirs), builtin 'gemini' MUST report not_logged_in and NEVER fall back to retired-old (37%).
    rmSync(agyOAuthFile(homeActive1), { force: true });
    rmSync(agyOAuthFile(homeActive2), { force: true });
    sampledHomes.length = 0;
    const activeLoggedOutGet = await app.inject({
      method: 'GET',
      url: `/api/accounts?projectPath=${encodeURIComponent(configRoot)}`,
      headers: { 'x-cat-cafe-user': 'dev' },
    });
    const geminiActiveLoggedOut = activeLoggedOutGet.json().providers.find((p) => p.id === 'gemini');
    assert.equal(
      geminiActiveLoggedOut?.agyQuotaReady,
      false,
      `logged-out active native profiles must not fall back to retired-old: ${JSON.stringify(geminiActiveLoggedOut)}`,
    );
    assert.equal(geminiActiveLoggedOut?.agyQuotaReason, 'not_logged_in');
    assert.equal(geminiActiveLoggedOut?.agyQuota, undefined);

    const activeLoggedOutPost = await app.inject({
      method: 'POST',
      url: '/api/accounts/gemini/agy/quota',
      headers: { 'x-cat-cafe-user': 'dev' },
      payload: { projectPath: configRoot },
    });
    assert.equal(activeLoggedOutPost.statusCode, 503);
    assert.equal(activeLoggedOutPost.json().error, 'agy_quota_owner_unknown');
    assert.deepEqual(sampledHomes, []);

    // Same invariant in darwin Keychain mode: clean unlogged active native dirs must return not_logged_in, not retired-old.
    for (const h of [homeActive1, homeActive2]) {
      rmSync(join(h, 'Library', 'Keychains', 'cat-cafe.keychain-db'), { force: true });
    }
    const kcActiveLoggedOut = await resolveAgyQuotaExecutionOwner(configRoot, 'gemini', {
      platform: 'darwin',
      env: {},
      securityExec: (home, args) => (args[0] === 'find-generic-password' ? (kcSecrets.get(home) ?? '') : ''),
    });
    assert.equal(kcActiveLoggedOut?.snapshot.credentialVersion, undefined);
    assert.equal(kcActiveLoggedOut?.unavailableReason, 'not_logged_in');

    // Sibling: when active AGY native member points to an uninitialized profile dir (missing_dir) while a retired
    // cat still holds a logged-in profile, builtin 'gemini' MUST report profile_missing and NEVER leak retired-old.
    writeCatCatalogWithAgyProfiles(configRoot, [
      {
        catId: 'active-uninit',
        profileId: 'nonexistent-active-profile',
        homeRoot: profilesRoot,
        model: 'gemini-4-carbon-high',
        accountRef: managedRef,
        available: true,
      },
      {
        catId: 'retired-legacy',
        profileId: 'retired-old',
        homeRoot: profilesRoot,
        model: 'gemini-3-8-pro',
        accountRef: 'gemini',
        available: false,
      },
    ]);
    const activeUninitGet = await app.inject({
      method: 'GET',
      url: `/api/accounts?projectPath=${encodeURIComponent(configRoot)}`,
      headers: { 'x-cat-cafe-user': 'dev' },
    });
    const geminiActiveUninit = activeUninitGet.json().providers.find((p) => p.id === 'gemini');
    assert.equal(geminiActiveUninit?.agyQuotaReady, false);
    assert.equal(geminiActiveUninit?.agyQuotaReason, 'profile_missing');
    assert.equal(geminiActiveUninit?.agyQuota, undefined);

    // When zero active AGY native members exist and only a retired bound AGY native cat remains, fallback still works.
    writeCatCatalogWithAgyProfiles(configRoot, [
      {
        catId: 'retired-legacy',
        profileId: 'retired-old',
        homeRoot: profilesRoot,
        model: 'gemini-3-8-pro',
        accountRef: 'gemini',
        available: false,
      },
    ]);
    const retiredOnlyPost = await app.inject({
      method: 'POST',
      url: '/api/accounts/gemini/agy/quota',
      headers: { 'x-cat-cafe-user': 'dev' },
      payload: { projectPath: configRoot },
    });
    assert.equal(retiredOnlyPost.statusCode, 200, retiredOnlyPost.body);
    assert.deepEqual(sampledHomes, [homeRetiredOld]);
    assert.equal(retiredOnlyPost.json().agyQuota?.items?.[0]?.usedPercent, 37);
  });

  it('distinguishes confirmed not_logged_in from unreadable credentials for builtin gemini in both ssh_file and darwin Keychain modes (P1-2)', async (t) => {
    const sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'f320-gemini-not-logged-in-')));
    const configRoot = join(sandbox, 'config-root');
    const profilesRoot = join(sandbox, 'agy-profiles');
    const homeEmpty = join(profilesRoot, 'empty-native');
    mkdirSync(join(homeEmpty, '.gemini', 'antigravity-cli'), { recursive: true, mode: 0o700 });
    chmodSync(homeEmpty, 0o700);
    chmodSync(join(homeEmpty, '.gemini'), 0o700);
    chmodSync(join(homeEmpty, '.gemini', 'antigravity-cli'), 0o700);

    const envKeys = [
      'CAT_CAFE_GLOBAL_CONFIG_ROOT',
      'HOME',
      'GOOGLE_API_KEY',
      'GEMINI_API_KEY',
      'SSH_TTY',
      'SSH_CLIENT',
      'SSH_CONNECTION',
    ];
    const savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
    const origPlatformDesc = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = configRoot;
    process.env.HOME = sandbox;
    delete process.env.GOOGLE_API_KEY;
    delete process.env.GEMINI_API_KEY;
    delete process.env.SSH_TTY;
    delete process.env.SSH_CLIENT;
    delete process.env.SSH_CONNECTION;

    t.after(() => {
      if (origPlatformDesc) Object.defineProperty(process, 'platform', origPlatformDesc);
      for (const key of envKeys) {
        if (savedEnv[key] === undefined) delete process.env[key];
        else process.env[key] = savedEnv[key];
      }
      rmSync(sandbox, { recursive: true, force: true });
    });

    writeCatalogAccount(configRoot, 'gemini', {
      authType: 'oauth',
      displayName: 'Gemini (OAuth)',
    });
    writeCatCatalogWithAgyProfiles(configRoot, [
      {
        catId: 'gemini-carbon',
        profileId: 'empty-native',
        homeRoot: profilesRoot,
        model: 'gemini-4-carbon-high',
        accountRef: 'gemini',
      },
    ]);

    const app = Fastify();
    t.after(async () => {
      await app.close();
    });
    await app.register(accountsRoutes);

    // 1. ssh_file mode with existing profile directory and NO OAuth token -> not_logged_in (NOT login_unreadable)
    process.env.SSH_TTY = '/dev/pts/1';
    const sshNotLoggedIn = await app.inject({
      method: 'GET',
      url: `/api/accounts?projectPath=${encodeURIComponent(configRoot)}`,
      headers: { 'x-cat-cafe-user': 'dev' },
    });
    const geminiSshNotLoggedIn = sshNotLoggedIn.json().providers.find((p) => p.id === 'gemini');
    assert.equal(geminiSshNotLoggedIn?.agyQuotaReady, false);
    assert.equal(geminiSshNotLoggedIn?.agyQuotaReason, 'not_logged_in');

    // Corrupt OAuth token file in ssh_file mode -> login_unreadable
    writeFileSync(agyOAuthFile(homeEmpty), '{not-valid-json', { mode: 0o600 });
    const sshCorrupt = await app.inject({
      method: 'GET',
      url: `/api/accounts?projectPath=${encodeURIComponent(configRoot)}`,
      headers: { 'x-cat-cafe-user': 'dev' },
    });
    const geminiSshCorrupt = sshCorrupt.json().providers.find((p) => p.id === 'gemini');
    assert.equal(geminiSshCorrupt?.agyQuotaReady, false);
    assert.equal(geminiSshCorrupt?.agyQuotaReason, 'login_unreadable');
    rmSync(agyOAuthFile(homeEmpty), { force: true });

    // 2. darwin Keychain mode with existing profile directory and NO cat-cafe.keychain-db -> not_logged_in (NOT keychain_unavailable)
    delete process.env.SSH_TTY;
    const kcMissingFile = await app.inject({
      method: 'GET',
      url: `/api/accounts?projectPath=${encodeURIComponent(configRoot)}`,
      headers: { 'x-cat-cafe-user': 'dev' },
    });
    const geminiKcMissingFile = kcMissingFile.json().providers.find((p) => p.id === 'gemini');
    assert.equal(geminiKcMissingFile?.agyQuotaReady, false);
    assert.equal(geminiKcMissingFile?.agyQuotaReason, 'not_logged_in');

    // 3. darwin Keychain mode with securityExec returning item-not-found (exit 44) vs unlock failure
    mkdirSync(join(homeEmpty, 'Library', 'Keychains'), { recursive: true, mode: 0o700 });
    writeFileSync(join(homeEmpty, 'Library', 'Keychains', 'cat-cafe.keychain-db'), 'kc-stub', { mode: 0o600 });
    const itemMissingOwner = await resolveAgyQuotaExecutionOwner(configRoot, 'gemini', {
      platform: 'darwin',
      env: {},
      securityExec: (_home, args) => {
        if (args[0] === 'find-generic-password') {
          const err = new Error('The specified item could not be found in the keychain.');
          err.code = 44;
          throw err;
        }
        return '';
      },
    });
    assert.equal(itemMissingOwner?.snapshot.credentialVersion, undefined);
    assert.equal(itemMissingOwner?.unavailableReason, 'not_logged_in');

    const unlockFailedOwner = await resolveAgyQuotaExecutionOwner(configRoot, 'gemini', {
      platform: 'darwin',
      env: {},
      securityExec: (_home, args) => {
        if (args[0] === 'unlock-keychain') throw new Error('agy_keychain_exec_failed');
        return '';
      },
    });
    assert.equal(unlockFailedOwner?.snapshot.credentialVersion, undefined);
    assert.equal(unlockFailedOwner?.unavailableReason, 'keychain_unavailable');

    // 4. Real macOS Keychain created with no gemini item (real /usr/bin/security exit 44) -> not_logged_in
    if (origPlatformDesc?.value === 'darwin') {
      rmSync(join(homeEmpty, 'Library', 'Keychains', 'cat-cafe.keychain-db'), { force: true });
      writePrivateMacKeychainItem(homeEmpty, null);
      const realEmptyKcRes = await app.inject({
        method: 'GET',
        url: `/api/accounts?projectPath=${encodeURIComponent(configRoot)}`,
        headers: { 'x-cat-cafe-user': 'dev' },
      });
      const realEmptyGemini = realEmptyKcRes.json().providers.find((p) => p.id === 'gemini');
      assert.equal(realEmptyGemini?.agyQuotaReady, false);
      assert.equal(realEmptyGemini?.agyQuotaReason, 'not_logged_in');
    }

    // 5. R2 P1-2 regression: symlinked profile path rejected by profile safety check MUST report unreadable
    //    (keychain_unavailable / login_unreadable), NEVER not_logged_in — including in zero-bound fallback!
    const symlinkTarget = join(sandbox, 'symlink-real-target');
    mkdirSync(symlinkTarget, { recursive: true, mode: 0o700 });
    const symlinkProfile = join(profilesRoot, 'symlink-profile');
    symlinkSync(symlinkTarget, symlinkProfile);
    const managedRef = 'agy-99999999-8888-4777-8666-555555555555';
    const managedLayout = await prepareAgyAccount(configRoot, managedRef);
    writeCatalogAccount(configRoot, managedRef, {
      authType: 'oauth',
      clientId: 'google',
      displayName: 'Managed Placeholder',
      agy: managedLayout,
    });
    writeCatCatalogWithAgyProfiles(configRoot, [
      {
        catId: 'gemini-carbon',
        profileId: 'symlink-profile',
        homeRoot: profilesRoot,
        model: 'gemini-4-carbon-high',
        accountRef: managedRef,
      },
    ]);

    delete process.env.SSH_TTY;
    const symlinkKcRes = await app.inject({
      method: 'GET',
      url: `/api/accounts?projectPath=${encodeURIComponent(configRoot)}`,
      headers: { 'x-cat-cafe-user': 'dev' },
    });
    const geminiSymlinkKc = symlinkKcRes.json().providers.find((p) => p.id === 'gemini');
    assert.equal(geminiSymlinkKc?.agyQuotaReady, false);
    assert.equal(
      geminiSymlinkKc?.agyQuotaReason,
      'keychain_unavailable',
      `rejected symlink profile path in darwin keychain mode must not report not_logged_in: ${JSON.stringify(geminiSymlinkKc)}`,
    );

    process.env.SSH_TTY = '/dev/pts/1';
    const symlinkSshRes = await app.inject({
      method: 'GET',
      url: `/api/accounts?projectPath=${encodeURIComponent(configRoot)}`,
      headers: { 'x-cat-cafe-user': 'dev' },
    });
    const geminiSymlinkSsh = symlinkSshRes.json().providers.find((p) => p.id === 'gemini');
    assert.equal(geminiSymlinkSsh?.agyQuotaReady, false);
    assert.equal(
      geminiSymlinkSsh?.agyQuotaReason,
      'login_unreadable',
      `rejected symlink profile path in ssh_file mode must not report not_logged_in: ${JSON.stringify(geminiSymlinkSsh)}`,
    );
  });
});
