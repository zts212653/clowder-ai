// ServiceManager — spawns and monitors Redis, API, and Web processes.
// Used by the Electron main process to manage backend services.

const { spawn, execSync } = require('node:child_process');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const crypto = require('node:crypto');
const { createDesktopLogger, resolveDesktopRuntime } = require('./runtime-config');
const { createDesktopLogRetentionPreference, createDesktopLogWriter } = require('./desktop-log-writer');
const {
  PROBE_DISPOSITIONS,
  prepareRedisAofLayout,
  probeRedisOwnership,
  waitForRedisReady,
} = require('./redis-listener-ownership');
const { requestOwnedServiceStop } = require('./owned-service-shutdown');
const { initializeDesktopTemplate } = require('./desktop-template');
const { prepareProjectMirrors } = require('./project-mirrors');
const { waitForProjectMirrors } = require('./project-mirror-readiness');
const { createPluginNetworkBridge } = require('./plugin-network-bridge');
const { createStartupTimeline } = require('./startup-timing');
const {
  assertStartupProcess,
  occupiedDesktopPorts,
  prepareStartupServices,
  probeStartupResponse,
  startupServiceError,
  stopOwnedStartupProcess,
} = require('./startup-services');
const { resolveExternalNodeEntry } = require('./subprocess-entry');
const { readClientHomes, resolveDefaultClientHomes } = require('./client-homes');
const windowsUserPath = require('./windows-user-path');
const {
  consumeMemoryFallbackConsent,
  discardMemoryFallbackConsent,
  consentPath,
} = require('./memory-fallback-consent');
const { consumeSafeModeRequest } = require('./safe-mode-consent');
const { resolveActiveEpochRoot, buildStorageEpochEnv } = require('./storage-epoch');

const POLL_INTERVAL_MS = 500;
const MAX_WAIT_MS = 120_000;
const REDIS_FALLBACK_PORT_CHECK_MS = 5_000;
const startupIds = new WeakMap();
const startupPaths = { API: '/health', Web: '/' };

// Ordinary installs must fail closed when Redis is unavailable: running the API
// on an in-memory store silently makes history and queued work non-durable.
// Only an explicit user decision (see memory-fallback-consent.js) may degrade.
const REDIS_UNAVAILABLE_MESSAGES = Object.freeze({
  binary_missing: '未找到可用的 Redis（应用自带与系统 redis-server 均不可用）。请重新安装应用或恢复 Redis 后重试。',
  binary_unusable: '应用自带的 Redis 无法运行。请重新安装应用或修复 Redis 后重试。',
  start_failed: 'Redis 启动失败或未在预期时间内就绪。请查看日志后重试。',
  aof_layout_conflict:
    'Redis 历史 AOF 布局存在冲突（根 appendonly.aof 与 appendonlydir 的写入时间相差不超过 1 秒，或归档重命名失败），已拒绝启动且未修改任何数据文件。请先完整备份 data/redis 目录，再按确认的较新历史二选一后重试：① 根 appendonly.aof 较新时，把 appendonlydir 重命名为 appendonlydir.manual.bak；② appendonlydir 较新时，把 appendonly.aof 重命名为 appendonly.aof.manual.bak。若日志提示重命名失败，请先正常关闭占用该数据目录的 Redis 进程。详见桌面日志中的 redis-aof 记录。',
});
class RedisUnavailableError extends Error {
  constructor(reason, port, { allowMemoryOnce = true } = {}) {
    super(`${REDIS_UNAVAILABLE_MESSAGES[reason]}（端口 ${port}）应用不会自动改用内存存储。`);
    this.name = 'RedisUnavailableError';
    this.code = 'REDIS_UNAVAILABLE';
    this.reason = reason;
    this.port = port;
    this.recovery = { allowMemoryOnce };
  }
}

// A capability-limited or timed-out ownership probe is NOT evidence of a foreign occupant:
// old Redis builds cannot report the --syslog-ident marker, and a cold AOF load can outlast
// the probe. Keep this copy and code separate from REDIS_UNAVAILABLE/DESKTOP_PORT_CONFLICT
// so the user is never told to free a port that our own child already holds.
const REDIS_OWNERSHIP_UNVERIFIED_MESSAGES = Object.freeze({
  'probe-limited':
    '未能完成 Redis 端口归属探测（该 Redis 版本可能不支持 CONFIG GET syslog-ident，或探测超时）。尚未得出外部监听者的结论：如上一次桌面实例仍在运行，请先正常关闭它，再重新启动桌面版，或查看桌面日志。',
  loading: '端口上的 Redis 正在加载历史数据，暂时无法完成归属探测。请稍后重新启动桌面版，或查看桌面日志。',
  'owned-unverified': 'Redis 归属探测受限于该 Redis 版本或已超时，已按本次启动的自有子进程继续运行（未终止任何进程）。',
});
class RedisOwnershipUnverifiedError extends Error {
  constructor(port, { disposition = 'probe-limited', reason } = {}) {
    const copy =
      REDIS_OWNERSHIP_UNVERIFIED_MESSAGES[disposition] ?? REDIS_OWNERSHIP_UNVERIFIED_MESSAGES['probe-limited'];
    super(`Redis · 端口 ${port}：${copy}`);
    this.name = 'RedisOwnershipUnverifiedError';
    this.code = 'REDIS_OWNERSHIP_UNVERIFIED';
    this.failedService = 'redis';
    this.disposition = disposition;
    this.reason = reason || disposition;
    this.port = port;
  }
}

// Tests and specialized builds may inject either the rich probe result or the legacy string
// disposition; both are normalized to { disposition, reason }.
function normalizeRedisProbe(result) {
  if (typeof result === 'string') return { disposition: result, reason: undefined };
  if (result && typeof result === 'object')
    return { disposition: result.disposition ?? result.kind, reason: result.reason };
  return { disposition: PROBE_DISPOSITIONS.UNKNOWN };
}

const IS_WIN = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';
const EXE_SUFFIX = IS_WIN ? '.exe' : '';
// process.arch: 'arm64' | 'x64' — matches electron-builder ${arch} substitution,
// so extraResources like bundled/redis-darwin-${arch} map directly to these dirs.
const ARCH_SEG = process.arch === 'arm64' ? 'arm64' : 'x64';

// Resolve the per-user writable data root. Extracted to module level so
// LOG_FILE can be set before ServiceManager is instantiated.
// Reads brand name from electron-builder config — single source of truth
// shared with main.js (which imports USER_DATA_DIR from this module).
function resolveUserDataDir() {
  const { instanceRoot, dataRoot } = resolveDesktopRuntime();
  if (instanceRoot) return instanceRoot;
  let brandName;
  try {
    brandName = require('./package.json').build?.productName || 'Clowder AI';
  } catch {
    brandName = 'Clowder AI';
  }
  const base =
    dataRoot ??
    (IS_MAC
      ? path.join(process.env.HOME || os.homedir(), 'Library', 'Application Support')
      : process.env.LOCALAPPDATA || path.join(process.env.USERPROFILE || '', 'AppData', 'Local'));
  return path.join(base, brandName);
}

// Desktop log alongside API logs in the user data directory.
// Prior location (os.tmpdir()) was hard to find for debugging.
const USER_DATA_DIR = resolveUserDataDir();
const LOG_DIR_DESKTOP = path.join(USER_DATA_DIR, 'data', 'logs');
try {
  fs.mkdirSync(LOG_DIR_DESKTOP, { recursive: true });
} catch {}
const LOG_FILE = path.join(LOG_DIR_DESKTOP, 'desktop.log');
const reportLogDiagnostic = createDesktopLogger(USER_DATA_DIR);
const logRetentionPreference = createDesktopLogRetentionPreference(USER_DATA_DIR, reportLogDiagnostic);
// Every platform goes through the bounded writer: a raw append would let
// desktop.log grow without limit (and skip rotation/retention).
const appendLogFile = createDesktopLogWriter(LOG_FILE, {
  getRetentionDays: logRetentionPreference.getDays,
  reportDiagnostic: reportLogDiagnostic,
});
function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}\n`;
  process.stdout.write(line);
  try {
    appendLogFile(line);
  } catch {}
}

// Resolve node executable: prefer installer-bundled node, then system node,
// then Electron's own node. A bundled node guarantees clean installs (no
// pre-existing Node.js) still work on both Windows and macOS.
function resolveNode(projectRoot) {
  if (projectRoot) {
    // Windows layout (Inno Setup): {root}/node/node.exe
    // macOS layout (electron-builder extraResources): {root}/node/bin/node
    const candidates = IS_WIN
      ? [path.join(projectRoot, 'node', 'node.exe')]
      : [path.join(projectRoot, 'node', 'bin', 'node')];
    for (const c of candidates) {
      if (fs.existsSync(c)) return c;
    }
  }
  try {
    const lookupCmd = IS_WIN ? 'where node' : 'which node';
    const result = execSync(lookupCmd, { timeout: 5000, encoding: 'utf-8' }).trim();
    const first = result.split('\n')[0].trim();
    if (first && fs.existsSync(first)) return first;
  } catch {}
  const systemCandidates = IS_WIN
    ? [
        'C:\\Program Files\\nodejs\\node.exe',
        'C:\\Program Files (x86)\\nodejs\\node.exe',
        path.join(process.env.APPDATA || '', '..', 'Local', 'Programs', 'node', 'node.exe'),
      ]
    : [
        '/opt/homebrew/bin/node', // Apple Silicon Homebrew
        '/usr/local/bin/node', // Intel Homebrew / manual install
        '/usr/bin/node',
      ];
  for (const c of systemCandidates) {
    if (fs.existsSync(c)) return c;
  }
  return null; // Signal that Node.js is not available
}

class ServiceManager {
  constructor(
    projectRoot,
    {
      frontendPort,
      apiPort,
      redisPort = 6399,
      onStatus,
      onStartupStage,
      onStartupService,
      onUnexpectedExit,
      startupDiagnostics,
      previousRedisPort,
      recoveredPorts = false,
      allowMemoryFallback = false,
      safeMode = false,
      pluginNetworkFetch,
    },
  ) {
    this.root = projectRoot;
    this.frontendPort = frontendPort;
    this.apiPort = apiPort;
    this.redisPort = redisPort;
    this.onStatus = onStatus || (() => {});
    this.onStartupStage = onStartupStage;
    this.onStartupService = onStartupService;
    this.onUnexpectedExit = onUnexpectedExit || (() => {});
    this.startupDiagnostics = startupDiagnostics;
    this.previousRedisPort = previousRedisPort;
    // The default probe returns a rich { disposition, reason } result; injected probes may
    // still return the legacy string disposition and are normalized by _checkRedisListener.
    this._probeRedisListener = probeRedisOwnership;
    this._waitForRedisReady = waitForRedisReady;
    this.recoveredPorts = recoveredPorts;
    this.running = false;
    this.procs = {};
    this.memoryMode = false;
    // Explicit consent only: constructor option or startAll({ allowMemoryFallback }).
    this.allowMemoryFallback = allowMemoryFallback === true;
    // Explicit one-launch decision only: constructor option, marker file, or --safe-mode.
    this.safeMode = safeMode === true;
    this.timeline = createStartupTimeline({
      component: 'services',
      emit: (entry) => {
        log(entry);
        this.startupDiagnostics?.record('desktop', entry);
      },
    });
    this.startupAbort = null;
    this.pluginNetworkFetch = pluginNetworkFetch;
    this.pluginNetworkBridge = null;
    this.pluginNetworkBinding = null;
  }

  async startAll({ allowMemoryFallback = false } = {}) {
    this.running = false;
    if (allowMemoryFallback) this.allowMemoryFallback = true;
    this.startupAbort = new AbortController();
    try {
      const result = await this.timeline.runPhase('all-services', () => this._startAll());
      this.running = true;
      return result;
    } catch (error) {
      await this._stopPluginNetworkBridge();
      throw error;
    }
  }

  async _runStartupService(name, phase, action) {
    const service = name.toLowerCase();
    this.startupDiagnostics?.serviceState(service, 'starting');
    this.onStartupService?.(name, 'starting');
    try {
      await this.timeline.runPhase(phase, action);
      this.startupDiagnostics?.serviceState(
        service,
        name === 'Redis' && this.memoryMode ? 'temporary-memory' : 'ready',
      );
      if (name !== 'Redis' || !this.memoryMode) this.onStartupService?.(name, 'ready');
    } catch (error) {
      if (!this.startupAbort.signal.aborted) {
        this.startupDiagnostics?.record(service, error.message);
        error.failedService = service;
      }
      this.onStartupService?.(name, this.startupAbort.signal.aborted ? 'cancelled' : 'failed');
      throw error;
    }
  }

  async _startAll() {
    const userPathReady = IS_WIN
      ? windowsUserPath.readWindowsPath(this.startupAbort.signal).catch(() => null)
      : Promise.resolve(null);
    log(`=== ServiceManager.startAll() ===`);
    this._consumeSafeModeRequest(this._getUserDataDir());
    log(`projectRoot: ${this.root}`);
    const endpoints = [
      ['API', this.apiPort],
      ['Web', this.frontendPort],
    ];
    const occupied = await Promise.all(
      endpoints.map(async ([label, port]) => {
        const listeners = await Promise.all(
          ['127.0.0.1', '::1'].map(async (host) =>
            (await this._isPortOpen(port, host))
              ? probeStartupResponse(host, port, startupPaths[label], undefined, true)
              : null,
          ),
        );
        return listeners.some(Boolean)
          ? { label: `${label} ${port}`, otherDesktop: listeners.includes('other-desktop') }
          : null;
      }),
    );
    if (occupied.some(Boolean)) {
      occupied.forEach((entry, index) => {
        if (entry) this.onStartupService?.(endpoints[index][0], 'failed', '端口已被占用');
      });
      const conflicts = occupied.some((entry) => entry?.otherDesktop)
        ? undefined
        : occupied.flatMap((entry, index) => (entry ? [index === 0 ? 'apiPort' : 'frontendPort'] : []));
      throw occupiedDesktopPorts(
        occupied
          .filter(Boolean)
          .map((entry) => entry.label)
          .join('、'),
        conflicts,
      );
    }
    // ---- Active storage epoch ----
    // Resolve the epoch before any data layout, Redis probe or API env is touched:
    // a pending "start fresh" request and CAT_CAFE_TARGET_STORAGE_EPOCH are consumed
    // here exactly once per launch. Old roots are never renamed: a fresh slot lives
    // in <userDataDir>/epochs/v<N> with the same child layout as the old root, and
    // the old root is only registered as a read-only legacy source.
    const userDataDir = this._getUserDataDir();
    this.storageEpoch = null;
    this.activeStorageRoot = null;
    const storageEpoch = this._resolveActiveStorageEpoch(userDataDir);
    const activeRoot = storageEpoch.activeRoot;
    this.storageEpoch = storageEpoch;
    this.activeStorageRoot = activeRoot;
    const { instanceRoot, dataRoot, rejectExistingRedis } = resolveDesktopRuntime();
    if ((instanceRoot || dataRoot || rejectExistingRedis) && (await this._isPortOpen(this.redisPort)))
      await this._checkRedisListener(this.redisPort, path.join(activeRoot, 'data', 'redis'));

    // ---- Pre-flight checks ----
    const nodeExe = resolveNode(this.root);
    if (!nodeExe) {
      throw new Error('Node.js not found. Please install Node.js >= 24 from https://nodejs.org/');
    }
    log(`Node.js found: ${nodeExe}`);

    const apiEntry = path.join(this.root, 'packages', 'api', 'dist', 'index.js');
    if (!fs.existsSync(apiEntry)) {
      throw new Error(`API entry missing: ${apiEntry}. The installer may be corrupted.`);
    }
    log(`API entry exists: ${apiEntry}`);

    // pnpm deploy --node-linker=hoisted puts deps under packages/{api,web}/node_modules.
    // There is intentionally no root-level node_modules in the installed layout.
    const apiNmDir = path.join(this.root, 'packages', 'api', 'node_modules');
    if (!fs.existsSync(apiNmDir)) {
      throw new Error(`API node_modules missing at ${apiNmDir}. The installer may be corrupted.`);
    }
    log(`API node_modules exists: ${apiNmDir}`);

    // ---- User data directory (writable, outside Program Files) ----
    log(`User data dir: ${userDataDir}`);
    if (activeRoot !== userDataDir) log(`Active storage epoch v${storageEpoch.activeEpoch}: ${activeRoot}`);
    // Layout, workspace marker and project mirrors belong to the active epoch root only;
    // a sealed legacy root must not be written to (even by mirror recovery).
    this._ensureUserDataDir(activeRoot, userDataDir);
    this._consumeMemoryConsent(userDataDir);
    this.timeline.mark('preflight-complete');
    this.startupAbort.signal.throwIfAborted();

    // NOTE: workspace junction repair must happen at install time (admin).
    // Runtime repair in Program Files fails with EPERM for non-admin users.

    // Windows can report a freshly-created NTFS junction as present while the
    // first traversal still returns ENOENT. Do not spawn API/Web in that
    // window: the API reads bundled docs and skills during bootstrap and would
    // otherwise bind its port, then exit later with an opaque startup failure.
    await this._waitForProjectMirrors(activeRoot, undefined, nodeExe);

    // ---- Redis ----
    this.onStartupStage?.('storage');
    this.onStatus('Starting Redis...');
    await this._runStartupService('Redis', 'redis-ready', async () => {
      await this._startRedis(activeRoot);
      if (resolveDesktopRuntime().instanceRoot && this.memoryMode)
        throw new Error('Isolated desktop requires its own persistent Redis');
    });
    log(`Redis phase complete. memoryMode=${this.memoryMode}`);

    this.onStartupStage?.('services');
    this.windowsPath = await userPathReady;
    this.startupAbort.signal.throwIfAborted();
    if (IS_WIN && !this.windowsPath) log('Windows PATH recovery unavailable; keeping the inherited PATH');
    await this._startPluginNetworkBridge();
    this.onStatus('Starting API and Web...');
    await prepareStartupServices({
      controller: this.startupAbort,
      api: (signal) =>
        this._runStartupService('API', 'api-port-ready', () => this._startApiWithFallback(nodeExe, activeRoot, signal)),
      web: (signal) =>
        this._runStartupService('Web', 'web-http-ready', async () => {
          this._startNextJs();
          log(`Web process spawned, waiting for HTTP on port ${this.frontendPort}`);
          await this._waitForHttpReady(this.frontendPort, 'Web', signal);
        }),
    });
    this.startupAbort.signal.throwIfAborted();
    // Renderer URLs use localhost. A separate IPv6 listener can coexist
    // with an IPv4 child, including while the other service is still starting.
    await Promise.all(
      endpoints.map(async ([label, port]) => {
        if (!(await this._isPortOpen(port, '::1'))) return;
        const startupId = startupIds.get(this.procs[label.toLowerCase()]);
        const outcome = await probeStartupResponse('::1', port, startupPaths[label], startupId, true);
        if (outcome !== 'ready') {
          this.onStartupService?.(label, 'failed', '端口归属校验未通过');
          throw occupiedDesktopPorts(
            `${label} ${port} (::1)`,
            outcome === 'other-desktop' ? undefined : [label === 'API' ? 'apiPort' : 'frontendPort'],
          );
        }
      }),
    );
    this.assertStartupProcessesRunning();
    this.onStatus('Ready!');
  }

  assertStartupProcessesRunning() {
    this.startupAbort?.signal.throwIfAborted();
    for (const [name, port] of [
      ['API', this.apiPort],
      ['Web', this.frontendPort],
    ]) {
      try {
        assertStartupProcess(this.procs[name.toLowerCase()], name, port, LOG_FILE);
      } catch (error) {
        this.onStartupService?.(name, 'failed', '进程未保持运行');
        throw error;
      }
    }
  }

  get webStartupId() {
    const id = startupIds.get(this.procs.web);
    if (!id) throw new Error('Web 启动归属标记不可用。');
    return id;
  }

  async _startApiWithFallback(nodeExe, dataRoot, signal) {
    try {
      await this._startApi(nodeExe, dataRoot, signal);
    } catch (err) {
      signal.throwIfAborted();
      if (err.code === 'DESKTOP_PORT_CONFLICT') throw err;
      log(`API first-attempt failed: ${err.message}`);
      // If API failed and we haven't tried memory mode yet, retry with MEMORY_STORE=1
      // only when the Redis process is actually unavailable. A slow/cold API
      // entry must not be converted into a misleading degraded-mode failure
      // while the durable Redis backend is still healthy.
      const redisAvailable = await this._isPortOpen(this.redisPort);
      if (!this.memoryMode && this._memoryFallbackAllowed() && !redisAvailable) {
        const failedProcess = this.procs.api;
        await this.timeline.runPhase('api-failed-process-stopped', () =>
          stopOwnedStartupProcess(failedProcess, () => this._killProcessTree('api', failedProcess, 5000)),
        );
        signal.throwIfAborted();
        if (this.procs.api === failedProcess) delete this.procs.api;
        this.onStatus('API failed — retrying with memory store...');
        log('Retrying API with MEMORY_STORE=1');
        this._useMemoryStore('api_failed');
        try {
          await this._startApi(nodeExe, dataRoot, signal);
        } catch (err2) {
          log(`API retry also failed: ${err2.message}`);
          throw err2;
        }
      } else {
        throw err;
      }
    }
  }

  _getUserDataDir() {
    return resolveUserDataDir();
  }

  _ensureUserDataDir(baseDir, userDataDir = baseDir) {
    const dirs = [
      baseDir,
      ...(resolveDesktopRuntime().instanceRoot
        ? [
            path.join(userDataDir, 'home', 'AppData', 'Local'),
            path.join(userDataDir, 'home', 'AppData', 'Roaming'),
            path.join(userDataDir, 'temp'),
          ]
        : []),
      path.join(baseDir, 'data', 'transcripts'),
      path.join(baseDir, 'data', 'logs', 'api'),
      path.join(baseDir, 'data', 'connector-media'),
      path.join(baseDir, 'uploads'),
      // Writable project root for the API. The install dir (Program Files) is
      // read-only for non-admin users, but the API writes many files under
      // {projectRoot}/.cat-cafe/ (cat-catalog.json, governance-registry.json,
      // packs/, tool-usage-archive.jsonl, accounts.json, credentials.json).
      // These paths are resolved from findMonorepoRoot(process.cwd()) and have
      // no per-path env overrides, so the API cwd must be a writable dir with
      // a pnpm-workspace.yaml marker.
      path.join(baseDir, 'data', 'redis'),
      path.join(baseDir, 'project'),
      path.join(baseDir, 'project', '.cat-cafe'),
    ];
    for (const d of dirs) {
      try {
        if (!fs.existsSync(d)) {
          fs.mkdirSync(d, { recursive: true });
        }
      } catch (err) {
        log(`Warning: failed to create directory ${d}: ${err.message}`);
      }
    }
    const projectDir = path.join(baseDir, 'project');
    const marker = path.join(projectDir, 'pnpm-workspace.yaml');
    if (!fs.existsSync(marker)) {
      try {
        fs.writeFileSync(marker, 'packages: []\n', 'utf-8');
      } catch (err) {
        log(`Warning: failed to plant workspace marker ${marker}: ${err.message}`);
      }
    }

    this.timeline.mark('sync-resource-preflight', { state: 'start' });
    const preflightStarted = performance.now();
    prepareProjectMirrors({
      installRoot: this.root,
      projectDir,
      log,
      onDocsPreflight: (details) => this.timeline.mark('docs-resource-preflight', details),
    });
    this.timeline.mark('sync-resource-preflight', {
      state: 'complete',
      durationMs: Math.round(performance.now() - preflightStarted),
    });

    // scripts/ has no node_modules. compile-system-prompt-l0.mjs uses ESM
    // `import { catRegistry } from '@cat-cafe/shared'` — Node ESM ignores
    // NODE_PATH and only walks the filesystem node_modules chain.
    // Three creation paths (first one wins):
    //   1. macOS: afterPack.js bakes the symlink into the .app bundle
    //   2. Windows installer: Inno Setup [Run] creates junction (admin)
    //   3. Runtime (here): safety net for portable zip (writable dir) and
    //      dev builds. On installed Windows (Program Files) this silently
    //      fails with EPERM — fine, path 2 already created it.
    const scriptsNmSrc = path.join(this.root, 'packages', 'api', 'node_modules');
    const scriptsNmDst = path.join(this.root, 'scripts', 'node_modules');
    if (fs.existsSync(scriptsNmSrc) && !fs.existsSync(scriptsNmDst)) {
      try {
        if (IS_WIN) {
          fs.symlinkSync(scriptsNmSrc, scriptsNmDst, 'junction');
        } else {
          fs.symlinkSync(path.relative(path.dirname(scriptsNmDst), scriptsNmSrc), scriptsNmDst);
        }
        log(`scripts/node_modules -> packages/api/node_modules (${IS_WIN ? 'junction' : 'symlink'})`);
      } catch (err) {
        // Expected to fail on installed Windows (Program Files is read-only).
        // Inno Setup already created the junction during install.
        log(`Warning: scripts/node_modules link: ${err.message}`);
      }
    }
  }

  async _waitForProjectMirrors(baseDir, timeoutMs = 5_000, nodeExe = resolveNode(this.root)) {
    await waitForProjectMirrors({
      installRoot: this.root,
      projectDir: path.join(baseDir, 'project'),
      nodeExe,
      signal: this.startupAbort?.signal,
      log,
      timeoutMs,
    });
  }

  _resolveActiveStorageEpoch(userDataDir) {
    return resolveActiveEpochRoot(userDataDir, {
      env: process.env,
      log: (message) => log(message),
    });
  }

  /**
   * Epoch context for the API env. `startAll` caches the resolved state, so the
   * normal `_buildApiEnv(activeRoot)` path uses exactly what was activated. Direct
   * callers (tests/diagnostics) only read the pointer: they never consume a pending
   * fresh request or apply CAT_CAFE_TARGET_STORAGE_EPOCH.
   */
  _storageEpochForEnv(dataRoot, userDataDir = dataRoot) {
    const resolvedDataRoot = path.resolve(dataRoot);
    const cached = this.storageEpoch;
    if (cached && path.resolve(cached.activeRoot) === resolvedDataRoot) return cached;
    const ownerCandidate = path.resolve(userDataDir);
    const candidates = [ownerCandidate];
    // An epoch slot always lives at <userDataDir>/epochs/v<N>; recover the pointer
    // owner when the caller only passes the active root.
    if (path.basename(path.dirname(resolvedDataRoot)) === 'epochs') {
      const owner = path.dirname(path.dirname(resolvedDataRoot));
      if (!candidates.includes(owner)) candidates.unshift(owner);
    }
    let resolved = null;
    for (const candidate of candidates) {
      try {
        const state = resolveActiveEpochRoot(candidate, { env: process.env, readOnly: true });
        resolved = state;
        if (path.resolve(state.activeRoot) === resolvedDataRoot) return state;
      } catch (error) {
        log(`Warning: failed to read storage-epoch pointer in ${candidate}: ${error.message}`);
      }
    }
    // Caller selected a working root that is not the pointer's active slot (for
    // example a direct `_buildApiEnv(legacyRoot)`): describe it as a genesis space
    // instead of advertising the pointer's epoch for a different directory.
    return {
      userDataDir: ownerCandidate,
      pointerFile: resolved?.pointerFile ?? path.join(ownerCandidate, 'storage-epoch.json'),
      activeEpoch: 1,
      activeRelativeRoot: '.',
      activeRoot: resolvedDataRoot,
      pointer: null,
      legacySources: [],
      warnings: resolved?.warnings ?? [],
    };
  }

  _getOrCreateTelemetrySalt(userDataDir) {
    const saltFile = path.join(userDataDir, 'telemetry-salt.txt');
    try {
      if (fs.existsSync(saltFile)) {
        return fs.readFileSync(saltFile, 'utf-8').trim();
      }
    } catch {}
    const salt = crypto.randomBytes(32).toString('hex');
    try {
      fs.writeFileSync(saltFile, salt, 'utf-8');
    } catch (err) {
      log(`Warning: failed to persist telemetry salt: ${err.message}`);
    }
    return salt;
  }

  /**
   * Bundled portable Redis location shared by the launcher (`_startRedis`) and
   * the API migration env (`_buildApiEnv`):
   *   Windows: .cat-cafe/redis/windows/redis-server.exe
   *   macOS:   .cat-cafe/redis/darwin-{arm64|x64}/redis-server
   * The platform+arch segment matches what build-mac.sh / Inno Setup place on disk.
   */
  _portableRedisLocation() {
    const platformSeg = IS_WIN ? 'windows' : `darwin-${ARCH_SEG}`;
    const redisDir = path.join(this.root, '.cat-cafe', 'redis', platformSeg);
    return { redisDir, portableRedis: path.join(redisDir, `redis-server${EXE_SUFFIX}`) };
  }

  async _startApi(nodeExe, dataRoot, signal = this.startupAbort?.signal) {
    const desktopEntry = path.join(this.root, 'packages', 'api', 'dist', 'index.desktop.js');
    const apiEntry = fs.existsSync(desktopEntry)
      ? desktopEntry
      : path.join(this.root, 'packages', 'api', 'dist', 'index.js');
    // Copy cat-template.json from install root to the writable project dir,
    // and point the API at that copy via CAT_TEMPLATE_PATH. Otherwise the
    // API's cat-config-loader derives projectRoot=dirname(templatePath) from
    // the install location and tries to bootstrap .cat-cafe/cat-catalog.json
    // inside Program Files → EPERM → fallback to placeholder model names.
    const userProjectDir = path.join(dataRoot, 'project');
    const templateDst = path.join(userProjectDir, 'cat-template.json');
    try {
      initializeDesktopTemplate(this.root, userProjectDir);
      log(`Persistent cat-template.json ready at ${templateDst}`);
    } catch (err) {
      if (!fs.existsSync(templateDst)) throw new Error(`Unable to initialize persistent template: ${err.message}`);
      log(`Warning: failed to mirror cat-template.json: ${err.message}`);
    }

    const envOverrides = this._buildApiEnv(dataRoot);
    this._ensureWorkspaceRoot(envOverrides.CAT_CAFE_WORKSPACE_ROOT);
    if (fs.existsSync(templateDst)) {
      envOverrides.CAT_TEMPLATE_PATH = templateDst;
    }
    // Keep the project copy as the writable overlay, but let the API merge in
    // role templates shipped by this installer. Without this, an upgraded
    // project keeps the template it copied on first install and new tools
    // (for example Kimi) cannot resolve their cat identity.
    const shippedTemplate = path.join(this.root, 'cat-template.json');
    if (fs.existsSync(shippedTemplate)) {
      envOverrides.CAT_TEMPLATE_BASE_PATH = shippedTemplate;
    }
    // cwd must be a writable dir containing pnpm-workspace.yaml so that the
    // API's findMonorepoRoot() anchors on it, not on Program Files.
    this._startProcess(
      'api',
      nodeExe,
      ['--import', pathToFileURL(resolveExternalNodeEntry('api-startup-probe.mjs')).href, apiEntry],
      { envOverrides, cwd: userProjectDir },
    );
    log(`API process spawned, waiting for HTTP on port ${this.apiPort}`);
    this.timeline.mark('api-process-spawned');
    await this._waitForHttpReady(this.apiPort, 'API', signal);
  }

  _buildApiEnv(dataRoot, userDataDir = dataRoot) {
    const salt = this._getOrCreateTelemetrySalt(dataRoot);
    const { instanceRoot, dataRoot: runtimeDataRoot } = resolveDesktopRuntime();
    const storageEpoch = this._storageEpochForEnv(dataRoot, userDataDir);
    const workspaceRoot = this._resolveWorkspaceRoot(dataRoot, instanceRoot, runtimeDataRoot);
    const { portableRedis } = this._portableRedisLocation();
    return {
      ...(this.safeMode ? { CAT_CAFE_SAFE_MODE: '1' } : {}),
      // Binary lookup and runtime-path redirection are one API contract.
      // Keep writable project data outside the installation and respect an
      // ordinary deployment's existing explicit workspace selection.
      CAT_CAFE_RUNTIME_ROOT: this.root,
      CAT_CAFE_WORKSPACE_ROOT: workspaceRoot,
      // The API state root is independent of the (possibly external) default
      // workspace. Passing it explicitly keeps route registration alive when a
      // clean install cannot map the runtime path to an external target.
      CAT_CAFE_STATE_ROOT: path.join(dataRoot, 'project'),
      // Epoch identity and read-only legacy roots for the migration routes.
      ...buildStorageEpochEnv(storageEpoch),
      // API-owned migration state (dismissals, import counters, ledger) always
      // lives inside the active slot's data dir, in both normal and isolated modes.
      CAT_CAFE_LEGACY_MIGRATION_STATE_DIR: path.join(dataRoot, 'data'),
      // Shadow Redis temp copies stay inside the active data slot: Windows %TEMP%
      // may reject creating appendonlydir, and the slot is cleaned with the app data.
      CAT_CAFE_LEGACY_MIGRATION_TMPDIR: path.join(dataRoot, 'data', 'legacy-migration', 'shadow-tmp'),
      // Reuse the exact portable binary the launcher runs; an explicit operator
      // override in process.env wins because the key is then left unset here.
      ...(fs.existsSync(portableRedis) && !process.env.CAT_CAFE_LEGACY_MIGRATION_REDIS_SERVER?.trim()
        ? { CAT_CAFE_LEGACY_MIGRATION_REDIS_SERVER: portableRedis }
        : {}),
      ...(instanceRoot
        ? {
            CAT_CAFE_CONFIG_ROOT: path.join(dataRoot, 'project'),
            CAT_CAFE_WORKSPACE_ROOT: workspaceRoot,
            CAT_CAFE_GLOBAL_CONFIG_ROOT: path.join(dataRoot, 'global'),
            CAT_CAFE_DATA_DIR: path.join(dataRoot, 'data'),
            PREVIEW_GATEWAY_PORT: '0',
            CAT_CAFE_SKIP_HOMEDIR_MIGRATION: '1',
            CAT_CAFE_SESSION_COOKIE_NAME: `cat_cafe_desktop_${crypto.createHash('sha256').update(dataRoot).digest('hex').slice(0, 12)}`,
          }
        : {}),
      TELEMETRY_HMAC_SALT: salt,
      EVIDENCE_DB: path.join(dataRoot, 'evidence.sqlite'),
      TRANSCRIPT_DATA_DIR: path.join(dataRoot, 'data', 'transcripts'),
      LOG_DIR: path.join(dataRoot, 'data', 'logs', 'api'),
      UPLOAD_DIR: path.join(dataRoot, 'uploads'),
      CONNECTOR_MEDIA_DIR: path.join(dataRoot, 'data', 'connector-media'),
      TTS_CACHE_DIR: path.join(dataRoot, 'data', 'tts-cache'),
      AUDIT_LOG_DIR: path.join(dataRoot, 'data', 'audit-logs'),
      CLI_RAW_ARCHIVE_DIR: path.join(dataRoot, 'data', 'cli-raw-archive'),
      ...(this.pluginNetworkBinding
        ? {
            CAT_CAFE_PLUGIN_NETWORK_BRIDGE_URL: this.pluginNetworkBinding.endpoint,
            CAT_CAFE_PLUGIN_NETWORK_BRIDGE_TOKEN: this.pluginNetworkBinding.token,
          }
        : {}),
    };
  }

  _ensureWorkspaceRoot(workspaceRoot) {
    if (!workspaceRoot) return;
    try {
      fs.mkdirSync(workspaceRoot, { recursive: true });
      fs.accessSync(workspaceRoot, fs.constants.W_OK);
    } catch (err) {
      throw new Error(
        `无法创建或写入用户工作区目录 ${workspaceRoot}：${err.message}。请检查该目录权限，或设置 CAT_CAFE_WORKSPACE_ROOT 指向可写目录后重新启动。`,
      );
    }
  }

  /**
   * API's default-thread workspace guard refuses any workspace under CAT_CAFE_RUNTIME_ROOT.
   * A packaged install keeps its per-user data root under the install tree, so the legacy
   * `<userData>/project` choice would be inside the runtime and every task would be refused.
   * Prefer an explicit ordinary-deployment choice, then the profile folder, and fall back to a
   * user-owned folder whose identity is derived from the isolated instance root.
   */
  _resolveWorkspaceRoot(userDataDir, instanceRoot, dataRoot) {
    const runtimeRoot = path.resolve(this.root);
    const insideRuntime = (candidate) => {
      const relativePath = path.relative(runtimeRoot, path.resolve(candidate));
      return !!relativePath && !relativePath.startsWith('..') && !path.isAbsolute(relativePath);
    };
    // A packaged per-user data root or isolated instance owns its workspace choice; inherited
    // host-shell values belong to a different installation/profile and are not trusted.
    const explicitWorkspace = instanceRoot || dataRoot ? undefined : process.env.CAT_CAFE_WORKSPACE_ROOT?.trim();
    if (explicitWorkspace && !insideRuntime(explicitWorkspace)) return path.resolve(explicitWorkspace);
    const legacyWorkspace = path.join(userDataDir, 'project');
    if (!insideRuntime(legacyWorkspace)) return legacyWorkspace;
    return instanceRoot
      ? path.join(
          os.homedir(),
          '.clowder-instances',
          crypto.createHash('sha256').update(path.resolve(instanceRoot)).digest('hex').slice(0, 12),
          'project',
        )
      : path.join(os.homedir(), 'clowder-workspace');
  }

  async _startPluginNetworkBridge() {
    if (!this.pluginNetworkFetch || this.pluginNetworkBridge) return;
    const bridge = createPluginNetworkBridge({ netFetch: this.pluginNetworkFetch });
    const binding = await bridge.start();
    this.pluginNetworkBridge = bridge;
    this.pluginNetworkBinding = binding;
    log('Desktop plugin network bridge ready on loopback');
  }

  async _stopPluginNetworkBridge() {
    const bridge = this.pluginNetworkBridge;
    this.pluginNetworkBridge = null;
    this.pluginNetworkBinding = null;
    if (bridge) await bridge.close();
  }

  /**
   * Options that let the probe attribute the listening socket to the Redis child this
   * process spawned. Only a live child of ours is eligible: an old Redis build cannot
   * report --syslog-ident, so the OS listener table and the spawn tree are the fallback
   * evidence instead of a bare "unknown" disposition.
   */
  _redisOwnershipProbeOptions(child, startupId) {
    const alive = Boolean(child?.pid) && !child.killed && child.exitCode === null && child.signalCode === null;
    return {
      signal: this.startupAbort?.signal,
      ownedChildPid: alive && startupId ? child.pid : undefined,
    };
  }

  async _checkRedisListener(port, dataDir, previousPort = false) {
    const child = this.procs.redis;
    const id = port === this.redisPort ? startupIds.get(child) : undefined;
    const bundled = path.join(this.root, '.cat-cafe', 'redis', 'windows', 'redis-server.exe');
    const probe = await this._probeRedisListener(
      port,
      dataDir,
      this._protectedRedisDirectory,
      id,
      bundled,
      this._redisOwnershipProbeOptions(child, id),
    );
    const { disposition, reason } = normalizeRedisProbe(probe);
    if (disposition === PROBE_DISPOSITIONS.OWNED) return;
    if (disposition === PROBE_DISPOSITIONS.OWNED_UNVERIFIED) {
      // Our own live child holds the port; this Redis build just cannot attest the marker.
      // Killing or refusing it here would abandon a healthy instance this launch started.
      log(
        `Redis ${port} ownership=owned-unverified reason=${reason || 'probe-limited'} pid=${child?.pid ?? 'unknown'}: ${REDIS_OWNERSHIP_UNVERIFIED_MESSAGES['owned-unverified']}`,
      );
      return;
    }
    if (disposition === PROBE_DISPOSITIONS.LIMITED || disposition === PROBE_DISPOSITIONS.LOADING) {
      // Inconclusive, not foreign: never claim an external occupant and never offer the
      // automatic port replacement reserved for a positively identified foreign owner.
      const copy =
        REDIS_OWNERSHIP_UNVERIFIED_MESSAGES[disposition === PROBE_DISPOSITIONS.LOADING ? 'loading' : 'probe-limited'];
      log(`Redis ${port} ownership=${disposition} reason=${reason || 'unknown'}: ${copy}`);
      this.onStartupService?.('Redis', 'failed', '未能完成 Redis 归属探测');
      throw new RedisOwnershipUnverifiedError(port, {
        disposition: disposition === PROBE_DISPOSITIONS.LOADING ? 'loading' : 'probe-limited',
        reason,
      });
    }
    // A legacy, unbound profile may have kept its history in a Redis using a different directory.
    const runtime = disposition === PROBE_DISPOSITIONS.EXTERNAL ? resolveDesktopRuntime() : undefined;
    if (disposition === PROBE_DISPOSITIONS.OTHER || runtime?.instanceRoot || runtime?.dataRoot) {
      if (previousPort) return;
      this.onStartupService?.('Redis', 'failed', '端口由其他程序或其他数据目录的 Redis 使用');
      throw occupiedDesktopPorts(`Redis ${port}`, ['redisPort']);
    }
    const blockReason =
      disposition === PROBE_DISPOSITIONS.SAME
        ? '已有 Redis 正在使用本实例数据目录，无法确认由当前桌面管理。请切换到已有窗口，或正常关闭原实例后再重启。'
        : disposition === PROBE_DISPOSITIONS.EXTERNAL
          ? 'Redis 正在使用另一个数据目录，其中可能保留此旧版桌面的历史。已暂停启动，请确认历史数据的位置与接续方式后再重启。'
          : disposition === PROBE_DISPOSITIONS.PROTECTED
            ? 'Redis 需要授权，无法确认其数据目录。请先核实占用端口的实例，再正常关闭或更改其端口。'
            : '无法确认占用方的数据目录和实例归属。请先核实原服务，再重新启动。';
    this.onStartupService?.('Redis', 'failed', blockReason);
    throw Object.assign(new Error(`Redis · 端口 ${port}：${blockReason}`), { failedService: 'redis' });
  }

  async _startRedis(userDataDir) {
    // The owned Redis stop evidence follows whatever root this launch actually starts
    // Redis with, including direct callers that bypass _startAll.
    this.activeStorageRoot = userDataDir;
    const { redisDir, portableRedis } = this._portableRedisLocation();
    // An isolated instance can never degrade, so its failures must not advertise
    // the one-launch memory choice the dialog would otherwise offer.
    const isolated = Boolean(resolveDesktopRuntime().instanceRoot);
    const fail = (reason) => new RedisUnavailableError(reason, this.redisPort, { allowMemoryOnce: !isolated });

    const redisDataDir = path.join(userDataDir, 'data', 'redis');
    try {
      prepareRedisAofLayout(redisDataDir, { log });
    } catch (error) {
      log(`Redis AOF layout check failed: ${error.message}`);
      throw fail('aof_layout_conflict');
    }
    const lastEndpoint = path.join(userDataDir, 'data', 'desktop-redis-port');
    const previousPorts = new Set(this.previousRedisPort ? [this.previousRedisPort] : []);
    if (fs.existsSync(lastEndpoint)) {
      const port = Number(fs.readFileSync(lastEndpoint, 'utf8'));
      if (!Number.isInteger(port) || port < 1024 || port > 65535)
        throw new Error('无法确认本实例上次使用的 Redis 端口。请查看桌面日志。');
      previousPorts.add(port);
    }
    for (const port of previousPorts) {
      if (port !== this.redisPort && (await this._isPortOpen(port)))
        await this._checkRedisListener(port, redisDataDir, true);
    }
    if (await this._isPortOpen(this.redisPort)) {
      await this._checkRedisListener(this.redisPort, redisDataDir);
      return;
    }

    const hasPortable = fs.existsSync(portableRedis);
    const hasSystem = await this._commandExists('redis-server');

    if (!hasPortable && !hasSystem) {
      log('Redis not found');
      if (this._memoryFallbackAllowed()) {
        this._useMemoryStore('binary_missing');
        return;
      }
      throw fail('binary_missing');
    }

    // Persist data to writable user directory so sessions survive app restart.
    let redisCmd = 'redis-server';
    // Cap maxclients to a conservative desktop value so Redis does not emit a
    // scary "Server can't set maximum open files" warning on low-ulimit systems
    // (e.g. packaged Windows installs where the default 10000 exceeds the
    // process file descriptor limit).  512 is far above local desktop needs.
    const redisArgs = [
      ...(isolated || this.previousRedisPort ? ['--bind', '127.0.0.1'] : []),
      '--port',
      String(this.redisPort),
      '--dir',
      redisDataDir,
      // P97: repeat --save so Redis 5/7/8 parse identical multi-point policies; a single
      // multi-pair argv value is rejected or misparsed by some bundled builds.
      ...(IS_WIN ? ['--save', '3600', '1', '--save', '300', '100', '--save', '60', '10000'] : ['--save', '60', '1']),
      '--appendonly',
      'yes',
      '--maxclients',
      '512',
    ];
    let redisCwd = this.root;

    if (hasPortable) {
      redisCmd = portableRedis;
      redisCwd = redisDir;
      const canRun = this._testRedisBinary(portableRedis, redisDir);
      if (!canRun) {
        log('Redis binary test failed');
        if (this._memoryFallbackAllowed()) {
          this._useMemoryStore('binary_unusable');
          return;
        }
        throw fail('binary_unusable');
      }
    }

    const redisId = `clowder-${crypto.randomUUID()}`;
    redisArgs.push('--syslog-ident', redisId);
    this._startProcess('redis', redisCmd, redisArgs, { cwd: redisCwd });
    if (this.procs.redis) startupIds.set(this.procs.redis, redisId);
    if (this.procs.redis?.pid) {
      // Remember the child's endpoint while it starts so a later launch can check for a live writer.
      const pending = lastEndpoint + '.' + process.pid + '.tmp';
      fs.writeFileSync(pending, String(this.redisPort));
      fs.renameSync(pending, lastEndpoint);
    }
    let redisReady = await this._waitForPortWithFallback(this.redisPort, 'Redis', 'redis');
    let readiness;
    if (redisReady && this.procs.redis) {
      // Covers both cold-load paths: a -LOADING reply and a large AOF blocking the socket
      // beyond the probe timeout. The listener is open before loading finishes; only our own
      // child is waited here, and the ownership check below still fails closed afterwards.
      readiness = await this._waitForRedisReady(this.redisPort, {
        deadlineMs: 30_000,
        attemptTimeoutMs: 1_500,
        retryDelayMs: 150,
        signal: this.startupAbort?.signal,
        isChildExited: () => {
          const child = this.procs.redis;
          return !child || child.exitCode !== null || child.signalCode !== null;
        },
        onLoading: () => this.onStatus('正在加载本地历史数据（Redis）...'),
      });
      log(
        `Redis readiness: ${readiness.ready ? 'ready' : readiness.reason} after ${readiness.elapsedMs}ms (attempts=${readiness.attempts}, loadingSeen=${readiness.loadingSeen})`,
      );
      redisReady = readiness.ready;
    }
    if (!redisReady) {
      log('Redis failed to start');
      const child = this.procs.redis;
      const childAlive = Boolean(child?.pid) && !child.killed && child.exitCode === null && child.signalCode === null;
      // A readiness timeout is inconclusive: an old Redis build may still be loading a large
      // AOF. Keep the live child's handle so the coordinated shutdown path disposes it
      // instead of killing it here on evidence that does not prove a foreign occupant.
      if (childAlive && readiness?.reason === 'timeout' && !this._memoryFallbackAllowed()) {
        log(
          `Redis readiness inconclusive (timeout) while pid=${child.pid} is alive; keeping the owned child for the shutdown path`,
        );
        throw fail('start_failed');
      }
      if (child && !child.killed) {
        try {
          child.kill();
        } catch {}
      }
      delete this.procs.redis;
      if (this._memoryFallbackAllowed()) {
        this._useMemoryStore('start_failed');
        return;
      }
      throw fail('start_failed');
    }
    await this._checkRedisListener(this.redisPort, redisDataDir);
  }

  /** Memory store is reachable only through an explicit decision, never through a failure branch. */
  _memoryFallbackAllowed() {
    return this.allowMemoryFallback && !resolveDesktopRuntime().instanceRoot;
  }

  /**
   * Evidence the graceful stop path may use when an old Redis build cannot report the
   * spawn marker: the expected data directory plus the bundled executable name. The
   * listener is only stopped after `CONFIG GET dir` and the OS listener table agree, so
   * a foreign listener never receives SHUTDOWN SAVE.
   */
  _ownedRedisStopContext() {
    return {
      expectedDataDir: path.join(this.activeStorageRoot || this._getUserDataDir(), 'data', 'redis'),
      childExecutable: path.join(this.root, '.cat-cafe', 'redis', 'windows', 'redis-server.exe'),
    };
  }

  /** A consent file written by the startup-failure dialog authorizes exactly one launch. */
  _consumeMemoryConsent(userDataDir) {
    const file = consentPath(userDataDir);
    const hadConsent = fs.existsSync(file);
    if (resolveDesktopRuntime().instanceRoot) {
      // The dialog must not offer degradation here; drop any stale consent so a
      // later ordinary launch cannot inherit it.
      if (!hadConsent) return false;
      discardMemoryFallbackConsent(userDataDir);
      log('Discarded memory-store consent: an isolated desktop never degrades');
      return false;
    }
    if (!hadConsent) return false;
    if (!consumeMemoryFallbackConsent(userDataDir)) {
      log('Memory-store consent could not be consumed; refusing degraded start');
      return false;
    }
    this.allowMemoryFallback = true;
    log('Consumed one-launch memory-store consent');
    return true;
  }

  /**
   * Safe mode is single-launch consent (marker file) or an explicit
   * `--safe-mode` argument. It only skips optional API work via env; the
   * ordinary Redis/port startup path and memory-store consent stay unchanged.
   */
  _consumeSafeModeRequest(userDataDir) {
    const requested = consumeSafeModeRequest(userDataDir, process.argv);
    if (requested) this.safeMode = true;
    if (this.safeMode) {
      log('Desktop safe mode enabled: safeMode=true (one launch only; historical data preserved)');
    }
    return requested;
  }

  _useMemoryStore(reason) {
    this.memoryMode = true;
    log(`Memory store enabled by explicit consent (${reason}); data will not survive restart`);
    const notice = 'Redis 不可用，已按你的选择使用临时内存存储（重启后数据不会保留）';
    this.onStatus(notice);
    this.onStartupStage?.(undefined, notice);
    this.onStartupService?.('Redis', 'degraded');
  }

  _testRedisBinary(exe, cwd) {
    try {
      // spawnSync handles quoting correctly on both platforms without shell
      const r = require('node:child_process').spawnSync(exe, ['--version'], {
        cwd,
        timeout: 3000,
        windowsHide: true,
        stdio: 'ignore',
      });
      return r.status === 0;
    } catch (err) {
      log(`Redis binary test error: ${err.message}`);
      return false;
    }
  }

  _commandExists(cmd) {
    return new Promise((resolve) => {
      const which = process.platform === 'win32' ? 'where' : 'which';
      const p = spawn(which, [cmd], { stdio: 'ignore', windowsHide: true });
      p.on('close', (code) => resolve(code === 0));
      p.on('error', () => resolve(false));
    });
  }

  _startNextJs() {
    const webDir = path.join(this.root, 'packages', 'web');
    const nodeExe = resolveNode(this.root) || 'node';
    this._startProcess(
      'web',
      nodeExe,
      [
        resolveExternalNodeEntry('runtime-web-server.js'),
        webDir,
        String(this.frontendPort),
        String(this.apiPort),
        resolveDesktopRuntime().instanceRoot || this.recoveredPorts ? '127.0.0.1' : '0.0.0.0',
      ],
      { cwd: webDir },
    );
  }

  _startProcess(name, cmd, args, opts = {}) {
    this.startupAbort?.signal.throwIfAborted();
    const { instanceRoot, dataRoot, useInstallDataRoot } = resolveDesktopRuntime();
    const inherited = instanceRoot
      ? Object.fromEntries(
          Object.entries(process.env).filter(([key]) =>
            [
              'PATH',
              'PATHEXT',
              'SYSTEMROOT',
              'WINDIR',
              'COMSPEC',
              'PROGRAMFILES',
              'PROGRAMFILES(X86)',
              'PROGRAMDATA',
              'PROCESSOR_ARCHITECTURE',
              'NUMBER_OF_PROCESSORS',
            ].includes(key.toUpperCase()),
          ),
        )
      : process.env;
    const env = {
      ...inherited,
      ...(instanceRoot
        ? {
            CAT_CAFE_DESKTOP_INSTANCE_ROOT: instanceRoot,
            HOME: path.join(instanceRoot, 'home'),
            USERPROFILE: path.join(instanceRoot, 'home'),
            APPDATA: path.join(instanceRoot, 'home', 'AppData', 'Roaming'),
            LOCALAPPDATA: path.join(instanceRoot, 'home', 'AppData', 'Local'),
            TEMP: path.join(instanceRoot, 'temp'),
            TMP: path.join(instanceRoot, 'temp'),
            CODEX_HOME: path.join(instanceRoot, 'home', '.codex'),
            CLAUDE_CONFIG_DIR: path.join(instanceRoot, 'home', '.claude'),
            DSH_HOME: path.join(instanceRoot, 'home', '.dsh'),
            CAT_CAFE_WORKSPACE_ROOT: this._resolveWorkspaceRoot(instanceRoot, instanceRoot, undefined),
            ALLOWED_WORKSPACE_DIRS: this._resolveWorkspaceRoot(instanceRoot, instanceRoot, undefined),
            REDIS_PORT: String(this.redisPort),
            API_SERVER_HOST: '127.0.0.1',
            NODE_ENV: 'production',
          }
        : {}),
      ...(dataRoot
        ? {
            HOME: dataRoot,
            USERPROFILE: dataRoot,
            LOCALAPPDATA: dataRoot,
            CAT_CAFE_DATA_DIR: path.join(dataRoot, '.cat-cafe'),
          }
        : {}),
      API_SERVER_PORT: String(this.apiPort),
      ...(this.recoveredPorts ? { API_SERVER_HOST: '127.0.0.1' } : {}),
      FRONTEND_PORT: String(this.frontendPort),
      NEXT_PUBLIC_API_URL: `http://localhost:${this.apiPort}`,
      ...(instanceRoot || this.frontendPort !== 3003 ? { FRONTEND_URL: `http://localhost:${this.frontendPort}` } : {}),
      PROMPT_DEBUG: '1',
    };

    if (dataRoot) {
      // The install marker selects its workspace and local state independently of the shell.
      for (const key of [
        'CAT_CAFE_CONFIG_ROOT',
        'CAT_CAFE_GLOBAL_CONFIG_ROOT',
        'ALLOWED_WORKSPACE_DIRS',
        'MEMORY_STORE',
        'CAT_CAFE_INVOCATION_REGISTRY',
        'NODE_PATH',
      ]) {
        delete env[key];
      }
    }
    if (IS_WIN) windowsUserPath.mergeWindowsPath(env, this.windowsPath);

    // macOS Electron apps launched from Finder/Dock inherit a minimal PATH
    // (/usr/bin:/bin:/usr/sbin:/sbin) that excludes common CLI install dirs.
    // Augment PATH so CLI detection (command -v claude/codex/...) works.
    if (IS_MAC) {
      const home = os.homedir();
      const extraDirs = [
        '/opt/homebrew/bin', // Homebrew (Apple Silicon)
        '/usr/local/bin', // Homebrew (Intel) / npm global
        path.join(home, '.local', 'bin'), // pipx, cargo, etc.
        '/opt/homebrew/sbin',
        '/usr/local/sbin',
      ];
      const currentPath = env.PATH || '';
      const missing = extraDirs.filter((d) => !currentPath.includes(d));
      if (missing.length > 0) {
        env.PATH = `${currentPath}:${missing.join(':')}`;
      }
    }

    // In packaged desktop mode, scripts/ has no node_modules. Workspace
    // packages like @cat-cafe/shared are only available in the pnpm-deployed
    // packages/api/node_modules. Set NODE_PATH so subprocess scripts
    // (e.g. compile-system-prompt-l0.mjs) can resolve workspace imports.
    const apiNodeModules = path.join(this.root, 'packages', 'api', 'node_modules');
    if (fs.existsSync(apiNodeModules)) {
      const existing = env.NODE_PATH || '';
      if (!existing.includes(apiNodeModules)) {
        env.NODE_PATH = existing ? `${existing}${path.delimiter}${apiNodeModules}` : apiNodeModules;
      }
    }

    if (this.memoryMode) {
      env.MEMORY_STORE = '1';
      // InvocationRegistry deliberately fails closed without Redis unless
      // the degraded mode is explicit. Keep the fallback self-consistent.
      env.CAT_CAFE_INVOCATION_REGISTRY = 'memory';
      delete env.REDIS_URL;
    } else {
      env.REDIS_URL = `redis://localhost:${this.redisPort}`;
    }
    // Safe mode is an explicit per-launch contract; never inherit a stray value
    // from the parent shell when this launch did not ask for it.
    if (!this.safeMode) delete env.CAT_CAFE_SAFE_MODE;

    // Apply API-specific env overrides (writable paths, telemetry salt, etc.)
    if (opts.envOverrides) {
      Object.assign(env, opts.envOverrides);
    }
    if (name === 'api') {
      // Install-owned profiles use their configured native client bindings.
      if (instanceRoot || dataRoot) {
        for (const key of [
          'CLAUDE_CONFIG_DIR',
          'CODEX_HOME',
          'DSH_HOME',
          'KIMI_CODE_HOME',
          'PI_CODING_AGENT_DIR',
          'CAT_CAFE_OPENCODE_DATA_HOME',
          'npm_config_cache',
        ]) {
          delete env[key];
        }
        if (dataRoot) delete env.GEMINI_CLI_HOME;
      }
      const profileRoot = instanceRoot ?? dataRoot;
      if (!profileRoot || useInstallDataRoot) {
        Object.assign(env, resolveDefaultClientHomes(useInstallDataRoot ? process.env : env));
      }
      if (profileRoot) Object.assign(env, readClientHomes(profileRoot));
    }

    log(`[${name}] spawn: ${cmd} ${args.join(' ')}`);
    log(`[${name}] cwd: ${opts.cwd || this.root}`);
    log(`[${name}] env: MEMORY_STORE=${env.MEMORY_STORE || 'unset'}, REDIS_URL=${env.REDIS_URL || 'unset'}`);
    log(`[${name}] env: EVIDENCE_DB=${env.EVIDENCE_DB || 'unset'}, LOG_DIR=${env.LOG_DIR || 'unset'}`);

    const startupId = name === 'api' || name === 'web' ? crypto.randomUUID() : null;
    if (startupId) env.CAT_CAFE_DESKTOP_STARTUP_ID = startupId;
    const proc = spawn(cmd, args, {
      cwd: opts.cwd || this.root,
      env,
      stdio: startupId ? ['pipe', 'pipe', 'pipe', 'ipc'] : 'pipe',
      windowsHide: true,
    });
    if (startupId) startupIds.set(proc, startupId);

    proc.on('error', (err) => {
      this.startupDiagnostics?.record(name, err.message);
      log(`[${name}] spawn error: ${err.message}`);
    });

    proc.on('exit', (code, signal) => {
      this.startupDiagnostics?.exit(name, code, signal);
      log(`[${name}] exited: code=${code} signal=${signal}`);
      if (this.running && this.procs[name] === proc) {
        // The first lost dependency owns this incident; sibling exits only log.
        this.running = false;
        this.onUnexpectedExit({ name, code, signal });
      }
    });

    this.startupDiagnostics?.observeOutput(name, proc.stdout, () => !this.running);
    this.startupDiagnostics?.observeOutput(name, proc.stderr);
    proc.stdout?.on('data', (d) => log(`[${name}] ${d.toString().trim()}`));
    proc.stderr?.on('data', (d) => log(`[${name}] ERR: ${d.toString().trim()}`.slice(0, 500)));

    this.procs[name] = proc;
  }

  _isPortOpen(port, host = '127.0.0.1') {
    return new Promise((resolve) => {
      const sock = new net.Socket();
      sock.setTimeout(300);
      sock.once('connect', () => {
        sock.destroy();
        resolve(true);
      });
      sock.once('error', () => resolve(false));
      sock.once('timeout', () => {
        sock.destroy();
        resolve(false);
      });
      sock.connect(port, host);
    });
  }

  async _waitForHttpReady(port, label, signal = this.startupAbort?.signal) {
    const deadline = Date.now() + MAX_WAIT_MS;
    const proc = this.procs[label.toLowerCase()];
    const startupId = startupIds.get(proc);
    let attempts = 0;
    while (Date.now() < deadline) {
      signal?.throwIfAborted();
      assertStartupProcess(proc, label, port, LOG_FILE);
      attempts++;
      const outcome = await probeStartupResponse('127.0.0.1', port, startupPaths[label], startupId, true);
      signal?.throwIfAborted();
      assertStartupProcess(proc, label, port, LOG_FILE);
      if (outcome === 'foreign' || outcome === 'other-desktop')
        throw occupiedDesktopPorts(
          `${label} ${port}`,
          outcome === 'foreign' ? [label === 'API' ? 'apiPort' : 'frontendPort'] : undefined,
        );
      if (outcome === 'ready') {
        this.timeline.mark(`${label.toLowerCase()}-probe-ready`, { attempts, pid: proc.pid });
        this.onStatus(`${label} ready on port ${port}`);
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
    }
    signal?.throwIfAborted();
    assertStartupProcess(proc, label, port, LOG_FILE);
    throw startupServiceError(label, `${label} did not start within ${MAX_WAIT_MS / 1000}s (HTTP port ${port})`, {
      state: 'timed-out',
      port,
      waitMs: MAX_WAIT_MS,
    });
  }

  async _waitForPortWithFallback(port, label, procName) {
    const deadline = Date.now() + MAX_WAIT_MS;
    const earlyCheckDeadline = Date.now() + REDIS_FALLBACK_PORT_CHECK_MS;
    while (Date.now() < deadline) {
      this.startupAbort?.signal.throwIfAborted();
      const open = await this._isPortOpen(port);
      this.startupAbort?.signal.throwIfAborted();
      if (open) {
        this.onStatus(`${label} ready on port ${port}`);
        return true;
      }
      if (Date.now() < earlyCheckDeadline) {
        const proc = this.procs[procName];
        if (proc && proc.exitCode !== null) {
          log(`[${label}] process exited early with code ${proc.exitCode}`);
          return false;
        }
      }
      await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
    }
    log(`[${label}] timeout after ${MAX_WAIT_MS / 1000}s`);
    return false;
  }

  async stopAll({ verifyExit = false, graceful = false } = {}) {
    this.running = false;
    this.startupAbort?.abort(new Error('Desktop startup cancelled'));
    const KILL_TIMEOUT_MS = 5000;
    const entries = Object.entries(this.procs);
    // API shutdown still writes to Redis (audit, plugin teardown and leases).
    // Drain its consumers before terminating their persistence dependency.
    const groups = [entries.filter(([name]) => name !== 'redis'), entries.filter(([name]) => name === 'redis')];

    for (const group of groups) {
      const killPromises = [];
      const closing = [];
      for (const [name, proc] of group) {
        if (!proc) continue;
        // Skip children that already exited on their own — their PID may have
        // been reused by Windows, so taskkill could hit an unrelated process.
        if (proc.exitCode !== null || proc.signalCode !== null) {
          log(`[desktop] ${name} already exited (code=${proc.exitCode}), skipping`);
          continue;
        }
        if (graceful) {
          closing.push(proc);
          killPromises.push(
            requestOwnedServiceStop(
              name,
              proc,
              startupIds.get(proc),
              this.redisPort,
              name === 'redis' ? this._ownedRedisStopContext() : undefined,
            ),
          );
          continue;
        }
        // killed records a sent signal, not a completed exit. Observe an
        // already-signalled child without sending another signal to its PID.
        if (proc.killed) {
          killPromises.push(this._waitForProcessExit(proc, KILL_TIMEOUT_MS));
          continue;
        }
        log(`[desktop] stopping ${name} (pid=${proc.pid})...`);

        killPromises.push(this._killProcessTree(name, proc, KILL_TIMEOUT_MS));
      }
      const results = await Promise.allSettled(killPromises);
      if (graceful && results.some((result) => result.status === 'rejected')) return false;
      if (verifyExit) {
        const exits = await Promise.all(
          group
            .filter(([, proc]) => proc)
            .map(([, proc]) => this._waitForProcessExit(proc, graceful ? 20000 : KILL_TIMEOUT_MS)),
        );
        if (exits.includes(false)) {
          if (!graceful) await this._stopPluginNetworkBridge();
          return false;
        }
        if (closing.some((proc) => proc.exitCode !== 0)) return false;
      }
    }
    this.procs = {};
    await this._stopPluginNetworkBridge();
    return true;
  }

  _waitForProcessExit(proc, timeoutMs) {
    if (proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve(true);
    return new Promise((resolve) => {
      const onExit = () => {
        clearTimeout(timer);
        resolve(true);
      };
      const timer = setTimeout(() => {
        proc.removeListener('exit', onExit);
        resolve(false);
      }, timeoutMs);
      proc.once('exit', onExit);
    });
  }

  async _killProcessTree(name, proc, timeoutMs) {
    if (!proc.pid) {
      log(`[${name}] no pid — skipping`);
      return;
    }

    if (IS_WIN) {
      // On Windows, proc.kill('SIGTERM') only kills the direct child process.
      // Child processes spawned by it (e.g., cmd.exe → node, or node → workers)
      // become orphans. Use taskkill /T (tree) /F (force) to kill the entire
      // process tree rooted at the PID.
      try {
        execSync(`taskkill /PID ${proc.pid} /T /F`, {
          timeout: timeoutMs,
          windowsHide: true,
          stdio: 'ignore',
        });
        log(`[${name}] process tree killed via taskkill`);
      } catch (err) {
        // taskkill exits non-zero if the process is already gone — that's fine
        log(`[${name}] taskkill: ${err.message}`);
      }
      return;
    }

    // macOS/Linux: SIGTERM first, then SIGKILL after timeout
    proc.kill('SIGTERM');

    const exited = await this._waitForProcessExit(proc, timeoutMs);

    if (!exited) {
      log(`[${name}] did not exit after SIGTERM, sending SIGKILL`);
      try {
        proc.kill('SIGKILL');
      } catch {}
    }
  }
}

// Expose data root for main.js — single source of truth for userData path.
ServiceManager.USER_DATA_DIR = USER_DATA_DIR;
ServiceManager.desktopLogRetention = {
  getDays: logRetentionPreference.getDays,
  setDays(days) {
    if (!logRetentionPreference.setDays(days)) return false;
    log(`[desktop] Log retention set to ${days} days`);
    return true;
  },
};
module.exports = ServiceManager;
