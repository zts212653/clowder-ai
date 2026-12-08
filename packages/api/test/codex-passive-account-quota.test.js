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
import { createCodexSessionContextSnapshotResolver } from '../dist/domains/cats/services/agents/providers/codex-session-context-snapshot.js';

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

test('extracts passive Codex rate_limits from session rollout and updates managed & native accounts safely', async () => {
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

    const sessionsDir = join(layout.credentialHome, 'sessions', '2026', '11', '16');
    mkdirSync(sessionsDir, { recursive: true });
    const sessionId = '01a1e42c-a41c-7230-9ce6-f537edb7a75a';
    const resetSeconds = Math.trunc(Date.parse('2026-11-20T16:11:10.000Z') / 1000);
    const observedIso = '2026-11-16T12:23:28.391Z';
    const rolloutFile = join(sessionsDir, `rollout-2026-11-16T04-23-28-${sessionId}.jsonl`);
    const turnStartLine = JSON.stringify({
      timestamp: observedIso,
      type: 'event_msg',
      payload: { type: 'task_started', turn_id: 'turn-unit-1' },
    });
    const firstLine = JSON.stringify({
      timestamp: observedIso,
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: { input_tokens: 48000 },
          model_context_window: 258400,
        },
        rate_limits: {
          limit_id: 'codex',
          primary: { used_percent: 44, window_minutes: 10080, resets_at: resetSeconds },
          secondary: null,
          credits: { has_credits: true, unlimited: false, balance: '60631.7037605000' },
          plan_type: 'promax',
        },
      },
    });
    const firstRollout = `${turnStartLine}\n${firstLine}\n`;
    writeFileSync(rolloutFile, firstRollout);

    const resolveSnapshot = createCodexSessionContextSnapshotResolver({
      sessionsRoot: join(layout.credentialHome, 'sessions'),
    });
    // Without explicit rateLimitsTurnWindows, rateLimits must fail closed to undefined
    const unscopedSnapshot = await resolveSnapshot(sessionId);
    assert.equal(unscopedSnapshot?.contextUsedTokens, 48000);
    assert.equal(unscopedSnapshot?.rateLimits, undefined);

    const snapshot = await resolveSnapshot(sessionId, join(layout.credentialHome, 'sessions'), {
      rateLimitsTurnWindows: [
        {
          sessionId,
          turnId: 'turn-unit-1',
          startByteOffset: 0,
          endByteOffset: Buffer.byteLength(firstRollout, 'utf8'),
          startMs: Date.parse(observedIso) - 1_000,
          endMs: Date.parse(observedIso) + 10_000,
        },
      ],
    });
    assert.ok(snapshot?.rateLimits, 'snapshot should carry rateLimits for matching turn-unit-1 window');
    assert.equal(snapshot.rateLimits.limitId, 'codex');
    assert.equal(snapshot.rateLimits.primary?.usedPercent, 44);
    assert.equal(snapshot.rateLimits.primary?.windowMinutes, 10080);
    assert.equal(snapshot.rateLimits.observedAtMs, Date.parse(observedIso));

    const updated = observeCodexSessionQuota({
      root,
      accountRef: managedRef,
      credentialHome: layout.credentialHome,
      managed: true,
      expectedIdentity: managedIdentity,
      invocationStartedAt: Date.parse(observedIso) - 500,
      rateLimits: snapshot.rateLimits,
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

    // A newer 0% rate_limits frame in the same admitted turn must NOT be skipped for quota
    const zeroIso = '2026-11-16T12:23:29.000Z';
    const zeroLine = JSON.stringify({
      timestamp: zeroIso,
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: { input_tokens: 49000 },
          model_context_window: 258400,
        },
        rate_limits: {
          limit_id: 'codex',
          primary: { used_percent: 0, window_minutes: 10080, resets_at: resetSeconds },
          secondary: null,
        },
      },
    });
    const secondRollout = `${firstRollout}${zeroLine}\n`;
    writeFileSync(rolloutFile, secondRollout);
    const snapshotAfterZero = await resolveSnapshot(sessionId, join(layout.credentialHome, 'sessions'), {
      rateLimitsTurnWindows: [
        {
          sessionId,
          turnId: 'turn-unit-1',
          startByteOffset: 0,
          endByteOffset: Buffer.byteLength(secondRollout, 'utf8'),
          startMs: Date.parse(observedIso) - 1_000,
          endMs: Date.parse(zeroIso) + 10_000,
        },
      ],
    });
    assert.equal(snapshotAfterZero?.rateLimits?.primary?.usedPercent, 0);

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
        rateLimits: snapshotAfterZero?.rateLimits,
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

test('fails closed when tail truncation drops enclosing turn_id marker for a foreign turn sample', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'codex-tail-truncation-')));
  try {
    const sessionsDir = join(root, 'sessions', '2026', '11', '16');
    mkdirSync(sessionsDir, { recursive: true });
    const sessionId = '01a7e08c-a08c-7896-bf3c-fb9de3bd03b0';
    const rolloutFile = join(sessionsDir, `rollout-2026-11-16T08-10-00-${sessionId}.jsonl`);
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const resetSeconds = Math.trunc((nowMs + 86_400_000) / 1000);

    // Put turn-A start marker followed by >600 bytes of padding so 512B tail slice drops task_started(turn-A)
    const lines = [
      JSON.stringify({ timestamp: nowIso, type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-A' } }),
      JSON.stringify({
        timestamp: nowIso,
        type: 'response_item',
        payload: { type: 'message', role: 'assistant', content: 'x'.repeat(700) },
      }),
      JSON.stringify({
        timestamp: nowIso,
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: { last_token_usage: { input_tokens: 2100 }, model_context_window: 258400 },
          rate_limits: {
            limit_id: 'codex',
            primary: { used_percent: 44, window_minutes: 10080, resets_at: resetSeconds },
          },
        },
      }),
    ];
    const content = `${lines.join('\n')}\n`;
    writeFileSync(rolloutFile, content);
    const totalBytes = Buffer.byteLength(content, 'utf8');

    // Simulate default 256KiB tail truncation using 512B tailBytes on the exact production resolver
    const resolveTruncated = createCodexSessionContextSnapshotResolver({
      sessionsRoot: join(root, 'sessions'),
      tailBytes: 512,
    });
    const snapshot = await resolveTruncated(sessionId, join(root, 'sessions'), {
      rateLimitsTurnWindows: [
        {
          sessionId,
          turnId: 'turn-B',
          startByteOffset: 0,
          endByteOffset: totalBytes,
          startMs: nowMs - 5_000,
          endMs: nowMs + 5_000,
        },
      ],
    });

    assert.equal(snapshot?.contextUsedTokens, 2100, 'context token snapshot remains readable');
    assert.equal(
      snapshot?.rateLimits,
      undefined,
      'sample whose enclosing turn_id was truncated outside tail must NOT match target turn-B',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
