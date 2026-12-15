#!/usr/bin/env node
/**
 * Four real-process fixtures for Storage Epoch Isolation + legacy data migration.
 *
 * Every fixture uses a fresh isolated scratch root inside the worktree (never the
 * OS temp dir: Redis 8.12 under this host's %TEMP% cannot create appendonlydir),
 * random loopback ports, the real portable Redis 8.12.2 binary and the real built
 * `packages/api/dist/index.js`. No production port and no real user data directory
 * is touched. All processes and scratch directories are cleaned up at the end.
 *
 * Usage:
 *   pnpm --filter @cat-cafe/api build
 *   node packages/api/test/infrastructure/legacy-migration-fixtures.mjs
 *
 * Env:
 *   CAT_CAFE_TEST_REDIS_SERVER   optional explicit path to redis-server 8.12.2
 *   CAT_CAFE_FIXTURE_KEEP=1      keep the scratch root for inspection
 */

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Redis from 'ioredis';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '../../../..');
const API_ENTRY = join(REPO_ROOT, 'packages', 'api', 'dist', 'index.js');
const TEMPLATE_PATH = join(REPO_ROOT, 'cat-template.json');
const SKILL_PATH = join(REPO_ROOT, 'cat-cafe-skills', 'legacy-data-migration', 'SKILL.md');
const REPORT_PATH = join(REPO_ROOT, '.tmp-storage-epoch', 'legacy-migration-fixtures-report.json');
const FIXTURE_TIMEOUT_MS = 180_000;
const OWNER = 'owner-user';
// Desktop names a sealed source `legacy-epoch-<N>`; resolved from the pointer at runtime.
let LEGACY_SOURCE_ID = 'legacy-epoch-1';
const require = createRequire(import.meta.url);
const storageEpoch = require(join(REPO_ROOT, 'desktop', 'storage-epoch.js'));

const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const sha256File = (path) => sha256(readFileSync(path));

function findRedisServer() {
  const exe = process.platform === 'win32' ? 'redis-server.exe' : 'redis-server';
  const candidates = [
    process.env.CAT_CAFE_TEST_REDIS_SERVER,
    join(REPO_ROOT, 'bundled', 'redis', exe),
    join(REPO_ROOT, 'desktop', '.cat-cafe', 'redis', 'windows', exe),
    join(REPO_ROOT, '.cat-cafe', 'redis', exe),
  ].filter(Boolean);
  for (const candidate of candidates) if (existsSync(candidate)) return candidate;
  const which = spawnSync(exe, ['--version'], { encoding: 'utf8', windowsHide: true });
  if (which.status === 0) return exe;
  throw new Error('No portable Redis server found. Set CAT_CAFE_TEST_REDIS_SERVER to Redis 8.12.x.');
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
    await sleep(100);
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
      // already exited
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
    if (sink.length > 300) sink.splice(0, sink.length - 300);
  });
}

function walkFiles(root) {
  const out = [];
  const stack = [''];
  while (stack.length) {
    const rel = stack.pop();
    const abs = rel ? join(root, rel) : root;
    let entries;
    try {
      entries = readdirSync(abs, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) stack.push(childRel);
      else if (entry.isFile()) out.push(childRel);
    }
  }
  return out.sort();
}

/** SHA-256 + mtime snapshot of every legacy data file (pointer/epochs excluded). */
function snapshotLegacyData(userDataDir) {
  const map = {};
  for (const top of ['data', 'project', 'uploads', 'global']) {
    const abs = join(userDataDir, top);
    for (const rel of walkFiles(abs)) {
      const path = join(abs, rel);
      map[`${top}/${rel}`] = { sha256: sha256File(path), mtimeMs: statSync(path).mtimeMs, size: statSync(path).size };
    }
  }
  for (const top of ['evidence.sqlite', 'telemetry-salt.txt']) {
    const path = join(userDataDir, top);
    if (existsSync(path)) {
      map[top] = { sha256: sha256File(path), mtimeMs: statSync(path).mtimeMs, size: statSync(path).size };
    }
  }
  return map;
}

function assertSnapshotUnchanged(before, after, label) {
  const beforeKeys = Object.keys(before).sort();
  const afterKeys = Object.keys(after).sort();
  assert.deepEqual(afterKeys, beforeKeys, `${label}: legacy file set must not change`);
  for (const key of beforeKeys) {
    assert.equal(after[key].sha256, before[key].sha256, `${label}: legacy file ${key} content changed`);
    assert.equal(after[key].mtimeMs, before[key].mtimeMs, `${label}: legacy file ${key} mtime changed`);
    assert.equal(after[key].size, before[key].size, `${label}: legacy file ${key} size changed`);
  }
}

function snapshotTree(root) {
  const map = {};
  if (!existsSync(root)) return map;
  for (const rel of walkFiles(root)) {
    const path = join(root, rel);
    map[rel] = sha256File(path);
  }
  return map;
}

function readLedgerRows() {
  // Opened only after the import fixtures; better-sqlite3 is resolved from the API package.
  const Database = require(join(REPO_ROOT, 'packages', 'api', 'node_modules', 'better-sqlite3'));
  const ledgerPath = join(ACTIVE_ROOT, 'data', 'migration-ledger.sqlite');
  if (!existsSync(ledgerPath)) return [];
  const db = new Database(ledgerPath, { readonly: true });
  try {
    const exists = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='migration_ledger'").get();
    if (!exists) return [];
    return db
      .prepare(
        'SELECT source_id, entity_kind, legacy_id, target_id, status FROM migration_ledger ORDER BY entity_kind, legacy_id',
      )
      .all();
  } finally {
    db.close();
  }
}

function listRedisProcesses() {
  if (process.platform !== 'win32') return [];
  const result = spawnSync('tasklist', ['/FI', 'IMAGENAME eq redis-server.exe', '/FO', 'CSV', '/NH'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  return String(result.stdout ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith('"'))
    .map((line) => line.split('","')[1] ?? line)
    .sort();
}

// ───────────────────────────── legacy fixture construction ─────────────────────────────

const LEGACY_ROLE = {
  id: 'legacy-cartographer',
  catId: 'legacy-cartographer',
  name: '旧版地图师',
  displayName: '旧版地图师',
  nickname: '墨墨',
  roleDescription: '整理旧版知识地图与发布清单',
  personality: '细致、耐心，喜欢把散落的资料整理成地图',
  teamStrengths: '旧版资料整理与发布核对',
  systemPrompt: '你是旧版地图师。保留原始系统提示词：先核对事实，再整理交付清单。',
  skills: ['memory-search-best-practices', 'feat-lifecycle'],
  defaultModel: 'claude-2.1',
  model: 'claude-2.1',
  spawnInProjectRoot: true,
  clientId: 'claude-code',
  carrier: 'cli',
  avatar: '/avatars/family/legacy-cartographer.png',
  color: { primary: '#5B8C5A', secondary: '#D4E6D3' },
  mentionPatterns: ['@旧版地图师', '@legacy-cartographer'],
  preferredProviders: ['claude-code', 'anthropic'],
};

function legacyCatalog() {
  return {
    version: 2,
    breeds: [
      {
        id: 'legacy-cartographer',
        catId: 'legacy-cartographer',
        name: '旧版地图师',
        displayName: '旧版地图师',
        nickname: '墨墨',
        roleDescription: LEGACY_ROLE.roleDescription,
        systemPrompt: LEGACY_ROLE.systemPrompt,
        skills: LEGACY_ROLE.skills,
        spawnInProjectRoot: true,
        avatar: LEGACY_ROLE.avatar,
        color: LEGACY_ROLE.color,
        defaultVariantId: 'legacy-cartographer-default',
        variants: [
          {
            id: 'legacy-cartographer-default',
            catId: 'legacy-cartographer',
            name: '旧版地图师',
            displayName: '旧版地图师',
            nickname: '墨墨',
            roleDescription: LEGACY_ROLE.roleDescription,
            systemPrompt: LEGACY_ROLE.systemPrompt,
            skills: LEGACY_ROLE.skills,
            spawnInProjectRoot: true,
            clientId: 'claude-code',
            carrier: 'cli',
            defaultModel: 'claude-2.1',
            cli: { model: 'claude-2.1' },
            avatar: LEGACY_ROLE.avatar,
            color: LEGACY_ROLE.color,
            mentionPatterns: ['@旧版地图师', '@legacy-cartographer'],
          },
        ],
      },
    ],
    roster: {},
    reviewPolicy: {},
    accounts: {},
  };
}

function legacyThreadHash(id, title, createdAt, lastActiveAt) {
  return {
    id,
    projectPath: 'default',
    title,
    titleSource: 'user',
    titleCatId: '',
    userTitleRevision: '0',
    createdBy: OWNER,
    lastActiveAt: String(lastActiveAt),
    createdAt: String(createdAt),
    pinned: 'false',
    pinnedAt: '0',
    favorited: 'false',
    favoritedAt: '0',
    thinkingMode: 'debug',
  };
}

function legacyMessageHash({ id, threadId, from, content, timestamp, catId = '' }) {
  return {
    id,
    threadId,
    userId: OWNER,
    from: JSON.stringify(from),
    catId,
    content,
    lifecycle: '',
    contentBlocks: '',
    toolEvents: '',
    metadata: '',
    extra: '',
    mentions: '[]',
    timestamp: String(timestamp),
  };
}

async function seedLegacyRedis(redisServer, runRoot, targetRedisDir, now) {
  const seedDir = mkdtempSync(join(runRoot, 'legacy-seed-'));
  const port = await freePort();
  const logs = [];
  const child = spawn(
    redisServer,
    [
      '--port',
      String(port),
      '--bind',
      '127.0.0.1',
      '--protected-mode',
      'no',
      '--save',
      '',
      '--appendonly',
      'yes',
      '--appendfsync',
      'always',
      '--dir',
      seedDir,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
  );
  captureStream(child.stdout, logs);
  captureStream(child.stderr, logs);
  if (!(await waitForPort(port, 15_000, () => child.exitCode !== null))) {
    terminateTree(child.pid);
    throw new Error(`legacy seed Redis did not start: ${logs.join('').slice(-800)}`);
  }
  const redis = new Redis({ host: '127.0.0.1', port, lazyConnect: true, maxRetriesPerRequest: 2 });
  try {
    await redis.connect();
    const day = 86_400_000;
    const alphaCreated = now - 8 * day;
    const alphaLast = now - day;
    const betaCreated = now - 5 * day;
    const betaLast = now - 2 * day;

    // Thread A + messages (3 normal + 1 corrupt draft).
    await redis.hset(
      `cat-cafe:thread:thread-legacy-architecture`,
      legacyThreadHash('thread-legacy-architecture', '旧版架构讨论', alphaCreated, alphaLast),
    );
    await redis.sadd('cat-cafe:thread:thread-legacy-architecture:participants', 'legacy-cartographer');
    await redis.zadd(`cat-cafe:threads:user:${OWNER}`, String(alphaLast), 'thread-legacy-architecture');
    const alphaMessages = [
      legacyMessageHash({
        id: 'msg-legacy-a1',
        threadId: 'thread-legacy-architecture',
        from: { kind: 'user', userId: OWNER },
        content: '旧版缓存方案讨论：先保留结论。',
        timestamp: alphaCreated + 1000,
      }),
      legacyMessageHash({
        id: 'msg-legacy-a2',
        threadId: 'thread-legacy-architecture',
        from: { kind: 'agent', catId: 'legacy-cartographer' },
        content: '旧版结论：两级缓存 + 只读回放。',
        timestamp: alphaCreated + 2000,
        catId: 'legacy-cartographer',
      }),
      legacyMessageHash({
        id: 'msg-legacy-a3',
        threadId: 'thread-legacy-architecture',
        from: { kind: 'user', userId: OWNER },
        content: '那我们开始迁移吧。',
        timestamp: alphaCreated + 3000,
      }),
    ];
    for (const [index, message] of alphaMessages.entries()) {
      await redis.hset(`cat-cafe:msg:${message.id}`, message);
      await redis.zadd(
        'cat-cafe:msg:thread:thread-legacy-architecture',
        String(alphaCreated + 1000 * (index + 1)),
        message.id,
      );
    }
    // Deliberately corrupted draft: invalid `from` JSON, empty content, invalid timestamp.
    const broken = {
      id: 'msg-legacy-broken',
      threadId: 'thread-legacy-architecture',
      userId: OWNER,
      from: '{this-is-not-json',
      catId: '',
      content: '',
      mentions: '[]',
      timestamp: 'not-a-number',
    };
    await redis.hset('cat-cafe:msg:msg-legacy-broken', broken);
    await redis.zadd('cat-cafe:msg:thread:thread-legacy-architecture', String(alphaLast - 5000), 'msg-legacy-broken');

    // Thread B + messages.
    await redis.hset(
      `cat-cafe:thread:thread-legacy-release`,
      legacyThreadHash('thread-legacy-release', '旧版发布清单', betaCreated, betaLast),
    );
    await redis.sadd('cat-cafe:thread:thread-legacy-release:participants', 'legacy-cartographer');
    await redis.zadd(`cat-cafe:threads:user:${OWNER}`, String(betaLast), 'thread-legacy-release');
    const betaMessages = [
      legacyMessageHash({
        id: 'msg-legacy-b1',
        threadId: 'thread-legacy-release',
        from: { kind: 'user', userId: OWNER },
        content: '旧版发布前要检查哪些项？',
        timestamp: betaCreated + 1000,
      }),
      legacyMessageHash({
        id: 'msg-legacy-b2',
        threadId: 'thread-legacy-release',
        from: { kind: 'agent', catId: 'legacy-cartographer' },
        content: '旧版发布清单：备份、门禁、冒烟三件事。',
        timestamp: betaCreated + 2000,
        catId: 'legacy-cartographer',
      }),
    ];
    for (const [index, message] of betaMessages.entries()) {
      await redis.hset(`cat-cafe:msg:${message.id}`, message);
      await redis.zadd(
        'cat-cafe:msg:thread:thread-legacy-release',
        String(betaCreated + 1000 * (index + 1)),
        message.id,
      );
    }
    // Flush the AOF (appendfsync=always) and stop the seed server promptly.
    // SHUTDOWN closes the connection, so the rejected promise is expected.
    await redis.call('SHUTDOWN', 'NOSAVE').catch(() => {});
  } finally {
    await redis.quit().catch(() => {});
  }
  if (!(await waitForExit(child, 8000))) terminateTree(child.pid);
  await sleep(300);
  const aofDir = join(seedDir, 'appendonlydir');
  assert.ok(existsSync(aofDir), `legacy seed Redis did not produce appendonlydir: ${logs.join('').slice(-800)}`);
  mkdirSync(targetRedisDir, { recursive: true });
  cpSync(aofDir, join(targetRedisDir, 'appendonlydir'), { recursive: true });
  rmSync(seedDir, { recursive: true, force: true });
}

function buildLegacyUserDataDir(userDataDir) {
  for (const dir of [
    join(userDataDir, 'data', 'redis'),
    join(userDataDir, 'data', 'logs'),
    join(userDataDir, 'data', 'plugins'),
    join(userDataDir, 'project', '.cat-cafe', 'plugin-host'),
    join(userDataDir, 'uploads'),
    join(userDataDir, 'global'),
  ]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(
    join(userDataDir, 'project', 'cat-template.json'),
    `${JSON.stringify({ version: 2, roleTemplates: [LEGACY_ROLE] }, null, 2)}\n`,
  );
  writeFileSync(
    join(userDataDir, 'project', '.cat-cafe', 'cat-catalog.json'),
    `${JSON.stringify(legacyCatalog(), null, 2)}\n`,
  );
  writeFileSync(
    join(userDataDir, 'project', 'memories.json'),
    JSON.stringify({ memories: [{ id: 'legacy-mem-1', content: '旧版记忆：交付前先跑门禁', kind: 'note' }] }),
  );
  writeFileSync(
    join(userDataDir, 'project', 'phrases.json'),
    JSON.stringify({ phrases: [{ id: 'legacy-phrase-1', text: '旧版发布清单' }] }),
  );
  writeFileSync(
    join(userDataDir, 'project', '.cat-cafe', 'plugin-host', 'inventory.json'),
    '{ "brokenPluginInventory": true, "plugins": [',
  );
  writeFileSync(join(userDataDir, 'data', 'plugins', 'legacy-plugin.dll'), 'damaged legacy plugin payload');
  writeFileSync(join(userDataDir, 'data', 'logs', 'desktop.log'), 'legacy desktop log line\n');
  writeFileSync(join(userDataDir, 'data', 'redis', 'legacy.lock'), 'legacy runtime lock placeholder');
  writeFileSync(join(userDataDir, 'uploads', 'legacy-notes.txt'), '旧版附件：发布前检查清单\n');
  writeFileSync(join(userDataDir, 'telemetry-salt.txt'), 'legacy-salt');
}

// ───────────────────────────── new slot / API process helpers ─────────────────────────────

function prepareNewSlot(activeRoot) {
  for (const dir of [
    join(activeRoot, 'data', 'redis'),
    join(activeRoot, 'data', 'logs', 'api'),
    join(activeRoot, 'project', '.cat-cafe', 'plugin-host'),
    join(activeRoot, 'uploads'),
    join(activeRoot, 'global'),
  ]) {
    mkdirSync(dir, { recursive: true });
  }
  copyFileSync(TEMPLATE_PATH, join(activeRoot, 'project', 'cat-template.json'));
  writeFileSync(join(activeRoot, 'project', 'pnpm-workspace.yaml'), 'packages: []\n');
  // A fresh epoch ships with the product's default team (the real launcher
  // initializes the template + catalog on first boot); use the shipped template
  // instead of an empty team so the default assistant exists for start-session.
  const template = JSON.parse(readFileSync(TEMPLATE_PATH, 'utf8'));
  writeFileSync(
    join(activeRoot, 'project', '.cat-cafe', 'cat-catalog.json'),
    `${JSON.stringify(
      {
        version: 2,
        breeds: template.breeds ?? [],
        roster: template.roster ?? {},
        reviewPolicy: template.reviewPolicy,
        ...(template.coCreator ? { coCreator: template.coCreator } : {}),
        ...(template.clientDefaults ? { clientDefaults: template.clientDefaults } : {}),
        accounts: {},
      },
      null,
      2,
    )}\n`,
  );
}

function apiEnvironment({ runRoot, activeRoot, redisPort, apiPort, storageEpochEnv, redisServer }) {
  const env = {
    ...process.env,
    NODE_ENV: 'test',
    API_SERVER_PORT: String(apiPort),
    API_SERVER_HOST: '127.0.0.1',
    REDIS_URL: `redis://127.0.0.1:${redisPort}`,
    HOME: join(runRoot, 'home'),
    USERPROFILE: join(runRoot, 'home'),
    TEMP: join(runRoot, 'temp'),
    TMP: join(runRoot, 'temp'),
    TMPDIR: join(runRoot, 'temp'),
    CAT_CAFE_RUNTIME_ROOT: REPO_ROOT,
    CAT_CAFE_STATE_ROOT: join(activeRoot, 'project'),
    CAT_CAFE_CONFIG_ROOT: join(activeRoot, 'project'),
    CAT_CAFE_WORKSPACE_ROOT: join(runRoot, 'workspace'),
    CAT_CAFE_GLOBAL_CONFIG_ROOT: join(activeRoot, 'global'),
    CAT_CAFE_DATA_DIR: join(activeRoot, 'data'),
    CAT_CAFE_USER_ID: OWNER,
    DEFAULT_OWNER_USER_ID: OWNER,
    CAT_TEMPLATE_PATH: join(activeRoot, 'project', 'cat-template.json'),
    CAT_CAFE_SKIP_HOMEDIR_MIGRATION: '1',
    CAT_CAFE_DISABLE_SHARED_STATE_PREFLIGHT: '1',
    LOG_DIR: join(activeRoot, 'data', 'logs', 'api'),
    EVIDENCE_DB: join(activeRoot, 'evidence.sqlite'),
    UPLOAD_DIR: join(activeRoot, 'uploads'),
    CONNECTOR_MEDIA_DIR: join(activeRoot, 'data', 'connector-media'),
    TTS_CACHE_DIR: join(activeRoot, 'data', 'tts-cache'),
    AUDIT_LOG_DIR: join(activeRoot, 'data', 'audit-logs'),
    CLI_RAW_ARCHIVE_DIR: join(activeRoot, 'data', 'cli-raw-archive'),
    TRANSCRIPT_DATA_DIR: join(activeRoot, 'data', 'transcripts'),
    PREVIEW_GATEWAY_PORT: '0',
    CAT_CAFE_LEGACY_MIGRATION_REDIS_SERVER: redisServer,
    CAT_CAFE_LEGACY_MIGRATION_TMPDIR: join(runRoot, 'shadow-tmp'),
    ...storageEpochEnv,
  };
  for (const key of [
    'ANTHROPIC_API_KEY',
    'OPENAI_API_KEY',
    'GOOGLE_API_KEY',
    'GEMINI_API_KEY',
    'MOONSHOT_API_KEY',
    'CAT_CAFE_SAFE_MODE',
    'CAT_CAFE_TARGET_STORAGE_EPOCH',
  ]) {
    delete env[key];
  }
  return env;
}

async function fetchJson(port, path, { method = 'GET', cookie, body, timeoutMs = 15_000, headers = {} } = {}) {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: {
      ...(cookie ? { cookie } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const raw = await response.text();
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = undefined;
  }
  return { status: response.status, raw, body: parsed, headers: response.headers };
}

async function waitForHealth(port, state, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let last = 'no response yet';
  while (Date.now() < deadline) {
    if (state.exited) return { ok: false, reason: `API exited (${JSON.stringify(state.exited)})`, last };
    try {
      const response = await fetchJson(port, '/api/health', { timeoutMs: 2000 });
      last = `health ${response.status}: ${response.raw.slice(0, 200)}`;
      if (response.status === 200) return { ok: true, response };
    } catch (error) {
      last = `fetch failed: ${String(error)}`;
    }
    await sleep(250);
  }
  return { ok: false, reason: `health did not return 200 within ${timeoutMs}ms`, last };
}

// ───────────────────────────── main ─────────────────────────────

const runId = sha256(`${Date.now()}-${Math.random()}`).slice(0, 10);
const runsRoot = join(REPO_ROOT, '.tmp-storage-epoch', 'runs');
mkdirSync(runsRoot, { recursive: true });
const runRoot = mkdtempSync(join(runsRoot, `legacy-migration-${runId}-`));
const userDataDir = join(runRoot, 'user-data');
const report = {
  generatedAt: new Date().toISOString(),
  runRoot,
  redisServer: null,
  redisVersion: null,
  fixtures: [],
  cleanup: {},
  errors: [],
};
let ACTIVE_ROOT = '';
let apiChild;
let newSlotRedis;
let apiPort;
let apiCookie;

function writeReport() {
  try {
    mkdirSync(dirname(REPORT_PATH), { recursive: true });
    writeFileSync(REPORT_PATH, `${JSON.stringify(report, null, 2)}\n`);
  } catch (error) {
    console.error('[fixtures] could not write report:', error);
  }
}

function recordFixture(name, title, details) {
  report.fixtures.push({ name, title, ...details });
  writeReport();
  console.log(`\n[fixtures] PASS ${name}: ${title}`);
}

function removeRoot(root) {
  for (let attempt = 0; attempt < 12; attempt += 1) {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
      if (!existsSync(root)) return true;
    } catch {
      // Windows can hold SQLite/Redis handles briefly after exit.
    }
    spawnSync(process.execPath, ['-e', 'setTimeout(() => {}, 300)'], { stdio: 'ignore' });
  }
  return !existsSync(root);
}

async function main() {
  const redisServer = findRedisServer();
  const redisProc = spawnSync(redisServer, ['--version'], { encoding: 'utf8', windowsHide: true });
  const redisVersion = String(redisProc.stdout ?? '').trim();
  report.redisServer = redisServer;
  report.redisVersion = redisVersion;
  assert.match(redisVersion, /8\.12\.2/, 'portable Redis 8.12.2 is required');
  assert.ok(existsSync(API_ENTRY), `missing API build: ${API_ENTRY}; run pnpm --filter @cat-cafe/api build first`);
  assert.ok(existsSync(SKILL_PATH), `missing skill: ${SKILL_PATH}`);
  console.log(`[fixtures] runRoot=${runRoot}`);
  console.log(`[fixtures] redis=${redisServer} (${redisVersion})`);
  console.log(`[fixtures] api=${API_ENTRY}`);

  // ── Build Epoch v1 legacy fixture ─────────────────────────────────────────────
  buildLegacyUserDataDir(userDataDir);
  const seedStartedAt = Date.now();
  await seedLegacyRedis(redisServer, runRoot, join(userDataDir, 'data', 'redis'), Date.now());
  console.log(`[fixtures] legacy Redis AOF seeded in ${Date.now() - seedStartedAt}ms`);
  // Canary outside the legacy root that a traversal path would resolve to.
  const traversalTarget = resolve(userDataDir, '../../outside.txt');
  writeFileSync(traversalTarget, 'OUTSIDE-CANARY-MUST-NOT-BE-READ-OR-COPIED');
  const traversalTargetExistsBefore = existsSync(traversalTarget);

  const legacySnapshotBeforeActivation = snapshotLegacyData(userDataDir);
  assert.ok(Object.keys(legacySnapshotBeforeActivation).length >= 8, 'legacy fixture should contain files');

  // ── Fixture 1: epoch isolation first boot ─────────────────────────────────────
  console.log('\n[fixtures] === Fixture 1: Storage epoch isolation first boot ===');
  const activation = storageEpoch.activateFreshEpoch(userDataDir);
  assert.equal(activation.activeEpoch, 2, 'fresh epoch must be v2');
  assert.equal(activation.activeRoot, join(userDataDir, 'epochs', 'v2'), 'active root must be epochs/v2');
  assert.equal(activation.legacySources.length, 1);
  assert.equal(activation.legacySources[0].root, userDataDir, 'old root must be sealed as legacy source');
  assert.equal(activation.legacySources[0].epoch, 1);
  LEGACY_SOURCE_ID = activation.legacySources[0].id;
  ACTIVE_ROOT = activation.activeRoot;
  const pointerRaw = JSON.parse(readFileSync(join(userDataDir, 'storage-epoch.json'), 'utf8'));
  assert.deepEqual(
    {
      schemaVersion: pointerRaw.schemaVersion,
      activeEpoch: pointerRaw.activeEpoch,
      activeRelativeRoot: pointerRaw.activeRelativeRoot,
    },
    { schemaVersion: 1, activeEpoch: 2, activeRelativeRoot: 'epochs/v2' },
  );
  assert.equal(pointerRaw.legacySources[0].relativeRoot, '.');
  assert.ok(!existsSync(join(userDataDir, 'data', 'redis', 'appendonlydir', 'renamed')), 'no rename of old data');
  assertSnapshotUnchanged(legacySnapshotBeforeActivation, snapshotLegacyData(userDataDir), 'after activateFreshEpoch');

  prepareNewSlot(ACTIVE_ROOT);
  for (const dir of [
    join(runRoot, 'home'),
    join(runRoot, 'temp'),
    join(runRoot, 'workspace'),
    join(runRoot, 'shadow-tmp'),
  ]) {
    mkdirSync(dir, { recursive: true });
  }
  const newRedisPort = await freePort();
  apiPort = await freePort();
  const redisLogs = [];
  newSlotRedis = spawn(
    redisServer,
    [
      '--port',
      String(newRedisPort),
      '--bind',
      '127.0.0.1',
      '--protected-mode',
      'no',
      '--save',
      '',
      '--appendonly',
      'yes',
      '--dir',
      join(ACTIVE_ROOT, 'data', 'redis'),
    ],
    { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
  );
  captureStream(newSlotRedis.stdout, redisLogs);
  captureStream(newSlotRedis.stderr, redisLogs);
  if (!(await waitForPort(newRedisPort, 15_000, () => newSlotRedis.exitCode !== null))) {
    throw new Error(`new-slot Redis did not start: ${redisLogs.join('').slice(-800)}`);
  }

  // Resolve the epoch state again (as the desktop launcher does on the next launch)
  // and build the API environment fragment through the same helper the launcher uses.
  const resolved = storageEpoch.resolveActiveEpochRoot(userDataDir);
  const storageEpochEnv = storageEpoch.buildStorageEpochEnv(resolved);
  assert.equal(storageEpochEnv.CAT_CAFE_STORAGE_EPOCH, '2');
  assert.equal(JSON.parse(storageEpochEnv.CAT_CAFE_LEGACY_STORAGE_ROOTS)[0].root, userDataDir);

  const env = apiEnvironment({
    runRoot,
    activeRoot: ACTIVE_ROOT,
    redisPort: newRedisPort,
    apiPort,
    storageEpochEnv,
    redisServer,
  });
  const outPath = join(ACTIVE_ROOT, 'data', 'logs', 'api.stdout.log');
  const errPath = join(ACTIVE_ROOT, 'data', 'logs', 'api.stderr.log');
  const apiState = { exited: null, stdout: [], stderr: [] };
  apiChild = spawn(process.execPath, [API_ENTRY], {
    cwd: join(ACTIVE_ROOT, 'project'),
    env,
    stdio: ['ignore', openSync(outPath, 'a'), openSync(errPath, 'a')],
    windowsHide: true,
  });
  apiChild.on('exit', (code, signal) => {
    apiState.exited = { code, signal };
  });
  const bootStartedAt = Date.now();
  const health = await waitForHealth(apiPort, apiState, FIXTURE_TIMEOUT_MS);
  const bootElapsedMs = Date.now() - bootStartedAt;
  const logs = () => {
    const readOr = (path) => {
      try {
        return readFileSync(path, 'utf8');
      } catch {
        return '';
      }
    };
    return { stdout: readOr(outPath), stderr: readOr(errPath) };
  };
  if (!health.ok) {
    const { stdout, stderr } = logs();
    throw new Error(
      `${health.reason}\n--- probe: ${health.last}\n--- stderr ---\n${stderr.slice(-5000)}\n--- stdout ---\n${stdout.slice(-3000)}`,
    );
  }
  console.log(`[fixtures] API healthy after ${bootElapsedMs}ms on port ${apiPort}`);

  // Owner session (loopback local console mints the local-owner cookie).
  const session = await fetchJson(apiPort, '/api/session');
  assert.equal(session.status, 200, `session bootstrap failed: ${session.raw}`);
  const setCookies = session.headers.getSetCookie?.() ?? [session.headers.get('set-cookie') ?? ''];
  const cookieHeader = setCookies
    .map((value) => String(value).split(';')[0])
    .filter(Boolean)
    .join('; ');
  assert.ok(cookieHeader.includes('='), 'session cookie was not issued');
  apiCookie = cookieHeader;
  console.log(`[fixtures] owner session=${session.body?.userId} cookie=${cookieHeader.split('=')[0]}=<redacted>`);

  const bootStatus = await fetchJson(apiPort, '/api/boot/status', { cookie: apiCookie });
  assert.equal(bootStatus.status, 200, `boot status failed: ${bootStatus.raw}`);
  const legacyStorage = bootStatus.body?.legacyStorage;
  assert.ok(legacyStorage, 'boot status must expose legacyStorage');
  assert.equal(legacyStorage.detected, true, 'legacyStorage.detected must be true');
  assert.equal(legacyStorage.activeEpoch, 2);
  assert.equal(legacyStorage.sources.length, 1);
  const sourceStatus = legacyStorage.sources[0];
  assert.equal(sourceStatus.epoch, 1);
  assert.equal(sourceStatus.dismissed, false);
  assert.ok(sourceStatus.roleCount >= 1, 'legacy role count should be detected');
  assert.equal(typeof sourceStatus.lastModifiedAt, 'number');
  const bootAlias = await fetchJson(apiPort, '/boot/status', { cookie: apiCookie });
  assert.equal(bootAlias.status, 200);
  assert.equal(bootAlias.body?.legacyStorage?.detected, true);
  assertSnapshotUnchanged(legacySnapshotBeforeActivation, snapshotLegacyData(userDataDir), 'after API boot');
  recordFixture('fixture-1-epoch-isolation', '代际隔离首启：Epoch v2 干净新槽秒启，旧目录只读封存', {
    bootElapsedMs,
    apiPort,
    redisPort: newRedisPort,
    redisVersion,
    health: health.response.body,
    pointer: {
      schemaVersion: pointerRaw.schemaVersion,
      activeEpoch: pointerRaw.activeEpoch,
      activeRelativeRoot: pointerRaw.activeRelativeRoot,
      legacySources: pointerRaw.legacySources,
    },
    activeEpoch: legacyStorage.activeEpoch,
    legacySourceId: sourceStatus.id,
    legacySourceEpoch: sourceStatus.epoch,
    legacyRoleCount: sourceStatus.roleCount,
    legacyDetected: legacyStorage.detected,
    legacyFilesUnchanged: true,
    legacyFileCount: Object.keys(legacySnapshotBeforeActivation).length,
  });

  // ── Fixture 2: read-only shadow Redis scan ───────────────────────────────────
  console.log('\n[fixtures] === Fixture 2: Read-only shadow Redis scan ===');
  const redisPidsBeforeScan = listRedisProcesses();
  const scan = await fetchJson(apiPort, '/api/legacy-migration/scan', {
    method: 'POST',
    cookie: apiCookie,
    body: { sourceId: LEGACY_SOURCE_ID },
    timeoutMs: 120_000,
  });
  assert.equal(scan.status, 200, `scan failed: ${scan.raw.slice(0, 2000)}`);
  const scanSource = scan.body?.sources?.find((item) => item.id === LEGACY_SOURCE_ID);
  assert.ok(scanSource, 'scan result must include epoch-v1');
  assert.ok(Array.isArray(scanSource.roles) && scanSource.roles.length >= 1, 'scan must return legacy roles');
  const scannedRole = scanSource.roles.find((role) => role.legacyId === 'legacy-cartographer');
  assert.ok(scannedRole, 'legacy-cartographer role must be scanned');
  assert.equal(scannedRole.legacyModel, 'claude-2.1');
  assert.equal(scannedRole.modelAvailable, false, 'claude-2.1 must be reported unavailable');
  assert.ok(
    scannedRole.recommendedModel && scannedRole.recommendedModel !== 'claude-2.1',
    'an available replacement model is recommended',
  );
  assert.ok(
    Array.isArray(scannedRole.deprecatedFields) && scannedRole.deprecatedFields.includes('spawnInProjectRoot'),
    'deprecated presentation field must be reported',
  );
  assert.ok(
    String(scannedRole.systemPrompt ?? '').includes('原始系统提示词'),
    'original system prompt must be preserved',
  );
  assert.ok(
    Array.isArray(scannedRole.skills) && scannedRole.skills.includes('memory-search-best-practices'),
    'skill references must be preserved',
  );
  const scannedThreads = scanSource.threads ?? [];
  const scannedAlpha = scannedThreads.find((thread) => thread.id === 'thread-legacy-architecture');
  const scannedBeta = scannedThreads.find((thread) => thread.id === 'thread-legacy-release');
  assert.ok(scannedAlpha && scannedBeta, 'both legacy threads must be scanned');
  assert.equal(scannedAlpha.title, '旧版架构讨论');
  assert.equal(scannedBeta.title, '旧版发布清单');
  assert.ok(
    scannedAlpha.messages.some((message) => message.corrupt === true),
    'corrupt draft marker must be surfaced',
  );
  assert.ok((scannedAlpha.skippedMessages ?? 0) >= 1, 'corrupt message count must be tracked');
  const skippedRecords = scanSource.diagnostics?.skippedRecords ?? [];
  assert.ok(
    skippedRecords.some((item) => item.kind === 'message' && item.id === 'msg-legacy-broken'),
    'corrupt record must be diagnosed',
  );
  const excludedLabels = [...(scanSource.excluded ?? []), ...(scanSource.diagnostics?.warnings ? [] : [])];
  for (const label of ['旧插件库存', '运行态锁', '旧日志']) {
    assert.ok(
      excludedLabels.includes(label),
      `scan must explicitly exclude ${label}: ${JSON.stringify(excludedLabels)}`,
    );
  }
  await sleep(600);
  const redisPidsAfterScan = listRedisProcesses();
  assert.deepEqual(redisPidsAfterScan, redisPidsBeforeScan, 'shadow Redis must not leave a residual process');
  const shadowTmpEntries = existsSync(join(runRoot, 'shadow-tmp')) ? readdirSync(join(runRoot, 'shadow-tmp')) : [];
  assert.deepEqual(shadowTmpEntries, [], 'shadow temp copies must be cleaned up');
  assertSnapshotUnchanged(legacySnapshotBeforeActivation, snapshotLegacyData(userDataDir), 'after shadow scan');
  recordFixture('fixture-2-shadow-scan', '只读影子 Redis 扫描：角色映射建议 + 旧会话清单 + 损坏诊断，旧源 0 改动', {
    scanElapsedMs: null,
    roleCount: scanSource.roles.length,
    threadCount: scannedThreads.length,
    scannedRole: {
      legacyId: scannedRole.legacyId,
      legacyModel: scannedRole.legacyModel,
      modelAvailable: scannedRole.modelAvailable,
      recommendedModel: scannedRole.recommendedModel,
      deprecatedFields: scannedRole.deprecatedFields,
      systemPromptPreserved: true,
      skills: scannedRole.skills,
    },
    threads: scannedThreads.map((thread) => ({
      id: thread.id,
      title: thread.title,
      messageCount: thread.messageCount,
      skippedMessages: thread.skippedMessages ?? 0,
    })),
    skippedRecords,
    excluded: scanSource.excluded,
    availableModels: scan.body?.availableModels,
    shadowRedisResidual: false,
    shadowTempCleaned: true,
    legacyFilesUnchanged: true,
  });

  // ── Fixture 3: controlled import + idempotent rerun + bad draft isolation ─────
  console.log('\n[fixtures] === Fixture 3: Controlled import + idempotent rerun + corrupt draft isolation ===');
  const mutatingScanMessages = scannedAlpha.messages.map((message) => ({ ...message }));
  const firstUserMessage = mutatingScanMessages.find(
    (message) => message.from?.kind === 'user' && message.corrupt !== true,
  );
  assert.ok(firstUserMessage, 'alpha must contain a user message');
  firstUserMessage.attachments = [{ path: 'uploads/legacy-notes.txt', name: 'legacy-notes.txt' }];
  const importBundle = {
    sourceId: LEGACY_SOURCE_ID,
    copyAttachments: true,
    roles: scanSource.roles.map((role) => ({ ...role, modelMapping: role.recommendedModel })),
    threads: [
      { legacyId: 'thread-legacy-architecture', title: scannedAlpha.title, messages: mutatingScanMessages },
      { legacyId: 'thread-legacy-release', title: scannedBeta.title, messages: scannedBeta.messages },
    ],
    memories: [{ legacyId: 'legacy-mem-1', content: '旧版记忆：交付前先跑门禁', kind: 'note' }],
    phrases: [{ legacyId: 'legacy-phrase-1', text: '旧版发布清单' }],
  };
  const beforeThreads = await fetchJson(apiPort, '/api/threads', { cookie: apiCookie });
  assert.equal(beforeThreads.status, 200, `threads read failed: ${beforeThreads.raw.slice(0, 500)}`);
  const beforeThreadIds = new Set((beforeThreads.body?.threads ?? []).map((thread) => thread.id));
  const importStartedAt = Date.now();
  const imported = await fetchJson(apiPort, '/api/legacy-migration/import-bundle', {
    method: 'POST',
    cookie: apiCookie,
    body: importBundle,
    timeoutMs: 120_000,
  });
  const importElapsedMs = Date.now() - importStartedAt;
  assert.equal(imported.status, 200, `import failed: ${imported.raw.slice(0, 3000)}`);
  const result = imported.body;
  console.log(
    '[fixtures] import result summary:',
    JSON.stringify({
      imported: result?.imported,
      skipped: result?.skipped,
      duplicates: result?.duplicates,
      failed: result?.failed,
      skippedItems: result?.skippedItems,
      modelMappings: result?.report?.modelMappings,
      importedItems: result?.report?.importedItems,
    }),
  );
  assert.equal(result?.ok, true);
  assert.equal(result?.imported?.roles, 1, 'exactly one role imported');
  assert.equal(result?.imported?.threads, 2, 'exactly two threads imported');
  assert.equal(result?.imported?.messages, 5, 'five valid messages imported (3 in alpha + 2 in beta)');
  assert.equal(result?.imported?.attachments, 1, 'one attachment copied into the new slot');
  assert.equal(result?.imported?.memories, 1);
  assert.equal(result?.imported?.phrases, 1);
  assert.equal(result?.skipped, 1, 'exactly one corrupt draft skipped');
  assert.equal(result?.skippedItems?.length, 1, 'skippedItems must list the corrupt draft');
  assert.equal(result?.skippedItems?.[0]?.legacyId, 'msg-legacy-broken');
  assert.equal(result?.duplicates, 0, 'first import must not report duplicates');

  // Real GET /api/threads and GET /api/cats show the migrated data.
  const afterThreads = await fetchJson(apiPort, '/api/threads', { cookie: apiCookie });
  assert.equal(afterThreads.status, 200);
  const allThreads = afterThreads.body?.threads ?? [];
  const migratedThreads = allThreads.filter((thread) => ['旧版架构讨论', '旧版发布清单'].includes(thread.title));
  assert.equal(migratedThreads.length, 2, 'both imported threads must be visible in GET /api/threads');
  const newThreadIds = migratedThreads.map((thread) => thread.id);
  assert.ok(
    newThreadIds.every((id) => !beforeThreadIds.has(id)),
    'import must create new thread ids, not overwrite existing ones',
  );
  const alphaTarget = migratedThreads.find((thread) => thread.title === '旧版架构讨论');
  assert.ok(alphaTarget, 'alpha thread must be present');
  const alphaMessages = await fetchJson(
    apiPort,
    `/api/messages?threadId=${encodeURIComponent(alphaTarget.id)}&limit=50`,
    { cookie: apiCookie },
  );
  assert.equal(alphaMessages.status, 200);
  const alphaContents = (alphaMessages.body?.messages ?? []).map((message) => String(message.content ?? ''));
  assert.ok(
    alphaContents.some((content) => content.includes('旧版缓存方案讨论')),
    'alpha user message must be readable through the formal message API',
  );
  assert.ok(
    alphaContents.some((content) => content.includes('两级缓存')),
    'alpha agent message must be readable through the formal message API',
  );
  assert.ok(
    !alphaContents.some((content) => content.includes('this-is-not-json')),
    'corrupt draft content must not be imported',
  );

  const afterCats = await fetchJson(apiPort, '/api/cats', { cookie: apiCookie });
  assert.equal(afterCats.status, 200, `cats read failed: ${afterCats.raw.slice(0, 800)}`);
  const cats = afterCats.body?.cats ?? [];
  const importedRoleItem = (result.report?.importedItems ?? []).find((item) => item.entityKind === 'role');
  const importedCatId = importedRoleItem?.targetId ?? importedRoleItem?.target_id ?? 'legacy-cartographer';
  const migratedCat = cats.find((cat) => cat.id === importedCatId) ?? cats.find((cat) => cat.name === '旧版地图师');
  assert.ok(
    migratedCat,
    `imported role must be visible in GET /api/cats (target=${importedCatId}); got ${cats.map((cat) => cat.id).join(',')}`,
  );
  assert.equal(migratedCat.id, 'legacy-cartographer');
  assert.equal(
    migratedCat.defaultModel,
    scannedRole.recommendedModel,
    'imported role must use the chosen model mapping',
  );
  const roleCatalogPath = join(ACTIVE_ROOT, 'project', '.cat-cafe', 'cat-catalog.json');
  const roleCatalogText = readFileSync(roleCatalogPath, 'utf8');
  assert.ok(
    !roleCatalogText.includes('spawnInProjectRoot'),
    'deprecated presentation field must be stripped from the new catalog',
  );
  // The role catalog schema has no systemPrompt/skills fields; the importer preserves
  // them in the active slot's append-only role-extras store + ledger detail.
  const roleExtrasPath = join(ACTIVE_ROOT, 'data', 'legacy-migration', 'role-extras.json');
  assert.ok(existsSync(roleExtrasPath), 'role extras store must exist in the active slot');
  const roleExtrasText = readFileSync(roleExtrasPath, 'utf8');
  assert.ok(
    roleExtrasText.includes('保留原始系统提示词'),
    'system prompt must be preserved in the new slot role extras',
  );
  assert.ok(
    roleExtrasText.includes('memory-search-best-practices'),
    'skill references must be preserved in the new slot role extras',
  );
  assert.ok(roleExtrasText.includes('legacy-cartographer'), 'role extras must be keyed to the migrated role');

  const uploadsRoot = join(ACTIVE_ROOT, 'uploads');
  const uploadedFiles = walkFiles(uploadsRoot);
  assert.ok(
    uploadedFiles.some((file) => file.endsWith('legacy-notes.txt')),
    `attachment should be copied under uploads/: ${uploadedFiles.join(',')}`,
  );
  assert.ok(
    !readFileSync(
      join(
        uploadsRoot,
        uploadedFiles.find((file) => file.endsWith('legacy-notes.txt')),
      ),
      'utf8',
    ).includes('OUTSIDE-CANARY'),
    'only the authorized legacy file may be copied',
  );

  // Idempotent rerun: same bundle -> duplicates, zero new threads/roles.
  const threadCountBeforeRerun =
    (await fetchJson(apiPort, '/api/threads', { cookie: apiCookie })).body?.threads?.length ?? 0;
  const catCountBeforeRerun = (await fetchJson(apiPort, '/api/cats', { cookie: apiCookie })).body?.cats?.length ?? 0;
  const rerun = await fetchJson(apiPort, '/api/legacy-migration/import-bundle', {
    method: 'POST',
    cookie: apiCookie,
    body: importBundle,
    timeoutMs: 120_000,
  });
  assert.equal(rerun.status, 200, `rerun failed: ${rerun.raw.slice(0, 2000)}`);
  assert.equal(rerun.body?.ok, true);
  assert.ok(rerun.body?.duplicates >= 3, 'rerun must hit the ledger for the already-imported role and both threads');
  assert.equal(rerun.body?.imported?.total, 0, 'rerun must not import anything new');
  assert.equal(rerun.body?.imported?.roles, 0, 'rerun must not create duplicate roles');
  assert.equal(rerun.body?.imported?.threads, 0, 'rerun must not create duplicate threads');
  const threadsAfterRerun = (await fetchJson(apiPort, '/api/threads', { cookie: apiCookie })).body?.threads ?? [];
  const catsAfterRerun = (await fetchJson(apiPort, '/api/cats', { cookie: apiCookie })).body?.cats ?? [];
  assert.equal(threadsAfterRerun.length, threadCountBeforeRerun, 'rerun must not add threads');
  assert.equal(catsAfterRerun.length, catCountBeforeRerun, 'rerun must not add roles');
  assert.equal(
    threadsAfterRerun.filter((thread) => ['旧版架构讨论', '旧版发布清单'].includes(thread.title)).length,
    2,
    'no duplicate migrated threads',
  );
  assert.equal(
    catsAfterRerun.filter((cat) => cat.id === 'legacy-cartographer').length,
    1,
    'no duplicate migrated roles',
  );
  const ledgerRows = readLedgerRows();
  assert.ok(
    ledgerRows.some(
      (row) => row.entity_kind === 'role' && row.legacy_id === 'legacy-cartographer' && row.status === 'imported',
    ),
  );
  assert.ok(
    ledgerRows.some(
      (row) => row.entity_kind === 'message' && row.legacy_id === 'msg-legacy-broken' && row.status === 'skipped',
    ),
  );
  assertSnapshotUnchanged(
    legacySnapshotBeforeActivation,
    snapshotLegacyData(userDataDir),
    'after controlled import + rerun',
  );
  recordFixture('fixture-3-controlled-import', '受控导入 + 幂等重跑 + 坏草稿隔离', {
    importElapsedMs,
    imported: result.imported,
    skipped: result.skipped,
    skippedItems: result.skippedItems,
    duplicatesFirstRun: result.duplicates,
    rerun: { duplicates: rerun.body.duplicates, imported: rerun.body.imported, skipped: rerun.body.skipped },
    threadsBefore: beforeThreadIds.size,
    threadsAfter: threadsAfterRerun.length,
    migratedThreads: migratedThreads.map((thread) => ({ id: thread.id, title: thread.title })),
    importedRole: { targetId: migratedCat.id, defaultModel: migratedCat.defaultModel },
    attachmentCopied: true,
    deprecatedFieldStripped: true,
    ledgerRows: ledgerRows.length,
    corruptDraftSkipped: result.skippedItems?.[0],
    legacyFilesUnchanged: true,
  });

  // ── Fixture 4: security boundary control ─────────────────────────────────────
  console.log('\n[fixtures] === Fixture 4: Security boundary controls ===');
  const uploadsSnapshotBefore = snapshotTree(uploadsRoot);
  const ledgerCountBefore = readLedgerRows().length;
  const catalogShaBefore = sha256File(roleCatalogPath);
  const threadsBeforeMalicious =
    (await fetchJson(apiPort, '/api/threads', { cookie: apiCookie })).body?.threads?.length ?? 0;
  const catsBeforeMalicious = (await fetchJson(apiPort, '/api/cats', { cookie: apiCookie })).body?.cats?.length ?? 0;

  const traversalBundle = {
    sourceId: LEGACY_SOURCE_ID,
    copyAttachments: true,
    roles: [],
    threads: [
      {
        legacyId: 'thread-traversal-attempt',
        title: '越界尝试',
        messages: [
          {
            legacyId: 'msg-traversal',
            from: { kind: 'user', userId: OWNER },
            content: 'please read outside',
            timestamp: Date.now(),
            attachments: [{ path: '../../outside.txt', name: 'outside.txt' }],
          },
        ],
      },
    ],
  };
  const traversal = await fetchJson(apiPort, '/api/legacy-migration/import-bundle', {
    method: 'POST',
    cookie: apiCookie,
    body: traversalBundle,
  });
  assert.equal(traversal.status, 400, `traversal must be rejected with 400: ${traversal.raw.slice(0, 800)}`);
  assert.match(traversal.raw, /invalid|travers|outside|path|legacy/i);

  const invalidSchema = await fetchJson(apiPort, '/api/legacy-migration/import-bundle', {
    method: 'POST',
    cookie: apiCookie,
    body: { sourceId: LEGACY_SOURCE_ID, threads: 'not-an-array', roles: [{ legacyId: '' }] },
  });
  assert.equal(invalidSchema.status, 400, 'invalid schema must be rejected with 400');
  const unknownSource = await fetchJson(apiPort, '/api/legacy-migration/import-bundle', {
    method: 'POST',
    cookie: apiCookie,
    body: { sourceId: 'not-a-real-source', threads: [], roles: [] },
  });
  assert.equal(unknownSource.status, 400, 'unknown sourceId must be rejected with 400');

  assert.deepEqual(snapshotTree(uploadsRoot), uploadsSnapshotBefore, 'rejected requests must not write uploads');
  assert.equal(sha256File(roleCatalogPath), catalogShaBefore, 'rejected requests must not modify the new role catalog');
  assert.equal(readLedgerRows().length, ledgerCountBefore, 'rejected requests must not write the migration ledger');
  const threadsAfterMalicious =
    (await fetchJson(apiPort, '/api/threads', { cookie: apiCookie })).body?.threads?.length ?? 0;
  const catsAfterMalicious = (await fetchJson(apiPort, '/api/cats', { cookie: apiCookie })).body?.cats?.length ?? 0;
  assert.equal(threadsAfterMalicious, threadsBeforeMalicious, 'rejected requests must not create threads');
  assert.equal(catsAfterMalicious, catsBeforeMalicious, 'rejected requests must not create roles');
  assert.ok(
    !walkFiles(uploadsRoot).some((file) => file.endsWith('outside.txt')),
    'traversal target must not be copied',
  );
  assert.ok(
    !existsSync(join(ACTIVE_ROOT, 'data', 'legacy-migration', 'memories.json')) ||
      !readFileSync(join(ACTIVE_ROOT, 'data', 'legacy-migration', 'memories.json'), 'utf8').includes('OUTSIDE-CANARY'),
    'traversal target must not be read',
  );
  assert.ok(
    traversalTargetExistsBefore && existsSync(traversalTarget),
    'the canary outside file itself must remain untouched',
  );
  assertSnapshotUnchanged(
    legacySnapshotBeforeActivation,
    snapshotLegacyData(userDataDir),
    'after rejected traversal attempt',
  );
  recordFixture(
    'fixture-4-security-boundary',
    '安全边界对照：越界附件路径 / 非法 schema / 未知 sourceId 严格 400，不写脏新槽',
    {
      traversalStatus: traversal.status,
      traversalResponse: { error: traversal.body?.error, code: traversal.body?.code },
      invalidSchemaStatus: invalidSchema.status,
      invalidSchemaResponse: { error: invalidSchema.body?.error, code: invalidSchema.body?.code },
      unknownSourceStatus: unknownSource.status,
      uploadsUnchanged: true,
      catalogUnchanged: true,
      ledgerUnchanged: true,
      threadsUnchanged: true,
      rolesUnchanged: true,
      canaryNotCopied: true,
      legacyFilesUnchanged: true,
    },
  );

  // ── Bonus: real start-session injection + first context ─────────────────────
  console.log('\n[fixtures] === Bonus: start-session context injection ===');
  try {
    const start = await fetchJson(apiPort, '/api/legacy-migration/start-session', {
      method: 'POST',
      cookie: apiCookie,
      body: { sourceId: LEGACY_SOURCE_ID },
      timeoutMs: 60_000,
    });
    assert.equal(start.status, 200, `start-session failed: ${start.raw.slice(0, 2000)}`);
    const startBody = start.body;
    assert.equal(startBody.title, '旧版数据迁移助手');
    assert.equal(startBody.sourceId, LEGACY_SOURCE_ID);
    assert.ok(startBody.prompt.includes(LEGACY_SOURCE_ID), 'injected prompt must include sourceId');
    const skillText = readFileSync(SKILL_PATH, 'utf8').trim();
    assert.ok(startBody.prompt.includes(skillText), 'injected prompt must include the full SKILL.md procedure');
    assert.ok(startBody.prompt.includes(`${apiPort}`), 'injected prompt must include the local API base');
    const startThreads = (await fetchJson(apiPort, '/api/threads', { cookie: apiCookie })).body?.threads ?? [];
    assert.ok(
      startThreads.some((thread) => thread.id === startBody.threadId && thread.title === '旧版数据迁移助手'),
      'migration thread must be listed',
    );
    const startMessages = await fetchJson(
      apiPort,
      `/api/messages?threadId=${encodeURIComponent(startBody.threadId)}&limit=20`,
      { cookie: apiCookie },
    );
    const storedPrompt = (startMessages.body?.messages ?? [])
      .map((message) => String(message.content ?? ''))
      .join('\n');
    assert.ok(storedPrompt.includes(skillText), 'first stored context must contain the full SKILL.md text');
    assert.ok(storedPrompt.includes(LEGACY_SOURCE_ID), 'first stored context must contain sourceId');
    assert.ok(storedPrompt.includes('claude-2.1'), 'first context should include the legacy model mapping summary');
    recordFixture('bonus-start-session', '一键唤起迁移会话：Host 注入完整 SKILL.md + sourceId + 旧源摘要到首条上下文', {
      threadId: startBody.threadId,
      catId: startBody.catId,
      dispatched: startBody.dispatched,
      dispatchStatus: startBody.dispatchStatus,
      promptIncludesFullSkill: true,
      promptIncludesSourceId: true,
      promptBytes: Buffer.byteLength(startBody.prompt, 'utf8'),
      skillBytes: Buffer.byteLength(skillText, 'utf8'),
      storedFirstContextVerified: true,
    });
  } catch (error) {
    report.errors.push({ phase: 'bonus-start-session', message: String(error?.stack ?? error) });
    console.error('[fixtures] bonus start-session failed:', String(error?.message ?? error).slice(0, 1500));
  }

  // Final invariant: legacy data still byte-for-byte + mtime identical.
  assertSnapshotUnchanged(legacySnapshotBeforeActivation, snapshotLegacyData(userDataDir), 'final legacy invariant');
  report.legacySnapshot = { fileCount: Object.keys(legacySnapshotBeforeActivation).length, unchanged: true };
  report.summary = {
    passedFixtures: report.fixtures.length,
    failedBonus: report.errors.length,
    legacyByteAndMtimeUnchanged: true,
    redisVersion,
    runRoot,
  };
  console.log(`\n[fixtures] ALL PASS (${report.fixtures.length} fixtures, ${report.errors.length} bonus errors)`);
}

try {
  await main();
} catch (error) {
  report.errors.push({ phase: 'main', message: String(error?.stack ?? error) });
  console.error('\n[fixtures] FAILED:', error?.stack ?? error);
  try {
    const outPath = join(ACTIVE_ROOT || runRoot, 'data', 'logs', 'api.stdout.log');
    const errPath = join(ACTIVE_ROOT || runRoot, 'data', 'logs', 'api.stderr.log');
    if (existsSync(outPath)) console.error('--- api stdout tail ---\n' + readFileSync(outPath, 'utf8').slice(-3000));
    if (existsSync(errPath)) console.error('--- api stderr tail ---\n' + readFileSync(errPath, 'utf8').slice(-4000));
  } catch {
    // best-effort diagnostics
  }
  process.exitCode = 1;
} finally {
  writeReport();
  try {
    if (apiChild && (await waitForExit(apiChild, 500)) === false) terminateTree(apiChild.pid);
    await waitForExit(apiChild ?? { exitCode: 0, signalCode: null }, 5000);
  } catch {}
  try {
    if (newSlotRedis && (await waitForExit(newSlotRedis, 500)) === false) terminateTree(newSlotRedis.pid);
    await waitForExit(newSlotRedis ?? { exitCode: 0, signalCode: null }, 5000);
  } catch {}
  // Clean the canary outside the run root.
  try {
    rmSync(resolve(userDataDir, '../../outside.txt'), { force: true });
  } catch {}
  if (process.env.CAT_CAFE_FIXTURE_KEEP === '1') {
    console.log(`[fixtures] keeping scratch root: ${runRoot}`);
  } else {
    const cleaned = removeRoot(runRoot);
    console.log(`[fixtures] cleaned scratch root: ${cleaned}`);
    report.cleanup = { scratchRootRemoved: cleaned };
    writeReport();
  }
}
