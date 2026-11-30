/**
 * F171: First-Run Quest Integration Tests
 * - Client detection endpoint
 * - Quest thread creation and state management
 * - Quest state transitions (forward-only)
 */

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, test } from 'node:test';
import Fastify from 'fastify';
import './helpers/setup-cat-registry.js';

const { createFirstRunQuestSessions } = await import('../dist/domains/cats/services/first-run-quest/quest-sessions.js');

const AUTH_HEADERS = { 'x-cat-cafe-user': 'test-user' };

describe('First-Run Quest Routes', () => {
  let threadStore;
  let registry;

  beforeEach(async () => {
    const { ThreadStore } = await import('../dist/domains/cats/services/stores/ports/ThreadStore.js');
    const { InvocationRegistry } = await import(
      '../dist/domains/cats/services/agents/invocation/InvocationRegistry.js'
    );
    threadStore = new ThreadStore();
    registry = new InvocationRegistry();
  });

  async function createApp() {
    const { firstRunQuestRoutes } = await import('../dist/routes/first-run-quest.js');
    const { callbacksRoutes } = await import('../dist/routes/callbacks.js');
    const { MessageStore } = await import('../dist/domains/cats/services/stores/ports/MessageStore.js');

    const app = Fastify();
    await app.register(firstRunQuestRoutes, { questSessions: createFirstRunQuestSessions(threadStore) });
    await app.register(callbacksRoutes, {
      registry,
      messageStore: new MessageStore(),
      socketManager: {
        broadcastAgentMessage() {},
        getMessages() {
          return [];
        },
      },
      threadStore,
      sharedBank: 'cat-cafe-shared',
    });
    return app;
  }

  test('GET /api/first-run/available-clients returns 401 without identity', async () => {
    const app = await createApp();
    const res = await app.inject({ method: 'GET', url: '/api/first-run/available-clients' });
    assert.equal(res.statusCode, 401);
  });

  test('GET /api/first-run/available-clients returns client list', async () => {
    const app = await createApp();
    const res = await app.inject({ method: 'GET', url: '/api/first-run/available-clients', headers: AUTH_HEADERS });
    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    assert.ok(Array.isArray(body.clients));
    assert.ok(body.clients.length > 0);
    // Each client has required fields
    for (const c of body.clients) {
      assert.ok(typeof c.client === 'string');
      assert.ok(typeof c.label === 'string');
      assert.ok(typeof c.cli === 'string');
      assert.ok(typeof c.installed === 'boolean');
      assert.ok(typeof c.hasApiKey === 'boolean');
    }
  });

  test('GET /api/first-run/available-clients projects login state without credential values', async () => {
    const codexHome = await mkdtemp(join(homedir(), '.cat-cafe-first-run-auth-'));
    const previousCodexHome = process.env.CODEX_HOME;
    const marker = 'fixture-secret-must-never-leave-api';
    try {
      await writeFile(
        join(codexHome, 'auth.json'),
        JSON.stringify({
          tokens: { access_token: marker, refresh_token: marker },
        }),
      );
      process.env.CODEX_HOME = codexHome;
      const app = await createApp();
      try {
        const res = await app.inject({ method: 'GET', url: '/api/first-run/available-clients', headers: AUTH_HEADERS });
        assert.equal(res.statusCode, 200);
        const codex = res.json().clients.find((client) => client.client === 'codex');
        assert.equal(codex.authenticated, true);
        assert.equal(codex.hasApiKey, false);
        assert.equal(res.body.includes(marker), false);
      } finally {
        await app.close();
      }
    } finally {
      if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = previousCodexHome;
      await rm(codexHome, { recursive: true, force: true });
    }
  });

  test('GET /api/first-run/available-clients recognizes the active Codex config provider without projecting its bearer', async () => {
    const codexHome = await mkdtemp(join(homedir(), '.cat-cafe-first-run-config-'));
    const previousCodexHome = process.env.CODEX_HOME;
    const marker = 'config-bearer-must-never-leave-api';
    try {
      await writeFile(
        join(codexHome, 'config.toml'),
        [
          'model_provider = "custom"',
          '[model_providers.unrelated]',
          'base_url = "https://unrelated.invalid/v1"',
          'experimental_bearer_token = "unrelated-secret"',
          '[model_providers.custom]',
          'base_url = "https://example.invalid/v1"',
          `experimental_bearer_token = "${marker}"`,
          '',
        ].join('\n'),
      );
      process.env.CODEX_HOME = codexHome;
      const app = await createApp();
      try {
        const res = await app.inject({ method: 'GET', url: '/api/first-run/available-clients', headers: AUTH_HEADERS });
        assert.equal(res.statusCode, 200);
        const codex = res.json().clients.find((client) => client.client === 'codex');
        assert.equal(codex.authenticated, true);
        assert.equal(codex.hasApiKey, false);
        assert.equal(res.body.includes(marker), false);
      } finally {
        await app.close();
      }
    } finally {
      if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = previousCodexHome;
      await rm(codexHome, { recursive: true, force: true });
    }
  });

  test('GET /api/first-run/quest returns null when no quest exists', async () => {
    const app = await createApp();
    const res = await app.inject({
      method: 'GET',
      url: '/api/first-run/quest',
      headers: { 'x-cat-cafe-user': 'test-user' },
    });
    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    assert.equal(body.quest, null);
  });

  test('POST /api/first-run/quest creates quest thread', async () => {
    const app = await createApp();
    const res = await app.inject({
      method: 'POST',
      url: '/api/first-run/quest',
      headers: {
        'x-cat-cafe-user': 'test-user',
        'content-type': 'application/json',
      },
      payload: { firstCatId: 'opus', firstCatName: '宪宪' },
    });
    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    assert.ok(body.quest);
    assert.ok(body.quest.threadId);
    assert.equal(body.quest.state.v, 1);
    assert.equal(body.quest.state.phase, 'quest-2-cat-intro');
    assert.equal(body.quest.state.firstCatId, 'opus');
    assert.equal(body.quest.state.firstCatName, '宪宪');
  });

  test('GET /api/first-run/quest finds existing quest', async () => {
    const app = await createApp();
    // Create quest first
    await app.inject({
      method: 'POST',
      url: '/api/first-run/quest',
      headers: { 'x-cat-cafe-user': 'test-user', 'content-type': 'application/json' },
      payload: { firstCatId: 'opus' },
    });
    // Now query
    const res = await app.inject({
      method: 'GET',
      url: '/api/first-run/quest',
      headers: { 'x-cat-cafe-user': 'test-user' },
    });
    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    assert.ok(body.quest);
    assert.equal(body.quest.state.firstCatId, 'opus');
  });

  test('GET /api/first-run/quest resumes the newest persisted quest for the current user', async (t) => {
    const newer = await threadStore.create('test-user', 'Newer quest');
    const older = await threadStore.create('test-user', 'Older quest');
    const anotherUser = await threadStore.create('another-user', 'Another user’s quest');
    const completed = {
      v: 1,
      startedAt: 20,
      phase: 'quest-9-completion',
      completedAt: 25,
      firstCatId: 'opus',
      selectedTaskId: 'demo-task',
    };
    await threadStore.updateFirstRunQuestState(newer.id, completed);
    await threadStore.updateFirstRunQuestState(older.id, { v: 1, phase: 'quest-2-cat-intro', startedAt: 10 });
    await threadStore.updateFirstRunQuestState(anotherUser.id, { v: 1, phase: 'quest-2-cat-intro', startedAt: 30 });
    await threadStore.create('test-user', 'Ordinary thread');

    const app = await createApp();
    t.after(() => app.close());
    const response = await app.inject({ url: '/api/first-run/quest', headers: AUTH_HEADERS });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), { quest: { threadId: newer.id, state: completed } });

    const stranger = await app.inject({
      url: '/api/first-run/quest',
      headers: { 'x-cat-cafe-user': 'no-quest-user' },
    });
    assert.equal(stranger.statusCode, 200);
    assert.deepEqual(stranger.json(), { quest: null });
  });

  test('POST /api/callbacks/update-quest-state returns 401 without callback auth', async () => {
    const app = await createApp();
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/first-run/quest',
      headers: { 'x-cat-cafe-user': 'test-user', 'content-type': 'application/json' },
      payload: { firstCatId: 'opus' },
    });
    const { quest } = JSON.parse(createRes.body);
    const updateRes = await app.inject({
      method: 'POST',
      url: '/api/callbacks/update-quest-state',
      headers: { 'content-type': 'application/json' },
      payload: { threadId: quest.threadId, phase: 'quest-3-task-select' },
    });
    assert.equal(updateRes.statusCode, 401);
  });

  test('POST /api/callbacks/update-quest-state advances phase', async () => {
    const app = await createApp();
    // Create quest thread
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/first-run/quest',
      headers: { 'x-cat-cafe-user': 'test-user', 'content-type': 'application/json' },
      payload: { firstCatId: 'opus' },
    });
    const { quest } = JSON.parse(createRes.body);
    const { invocationId, callbackToken } = await registry.create('test-user', 'opus', quest.threadId);

    // Advance to task-select (quest starts at quest-2, so go forward to quest-3)
    const updateRes = await app.inject({
      method: 'POST',
      url: '/api/callbacks/update-quest-state',
      headers: {
        'x-invocation-id': invocationId,
        'x-callback-token': callbackToken,
        'content-type': 'application/json',
      },
      payload: {
        threadId: quest.threadId,
        phase: 'quest-3-task-select',
      },
    });
    assert.equal(updateRes.statusCode, 200);
    const body = JSON.parse(updateRes.body);
    assert.equal(body.questState.phase, 'quest-3-task-select');
  });

  test('POST /api/callbacks/update-quest-state rejects replaced invocations', async () => {
    const app = await createApp();
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/first-run/quest',
      headers: { 'x-cat-cafe-user': 'test-user', 'content-type': 'application/json' },
      payload: { firstCatId: 'opus' },
    });
    const { quest } = JSON.parse(createRes.body);
    const oldInvocation = await registry.create('test-user', 'opus', quest.threadId);
    await registry.create('test-user', 'opus', quest.threadId);

    const updateRes = await app.inject({
      method: 'POST',
      url: '/api/callbacks/update-quest-state',
      headers: {
        'x-invocation-id': oldInvocation.invocationId,
        'x-callback-token': oldInvocation.callbackToken,
        'content-type': 'application/json',
      },
      payload: { threadId: quest.threadId, phase: 'quest-3-task-select' },
    });
    assert.equal(updateRes.statusCode, 401);
    assert.equal(JSON.parse(updateRes.body).reason, 'replaced');

    const getRes = await app.inject({
      method: 'GET',
      url: '/api/first-run/quest',
      headers: { 'x-cat-cafe-user': 'test-user' },
    });
    const body = JSON.parse(getRes.body);
    assert.equal(body.quest.state.phase, 'quest-2-cat-intro');
  });

  test('rejects backward phase transition', async () => {
    const app = await createApp();
    // Create quest
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/first-run/quest',
      headers: { 'x-cat-cafe-user': 'test-user', 'content-type': 'application/json' },
      payload: {},
    });
    const { quest } = JSON.parse(createRes.body);
    const { invocationId, callbackToken } = await registry.create('test-user', 'opus', quest.threadId);
    const cbHeaders = {
      'x-invocation-id': invocationId,
      'x-callback-token': callbackToken,
      'content-type': 'application/json',
    };

    // Advance to task-select (quest starts at quest-2)
    await app.inject({
      method: 'POST',
      url: '/api/callbacks/update-quest-state',
      headers: cbHeaders,
      payload: { threadId: quest.threadId, phase: 'quest-3-task-select' },
    });

    // Try to go backward — should fail
    const backRes = await app.inject({
      method: 'POST',
      url: '/api/callbacks/update-quest-state',
      headers: cbHeaders,
      payload: { threadId: quest.threadId, phase: 'quest-2-cat-intro' },
    });
    assert.equal(backRes.statusCode, 400);
    const body = JSON.parse(backRes.body);
    assert.ok(body.error.includes('Invalid quest phase transition'));
  });

  test('quest state preserves fields across updates', async () => {
    const app = await createApp();
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/first-run/quest',
      headers: { 'x-cat-cafe-user': 'test-user', 'content-type': 'application/json' },
      payload: { firstCatId: 'opus', firstCatName: '宪宪' },
    });
    const { quest } = JSON.parse(createRes.body);
    const { invocationId, callbackToken } = await registry.create('test-user', 'opus', quest.threadId);

    // Update with second cat info (must advance forward from quest-2)
    await app.inject({
      method: 'POST',
      url: '/api/callbacks/update-quest-state',
      headers: {
        'x-invocation-id': invocationId,
        'x-callback-token': callbackToken,
        'content-type': 'application/json',
      },
      payload: {
        threadId: quest.threadId,
        phase: 'quest-3-task-select',
        secondCatId: 'codex',
        secondCatName: '砚砚',
      },
    });

    // Verify first cat info is preserved
    const getRes = await app.inject({
      method: 'GET',
      url: '/api/first-run/quest',
      headers: { 'x-cat-cafe-user': 'test-user' },
    });
    const body = JSON.parse(getRes.body);
    assert.equal(body.quest.state.firstCatId, 'opus');
    assert.equal(body.quest.state.firstCatName, '宪宪');
    assert.equal(body.quest.state.secondCatId, 'codex');
    assert.equal(body.quest.state.secondCatName, '砚砚');
  });
});

describe('POST /api/first-run/connectivity-test', () => {
  /** @type {string | undefined} */ let savedGlobalRoot;

  function setGlobalRoot(dir) {
    savedGlobalRoot = process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT;
    process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = dir;
  }

  function restoreGlobalRoot() {
    if (savedGlobalRoot === undefined) delete process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT;
    else process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = savedGlobalRoot;
  }

  async function createTestApp() {
    const { firstRunQuestRoutes } = await import('../dist/routes/first-run-quest.js');
    const { accountsRoutes } = await import('../dist/routes/accounts.js');
    const { ThreadStore } = await import('../dist/domains/cats/services/stores/ports/ThreadStore.js');
    const app = Fastify();
    await app.register(firstRunQuestRoutes, { questSessions: createFirstRunQuestSessions(new ThreadStore()) });
    await app.register(accountsRoutes);
    return app;
  }

  test('rejects unauthenticated requests with 401', async () => {
    const app = await createTestApp();
    const res = await app.inject({
      method: 'POST',
      url: '/api/first-run/connectivity-test',
      headers: { 'content-type': 'application/json' },
      payload: { profileId: 'p1', clientId: 'anthropic' },
    });
    assert.equal(res.statusCode, 401);
    assert.equal(res.json().ok, false);
    await app.close();
  });

  test('rejects invalid body with 400', async () => {
    const app = await createTestApp();
    const res = await app.inject({
      method: 'POST',
      url: '/api/first-run/connectivity-test',
      headers: { ...AUTH_HEADERS, 'content-type': 'application/json' },
      payload: { clientId: 'anthropic' },
    });
    assert.equal(res.statusCode, 400);
    assert.equal(res.json().ok, false);
    await app.close();
  });

  test('returns 404 for nonexistent profile', async () => {
    const projectDir = await mkdtemp(join(homedir(), '.cat-cafe-frq-test-'));
    setGlobalRoot(projectDir);
    try {
      const app = await createTestApp();
      const res = await app.inject({
        method: 'POST',
        url: '/api/first-run/connectivity-test',
        headers: { ...AUTH_HEADERS, 'content-type': 'application/json' },
        payload: { profileId: 'nonexistent-id', clientId: 'anthropic' },
      });
      assert.equal(res.statusCode, 404);
      assert.equal(res.json().ok, false);
      await app.close();
    } finally {
      restoreGlobalRoot();
      await rm(projectDir, { recursive: true, force: true });
    }
  });
});

describe('buildProbeEnv (unit)', () => {
  test('anthropic: sets ANTHROPIC_API_KEY and strips /v1 from base URL', async () => {
    const { buildProbeEnv } = await import('../dist/routes/first-run-quest.js');
    const env = buildProbeEnv('anthropic', 'sk-test', 'https://api.anthropic.com/v1');
    assert.equal(env.ANTHROPIC_API_KEY, 'sk-test');
    assert.equal(env.ANTHROPIC_BASE_URL, 'https://api.anthropic.com');
  });

  test('openai: sets OPENAI_API_KEY and both URL vars', async () => {
    const { buildProbeEnv } = await import('../dist/routes/first-run-quest.js');
    const env = buildProbeEnv('openai', 'sk-openai', 'https://api.openai.com');
    assert.equal(env.OPENAI_API_KEY, 'sk-openai');
    assert.equal(env.OPENAI_BASE_URL, 'https://api.openai.com');
    assert.equal(env.OPENAI_API_BASE, 'https://api.openai.com');
  });

  test('google: sets GEMINI_API_KEY and GOOGLE_API_KEY', async () => {
    const { buildProbeEnv } = await import('../dist/routes/first-run-quest.js');
    const env = buildProbeEnv('google', 'goog-key', 'https://generativelanguage.googleapis.com');
    assert.equal(env.GEMINI_API_KEY, 'goog-key');
    assert.equal(env.GOOGLE_API_KEY, 'goog-key');
    assert.equal(env.GEMINI_BASE_URL, 'https://generativelanguage.googleapis.com');
  });

  test('kimi: sets MOONSHOT_API_KEY', async () => {
    const { buildProbeEnv } = await import('../dist/routes/first-run-quest.js');
    const env = buildProbeEnv('kimi', 'moon-key', 'https://api.moonshot.cn');
    assert.equal(env.MOONSHOT_API_KEY, 'moon-key');
    assert.equal(env.CAT_CAFE_KIMI_BASE_URL, 'https://api.moonshot.cn');
  });

  test('unknown protocol: falls back to generic API_KEY', async () => {
    const { buildProbeEnv } = await import('../dist/routes/first-run-quest.js');
    const env = buildProbeEnv('unknown-provider', 'some-key', 'https://custom.api');
    assert.equal(env.API_KEY, 'some-key');
    assert.equal(env.API_BASE_URL, 'https://custom.api');
  });

  test('omits URL vars when baseUrl is undefined', async () => {
    const { buildProbeEnv } = await import('../dist/routes/first-run-quest.js');
    const env = buildProbeEnv('anthropic', 'sk-test');
    assert.equal(env.ANTHROPIC_API_KEY, 'sk-test');
    assert.equal(env.ANTHROPIC_BASE_URL, undefined);
  });
});

describe('tryCliProbe (unit)', () => {
  /**
   * Create a mock spawn function that simulates child_process.spawn.
   * Returns a function with a `.captured()` method to inspect spawn args.
   */
  function createMockSpawn({ stdout = '', stderr = '', exitCode = 0 } = {}) {
    let capturedCmd, capturedArgs, capturedOpts;
    const fn = (command, args, opts) => {
      capturedCmd = command;
      capturedArgs = args;
      capturedOpts = opts;
      const proc = new EventEmitter();
      proc.stdin = { write() {}, end() {} };
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      proc.kill = () => true;
      process.nextTick(() => {
        if (stdout) proc.stdout.emit('data', Buffer.from(stdout));
        if (stderr) proc.stderr.emit('data', Buffer.from(stderr));
        proc.emit('close', exitCode);
      });
      return proc;
    };
    fn.captured = () => ({ command: capturedCmd, args: capturedArgs, opts: capturedOpts });
    return fn;
  }

  /**
   * Create a mock exec function for exec()-based probes (Claude).
   * Simulates promisified child_process.exec.
   */
  function createMockExec({ stdout = '', stderr = '', reject = false, rejectCode = 1 } = {}) {
    let capturedCmd, capturedOpts;
    const fn = async (cmd, opts) => {
      capturedCmd = cmd;
      capturedOpts = opts;
      if (reject) {
        const err = new Error(stderr || 'exec failed');
        err.stderr = stderr;
        err.code = rejectCode;
        throw err;
      }
      return { stdout, stderr };
    };
    fn.captured = () => ({ cmd: capturedCmd, opts: capturedOpts });
    return fn;
  }

  test('returns null for unknown client', async () => {
    const { tryCliProbe } = await import('../dist/routes/first-run-quest.js');
    const result = await tryCliProbe('unknown-cli');
    assert.equal(result, null);
  });

  /* ── Claude tests (exec path) ──────────────────────────────────────── */

  test('claude: returns ok when CLI produces non-error output', async () => {
    const { tryCliProbe } = await import('../dist/routes/first-run-quest.js');
    const result = await tryCliProbe('claude', { execFn: createMockExec({ stdout: 'pong' }) });
    assert.ok(result);
    assert.equal(result.ok, true);
    assert.ok(result.message.includes('连接正常'));
  });

  test('claude: returns failure when stdout is empty', async () => {
    const { tryCliProbe } = await import('../dist/routes/first-run-quest.js');
    const result = await tryCliProbe('claude', { execFn: createMockExec({ stdout: '' }) });
    assert.ok(result);
    assert.equal(result.ok, false);
    assert.ok(result.message.includes('无响应'));
  });

  test('claude: treats budget/exceeded errors as connectivity success (catch path)', async () => {
    const { tryCliProbe } = await import('../dist/routes/first-run-quest.js');
    const result = await tryCliProbe('claude', {
      execFn: createMockExec({ stderr: 'Exceeded USD budget (0.05)', reject: true }),
    });
    assert.ok(result);
    assert.equal(result.ok, true);
    assert.ok(result.message.includes('受限响应'));
  });

  test('claude: treats budget error in stdout (exit 0) as connectivity success', async () => {
    const { tryCliProbe } = await import('../dist/routes/first-run-quest.js');
    const result = await tryCliProbe('claude', {
      execFn: createMockExec({ stdout: 'Error: Exceeded USD budget (0.05)' }),
    });
    assert.ok(result);
    assert.equal(result.ok, true);
    assert.ok(result.message.includes('受限响应'));
  });

  test('claude: detects authentication errors', async () => {
    const { tryCliProbe } = await import('../dist/routes/first-run-quest.js');
    const result = await tryCliProbe('claude', {
      execFn: createMockExec({ stderr: 'authentication required: please login', reject: true }),
    });
    assert.ok(result);
    assert.equal(result.ok, false);
    assert.ok(result.message.includes('OAuth'));
  });

  test('claude: never returns CLI error text containing a URL credential', async () => {
    const { tryCliProbe } = await import('../dist/routes/first-run-quest.js');
    const secret = 'fixture-secret-credential';
    const url = `https://user:${secret}@invalid.example/v1`;
    const results = [
      await tryCliProbe('claude', { execFn: createMockExec({ stdout: `Error: ${url}` }) }),
      await tryCliProbe('claude', { execFn: createMockExec({ stderr: `Request to ${url} failed`, reject: true }) }),
      await tryCliProbe('opencode', { spawnFn: createMockSpawn({ stdout: `Error: ${url}` }) }),
      await tryCliProbe('codex', { spawnFn: createMockSpawn({ stderr: `Request to ${url} failed`, exitCode: 1 }) }),
      await tryCliProbe('codex', { spawnFn: createMockSpawn({ stdout: `Error: ${url} exceeded budget` }) }),
    ];
    for (const result of results) {
      assert.equal(result?.ok, false);
      assert.ok(!JSON.stringify(result).includes(secret));
      assert.ok(!JSON.stringify(result).includes(url));
    }
  });

  test('a credential URL containing a success keyword does not turn a failed probe green', async () => {
    const { tryCliProbe } = await import('../dist/routes/first-run-quest.js');
    const url = 'https://user:fixture-rate-limit-secret@invalid.example/v1';
    const result = await tryCliProbe('codex', {
      spawnFn: createMockSpawn({ stderr: `Request to ${url} failed`, exitCode: 1 }),
    });
    assert.equal(result?.ok, false);
    assert.ok(!JSON.stringify(result).includes(url));
  });

  test('claude: includes --model in exec command string', async () => {
    const { tryCliProbe } = await import('../dist/routes/first-run-quest.js');
    const mock = createMockExec({ stdout: 'pong' });
    const result = await tryCliProbe('claude', { model: 'claude-sonnet-4-6', execFn: mock });
    assert.ok(result);
    assert.equal(result.ok, true);
    const { cmd } = mock.captured();
    assert.ok(cmd.includes('--model'), 'exec cmd should contain --model flag');
    assert.ok(cmd.includes('claude-sonnet-4-6'), 'exec cmd should contain model name');
    assert.ok(cmd.includes('echo'), 'exec cmd should use echo pipe');
  });

  test('claude: forwards env vars via exec opts', async () => {
    const { tryCliProbe } = await import('../dist/routes/first-run-quest.js');
    const mock = createMockExec({ stdout: 'pong' });
    await tryCliProbe('claude', {
      env: { ANTHROPIC_API_KEY: 'sk-test', ANTHROPIC_BASE_URL: 'https://proxy.test' },
      execFn: mock,
    });
    const { opts } = mock.captured();
    assert.ok(opts.env, 'env should be passed to exec');
    assert.equal(opts.env.ANTHROPIC_API_KEY, 'sk-test');
    assert.equal(opts.env.ANTHROPIC_BASE_URL, 'https://proxy.test');
    assert.equal(opts.env.PATH ?? opts.env.Path, process.env.PATH, 'should merge with process.env');
  });

  test('claude: timeout reports exec timeout (code null)', async () => {
    const { tryCliProbe } = await import('../dist/routes/first-run-quest.js');
    const result = await tryCliProbe('claude', {
      execFn: createMockExec({ stderr: 'killed', reject: true, rejectCode: null }),
    });
    assert.ok(result);
    assert.equal(result.ok, false);
    assert.ok(result.message.includes('超时'));
  });

  /* ── Spawn-path tests (opencode, gemini, kimi) ─────────────────────── */

  test('opencode: detects error patterns in stdout as failure', async () => {
    const { tryCliProbe } = await import('../dist/routes/first-run-quest.js');
    const result = await tryCliProbe('opencode', {
      spawnFn: createMockSpawn({ stdout: 'Error: The resource is frozen.' }),
    });
    assert.ok(result);
    assert.equal(result.ok, false);
    assert.ok(result.message.includes('错误'));
  });

  test('rejects model names with unsafe characters', async () => {
    const { tryCliProbe } = await import('../dist/routes/first-run-quest.js');
    const result = await tryCliProbe('claude', { model: '"; rm -rf /' });
    assert.ok(result);
    assert.equal(result.ok, false);
    assert.ok(result.message.includes('非法字符'));
  });

  test('gemini: reports generic CLI failures', async () => {
    const { tryCliProbe } = await import('../dist/routes/first-run-quest.js');
    const result = await tryCliProbe('gemini', {
      spawnFn: createMockSpawn({ stderr: 'Not enough arguments following: p', exitCode: 1 }),
    });
    assert.ok(result);
    assert.equal(result.ok, false);
    assert.ok(result.message.includes('调用失败'));
  });

  test('codex: forwards env vars to spawn subprocess', async () => {
    const { tryCliProbe } = await import('../dist/routes/first-run-quest.js');
    const mock = createMockSpawn({ stdout: 'pong' });
    await tryCliProbe('codex', {
      env: { OPENAI_API_KEY: 'sk-test' },
      spawnFn: mock,
    });
    const { opts } = mock.captured();
    assert.ok(opts.env, 'env should be passed to spawn');
    assert.equal(opts.env.OPENAI_API_KEY, 'sk-test');
    assert.equal(opts.env.PATH ?? opts.env.Path, process.env.PATH);
  });

  test('codex: uses process.env when no custom env vars provided', async () => {
    const { tryCliProbe } = await import('../dist/routes/first-run-quest.js');
    const mock = createMockSpawn({ stdout: 'pong' });
    await tryCliProbe('codex', { spawnFn: mock });
    const { opts } = mock.captured();
    assert.ok(opts.env, 'env should be present (process.env spread)');
    assert.equal(opts.env.PATH ?? opts.env.Path, process.env.PATH, 'should include process.env');
  });

  test('kimi: probe args are correct', async () => {
    const { tryCliProbe } = await import('../dist/routes/first-run-quest.js');
    const mock = createMockSpawn({ stdout: 'pong' });
    const result = await tryCliProbe('kimi', { spawnFn: mock });
    assert.ok(result);
    assert.equal(result.ok, true);
    const { args } = mock.captured();
    assert.ok(
      args.some((arg) => arg.includes('--print')),
      'should use --print flag',
    );
    assert.ok(
      args.some((arg) => arg.includes('--prompt')),
      'should use --prompt flag',
    );
  });
});
