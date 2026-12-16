#!/usr/bin/env node
/**
 * Four real-process cold-start fixtures for the boot bulkhead and Desktop safe mode.
 *
 * Each fixture uses a fresh temporary root, random loopback ports, the real built
 * `packages/api/dist/index.js`, and a real portable Redis process. No production
 * port, real user profile or existing data directory is touched. Everything is
 * cleaned up at the end (processes, temp roots, per-launch fallback directories).
 *
 * Usage:
 *   pnpm --filter @cat-cafe/api build
 *   CAT_CAFE_TEST_REDIS_SERVER=<path to redis-server 8.12.x> \
 *     node packages/api/test/infrastructure/boot-cold-start-fixtures.mjs
 *
 * When CAT_CAFE_TEST_REDIS_SERVER is omitted the harness looks for a bundled or
 * local portable Redis under this worktree. The Redis version is printed.
 */

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '../../../..');
const API_ENTRY = join(REPO_ROOT, 'packages', 'api', 'dist', 'index.js');
const TEMPLATE_PATH = join(REPO_ROOT, 'cat-template.json');
const FIXTURE_TIMEOUT_MS = 150_000;

const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const hasChinese = (value) => /[\u4e00-\u9fff]/.test(String(value ?? ''));

function findRedisServer() {
  const exe = process.platform === 'win32' ? 'redis-server.exe' : 'redis-server';
  const candidates = [
    process.env.CAT_CAFE_TEST_REDIS_SERVER,
    join(REPO_ROOT, 'desktop', '.cat-cafe', 'redis', 'windows', exe),
    join(REPO_ROOT, '.cat-cafe', 'redis', 'windows', exe),
    join(REPO_ROOT, '.cat-cafe', 'redis', exe),
    join(REPO_ROOT, 'bundled', 'redis', exe),
  ].filter(Boolean);
  for (const candidate of candidates) if (existsSync(candidate)) return candidate;
  const which = spawnSync(exe, ['--version'], { encoding: 'utf8', windowsHide: true });
  if (which.status === 0) return exe;
  throw new Error('No Redis server found. Set CAT_CAFE_TEST_REDIS_SERVER to a portable Redis 8.12.x executable.');
}

async function freePort() {
  return await new Promise((resolvePort, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolvePort(port));
    });
  });
}

async function waitForPort(port, timeoutMs, isAborted = () => false) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (isAborted()) return false;
    const open = await new Promise((resolveOpen) => {
      const socket = net.connect(port, '127.0.0.1');
      socket.once('connect', () => {
        socket.destroy();
        resolveOpen(true);
      });
      socket.once('error', () => resolveOpen(false));
    });
    if (open) return true;
    await sleep(150);
  }
  return false;
}

function terminateTree(pid) {
  if (!pid) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // The process already exited.
    }
  }
}

async function waitForExit(child, timeoutMs) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return true;
  return await new Promise((resolveExit) => {
    const timer = setTimeout(() => resolveExit(false), timeoutMs);
    child.once('exit', () => {
      clearTimeout(timer);
      resolveExit(true);
    });
  });
}

function captureStream(stream, sink) {
  stream?.setEncoding?.('utf8');
  stream?.on?.('data', (chunk) => {
    sink.push(chunk);
    if (sink.length > 200) sink.splice(0, sink.length - 200);
  });
}

function makeLayout(root) {
  const project = join(root, 'project');
  const workspace = join(root, 'workspace');
  const home = join(root, 'home');
  const temp = join(root, 'tmp');
  const globalRoot = join(root, 'global');
  for (const dir of [
    project,
    workspace,
    home,
    temp,
    globalRoot,
    join(project, '.cat-cafe'),
    join(project, '.cat-cafe', 'plugin-host'),
    join(root, 'redis'),
    join(root, 'logs'),
  ]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(join(project, 'pnpm-workspace.yaml'), 'packages: []\n');
  writeFileSync(
    join(project, '.cat-cafe', 'cat-catalog.json'),
    JSON.stringify({ version: 2, breeds: [], roster: {}, reviewPolicy: {}, accounts: {} }),
  );
  copyFileSync(TEMPLATE_PATH, join(project, 'cat-template.json'));
  return {
    root,
    project,
    workspace,
    home,
    temp,
    globalRoot,
    hostRoot: join(project, '.cat-cafe', 'plugin-host'),
    inventoryPath: join(project, '.cat-cafe', 'plugin-host', 'inventory.json'),
    credentialsPath: join(globalRoot, '.cat-cafe', 'credentials.json'),
  };
}

function apiEnvironment(layout, redisPort, apiPort, safeMode) {
  const env = {
    ...process.env,
    NODE_ENV: 'test',
    API_SERVER_PORT: String(apiPort),
    API_SERVER_HOST: '127.0.0.1',
    REDIS_URL: `redis://127.0.0.1:${redisPort}`,
    HOME: layout.home,
    USERPROFILE: layout.home,
    TEMP: layout.temp,
    TMP: layout.temp,
    TMPDIR: layout.temp,
    CAT_CAFE_RUNTIME_ROOT: REPO_ROOT,
    CAT_CAFE_STATE_ROOT: layout.project,
    CAT_CAFE_CONFIG_ROOT: layout.project,
    CAT_CAFE_WORKSPACE_ROOT: layout.workspace,
    CAT_CAFE_GLOBAL_CONFIG_ROOT: layout.globalRoot,
    CAT_CAFE_DATA_DIR: join(layout.root, 'data'),
    CAT_CAFE_USER_ID: 'owner-user',
    DEFAULT_OWNER_USER_ID: 'owner-user',
    CAT_TEMPLATE_PATH: join(layout.project, 'cat-template.json'),
    CAT_CAFE_SKIP_HOMEDIR_MIGRATION: '1',
    CAT_CAFE_DISABLE_SHARED_STATE_PREFLIGHT: '1',
    LOG_DIR: join(layout.root, 'logs', 'api'),
    EVIDENCE_DB: join(layout.root, 'evidence.sqlite'),
    UPLOAD_DIR: join(layout.root, 'uploads'),
    CONNECTOR_MEDIA_DIR: join(layout.root, 'data', 'connector-media'),
    TTS_CACHE_DIR: join(layout.root, 'data', 'tts-cache'),
    AUDIT_LOG_DIR: join(layout.root, 'data', 'audit-logs'),
    CLI_RAW_ARCHIVE_DIR: join(layout.root, 'data', 'cli-raw-archive'),
    TRANSCRIPT_DATA_DIR: join(layout.root, 'data', 'transcripts'),
    PREVIEW_GATEWAY_PORT: '0',
  };
  for (const key of [
    'ANTHROPIC_API_KEY',
    'OPENAI_API_KEY',
    'GOOGLE_API_KEY',
    'GEMINI_API_KEY',
    'MOONSHOT_API_KEY',
    'CAT_CAFE_SAFE_MODE',
  ]) {
    delete env[key];
  }
  if (safeMode) env.CAT_CAFE_SAFE_MODE = '1';
  return env;
}

async function fetchJson(port, path, timeoutMs = 4000) {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    signal: AbortSignal.timeout(timeoutMs),
  });
  const raw = await response.text();
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    body = undefined;
  }
  return { status: response.status, raw, body };
}

async function waitForBootComplete(port, state, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let last = 'no response yet';
  while (Date.now() < deadline) {
    if (state.exited) return { ok: false, reason: `API exited (${JSON.stringify(state.exited)})`, last };
    try {
      const boot = await fetchJson(port, '/api/boot/status', 2000);
      last = `boot status ${boot.status}: ${boot.raw.slice(0, 300)}`;
      if (boot.status === 200 && boot.body) {
        const ids = new Set((boot.body.subsystems ?? []).map((entry) => entry.id));
        // The scheduler is the last post-listen isolated step in every mode.
        if (ids.has('scheduler')) return { ok: true, boot };
      }
    } catch (error) {
      last = `fetch failed: ${String(error)}`;
    }
    await sleep(200);
  }
  return { ok: false, reason: `boot status did not complete within ${timeoutMs}ms`, last };
}

async function stopAll(child, redis) {
  if (child) {
    if (!(await waitForExit(child, 500))) terminateTree(child.pid);
    await waitForExit(child, 5000);
  }
  if (redis) {
    if (!(await waitForExit(redis, 500))) terminateTree(redis.pid);
    await waitForExit(redis, 5000);
  }
}

function removeRoot(root) {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 });
      if (!existsSync(root)) return true;
    } catch {
      // Windows can hold SQLite/temp files briefly after a forced process exit.
    }
    spawnSync(process.execPath, ['-e', 'setTimeout(() => {}, 250)'], { stdio: 'ignore' });
  }
  return !existsSync(root);
}

/**
 * Start Redis + the real API, wait for the post-listen bulkhead to settle,
 * then hand the running processes to the scenario assertions.
 */
async function startStack(layout, { safeMode, redisServer }) {
  const redisPort = await freePort();
  const apiPort = await freePort();
  const state = { exited: null, stdout: [], stderr: [] };
  const redisLog = [];
  const redis = spawn(
    redisServer,
    [
      '--port',
      String(redisPort),
      '--bind',
      '127.0.0.1',
      '--protected-mode',
      'no',
      '--save',
      '',
      '--appendonly',
      'no',
      '--dir',
      join(layout.root, 'redis'),
    ],
    {
      env: { ...process.env, TEMP: layout.temp, TMP: layout.temp },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    },
  );
  captureStream(redis.stdout, redisLog);
  captureStream(redis.stderr, redisLog);
  if (!(await waitForPort(redisPort, 15_000, () => redis.exitCode !== null))) {
    terminateTree(redis.pid);
    throw new Error(`Redis did not open port ${redisPort}: ${redisLog.join('').slice(-1000)}`);
  }

  const outPath = join(layout.root, 'logs', 'api.stdout.log');
  const errPath = join(layout.root, 'logs', 'api.stderr.log');
  const child = spawn(process.execPath, [API_ENTRY], {
    cwd: layout.project,
    env: apiEnvironment(layout, redisPort, apiPort, safeMode),
    stdio: ['ignore', openSync(outPath, 'a'), openSync(errPath, 'a')],
    windowsHide: true,
  });
  child.on('exit', (code, signal) => {
    state.exited = { code, signal };
  });
  const startedAt = Date.now();
  const boot = await waitForBootComplete(apiPort, state, FIXTURE_TIMEOUT_MS);
  const elapsedMs = Date.now() - startedAt;
  const logs = () => {
    const stdout = (() => {
      try {
        return readFileSync(outPath, 'utf8');
      } catch {
        return '';
      }
    })();
    const stderr = (() => {
      try {
        return readFileSync(errPath, 'utf8');
      } catch {
        return '';
      }
    })();
    return { stdout, stderr };
  };
  return { redis, child, state, apiPort, redisPort, boot, elapsedMs, logs, startedAt };
}

async function verifyAliveAndHealthy(stack, label) {
  assert.equal(stack.state.exited, null, `${label}: API exited after listening: ${JSON.stringify(stack.state.exited)}`);
  // The original failure mode killed the API after /health was briefly reachable.
  await sleep(1500);
  assert.equal(
    stack.state.exited,
    null,
    `${label}: API exited shortly after completing boot: ${JSON.stringify(stack.state.exited)}`,
  );
  const health = await fetchJson(stack.apiPort, '/api/health');
  assert.equal(health.status, 200, `${label}: /api/health must stay 200`);
  return health;
}

function subsystem(snapshot, id) {
  return (snapshot.subsystems ?? []).find((entry) => entry.id === id);
}

async function runScenario(name, title, redisServer, setup, verify) {
  const root = mkdtempSync(join(tmpdir(), `boot-bulkhead-${name}-`));
  const layout = makeLayout(root);
  let stack;
  const startedAt = Date.now();
  try {
    const options = await setup(layout);
    stack = await startStack(layout, { safeMode: options.safeMode, redisServer });
    if (!stack.boot.ok) {
      const { stdout, stderr } = stack.logs();
      throw new Error(
        `${stack.boot.reason}\n--- boot status probe ---\n${stack.boot.last ?? ''}\n--- stderr ---\n${stderr.slice(-4000)}\n--- stdout ---\n${stdout.slice(-2000)}`,
      );
    }
    await verify({ ...stack, boot: stack.boot.boot, layout, options });
    const summary = await verifyAliveAndHealthy(stack, name);
    const boot = await fetchJson(stack.apiPort, '/api/boot/status');
    const alias = await fetchJson(stack.apiPort, '/boot/status');
    assert.equal(boot.status, 200);
    assert.equal(alias.status, 200);
    // generatedAt/timestamp are live read timestamps; every other field must match.
    assert.deepEqual(
      { ...alias.body, generatedAt: 0, timestamp: 0 },
      { ...boot.body, generatedAt: 0, timestamp: 0 },
      'root alias must expose the same boot status',
    );
    return {
      name,
      title,
      elapsedMs: Date.now() - startedAt,
      bootElapsedMs: stack.elapsedMs,
      health: summary.body,
      boot: boot.body,
    };
  } finally {
    await stopAll(stack?.child, stack?.redis);
    const cleaned = removeRoot(root);
    if (!cleaned) console.error(`[fixtures] WARNING: could not remove temp root ${root}`);
  }
}

function applyMaterial(layout, options) {
  if (options.badCredentials) {
    mkdirSync(dirname(layout.credentialsPath), { recursive: true });
    writeFileSync(layout.credentialsPath, '{not valid json for fixture');
  }
  if (options.badInventory) {
    writeFileSync(
      layout.inventoryPath,
      JSON.stringify({
        schemaVersion: 1,
        // Valid JSON, structurally invalid snapshot: strict parsing must report CORRUPT_SNAPSHOT.
        packages: [{ pluginId: 'broken.fixture', version: '1.0.0' }],
        instances: [],
      }),
    );
  }
  return options;
}

const materialBytes = (layout, options) => ({
  ...(options.badCredentials ? { credentials: readFileSync(layout.credentialsPath) } : {}),
  ...(options.badInventory ? { inventory: readFileSync(layout.inventoryPath) } : {}),
});

const assertBytesUnchanged = (layout, options, before) => {
  if (options.badCredentials) {
    assert.deepEqual(
      readFileSync(layout.credentialsPath),
      before.credentials,
      'credentials.json must stay byte-for-byte unchanged',
    );
  }
  if (options.badInventory) {
    assert.deepEqual(
      readFileSync(layout.inventoryPath),
      before.inventory,
      'inventory.json must stay byte-for-byte unchanged',
    );
    assert.deepEqual(
      readdirSync(layout.hostRoot).sort(),
      ['inventory.json'],
      'no SQLite sidecar or rewrite may be created next to a corrupt inventory',
    );
  }
};

async function main() {
  if (!existsSync(API_ENTRY))
    throw new Error(`Built API entry missing: ${API_ENTRY} (run pnpm --filter @cat-cafe/api build)`);
  const redisServer = findRedisServer();
  const version = spawnSync(redisServer, ['--version'], { encoding: 'utf8', windowsHide: true });
  const versionLine = (version.stdout || version.stderr || '').trim().split(/\r?\n/)[0];
  console.log(`[fixtures] API entry: ${API_ENTRY}`);
  console.log(`[fixtures] Redis: ${redisServer}`);
  console.log(`[fixtures] Redis version: ${versionLine}`);
  const results = [];

  // Fixture 1 — corrupt credentials trip accountStartupHook in normal mode.
  results.push(
    await runScenario(
      'corrupt-accounts',
      '坏账号/凭据在 normal 模式下降级而不退出',
      redisServer,
      async (layout) =>
        applyMaterial(layout, {
          badCredentials: true,
          badInventory: false,
          safeMode: false,
        }),
      async ({ layout, options, boot, apiPort }) => {
        const before = materialBytes(layout, options);
        const health = await fetchJson(apiPort, '/api/health');
        assert.equal(health.status, 200);
        assert.equal(health.body.bootMode, 'normal');
        assert.ok(health.body.degradedCount >= 1, 'health.degradedCount must reflect the accounts degradation');
        assert.equal(typeof health.body.timestamp, 'number');
        assert.equal(health.body.status, 'ok');
        assert.ok(health.body.callbackAuth?.backend, 'callbackAuth contract must remain present');

        assert.equal(boot.body.mode, 'normal');
        assert.ok(boot.body.degradedCount >= 1);
        const accounts = subsystem(boot.body, 'accounts');
        assert.ok(accounts, 'accounts subsystem must be listed');
        assert.equal(accounts.tier, 2);
        assert.equal(accounts.status, 'degraded');
        assert.ok(accounts.errorCode, 'degraded accounts must carry a structured errorCode');
        assert.ok(hasChinese(accounts.message), 'accounts message must be Chinese');
        assert.ok(hasChinese(accounts.recoveryHint), 'accounts recoveryHint must be Chinese');
        assert.equal(subsystem(boot.body, 'http-listener')?.status, 'ok');
        assertBytesUnchanged(layout, options, before);
      },
    ),
  );

  // Fixture 2 — structurally corrupt inventory triggers CORRUPT_SNAPSHOT.
  results.push(
    await runScenario(
      'corrupt-inventory',
      '严重损坏插件库存触发 CORRUPT_SNAPSHOT，零插件降级且原文件不动',
      redisServer,
      async (layout) => applyMaterial(layout, { badCredentials: false, badInventory: true, safeMode: false }),
      async ({ layout, options, boot, apiPort, logs }) => {
        const before = materialBytes(layout, options);
        const health = await fetchJson(apiPort, '/api/health');
        assert.equal(health.status, 200);
        assert.equal(health.body.bootMode, 'normal');
        assert.ok(health.body.degradedCount >= 1);

        assert.equal(boot.body.mode, 'normal');
        const pluginHost = subsystem(boot.body, 'plugin-host');
        assert.ok(pluginHost, 'plugin-host subsystem must be listed');
        assert.equal(pluginHost.tier, 2);
        assert.equal(pluginHost.status, 'degraded');
        assert.equal(pluginHost.errorCode, 'CORRUPT_SNAPSHOT');
        assert.match(pluginHost.message ?? '', /零插件降级模式/);
        assert.ok(hasChinese(pluginHost.recoveryHint));
        assert.equal(
          pluginHost.affectedPath,
          layout.inventoryPath,
          'affectedPath must name the original inventory file',
        );
        const accounts = subsystem(boot.body, 'accounts');
        assert.equal(accounts?.status, 'ok', 'unrelated subsystems must remain usable');

        assertBytesUnchanged(layout, options, before);
        const { stdout, stderr } = logs();
        const combined = `${stdout}\n${stderr}`;
        assert.match(combined, /plugin host degraded; using zero-plugin fallback directory/);
        assert.doesNotMatch(combined, /Fatal error/);
        // No plugin activation may be attempted from the damaged snapshot.
        assert.doesNotMatch(combined, /plugin-start|plugin started|activated plugin/i);
      },
    ),
  );

  // Fixture 3 — safe mode skips both bad accounts and bad inventory quickly and untouched.
  results.push(
    await runScenario(
      'safe-mode',
      '安全模式同时跳过坏账号与坏库存，Tier 2 全 skipped，原文件不动',
      redisServer,
      async (layout) => applyMaterial(layout, { badCredentials: true, badInventory: true, safeMode: true }),
      async ({ layout, options, boot, apiPort, logs, elapsedMs }) => {
        const before = materialBytes(layout, options);
        const health = await fetchJson(apiPort, '/api/health');
        assert.equal(health.status, 200);
        assert.equal(health.body.bootMode, 'safe');
        assert.equal(health.body.degradedCount, 0);
        assert.equal(boot.body.mode, 'safe');
        assert.equal(boot.body.degradedCount, 0);
        const tier0 = boot.body.subsystems.filter((entry) => entry.tier === 0);
        const tier2 = boot.body.subsystems.filter((entry) => entry.tier === 2);
        assert.ok(tier0.length > 0 && tier2.length > 0);
        assert.ok(
          tier0.every((entry) => entry.status === 'ok'),
          'Tier 0 must be ok in safe mode',
        );
        assert.ok(
          tier2.every((entry) => entry.status === 'skipped'),
          'every Tier 2 subsystem must be skipped in safe mode',
        );
        assert.equal(subsystem(boot.body, 'accounts')?.status, 'skipped');
        assert.equal(subsystem(boot.body, 'plugin-host')?.status, 'skipped');
        assert.equal(subsystem(boot.body, 'scheduler')?.status, 'skipped');
        assert.equal(subsystem(boot.body, 'history-recovery')?.status, 'skipped');
        assertBytesUnchanged(layout, options, before);
        assert.ok(elapsedMs < 60_000, `safe mode should return promptly (took ${elapsedMs}ms)`);
        const { stderr } = logs();
        assert.doesNotMatch(stderr, /Fatal error/);
        assert.match(
          `${logs().stdout}\n${stderr}`,
          /safe mode: plugin host startup skipped|safe mode: accounts startup validation skipped/,
        );
      },
    ),
  );

  // Fixture 4 — clean directory regression: normal mode, no degraded subsystem.
  results.push(
    await runScenario(
      'clean-normal',
      '干净目录 normal 回归：所有子系统 ok、无降级',
      redisServer,
      async (layout) => applyMaterial(layout, { badCredentials: false, badInventory: false, safeMode: false }),
      async ({ boot, apiPort }) => {
        const health = await fetchJson(apiPort, '/api/health');
        assert.equal(health.status, 200);
        assert.equal(health.body.bootMode, 'normal');
        assert.equal(health.body.degradedCount, 0);
        assert.equal(health.body.status, 'ok');
        assert.equal(boot.body.mode, 'normal');
        assert.equal(boot.body.degradedCount, 0);
        assert.ok(boot.body.subsystems.length >= 15, 'expected the full boot subsystem list');
        const notOk = boot.body.subsystems.filter((entry) => entry.status !== 'ok');
        assert.deepEqual(notOk, [], 'every subsystem must be ok on a clean normal boot');
        assert.ok(boot.body.subsystems.every((entry) => typeof entry.updatedAt === 'number'));
        assert.equal(subsystem(boot.body, 'plugin-host')?.status, 'ok');
        assert.equal(subsystem(boot.body, 'accounts')?.status, 'ok');
      },
    ),
  );

  console.log('');
  for (const result of results) {
    console.log(
      `PASS ${result.name} — ${result.title}\n` +
        `     boot=${result.boot.mode} degraded=${result.boot.degradedCount} ` +
        `subsystems=${result.boot.subsystems.length} health=${result.health.status} ` +
        `bootMs=${result.bootElapsedMs} totalMs=${result.elapsedMs}`,
    );
  }
  console.log(`\nPASS all ${results.length} real cold-start fixtures (isolated temp dirs + random loopback ports).`);
}

main().catch((error) => {
  console.error('\nFAIL boot cold-start fixtures:', error);
  process.exitCode = 1;
});
