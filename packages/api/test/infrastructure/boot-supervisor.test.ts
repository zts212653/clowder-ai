import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';

const {
  SubsystemSupervisor,
  bootErrorCodeFrom,
  normalizeBootErrorCode,
  resolveBootMode,
  sanitizeBootMessage,
  sanitizeBootPath,
} = await import('../../dist/infrastructure/boot/subsystem-supervisor.js');
const { registerBootStatusRoutes } = await import('../../dist/routes/boot/boot-status.js');
const { registerHealthRoutes } = await import('../../dist/routes/boot/health.js');

const HERE = dirname(fileURLToPath(import.meta.url));
const API_ROOT = resolve(HERE, '../..');
const INDEX_SOURCE = readFileSync(resolve(API_ROOT, 'src/index.ts'), 'utf8');

describe('SubsystemSupervisor tiered aggregation', () => {
  it('defaults to normal mode and only accepts CAT_CAFE_SAFE_MODE=1 as safe', () => {
    assert.equal(resolveBootMode({}), 'normal');
    assert.equal(resolveBootMode({ CAT_CAFE_SAFE_MODE: '0' }), 'normal');
    assert.equal(resolveBootMode({ CAT_CAFE_SAFE_MODE: 'true' }), 'normal');
    assert.equal(resolveBootMode({ CAT_CAFE_SAFE_MODE: '1' }), 'safe');
    assert.equal(new SubsystemSupervisor({ env: {} }).mode, 'normal');
    assert.equal(new SubsystemSupervisor({ env: { CAT_CAFE_SAFE_MODE: '1' } }).mode, 'safe');
  });

  it('orders subsystems by tier and counts only degraded entries', () => {
    const supervisor = new SubsystemSupervisor({ mode: 'normal', now: () => 100 });
    supervisor.register({ id: 'http-listener', tier: 0 });
    supervisor.register({ id: 'plugin-host', tier: 2 });
    supervisor.register({ id: 'audit-log', tier: 1 });
    supervisor.markOk('http-listener', 0);
    supervisor.markOk('audit-log', 1);
    supervisor.markDegraded('plugin-host', 2, {
      errorCode: 'CORRUPT_SNAPSHOT',
      message: '插件库存校验失败',
      recoveryHint: '修复库存后重启',
    });
    supervisor.markSkipped('scheduler', 2, { message: '安全模式跳过' });

    const snapshot = supervisor.snapshot();
    assert.equal(snapshot.mode, 'normal');
    assert.equal(snapshot.generatedAt, 100);
    assert.equal(snapshot.degradedCount, 1);
    assert.deepEqual(
      snapshot.subsystems.map((entry: { id: string; tier: number }) => [entry.id, entry.tier]),
      [
        ['http-listener', 0],
        ['audit-log', 1],
        ['plugin-host', 2],
        ['scheduler', 2],
      ],
    );
    assert.equal(snapshot.subsystems.find((entry: { id: string }) => entry.id === 'plugin-host').status, 'degraded');
    assert.equal(snapshot.subsystems.find((entry: { id: string }) => entry.id === 'scheduler').status, 'skipped');
    assert.equal(supervisor.degradedCount, 1);
    assert.deepEqual(supervisor.toHealthFields(), { bootMode: 'normal', degradedCount: 1 });

    // Snapshots are copies: mutating them cannot rewrite supervisor state.
    snapshot.subsystems[0].status = 'degraded';
    assert.equal(supervisor.snapshot().subsystems[0].status, 'ok');
    assert.equal(supervisor.snapshot().degradedCount, 1);
  });

  it('isolate records ok, degraded and safe-mode skipped outcomes without throwing', async () => {
    const supervisor = new SubsystemSupervisor({ mode: 'normal', now: () => 7 });
    const ok = await supervisor.isolate({ id: 'ok-one', tier: 1 }, async () => 42);
    assert.deepEqual(ok, { status: 'ok', value: 42 });
    assert.equal(supervisor.describe('ok-one')?.status, 'ok');

    const failed = await supervisor.isolate(
      { id: 'accounts', tier: 2, recoveryHint: '请修复账号文件后重启' },
      async () => {
        throw Object.assign(new Error('credentials unreadable for alice@example.test'), { code: 'ACCOUNT_BAD' });
      },
    );
    assert.equal(failed.status, 'degraded');
    const state = supervisor.describe('accounts');
    assert.equal(state?.status, 'degraded');
    assert.equal(state?.errorCode, 'ACCOUNT_BAD');
    assert.equal(state?.tier, 2);
    assert.match(state?.message ?? '', /credentials unreadable/);
    assert.match(state?.recoveryHint ?? '', /请修复账号文件后重启/);
    assert.equal(supervisor.degradedCount, 1);

    const safeSupervisor = new SubsystemSupervisor({ mode: 'safe', now: () => 9 });
    let ran = false;
    const skipped = await safeSupervisor.isolate(
      { id: 'scheduler', tier: 2 },
      async () => {
        ran = true;
      },
      { skipInSafeMode: true, skipMessage: '安全模式：跳过调度器' },
    );
    assert.equal(skipped.status, 'skipped');
    assert.equal(ran, false, 'safe-mode skipped work must never run');
    const skippedState = safeSupervisor.describe('scheduler');
    assert.equal(skippedState?.status, 'skipped');
    assert.equal(skippedState?.message, '安全模式：跳过调度器');
    assert.equal(safeSupervisor.degradedCount, 0);
    assert.equal(safeSupervisor.snapshot().mode, 'safe');
  });
});

describe('SubsystemSupervisor sanitization', () => {
  it('redacts tokens, passwords, URL credentials and opaque blobs from messages', () => {
    const raw = [
      'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhbGljZSJ9.c2lnbmF0dXJl',
      'api_key=super-secret-api-key-value',
      'password: hunter2',
      'sk-live-abcdefghijklmnopqrstuvwxyz123456',
      'redis://owner:redis-password@127.0.0.1:6379/0',
      'opaque ' + 'A'.repeat(48),
      'line two\twith\ncontrol\u0007chars',
    ].join(' ');
    const sanitized = sanitizeBootMessage(raw);
    assert.ok(sanitized);
    assert.doesNotMatch(sanitized, /hunter2|super-secret|redis-password|abcdefghijklmnopqrstuvwxyz123456/);
    assert.doesNotMatch(sanitized, /eyJhbGciOiJIUzI1NiJ9/);
    assert.doesNotMatch(sanitized, /A{48}/);
    assert.match(sanitized, /\[已脱敏\]/);
    assert.doesNotMatch(sanitized, /[\n\t\u0007]/);
    assert.ok(sanitized.length <= 240);
    assert.equal(sanitizeBootMessage('   '), undefined);
  });

  it('keeps affected paths readable but strips embedded credentials and bounds length', () => {
    const path = sanitizeBootPath('/tmp/secret-token=abc123/project/.cat-cafe/plugin-host/inventory.json');
    assert.equal(path, '/tmp/secret-token=[已脱敏]/project/.cat-cafe/plugin-host/inventory.json');
    assert.equal(
      sanitizeBootPath('C:\\Users\\owner\\AppData\\Roaming\\app\\.cat-cafe\\plugin-host\\inventory.json'),
      'C:\\Users\\owner\\AppData\\Roaming\\app\\.cat-cafe\\plugin-host\\inventory.json',
    );
    assert.ok((sanitizeBootPath('/' + 'x'.repeat(800)) ?? '').length <= 512);
    assert.equal(sanitizeBootPath(''), undefined);
  });

  it('normalizes structured error codes and extracts them from errors', () => {
    assert.equal(normalizeBootErrorCode('corrupt snapshot'), 'CORRUPT_SNAPSHOT');
    assert.equal(normalizeBootErrorCode(undefined), 'SUBSYSTEM_FAILED');
    assert.equal(normalizeBootErrorCode('x'.repeat(200), 'FALLBACK').length, 64);
    assert.equal(bootErrorCodeFrom(Object.assign(new Error('x'), { code: 'E_ACC' })), 'E_ACC');
    assert.equal(bootErrorCodeFrom(new Error('x'), 'CUSTOM'), 'CUSTOM');
  });

  it('never lets raw secrets reach the snapshot through failed isolate runs', async () => {
    const supervisor = new SubsystemSupervisor({ mode: 'normal' });
    await supervisor.isolate({ id: 'wired', tier: 2 }, () => {
      throw new Error('request failed token=top-secret-value Bearer abc.def.ghi /home/owner/token=leak');
    });
    const snapshot = JSON.stringify(supervisor.snapshot());
    assert.doesNotMatch(snapshot, /top-secret-value|abc\.def\.ghi|token=leak/);
    assert.match(snapshot, /\[已脱敏\]/);
  });
});

describe('boot status and health response contract', () => {
  const buildApp = async (supervisor: InstanceType<typeof SubsystemSupervisor>, desktopStartupId?: string) => {
    const app = Fastify();
    registerHealthRoutes(app, {
      ...(desktopStartupId ? { desktopStartupId } : {}),
      readDeploymentRevision: () => 'rev-test',
      readCallbackAuthCapability: () => ({ backend: 'redis', durability: 'durable' }),
      readBootSummary: () => ({ mode: supervisor.mode, degradedCount: supervisor.degradedCount }),
    });
    registerBootStatusRoutes(app, { readBootStatus: () => supervisor.snapshot() });
    await app.ready();
    return app;
  };

  it('serves sanitized boot status on both paths without exposing internal errors', async () => {
    const supervisor = new SubsystemSupervisor({ mode: 'normal', now: () => 1234 });
    supervisor.register({ id: 'http-listener', tier: 0 });
    supervisor.markDegraded('plugin-host', 2, {
      errorCode: 'CORRUPT_SNAPSHOT',
      message: '插件库存损坏 token=should-not-leak',
      recoveryHint: '请备份后修复原文件',
      affectedPath: '/tmp/token=secret/inventory.json',
    });
    const app = await buildApp(supervisor);
    try {
      for (const path of ['/api/boot/status', '/boot/status']) {
        const response = await app.inject({ method: 'GET', url: path });
        assert.equal(response.statusCode, 200);
        assert.equal(response.headers['cache-control'], 'no-store');
        const body = response.json();
        assert.equal(body.mode, 'normal');
        assert.equal(body.degradedCount, 1);
        assert.equal(body.generatedAt, 1234);
        assert.equal(body.subsystems.length, 2);
        const plugin = body.subsystems.find((entry: { id: string }) => entry.id === 'plugin-host');
        assert.equal(plugin.status, 'degraded');
        assert.equal(plugin.errorCode, 'CORRUPT_SNAPSHOT');
        assert.equal(plugin.tier, 2);
        assert.equal(plugin.affectedPath, '/tmp/token=[已脱敏]/inventory.json');
        assert.doesNotMatch(JSON.stringify(body), /should-not-leak|token=secret/);
        assert.equal(typeof plugin.updatedAt, 'number');
      }
    } finally {
      await app.close();
    }
  });

  it('keeps the existing health fields and echoes desktopStartupId only to the probe', async () => {
    const supervisor = new SubsystemSupervisor({ mode: 'safe', now: () => 99 });
    const app = await buildApp(supervisor, 'startup-probe-id');
    try {
      const response = await app.inject({
        method: 'GET',
        url: '/api/health',
        headers: { 'x-clowder-desktop-probe': '1' },
      });
      assert.equal(response.statusCode, 200);
      assert.equal(response.headers['x-clowder-desktop-startup-id'], 'startup-probe-id');
      const body = response.json();
      assert.equal(body.status, 'ok');
      assert.equal(typeof body.timestamp, 'number');
      assert.equal(body.deploymentRevision, 'rev-test');
      assert.deepEqual(body.callbackAuth, { backend: 'redis', durability: 'durable' });
      assert.equal(body.bootMode, 'safe');
      assert.equal(body.degradedCount, 0);

      const nonProbe = await app.inject({ method: 'GET', url: '/health' });
      assert.equal(nonProbe.headers['x-clowder-desktop-startup-id'], undefined);
      assert.equal(nonProbe.json().bootMode, 'safe');

      // Without injected readers the previous defaults still hold.
      const plain = Fastify();
      registerHealthRoutes(plain);
      await plain.ready();
      try {
        const fallback = (await plain.inject({ method: 'GET', url: '/api/health' })).json();
        assert.equal(fallback.status, 'ok');
        assert.equal(fallback.bootMode, 'normal');
        assert.equal(fallback.degradedCount, 0);
        assert.deepEqual(fallback.callbackAuth, { backend: 'initializing', durability: 'initializing' });
      } finally {
        await plain.close();
      }
    } finally {
      await app.close();
    }
  });
});

describe('Tier 0 failure boundary static guard', () => {
  it('runs accountStartupHook after listen only inside the Tier 2 supervisor bulkhead', () => {
    const listenIndex = INDEX_SOURCE.indexOf('address = await listenBeforeTurnExecutionRecovery');
    assert.ok(listenIndex > 0, 'expected the listen boundary in src/index.ts');
    const tail = INDEX_SOURCE.slice(listenIndex);
    const callIndex = tail.indexOf('accountStartupHook(');
    assert.ok(callIndex > 0, 'expected accountStartupHook call after listen');
    const isolateIndex = tail.lastIndexOf('bootSupervisor.isolate(', callIndex);
    assert.ok(isolateIndex >= 0, 'accountStartupHook must be wrapped by bootSupervisor.isolate');
    const between = tail.slice(isolateIndex, callIndex);
    assert.match(between, /id:\s*'accounts'/);
    assert.match(between, /tier:\s*2/);
    assert.ok(!between.includes('});'), 'accountStartupHook must be inside the isolated callback, not a sibling');
    // No legacy bare call may reintroduce the fatal main().catch -> process.exit(1) path.
    assert.doesNotMatch(tail, /\n\s*const startupResult = accountStartupHook\(/);
    assert.doesNotMatch(tail, /\n\s*accountStartupHook\(findMonorepoRoot/);
  });

  it('isolates post-listen peripheral initialization instead of letting it throw to main().catch', () => {
    const listenIndex = INDEX_SOURCE.indexOf('address = await listenBeforeTurnExecutionRecovery');
    const tail = INDEX_SOURCE.slice(listenIndex);
    const shutdownIndex = tail.indexOf('// Graceful shutdown handler');
    const postListen = tail.slice(0, shutdownIndex);
    for (const required of [
      "id: 'accounts'",
      "id: 'invocation-owner-reaper'",
      "id: 'runtime-session-reaper'",
      "id: 'global-session-reaper'",
      "id: 'audit-log'",
      "id: 'cli-config-sync'",
      "id: 'runtime-wiring'",
      "id: 'deployment-wait-recovery'",
      "id: 'scheduler-hydration'",
      "id: 'ball-custody-probe'",
      "id: 'scheduler'",
    ]) {
      assert.ok(postListen.includes(required), `post-listen block must be recorded in the supervisor: ${required}`);
    }
    assert.match(postListen, /bootSupervisor\.isolate\(\s*\{\s*id: 'accounts'/);
    // The audit log write is isolated, and the shutdown path tolerates a failed first write.
    assert.match(postListen, /id: 'audit-log'[\s\S]*?await auditLog\.append\(/);
    assert.match(tail.slice(shutdownIndex), /await auditLog\?\.append\(/);
    // The scheduler is only started inside an isolate that safe mode skips.
    assert.match(postListen, /id: 'scheduler'[\s\S]*?taskRunnerV2\.start\(\)[\s\S]*?skipInSafeMode: true/);
  });

  it('records the plugin-host recovery behind the supervisor and skips initial setup when degraded', () => {
    assert.match(
      INDEX_SOURCE,
      /preparePluginHostBoot\(\{ projectRoot: pluginProjectRoot, supervisor: bootSupervisor \}\)/,
    );
    assert.match(INDEX_SOURCE, /PLUGIN_HOST_DESCRIPTOR/);
    assert.match(INDEX_SOURCE, /if \(pluginHostBoot\.fallbackPaths\)/);
    assert.match(INDEX_SOURCE, /if \(!pluginHostBoot\.skipHostStartup\)/);
    assert.match(
      INDEX_SOURCE,
      /if \(pluginHostRuntimeDegraded\)[\s\S]*?settleBundledAgents\('failed'\)[\s\S]*?else[\s\S]*?initialPluginSetup\.retry\(\)/,
    );
    // The lease refusal must carry the structured error class instead of a generic Error.
    assert.match(INDEX_SOURCE, /throw new ApiInstanceLeaseError\(leaseResult\.holder\)/);
  });
});
