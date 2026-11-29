import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import Fastify from 'fastify';
import { writeCatalogAccount } from '../dist/config/catalog-accounts.js';
import { accountsRoutes } from '../dist/routes/accounts.js';

function writeKimiOAuthHome(homeDir, oauthKey, secretMaterial, extraConfigToml = '') {
  mkdirSync(join(homeDir, 'credentials'), { recursive: true });
  writeFileSync(
    join(homeDir, 'config.toml'),
    [
      'default_model = "kimi-code/k3.1-pro"',
      '[providers."managed:kimi-code"]',
      'type = "kimi"',
      '[providers."managed:kimi-code".oauth]',
      'storage = "file"',
      `key = ${JSON.stringify(oauthKey)}`,
      '[models."kimi-code/k3.1-pro"]',
      'provider = "managed:kimi-code"',
      'model = "k3.1-pro"',
      extraConfigToml,
      '',
    ].join('\n'),
  );
  const credFile = oauthKey.startsWith('oauth/')
    ? join(homeDir, 'credentials', `${oauthKey.slice('oauth/'.length)}.json`)
    : join(homeDir, `${oauthKey}.json`);
  const payload = typeof secretMaterial === 'string' ? { access_token: secretMaterial } : secretMaterial;
  writeFileSync(credFile, JSON.stringify(payload), { mode: 0o600 });
}

function makeFakeJwt(claims, sig = 'sig1') {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(claims)).toString('base64url');
  return `${header}.${body}.${sig}`;
}

describe('Account-scoped Kimi quota route (/api/accounts/:profileId/kimi/quota)', () => {
  it('probes with account-specific KIMI_CODE_HOME instead of host HOME, isolates observations per accountRef, and rejects in-flight credential rebinds with 409', async (t) => {
    const sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'f051-kimi-account-quota-')));
    const configRoot = join(sandbox, 'config-root');
    const hostHomeA = join(sandbox, 'host-home-a');
    const customHomeB1 = join(sandbox, 'custom-home-b1');
    const customHomeB2 = join(sandbox, 'custom-home-b2');
    const emptyHome = join(sandbox, 'empty-home');
    mkdirSync(join(configRoot, '.cat-cafe'), { recursive: true });
    mkdirSync(emptyHome, { recursive: true });

    writeKimiOAuthHome(join(hostHomeA, '.kimi-code'), 'oauth/kimi-code', 'token-host-a');
    writeKimiOAuthHome(customHomeB1, 'oauth/kimi-code', 'token-account-b1');
    writeKimiOAuthHome(customHomeB2, 'oauth/kimi-code', 'token-account-b2');

    const envKeys = ['CAT_CAFE_GLOBAL_CONFIG_ROOT', 'HOME', 'KIMI_CODE_HOME', 'KIMI_SHARE_DIR', 'KIMI_CONFIG_FILE'];
    const savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
    process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = configRoot;
    process.env.HOME = hostHomeA;
    process.env.KIMI_SHARE_DIR = join(hostHomeA, 'ambient-legacy-share');
    process.env.KIMI_CONFIG_FILE = join(hostHomeA, 'ambient-legacy-config.toml');
    delete process.env.KIMI_CODE_HOME;

    t.after(() => {
      for (const key of envKeys) {
        if (savedEnv[key] === undefined) delete process.env[key];
        else process.env[key] = savedEnv[key];
      }
      rmSync(sandbox, { recursive: true, force: true });
    });

    writeCatalogAccount(configRoot, 'kimi-a', {
      authType: 'oauth',
      clientId: 'kimi',
      displayName: 'Kimi 主号 A',
    });
    writeCatalogAccount(configRoot, 'kimi-b', {
      authType: 'oauth',
      clientId: 'kimi',
      displayName: 'Kimi 二号 B',
      envVars: { KIMI_CODE_HOME: customHomeB1 },
    });
    writeCatalogAccount(configRoot, 'kimi-unlogged', {
      authType: 'oauth',
      clientId: 'kimi',
      displayName: 'Kimi 未登录号',
      envVars: { KIMI_CODE_HOME: emptyHome },
    });

    const seenEnvs = [];
    let pendingGate = null;
    const app = Fastify();
    t.after(async () => {
      await app.close();
    });
    await app.register(accountsRoutes, {
      kimiQuotaSampler: async (launchEnv) => {
        seenEnvs.push({ ...launchEnv });
        if (pendingGate) await pendingGate;
        const observedAt = Date.UTC(2026, 10, 16, 15, 0, 0);
        return {
          observedAt,
          items: [
            {
              label: '5小时使用限额',
              usedPercent: 22,
              percentKind: 'used',
              poolId: 'kimi-rate-limit',
              resetsText: 'Resets in 2h',
              resetsAt: new Date(observedAt + 2 * 3_600_000).toISOString(),
            },
            {
              label: '每周使用限额',
              usedPercent: 64,
              percentKind: 'used',
              poolId: 'kimi-weekly',
              resetsText: 'Resets in 4d',
              resetsAt: new Date(observedAt + 4 * 86_400_000).toISOString(),
            },
          ],
        };
      },
    });

    // 1. Unlogged Kimi account fails closed without invoking sampler
    const unloggedRes = await app.inject({
      method: 'POST',
      url: '/api/accounts/kimi-unlogged/kimi/quota',
      headers: { 'x-cat-cafe-user': 'dev' },
      payload: { projectPath: configRoot },
    });
    assert.equal(unloggedRes.statusCode, 503);
    assert.equal(seenEnvs.length, 0);

    // 2. Refreshing kimi-b probes customHomeB1 (never hostHomeA) and isolates observation to kimi-b
    const refreshB = await app.inject({
      method: 'POST',
      url: '/api/accounts/kimi-b/kimi/quota',
      headers: { 'x-cat-cafe-user': 'dev' },
      payload: { projectPath: configRoot },
    });
    assert.equal(refreshB.statusCode, 200, refreshB.body);
    assert.equal(seenEnvs.length, 1);
    assert.equal(seenEnvs[0].KIMI_CODE_HOME, customHomeB1);
    assert.equal(seenEnvs[0].KIMI_SHARE_DIR, undefined);
    assert.equal(seenEnvs[0].KIMI_CONFIG_FILE, undefined);

    const listRes = await app.inject({
      method: 'GET',
      url: `/api/accounts?projectPath=${encodeURIComponent(configRoot)}`,
      headers: { 'x-cat-cafe-user': 'dev' },
    });
    assert.equal(listRes.statusCode, 200);
    const providers = listRes.json().providers;
    const viewA = providers.find((p) => p.id === 'kimi-a');
    const viewB = providers.find((p) => p.id === 'kimi-b');
    const viewUnlogged = providers.find((p) => p.id === 'kimi-unlogged');

    assert.equal(viewA?.kimiLoginReady, true);
    assert.equal(viewA?.kimiQuota, undefined, 'kimi-b observation must never leak onto kimi-a');
    assert.equal(viewUnlogged?.kimiLoginReady, false);
    assert.equal(viewB?.kimiLoginReady, true);
    assert.equal(viewB?.kimiQuota?.owner?.accountRef, 'kimi-b');
    assert.equal(viewB?.kimiQuota?.items?.length, 2);

    // 3. Rebinding kimi-b to customHomeB2 while a refresh is in flight discards the stale observation with 409
    let releaseGate;
    pendingGate = new Promise((resolve) => {
      releaseGate = resolve;
    });
    const inFlightPromise = app.inject({
      method: 'POST',
      url: '/api/accounts/kimi-b/kimi/quota',
      headers: { 'x-cat-cafe-user': 'dev' },
      payload: { projectPath: configRoot },
    });
    await new Promise((r) => setTimeout(r, 15));
    writeCatalogAccount(configRoot, 'kimi-b', {
      authType: 'oauth',
      clientId: 'kimi',
      displayName: 'Kimi 二号 B',
      envVars: { KIMI_CODE_HOME: customHomeB2 },
    });
    releaseGate();
    const rebindRes = await inFlightPromise;
    assert.equal(rebindRes.statusCode, 409, rebindRes.body);
    assert.equal(rebindRes.json().error, 'kimi_quota_credential_changed');

    const afterRebindList = await app.inject({
      method: 'GET',
      url: `/api/accounts?projectPath=${encodeURIComponent(configRoot)}`,
      headers: { 'x-cat-cafe-user': 'dev' },
    });
    const viewBAfter = afterRebindList.json().providers.find((p) => p.id === 'kimi-b');
    assert.equal(viewBAfter?.kimiLoginReady, true);
    assert.equal(
      viewBAfter?.kimiQuota,
      undefined,
      'rebound kimi-b must not display old B1 reading or stale in-flight write',
    );
  });

  it('retains Kimi quota reading across OAuth token refresh for the same account, invalidates on account switch, and rejects revoked tombstones', async (t) => {
    const sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'f320-kimi-stable-identity-')));
    const configRoot = join(sandbox, 'config-root');
    const isolatedHostHome = join(sandbox, 'host-home');
    const jwtHome = join(sandbox, 'jwt-home');
    const opaqueHome = join(sandbox, 'opaque-home');
    mkdirSync(join(configRoot, '.cat-cafe'), { recursive: true });
    mkdirSync(isolatedHostHome, { recursive: true });

    const jwtV1 = makeFakeJwt(
      { iss: 'https://auth.kimi.com', sub: 'kimi-user-alpha', jti: 'tok-1', exp: 1_795_400_000 },
      'sig-v1',
    );
    const jwtV2SameUser = makeFakeJwt(
      { iss: 'https://auth.kimi.com', sub: 'kimi-user-alpha', jti: 'tok-2', exp: 1_795_409_000 },
      'sig-v2',
    );
    const jwtDifferentUser = makeFakeJwt(
      { iss: 'https://auth.kimi.com', sub: 'kimi-user-beta', jti: 'tok-3', exp: 1_795_410_000 },
      'sig-v3',
    );

    writeKimiOAuthHome(jwtHome, 'oauth/kimi-code', {
      access_token: jwtV1,
      refresh_token: 'kimi-refresh-v1',
      expires_at: 1_795_400_000,
      scope: 'kimi-code',
      token_type: 'Bearer',
      expires_in: 900,
    });
    writeKimiOAuthHome(opaqueHome, 'oauth/kimi-code', {
      access_token: 'opaque-access-v1',
      refresh_token: 'opaque-refresh-stable-a',
      expires_at: 1_795_400_000,
      scope: 'kimi-code',
      token_type: 'Bearer',
      expires_in: 900,
    });

    const envKeys = ['CAT_CAFE_GLOBAL_CONFIG_ROOT', 'HOME', 'KIMI_CODE_HOME'];
    const savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
    process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = configRoot;
    process.env.HOME = isolatedHostHome;
    delete process.env.KIMI_CODE_HOME;

    t.after(() => {
      for (const key of envKeys) {
        if (savedEnv[key] === undefined) delete process.env[key];
        else process.env[key] = savedEnv[key];
      }
      rmSync(sandbox, { recursive: true, force: true });
    });

    writeCatalogAccount(configRoot, 'kimi-jwt', {
      authType: 'oauth',
      clientId: 'kimi',
      displayName: 'Kimi JWT 号',
      envVars: { KIMI_CODE_HOME: jwtHome },
    });
    writeCatalogAccount(configRoot, 'kimi-opaque', {
      authType: 'oauth',
      clientId: 'kimi',
      displayName: 'Kimi Opaque 号',
      envVars: { KIMI_CODE_HOME: opaqueHome },
    });

    let samplerCalls = 0;
    let onSampleHook = null;
    const app = Fastify();
    t.after(async () => {
      await app.close();
    });
    await app.register(accountsRoutes, {
      kimiQuotaSampler: async (launchEnv) => {
        samplerCalls += 1;
        if (onSampleHook) await onSampleHook(launchEnv);
        const observedAt = Date.UTC(2026, 10, 21, 20, 33, 53);
        return {
          observedAt,
          items: [
            {
              label: '每周使用限额',
              usedPercent: 35,
              percentKind: 'used',
              poolId: 'kimi-weekly',
              resetsText: 'Resets in 5d 10h',
              resetsAt: new Date(observedAt + 5 * 86_400_000).toISOString(),
            },
          ],
        };
      },
    });

    const refreshJwt = await app.inject({
      method: 'POST',
      url: '/api/accounts/kimi-jwt/kimi/quota',
      headers: { 'x-cat-cafe-user': 'dev' },
      payload: { projectPath: configRoot },
    });
    assert.equal(refreshJwt.statusCode, 200, refreshJwt.body);
    const refreshOpaque = await app.inject({
      method: 'POST',
      url: '/api/accounts/kimi-opaque/kimi/quota',
      headers: { 'x-cat-cafe-user': 'dev' },
      payload: { projectPath: configRoot },
    });
    assert.equal(refreshOpaque.statusCode, 200, refreshOpaque.body);

    const readProviders = async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/api/accounts?projectPath=${encodeURIComponent(configRoot)}`,
        headers: { 'x-cat-cafe-user': 'dev' },
      });
      assert.equal(res.statusCode, 200);
      return { raw: res.body, providers: res.json().providers };
    };

    const before = await readProviders();
    const jwtVersionBefore = before.providers.find((p) => p.id === 'kimi-jwt')?.kimiQuota?.owner?.credentialVersion;
    assert.ok(jwtVersionBefore);
    // Raw credential values and subject claims must never leak into responses
    assert.equal(before.raw.includes('kimi-user-alpha'), false);
    assert.equal(before.raw.includes('kimi-refresh-v1'), false);
    assert.equal(before.raw.includes('opaque-access-v1'), false);
    assert.equal(before.raw.includes('opaque-refresh-stable-a'), false);

    // 1. Same JWT user refreshes access_token + refresh_token + expires_at AND omits optional scope (CLI saves "") -> reading survives
    writeKimiOAuthHome(jwtHome, 'oauth/kimi-code', {
      access_token: jwtV2SameUser,
      refresh_token: 'kimi-refresh-v2-rotated',
      expires_at: 1_795_409_000,
      scope: '',
      token_type: 'Bearer',
      expires_in: 900,
    });
    // 2. Same opaque user refreshes access_token + expires_at with same refresh_token AND omits optional scope -> reading survives
    writeKimiOAuthHome(opaqueHome, 'oauth/kimi-code', {
      access_token: 'opaque-access-v2',
      refresh_token: 'opaque-refresh-stable-a',
      expires_at: 1_795_409_000,
      scope: '',
      token_type: 'Bearer',
      expires_in: 900,
    });

    const afterRefresh = await readProviders();
    const jwtAfterRefresh = afterRefresh.providers.find((p) => p.id === 'kimi-jwt');
    const opaqueAfterRefresh = afterRefresh.providers.find((p) => p.id === 'kimi-opaque');
    assert.equal(jwtAfterRefresh?.kimiLoginReady, true);
    assert.equal(jwtAfterRefresh?.kimiQuota?.items?.[0]?.usedPercent, 35);
    assert.equal(jwtAfterRefresh?.kimiQuota?.owner?.credentialVersion, jwtVersionBefore);
    assert.equal(opaqueAfterRefresh?.kimiLoginReady, true);
    assert.equal(opaqueAfterRefresh?.kimiQuota?.items?.[0]?.usedPercent, 35);

    // 2b. In-flight CLI /usage refresh for the same JWT account (rotating both tokens + empty scope) succeeds with 200
    onSampleHook = () => {
      writeKimiOAuthHome(jwtHome, 'oauth/kimi-code', {
        access_token: makeFakeJwt(
          { iss: 'https://auth.kimi.com', sub: 'kimi-user-alpha', jti: 'tok-in-flight', exp: 1_795_409_900 },
          'sig-v2b',
        ),
        refresh_token: 'fixture-refresh-2b',
        expires_at: 1_795_409_900,
        scope: '',
        token_type: 'Bearer',
        expires_in: 900,
      });
    };
    const inFlightSameJwt = await app.inject({
      method: 'POST',
      url: '/api/accounts/kimi-jwt/kimi/quota',
      headers: { 'x-cat-cafe-user': 'dev' },
      payload: { projectPath: configRoot },
    });
    onSampleHook = null;
    assert.equal(inFlightSameJwt.statusCode, 200, inFlightSameJwt.body);

    // 2c. In-flight opaque dual-token rotation (no verifiable subject) fails closed with 409 rather than guessing same account
    onSampleHook = () => {
      writeKimiOAuthHome(opaqueHome, 'oauth/kimi-code', {
        access_token: 'fixture-access-rot',
        refresh_token: 'fixture-refresh-rot',
        expires_at: 1_795_409_900,
        scope: '',
        token_type: 'Bearer',
        expires_in: 900,
      });
    };
    const inFlightOpaqueDual = await app.inject({
      method: 'POST',
      url: '/api/accounts/kimi-opaque/kimi/quota',
      headers: { 'x-cat-cafe-user': 'dev' },
      payload: { projectPath: configRoot },
    });
    onSampleHook = null;
    assert.equal(inFlightOpaqueDual.statusCode, 409, inFlightOpaqueDual.body);
    assert.equal(inFlightOpaqueDual.json().error, 'kimi_quota_credential_changed');

    // 3. Switching to a different account invalidates the cached reading immediately
    writeKimiOAuthHome(jwtHome, 'oauth/kimi-code', {
      access_token: jwtDifferentUser,
      refresh_token: 'kimi-refresh-beta',
      expires_at: 1_795_410_000,
      scope: 'kimi-code',
      token_type: 'Bearer',
      expires_in: 900,
    });
    writeKimiOAuthHome(opaqueHome, 'oauth/kimi-code', {
      access_token: 'opaque-access-v3',
      refresh_token: 'opaque-refresh-other-b',
      expires_at: 1_795_410_000,
      scope: 'kimi-code',
      token_type: 'Bearer',
      expires_in: 900,
    });

    const afterSwitch = await readProviders();
    assert.equal(afterSwitch.providers.find((p) => p.id === 'kimi-jwt')?.kimiLoginReady, true);
    assert.equal(afterSwitch.providers.find((p) => p.id === 'kimi-jwt')?.kimiQuota, undefined);
    assert.equal(afterSwitch.providers.find((p) => p.id === 'kimi-opaque')?.kimiLoginReady, true);
    assert.equal(afterSwitch.providers.find((p) => p.id === 'kimi-opaque')?.kimiQuota, undefined);

    // 4. Primary canonical credential revoked (empty access_token) MUST fail closed even when stale legacy copies
    // remain at oauth/kimi-code and oauth/kimi-code.json (Kimi CLI 2.7.2 only reads credentials/<name>.json)
    const staleLegacyCopy = JSON.stringify({
      access_token: jwtV1,
      refresh_token: 'kimi-refresh-v1',
      expires_at: 1_795_400_000,
      scope: 'kimi-code',
      token_type: 'Bearer',
      expires_in: 900,
    });
    mkdirSync(join(jwtHome, 'oauth'), { recursive: true });
    writeFileSync(join(jwtHome, 'oauth', 'kimi-code'), staleLegacyCopy, { mode: 0o600 });
    writeFileSync(join(jwtHome, 'oauth', 'kimi-code.json'), staleLegacyCopy, { mode: 0o600 });
    writeKimiOAuthHome(jwtHome, 'oauth/kimi-code', {
      access_token: '',
      refresh_token: '',
      expires_at: 0,
      scope: 'kimi-code',
      token_type: 'Bearer',
      expires_in: 0,
    });
    const afterRevoke = await readProviders();
    assert.equal(afterRevoke.providers.find((p) => p.id === 'kimi-jwt')?.kimiLoginReady, false);
    assert.equal(afterRevoke.providers.find((p) => p.id === 'kimi-jwt')?.kimiQuota, undefined);

    const callsBeforeRevokedPost = samplerCalls;
    const revokedPost = await app.inject({
      method: 'POST',
      url: '/api/accounts/kimi-jwt/kimi/quota',
      headers: { 'x-cat-cafe-user': 'dev' },
      payload: { projectPath: configRoot },
    });
    assert.equal(revokedPost.statusCode, 503);
    assert.equal(samplerCalls, callsBeforeRevokedPost);

    // 4b. Deleting canonical credentials/kimi-code.json while stale legacy copies remain MUST also fail closed
    unlinkSync(join(jwtHome, 'credentials', 'kimi-code.json'));
    const afterDelete = await readProviders();
    assert.equal(afterDelete.providers.find((p) => p.id === 'kimi-jwt')?.kimiLoginReady, false);
    assert.equal(afterDelete.providers.find((p) => p.id === 'kimi-jwt')?.kimiQuota, undefined);
  });

  it('binds readiness and ownership strictly to managed:kimi-code effective runtime OAuth key, ignoring unrelated Kimi providers', async (t) => {
    const sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'f320-kimi-managed-provider-')));
    const configRoot = join(sandbox, 'config-root');
    const isolatedHostHome = join(sandbox, 'host-home');
    const mainHome = join(sandbox, 'main-home');
    const scopedHome = join(sandbox, 'scoped-home');
    mkdirSync(join(configRoot, '.cat-cafe'), { recursive: true });
    mkdirSync(isolatedHostHome, { recursive: true });

    const jwtMain = makeFakeJwt(
      { iss: 'https://auth.kimi.com', sub: 'kimi-user-managed', jti: 'tok-m1', exp: 1_795_400_000 },
      'sig-m1',
    );
    const jwtOther = makeFakeJwt(
      { iss: 'https://auth.kimi.com', sub: 'kimi-user-side', jti: 'tok-s1', exp: 1_795_400_000 },
      'sig-s1',
    );

    const unusedProviderBlock = [
      '[providers."kimi-unused"]',
      'type = "kimi"',
      '[providers."kimi-unused".oauth]',
      'storage = "file"',
      'key = "oauth/kimi-unused"',
    ].join('\n');

    writeKimiOAuthHome(mainHome, 'oauth/kimi-code', {
      access_token: jwtMain,
      refresh_token: 'fixture-main-r1',
      expires_at: 1_795_400_000,
      scope: 'kimi-code',
      token_type: 'Bearer',
      expires_in: 900,
    });

    const customBaseUrl = 'https://custom-kimi.example.com/v1';
    writeKimiOAuthHome(scopedHome, 'oauth/kimi-code', {
      access_token: jwtMain,
      refresh_token: 'fixture-default-slot',
      expires_at: 1_795_400_000,
      scope: 'kimi-code',
      token_type: 'Bearer',
      expires_in: 900,
    });

    const envKeys = [
      'CAT_CAFE_GLOBAL_CONFIG_ROOT',
      'HOME',
      'KIMI_CODE_HOME',
      'KIMI_CODE_BASE_URL',
      'KIMI_CODE_OAUTH_HOST',
      'KIMI_OAUTH_HOST',
    ];
    const savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
    process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = configRoot;
    process.env.HOME = isolatedHostHome;
    for (const k of ['KIMI_CODE_HOME', 'KIMI_CODE_BASE_URL', 'KIMI_CODE_OAUTH_HOST', 'KIMI_OAUTH_HOST']) {
      delete process.env[k];
    }

    t.after(() => {
      for (const key of envKeys) {
        if (savedEnv[key] === undefined) delete process.env[key];
        else process.env[key] = savedEnv[key];
      }
      rmSync(sandbox, { recursive: true, force: true });
    });

    writeCatalogAccount(configRoot, 'kimi-main', {
      authType: 'oauth',
      clientId: 'kimi',
      displayName: 'Kimi 主号',
      envVars: { KIMI_CODE_HOME: mainHome },
    });
    writeCatalogAccount(configRoot, 'kimi-scoped', {
      authType: 'oauth',
      clientId: 'kimi',
      displayName: 'Kimi 自定义环境号',
      envVars: { KIMI_CODE_HOME: scopedHome, KIMI_CODE_BASE_URL: customBaseUrl },
    });

    const app = Fastify();
    t.after(async () => {
      await app.close();
    });
    await app.register(accountsRoutes, {
      kimiQuotaSampler: async () => {
        const observedAt = Date.UTC(2026, 10, 21, 20, 33, 53);
        return {
          observedAt,
          items: [
            {
              label: '每周使用限额',
              usedPercent: 35,
              percentKind: 'used',
              poolId: 'kimi-weekly',
              resetsText: 'Resets in 5d 10h',
              resetsAt: new Date(observedAt + 5 * 86_400_000).toISOString(),
            },
          ],
        };
      },
    });

    const readProvider = async (id) => {
      const res = await app.inject({
        method: 'GET',
        url: `/api/accounts?projectPath=${encodeURIComponent(configRoot)}`,
        headers: { 'x-cat-cafe-user': 'dev' },
      });
      assert.equal(res.statusCode, 200);
      return res.json().providers.find((p) => p.id === id);
    };

    // 1. Sample 35% on kimi-main, then add an unused Kimi provider without credentials -> reading & refresh MUST survive
    const firstPost = await app.inject({
      method: 'POST',
      url: '/api/accounts/kimi-main/kimi/quota',
      headers: { 'x-cat-cafe-user': 'dev' },
      payload: { projectPath: configRoot },
    });
    assert.equal(firstPost.statusCode, 200, firstPost.body);
    const versionBefore = (await readProvider('kimi-main'))?.kimiQuota?.owner?.credentialVersion;
    assert.ok(versionBefore);

    writeKimiOAuthHome(
      mainHome,
      'oauth/kimi-code',
      {
        access_token: jwtMain,
        refresh_token: 'fixture-main-r1',
        expires_at: 1_795_400_000,
        scope: 'kimi-code',
        token_type: 'Bearer',
        expires_in: 900,
      },
      unusedProviderBlock,
    );

    const afterUnusedAdded = await readProvider('kimi-main');
    assert.equal(afterUnusedAdded?.kimiLoginReady, true);
    assert.equal(afterUnusedAdded?.kimiQuota?.items?.[0]?.usedPercent, 35);
    assert.equal(afterUnusedAdded?.kimiQuota?.owner?.credentialVersion, versionBefore);

    const refreshWithUnused = await app.inject({
      method: 'POST',
      url: '/api/accounts/kimi-main/kimi/quota',
      headers: { 'x-cat-cafe-user': 'dev' },
      payload: { projectPath: configRoot },
    });
    assert.equal(refreshWithUnused.statusCode, 200, refreshWithUnused.body);

    // 2. Inverse guard: revoking managed:kimi-code MUST fail closed even if kimi-unused has a valid credential
    writeFileSync(
      join(mainHome, 'credentials', 'kimi-unused.json'),
      JSON.stringify({ access_token: jwtOther, refresh_token: 'fixture-side-r1' }),
      { mode: 0o600 },
    );
    writeKimiOAuthHome(
      mainHome,
      'oauth/kimi-code',
      {
        access_token: '',
        refresh_token: '',
        expires_at: 0,
        scope: 'kimi-code',
        token_type: 'Bearer',
        expires_in: 0,
      },
      unusedProviderBlock,
    );
    const afterMainRevoked = await readProvider('kimi-main');
    assert.equal(afterMainRevoked?.kimiLoginReady, false);
    assert.equal(afterMainRevoked?.kimiQuota, undefined);

    // 3. Env override (KIMI_CODE_BASE_URL) resolves effective scoped credential file credentials/kimi-code-env-<16hex>.json
    // Having only default credentials/kimi-code.json MUST NOT mark kimi-scoped ready.
    const scopedBefore = await readProvider('kimi-scoped');
    assert.equal(scopedBefore?.kimiLoginReady, false);

    const expectedScopedDigest = createHash('sha256')
      .update(JSON.stringify({ oauthHost: 'https://auth.kimi.com', baseUrl: customBaseUrl }))
      .digest('hex')
      .slice(0, 16);
    writeFileSync(
      join(scopedHome, 'credentials', `kimi-code-env-${expectedScopedDigest}.json`),
      JSON.stringify({ access_token: jwtMain, refresh_token: 'fixture-scoped-r1' }),
      { mode: 0o600 },
    );

    const scopedReady = await readProvider('kimi-scoped');
    assert.equal(scopedReady?.kimiLoginReady, true);
    const scopedPost = await app.inject({
      method: 'POST',
      url: '/api/accounts/kimi-scoped/kimi/quota',
      headers: { 'x-cat-cafe-user': 'dev' },
      payload: { projectPath: configRoot },
    });
    assert.equal(scopedPost.statusCode, 200, scopedPost.body);

    // 4. Leading whitespace on KIMI_CODE_BASE_URL is preserved by CLI (only trailing '/' stripped), selecting a scoped
    // file rather than default credentials/kimi-code.json; replacing or revoking that scoped file hides old quota.
    const leadingSpaceHome = join(sandbox, 'leading-space-home');
    const leadingSpaceBaseUrl = ' https://api.kimi.com/coding/v1';
    writeKimiOAuthHome(leadingSpaceHome, 'oauth/kimi-code', {
      access_token: jwtMain,
      refresh_token: 'fixture-default-decoy',
      expires_at: 1_795_400_000,
      scope: 'kimi-code',
      token_type: 'Bearer',
      expires_in: 900,
    });
    writeCatalogAccount(configRoot, 'kimi-leading-space', {
      authType: 'oauth',
      clientId: 'kimi',
      displayName: 'Kimi 前导空格地址号',
      envVars: { KIMI_CODE_HOME: leadingSpaceHome, KIMI_CODE_BASE_URL: leadingSpaceBaseUrl },
    });

    // Scoped file missing while default credentials/kimi-code.json exists -> MUST fail closed
    assert.equal((await readProvider('kimi-leading-space'))?.kimiLoginReady, false);

    const leadingSpaceDigest = createHash('sha256')
      .update(JSON.stringify({ oauthHost: 'https://auth.kimi.com', baseUrl: leadingSpaceBaseUrl }))
      .digest('hex')
      .slice(0, 16);
    const leadingSpaceScopedFile = join(leadingSpaceHome, 'credentials', `kimi-code-env-${leadingSpaceDigest}.json`);
    writeFileSync(
      leadingSpaceScopedFile,
      JSON.stringify({ access_token: jwtMain, refresh_token: 'fixture-space-r1' }),
      { mode: 0o600 },
    );
    assert.equal((await readProvider('kimi-leading-space'))?.kimiLoginReady, true);

    const spaceSamplePost = await app.inject({
      method: 'POST',
      url: '/api/accounts/kimi-leading-space/kimi/quota',
      headers: { 'x-cat-cafe-user': 'dev' },
      payload: { projectPath: configRoot },
    });
    assert.equal(spaceSamplePost.statusCode, 200, spaceSamplePost.body);
    assert.equal((await readProvider('kimi-leading-space'))?.kimiQuota?.items?.[0]?.usedPercent, 35);

    // Replacing ONLY the scoped credential with another user invalidates old 35%
    writeFileSync(
      leadingSpaceScopedFile,
      JSON.stringify({ access_token: jwtOther, refresh_token: 'fixture-space-r2' }),
      { mode: 0o600 },
    );
    const afterScopedSwap = await readProvider('kimi-leading-space');
    assert.equal(afterScopedSwap?.kimiLoginReady, true);
    assert.equal(afterScopedSwap?.kimiQuota, undefined);

    // Revoking ONLY the scoped credential marks unready and blocks refresh even while default credentials/kimi-code.json remains
    writeFileSync(
      leadingSpaceScopedFile,
      JSON.stringify({
        access_token: '',
        refresh_token: '',
        expires_at: 0,
        scope: 'kimi-code',
        token_type: 'Bearer',
        expires_in: 0,
      }),
      { mode: 0o600 },
    );
    const afterScopedRevoke = await readProvider('kimi-leading-space');
    assert.equal(afterScopedRevoke?.kimiLoginReady, false);
    assert.equal(afterScopedRevoke?.kimiQuota, undefined);
    const spaceRevokedPost = await app.inject({
      method: 'POST',
      url: '/api/accounts/kimi-leading-space/kimi/quota',
      headers: { 'x-cat-cafe-user': 'dev' },
      payload: { projectPath: configRoot },
    });
    assert.equal(spaceRevokedPost.statusCode, 503);

    // 5. Contrast: KIMI_CODE_OAUTH_HOST IS trimmed by CLI, so ' https://auth.kimi.com/ ' still maps to default credentials/kimi-code.json
    const trimmedHostHome = join(sandbox, 'trimmed-host-home');
    writeKimiOAuthHome(trimmedHostHome, 'oauth/kimi-code', {
      access_token: jwtMain,
      refresh_token: 'fixture-trim-host-r1',
      expires_at: 1_795_400_000,
      scope: 'kimi-code',
      token_type: 'Bearer',
      expires_in: 900,
    });
    writeCatalogAccount(configRoot, 'kimi-trimmed-host', {
      authType: 'oauth',
      clientId: 'kimi',
      displayName: 'Kimi Host 空白规范化号',
      envVars: { KIMI_CODE_HOME: trimmedHostHome, KIMI_CODE_OAUTH_HOST: ' https://auth.kimi.com/ ' },
    });
    assert.equal((await readProvider('kimi-trimmed-host'))?.kimiLoginReady, true);
  });
});
