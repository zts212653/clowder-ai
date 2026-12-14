import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readAccountStoreSnapshot } from '../dist/config/account-store-snapshot.js';
import { writeCatalogAccount } from '../dist/config/catalog-accounts.js';
import { describeCodexManagedLayout, prepareCodexManagedLayout } from '../dist/config/codex-managed-layout.js';
import { observeCodexSessionQuota } from '../dist/config/codex-session-quota.js';
import { readNativeCodexQuota } from '../dist/config/native-codex-quota.js';

function writeAuthJson(credentialHome, userId, workspaceId, accessToken = `token-${userId}`) {
  const idToken = `x.${Buffer.from(
    JSON.stringify({
      'https://api.openai.com/auth': {
        chatgpt_user_id: userId,
        chatgpt_account_id: workspaceId,
      },
    }),
  ).toString('base64url')}.x`;
  mkdirSync(credentialHome, { recursive: true });
  writeFileSync(
    join(credentialHome, 'auth.json'),
    JSON.stringify({
      tokens: {
        id_token: idToken,
        access_token: accessToken,
        account_id: workspaceId,
      },
    }),
  );
}

test('updates only the admitted managed or native account from a scoped quota observation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'codex-passive-quota-'));
  const savedEnv = { ...process.env };
  Object.assign(process.env, {
    HOME: root,
    CAT_CAFE_GLOBAL_CONFIG_ROOT: root,
    CAT_CAFE_DATA_DIR: join(root, 'data'),
  });
  delete process.env.CODEX_HOME;

  try {
    const managedRef = `codex-${randomUUID()}`;
    const layout = prepareCodexManagedLayout(describeCodexManagedLayout(root, managedRef));
    const managedIdentity = { userId: 'user-managed', workspaceId: 'ws-managed' };
    writeAuthJson(layout.credentialHome, managedIdentity.userId, managedIdentity.workspaceId, 'tok-managed');
    writeCatalogAccount(root, managedRef, {
      authType: 'oauth',
      clientId: 'openai',
      displayName: 'Pro 主号',
      codex: { ...layout, identity: managedIdentity },
      quota: {
        owner: { accountRef: managedRef, ...managedIdentity },
        observedAt: Date.parse('2026-11-15T21:01:46.000Z'),
        status: 'ok',
        source: 'codex_official_readonly',
        items: [
          {
            label: '每周使用限额',
            usedPercent: 22,
            percentKind: 'used',
            poolId: 'codex-main',
            resetsAt: '2026-11-20T16:11:10.000Z',
          },
        ],
      },
    });

    const resetSeconds = Math.trunc(Date.parse('2026-11-20T16:11:10.000Z') / 1000);
    const observedIso = '2026-11-16T12:23:28.391Z';
    const rateLimits = {
      limitId: 'codex',
      observedAtMs: Date.parse(observedIso),
      primary: { usedPercent: 44, windowMinutes: 10080, resetsAtSeconds: resetSeconds },
    };

    const updated = observeCodexSessionQuota({
      root,
      accountRef: managedRef,
      credentialHome: layout.credentialHome,
      managed: true,
      expectedIdentity: managedIdentity,
      invocationStartedAt: Date.parse(observedIso) - 500,
      rateLimits,
    });
    assert.equal(updated, true);

    const stored = readAccountStoreSnapshot(root).resolve(managedRef).account?.quota;
    assert.ok(stored);
    assert.equal(stored.observedAt, Date.parse(observedIso));
    assert.deepEqual(stored.items, [
      {
        label: '每周使用限额',
        usedPercent: 44,
        percentKind: 'used',
        poolId: 'codex-main',
        resetsAt: '2026-11-20T16:11:10.000Z',
      },
    ]);

    const zeroQuota = {
      ...rateLimits,
      observedAtMs: Date.parse('2026-11-16T12:23:29.000Z'),
      primary: { ...rateLimits.primary, usedPercent: 0 },
    };

    // Refuse missing timestamp or pre-invocation timestamp
    assert.equal(
      observeCodexSessionQuota({
        root,
        accountRef: managedRef,
        credentialHome: layout.credentialHome,
        managed: true,
        expectedIdentity: managedIdentity,
        rateLimits: {
          limitId: 'codex',
          primary: { usedPercent: 12, windowMinutes: 10080, resetsAtSeconds: resetSeconds },
        },
      }),
      false,
    );
    assert.equal(
      observeCodexSessionQuota({
        root,
        accountRef: managedRef,
        credentialHome: layout.credentialHome,
        managed: true,
        expectedIdentity: managedIdentity,
        invocationStartedAt: Date.parse('2026-11-16T12:25:00.000Z'),
        rateLimits: zeroQuota,
      }),
      false,
    );

    // Refuse stale session observation older than stored reading
    const staleRejected = observeCodexSessionQuota({
      root,
      accountRef: managedRef,
      credentialHome: layout.credentialHome,
      managed: true,
      expectedIdentity: managedIdentity,
      rateLimits: {
        limitId: 'codex',
        observedAtMs: Date.parse('2026-11-16T10:00:00.000Z'),
        primary: { usedPercent: 30, windowMinutes: 10080, resetsAtSeconds: resetSeconds },
      },
    });
    assert.equal(staleRejected, false);
    assert.equal(readAccountStoreSnapshot(root).resolve(managedRef).account?.quota?.items[0]?.usedPercent, 44);

    // Refuse write if auth.json identity changed after launch
    writeAuthJson(layout.credentialHome, 'different-user', 'ws-managed', 'tok-other');
    const changedRejected = observeCodexSessionQuota({
      root,
      accountRef: managedRef,
      credentialHome: layout.credentialHome,
      managed: true,
      expectedIdentity: managedIdentity,
      rateLimits: {
        limitId: 'codex',
        observedAtMs: Date.parse('2026-11-16T12:30:00.000Z'),
        primary: { usedPercent: 50, windowMinutes: 10080, resetsAtSeconds: resetSeconds },
      },
    });
    assert.equal(changedRejected, false);

    // Native default codex account passive update
    const nativeHome = join(root, '.codex');
    const nativeIdentity = { userId: 'user-native', workspaceId: 'ws-native' };
    writeAuthJson(nativeHome, nativeIdentity.userId, nativeIdentity.workspaceId, 'tok-native');
    const nativeUpdated = observeCodexSessionQuota({
      root,
      accountRef: 'codex',
      credentialHome: nativeHome,
      managed: false,
      expectedIdentity: nativeIdentity,
      rateLimits: {
        limitId: 'codex',
        observedAtMs: Date.parse(observedIso),
        primary: { usedPercent: 15, windowMinutes: 300, resetsAtSeconds: resetSeconds },
        secondary: { usedPercent: 60, windowMinutes: 10080, resetsAtSeconds: resetSeconds },
      },
    });
    assert.equal(nativeUpdated, true);
    const nativeStored = readNativeCodexQuota(root, realpathSync(nativeHome), nativeIdentity);
    assert.equal(nativeStored?.items.length, 2);
    assert.equal(nativeStored?.items[0]?.label, '5小时使用限额');
    assert.equal(nativeStored?.items[0]?.usedPercent, 15);
    assert.equal(nativeStored?.items[1]?.label, '每周使用限额');
    assert.equal(nativeStored?.items[1]?.usedPercent, 60);
  } finally {
    process.env = savedEnv;
    rmSync(root, { recursive: true, force: true });
  }
});
