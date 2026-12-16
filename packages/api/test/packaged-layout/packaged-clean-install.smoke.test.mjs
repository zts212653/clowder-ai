/**
 * Packaged-clean-install smoke (Windows desktop three-root layout).
 *
 * The Windows installer keeps three roots apart:
 *   CAT_CAFE_RUNTIME_ROOT      — the program install root (disposable code)
 *   CAT_CAFE_STATE_ROOT        — the API's writable project dir, inside the install root
 *   CAT_CAFE_WORKSPACE_ROOT    — the user's folder, outside the install root
 *
 * On a clean install the state root has no `capabilities.json`, the workspace is a
 * plain folder, and the browser talks to the API through the desktop page server
 * (`desktop/runtime-web-server.js` forwards /api with loopback proxy headers).
 *
 * This suite reproduces exactly that shape and then drives REAL route plugins
 * (real auth, real path resolution, real guards) through `app.inject()`. Only one
 * fixture is allowed: the memory provider, whose contract the routes consume.
 *
 * Precondition: the workspace packages have been built once
 * (`pnpm --filter @cat-cafe/api build`); the real route graph imports their dist.
 */

import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
/** Repo (worktree) root: packages/api/test/packaged-layout -> ../../../.. */
const REPO_ROOT = resolve(HERE, '../../../..');
const BUILTIN_THEMES_ROOT = join(REPO_ROOT, 'packages', 'web', 'public', 'pdl', 'themes');
const { initializeDesktopTemplate } = createRequire(import.meta.url)('../../../../desktop/desktop-template.js');

const OWNER_USER_ID = 'owner-user';

/** Header set the desktop page server forwards for a local page request. */
const LOOPBACK_FORWARDED_FOR = '127.0.0.1';
const REMOTE_FORWARDED_FOR = '192.168.1.50';

/** Env the three-root layout owns. Saved before the first src import, restored after. */
const LAYOUT_ENV_KEYS = [
  'CAT_CAFE_RUNTIME_ROOT',
  'CAT_CAFE_STATE_ROOT',
  'CAT_CAFE_WORKSPACE_ROOT',
  'CAT_CAFE_CONFIG_ROOT',
  'CAT_CAFE_GLOBAL_CONFIG_ROOT',
  'CAT_CAFE_USER_ID',
  'DEFAULT_OWNER_USER_ID',
  'CAT_TEMPLATE_PATH',
  'REDIS_URL',
  // Keep every write of the smoke run out of the real profile.
  'NODE_ENV',
  'LOG_DIR',
  'EVIDENCE_DB',
  'UPLOAD_DIR',
  'MEMORY_STORE',
  'CAT_CAFE_DISABLE_SHARED_STATE_PREFLIGHT',
  'CAT_CAFE_SKIP_HOMEDIR_MIGRATION',
  // Project-path policy must be the shipped denylist, not an inherited allowlist.
  'PROJECT_ALLOWED_ROOTS',
  'PROJECT_ALLOWED_ROOTS_APPEND',
  'PROJECT_DENIED_ROOTS',
];

/** One saved env snapshot so the real process environment is untouched afterwards. */
function captureEnv(keys) {
  const saved = new Map();
  for (const key of keys) saved.set(key, Object.hasOwn(process.env, key) ? process.env[key] : undefined);
  return () => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

/** `undefined` removes the variable: the main app must behave like a clean install. */
function applyEnv(values) {
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = String(value);
  }
}

/**
 * Create the three separated roots under one disposable tmp parent.
 * Nothing outside the parent is written, and `t.after` removes the parent.
 */
async function makeLayout(prefix = 'packaged-layout-smoke-') {
  const tmpRoot = await mkdtemp(join(tmpdir(), prefix));
  const installRoot = join(tmpRoot, 'install-root');
  const stateRoot = join(installRoot, 'user-state', 'S-1-5-21-test', 'Clowder AI', 'project');
  const outsideWorkspace = join(tmpRoot, 'outside-workspace');
  const insideWorkspace = join(installRoot, 'inside-workspace');
  const logsRoot = join(tmpRoot, 'logs');

  await mkdir(stateRoot, { recursive: true });
  await mkdir(outsideWorkspace, { recursive: true });
  await mkdir(insideWorkspace, { recursive: true });
  await mkdir(logsRoot, { recursive: true });
  // The packaged installer ships cat-template.json at the program root, then
  // seeds the writable project with the clean-install template derived from it.
  await copyFile(join(REPO_ROOT, 'cat-template.json'), join(installRoot, 'cat-template.json'));
  initializeDesktopTemplate(installRoot, stateRoot);
  // The packaged installer seeds the state root as a pnpm workspace boundary.
  await writeFile(join(stateRoot, 'pnpm-workspace.yaml'), 'packages: []\n');

  return { tmpRoot, installRoot, stateRoot, outsideWorkspace, insideWorkspace, logsRoot };
}

/** Apply the layout to this process: env first, then cwd — both before any src import. */
function applyLayout(layout, { configRoot } = {}) {
  applyEnv({
    CAT_CAFE_RUNTIME_ROOT: layout.installRoot,
    CAT_CAFE_STATE_ROOT: layout.stateRoot,
    CAT_CAFE_WORKSPACE_ROOT: layout.outsideWorkspace,
    CAT_CAFE_CONFIG_ROOT: configRoot,
    CAT_CAFE_GLOBAL_CONFIG_ROOT: undefined,
    CAT_CAFE_USER_ID: OWNER_USER_ID,
    DEFAULT_OWNER_USER_ID: OWNER_USER_ID,
    CAT_TEMPLATE_PATH: undefined,
    REDIS_URL: undefined,
    // Same switch the repo's own test harness uses. It keeps pino on plain streams
    // instead of a transport worker; that worker inherits this process's
    // `--import tsx` and would try to resolve it from the packaged cwd, a
    // source-run-only artifact (the packaged install runs compiled JS).
    NODE_ENV: 'test',
    LOG_DIR: layout.logsRoot,
    EVIDENCE_DB: join(layout.logsRoot, 'evidence.sqlite'),
    UPLOAD_DIR: join(layout.logsRoot, 'uploads'),
    MEMORY_STORE: '1',
    CAT_CAFE_DISABLE_SHARED_STATE_PREFLIGHT: '1',
    CAT_CAFE_SKIP_HOMEDIR_MIGRATION: '1',
    PROJECT_ALLOWED_ROOTS: undefined,
    PROJECT_ALLOWED_ROOTS_APPEND: undefined,
    PROJECT_DENIED_ROOTS: undefined,
  });
  // Module-level constants in src read the cwd (startup project root, template paths).
  process.chdir(layout.stateRoot);
}

let modulesPromise;
/** Import every real module under test. Must run after `applyLayout()`. */
function loadModules() {
  modulesPromise ??= (async () => {
    const [
      fastifyModule,
      cookieModule,
      sessionAuth,
      health,
      accounts,
      cats,
      config,
      capabilitySnapshot,
      skills,
      mountRules,
      projectSetup,
      skillsWrite,
      skillsDrift,
      mcpDrift,
      unifiedDrift,
      configSecrets,
      callbackAuthDebug,
      homeState,
      capabilities,
      rules,
      avatars,
      projects,
      entityMemoryOwner,
      messages,
    ] = await Promise.all([
      import('fastify'),
      import('@fastify/cookie'),
      import('../../src/infrastructure/session-auth.js'),
      import('../../src/routes/boot/health.js'),
      import('../../src/routes/accounts.js'),
      import('../../src/routes/cats.js'),
      import('../../src/routes/config.js'),
      import('../../src/routes/capability-snapshot.js'),
      import('../../src/routes/skills.js'),
      import('../../src/routes/mount-rules.js'),
      import('../../src/routes/projects-setup.js'),
      import('../../src/routes/skills-write.js'),
      import('../../src/routes/skills-drift.js'),
      import('../../src/routes/mcp-drift.js'),
      import('../../src/routes/drift.js'),
      import('../../src/routes/config-secrets.js'),
      import('../../src/routes/callback-auth-debug.js'),
      import('../../src/routes/home-state.js'),
      import('../../src/routes/capabilities.js'),
      import('../../src/routes/rules.js'),
      import('../../src/routes/avatars.js'),
      import('../../src/routes/projects.js'),
      import('../../src/routes/entity-memory-owner.js'),
      import('../../src/routes/messages.js'),
    ]);
    return {
      Fastify: fastifyModule.default,
      fastifyCookie: cookieModule.default,
      sessionAuthPlugin: sessionAuth.sessionAuthPlugin,
      sessionRoute: sessionAuth.sessionRoute,
      registerHealthRoutes: health.registerHealthRoutes,
      accountsRoutes: accounts.accountsRoutes,
      catsRoutes: cats.catsRoutes,
      configRoutes: config.configRoutes,
      capabilitySnapshotRoutes: capabilitySnapshot.capabilitySnapshotRoutes,
      skillsRoutes: skills.skillsRoutes,
      mountRulesRoutes: mountRules.mountRulesRoutes,
      projectSetupRoute: projectSetup.projectSetupRoute,
      skillsWriteRoutes: skillsWrite.skillsWriteRoutes,
      skillsDriftRoutes: skillsDrift.skillsDriftRoutes,
      mcpDriftRoutes: mcpDrift.mcpDriftRoutes,
      unifiedDriftRoutes: unifiedDrift.unifiedDriftRoutes,
      configSecretsRoutes: configSecrets.configSecretsRoutes,
      registerCallbackAuthDebugRoute: callbackAuthDebug.registerCallbackAuthDebugRoute,
      homeStateRoutes: homeState.homeStateRoutes,
      capabilitiesRoutes: capabilities.capabilitiesRoutes,
      rulesRoutes: rules.rulesRoutes,
      avatarsRoutes: avatars.avatarsRoutes,
      projectsRoutes: projects.projectsRoutes,
      entityMemoryOwnerRoutes: entityMemoryOwner.entityMemoryOwnerRoutes,
      messagesRoutes: messages.messagesRoutes,
    };
  })();
  return modulesPromise;
}

/** The only fixture: the memory plugin contract the entity routes consume. */
const entityListProvider = {
  attempt: async () => ({ status: 'returned', value: [] }),
};

/** Services `POST /api/messages {content:'hi'}` touches before the workspace/capability guards. */
function messagesStubs() {
  return {
    messageStore: {},
    socketManager: {},
    registry: {},
    router: {},
    invocationQueue: { enqueue: async () => ({}) },
    threadStore: undefined,
  };
}

/** Register the real plugins the desktop API boots with, in production order. */
async function buildApp(modules, { stateRoot }) {
  const app = modules.Fastify({ logger: false, disableRequestLogging: true });

  await app.register(modules.fastifyCookie);
  await app.register(modules.sessionAuthPlugin);
  await app.register(modules.sessionRoute, { ownerUserId: OWNER_USER_ID });

  modules.registerHealthRoutes(app);

  await app.register(modules.accountsRoutes);
  await app.register(modules.catsRoutes, {});
  // Production passes the built-in theme root explicitly (index.ts:5993).
  await app.register(modules.configRoutes, {
    projectRoot: stateRoot,
    builtinThemesRoot: BUILTIN_THEMES_ROOT,
  });
  await app.register(modules.capabilitySnapshotRoutes, { mainRoot: stateRoot });
  await app.register(modules.skillsRoutes);
  // Production registers this without options; it resolves CAT_CAFE_STATE_ROOT.
  await app.register(modules.mountRulesRoutes);
  // Every remaining registration-time path/state consumer on the console surface:
  // these are the plugins that used to crash register() on a clean install.
  await app.register(modules.projectSetupRoute);
  await app.register(modules.skillsWriteRoutes);
  await app.register(modules.skillsDriftRoutes);
  await app.register(modules.mcpDriftRoutes);
  await app.register(modules.unifiedDriftRoutes);
  // Settings secrets + owner-gated debug telemetry + home-state (same-machine guards).
  await app.register(modules.configSecretsRoutes);
  modules.registerCallbackAuthDebugRoute(app);
  await app.register(modules.homeStateRoutes);
  // The capability board resolves its persistent registry at registration; rules,
  // avatars and the project switcher are the remaining console reads.
  await app.register(modules.capabilitiesRoutes);
  await app.register(modules.rulesRoutes);
  await app.register(modules.avatarsRoutes);
  await app.register(modules.projectsRoutes);
  await app.register(modules.entityMemoryOwnerRoutes, {
    ownerUserId: OWNER_USER_ID,
    provider: entityListProvider,
    proposalStore: { listByTarget: async () => [] },
    sourceReaders: {},
  });
  await app.register(modules.messagesRoutes, messagesStubs());

  // Registration is the thing under test: a packaged install must not crash here.
  try {
    await app.ready();
  } catch (error) {
    await app.close().catch(() => {});
    throw new Error(`Fastify route registration failed on the packaged layout: ${error?.stack ?? error}`);
  }
  return app;
}

function proxyHeaders(forwardedFor = LOOPBACK_FORWARDED_FOR, cookie) {
  const headers = {
    'x-forwarded-for': forwardedFor,
    'x-forwarded-host': '127.0.0.1:3003',
    origin: 'http://127.0.0.1:3003',
  };
  if (cookie) headers.cookie = cookie;
  return headers;
}

function describeResponse(res) {
  return `statusCode=${res.statusCode} body=${res.body}`;
}

function assertJsonOk(res, label) {
  assert.equal(res.statusCode, 200, `${label} must be 200 — ${describeResponse(res)}`);
  assert.match(
    String(res.headers['content-type'] ?? ''),
    /^application\/json/,
    `${label} must answer JSON — ${describeResponse(res)}`,
  );
  return res.json();
}

function assertProblem(res, label, { status, code }) {
  const allowed = Array.isArray(status) ? status : [status];
  assert.ok(
    allowed.includes(res.statusCode),
    `${label} must answer ${allowed.join(' or ')} — ${describeResponse(res)}`,
  );
  const body = res.json();
  if (code) assert.equal(body.code, code, `${label} must carry code ${code} — ${describeResponse(res)}`);
  return body;
}

function sessionCookie(res, label) {
  const setCookie = res.headers['set-cookie'];
  const raw = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  assert.equal(typeof raw, 'string', `${label} must set a session cookie — ${describeResponse(res)}`);
  assert.ok(raw.length > 0, `${label} must set a non-empty session cookie`);
  return raw.split(';')[0];
}

async function openOwnerSession(app) {
  const res = await app.inject({
    method: 'GET',
    url: '/api/session',
    headers: proxyHeaders(),
  });
  const body = assertJsonOk(res, 'GET /api/session');
  const cookie = sessionCookie(res, 'GET /api/session');
  return { res, body, cookie };
}

test('packaged clean install: three separated roots register the real API and keep the guards', async (t) => {
  const startedAt = Date.now();
  const restoreEnv = captureEnv(LAYOUT_ENV_KEYS);
  const originalCwd = process.cwd();
  const layout = await makeLayout();
  let app;

  t.after(async () => {
    try {
      // Close the app while its env/cwd are still the packaged layout, then restore.
      await app?.close();
    } finally {
      try {
        process.chdir(originalCwd);
      } finally {
        restoreEnv();
        await rm(layout.tmpRoot, { recursive: true, force: true });
      }
    }
  });

  // Env + cwd must be in place before any src module is imported (module-level constants).
  applyLayout(layout);
  const importsStartedAt = Date.now();
  const modules = await loadModules();
  const importsMs = Date.now() - importsStartedAt;

  const registrationStartedAt = Date.now();
  app = await buildApp(modules, { stateRoot: layout.stateRoot });
  const registrationMs = Date.now() - registrationStartedAt;

  // ── 1. Startup / registration ────────────────────────────────────────────
  const health = assertJsonOk(await app.inject({ method: 'GET', url: '/api/health' }), 'GET /api/health');
  assert.equal(health.status, 'ok', `GET /api/health must report ok — ${JSON.stringify(health)}`);

  // ── 2. Local owner session behind the desktop proxy ──────────────────────
  const { body: sessionBody, cookie: ownerCookie } = await openOwnerSession(app);
  assert.equal(
    sessionBody.userId,
    OWNER_USER_ID,
    `loopback-proxied /api/session must mint the local owner — ${JSON.stringify(sessionBody)}`,
  );
  assert.ok(
    typeof sessionBody.csrfToken === 'string' && sessionBody.csrfToken.length > 0,
    'local owner session must carry a CSRF token',
  );

  // ── 3. Every settings-page endpoint answers on the packaged layout ───────
  const settingsEndpoints = [
    '/api/accounts',
    '/api/cats',
    '/api/console-themes/packages',
    '/api/capabilities/snapshot',
    '/api/skills',
    '/api/mount-rules',
    '/api/memory/entities',
  ];
  const settingsBodies = new Map();
  for (const url of settingsEndpoints) {
    const res = await app.inject({ method: 'GET', url, headers: proxyHeaders(LOOPBACK_FORWARDED_FOR, ownerCookie) });
    settingsBodies.set(url, assertJsonOk(res, `GET ${url}`));
  }

  const themePackages = settingsBodies.get('/api/console-themes/packages');
  assert.ok(Array.isArray(themePackages.packages), 'console theme packages must be a list');
  const dshSystem = themePackages.packages.find((entry) => entry?.id === 'dsh-system');
  assert.ok(
    dshSystem,
    `built-in dsh-system theme package must be visible — ${JSON.stringify(themePackages.packages?.map?.((p) => p.id))}`,
  );
  assert.equal(dshSystem.builtin, true, 'dsh-system must be reported as built-in');
  assert.equal(dshSystem.defaultSelected, true, 'dsh-system must stay the default selection');

  // ── 4. Security counterexample: a forwarded remote client is not the owner ─
  const remoteSession = await app.inject({
    method: 'GET',
    url: '/api/session',
    headers: proxyHeaders(REMOTE_FORWARDED_FOR),
  });
  const remoteBody = assertJsonOk(remoteSession, 'GET /api/session (forwarded remote client)');
  assert.notEqual(
    remoteBody.userId,
    OWNER_USER_ID,
    `a forwarded LAN client must not be minted as the local owner — ${JSON.stringify(remoteBody)}`,
  );
  const remoteCookie = sessionCookie(remoteSession, 'GET /api/session (forwarded remote client)');

  for (const url of [
    '/api/console-themes/packages',
    '/api/accounts',
    '/api/capabilities/snapshot',
    '/api/memory/entities',
    '/api/home-state/self',
    '/api/debug/callback-auth',
  ]) {
    const res = await app.inject({
      method: 'GET',
      url,
      headers: proxyHeaders(REMOTE_FORWARDED_FOR, remoteCookie),
    });
    assert.ok(
      res.statusCode === 401 || res.statusCode === 403,
      `non-owner ${url} must be refused by the real owner gate — ${describeResponse(res)}`,
    );
  }

  // Identity-only endpoints have no owner gate in this codebase: they answer the
  // authenticated non-owner, and expose no owner-only data nor accept a write.
  for (const url of ['/api/cats', '/api/skills', '/api/mount-rules']) {
    const res = await app.inject({
      method: 'GET',
      url,
      headers: proxyHeaders(REMOTE_FORWARDED_FOR, remoteCookie),
    });
    assertJsonOk(res, `GET ${url} (identity-scoped, non-owner)`);
  }

  // ── 5. Default workspace inside the runtime root is refused before enqueue ─
  process.env.CAT_CAFE_WORKSPACE_ROOT = layout.insideWorkspace;
  try {
    const res = await app.inject({
      method: 'POST',
      url: '/api/messages',
      headers: proxyHeaders(LOOPBACK_FORWARDED_FOR, ownerCookie),
      payload: { content: 'hi' },
    });
    assertProblem(res, 'POST /api/messages (workspace inside runtime root)', {
      status: 409,
      code: 'DEFAULT_WORKSPACE_UNAVAILABLE',
    });
  } finally {
    process.env.CAT_CAFE_WORKSPACE_ROOT = layout.outsideWorkspace;
  }

  // ── 6. Corrupt capabilities registry is reported, never overwritten ───────
  const capabilitiesPath = join(layout.stateRoot, '.cat-cafe', 'capabilities.json');
  await mkdir(join(layout.stateRoot, '.cat-cafe'), { recursive: true });
  const corruptSource = '{ this is not json';
  await writeFile(capabilitiesPath, corruptSource, 'utf8');
  const before = await readFile(capabilitiesPath);

  const corruptRes = await app.inject({
    method: 'POST',
    url: '/api/messages',
    headers: proxyHeaders(LOOPBACK_FORWARDED_FOR, ownerCookie),
    payload: { content: 'hi' },
  });
  assertProblem(corruptRes, 'POST /api/messages (corrupt capabilities registry)', {
    status: 409,
    code: 'CAPABILITIES_SOURCE_INVALID',
  });

  assertJsonOk(await app.inject({ method: 'GET', url: '/api/health' }), 'GET /api/health (after corrupt registry)');
  const after = await readFile(capabilitiesPath);
  assert.ok(
    before.equals(after),
    `a corrupt capabilities.json must never be rewritten — before=${JSON.stringify(before.toString('utf8'))} after=${JSON.stringify(after.toString('utf8'))}`,
  );

  const elapsedMs = Date.now() - startedAt;
  t.diagnostic(
    `packaged clean install ({CAT_CAFE_CONFIG_ROOT} unset): ${elapsedMs}ms (imports ${importsMs}ms, registration ${registrationMs}ms)`,
  );
  assert.ok(elapsedMs < 10000, `packaged layout smoke must stay under 10s — took ${elapsedMs}ms`);
});

test('packaged clean install: CAT_CAFE_CONFIG_ROOT equal to CAT_CAFE_STATE_ROOT still boots', async (t) => {
  const startedAt = Date.now();
  const restoreEnv = captureEnv(LAYOUT_ENV_KEYS);
  const originalCwd = process.cwd();
  const layout = await makeLayout('packaged-layout-config-smoke-');
  let app;

  t.after(async () => {
    try {
      await app?.close();
    } finally {
      try {
        process.chdir(originalCwd);
      } finally {
        restoreEnv();
        await rm(layout.tmpRoot, { recursive: true, force: true });
      }
    }
  });

  // The desktop also passes the writable project as the durable config root.
  applyLayout(layout, { configRoot: layout.stateRoot });
  const importsStartedAt = Date.now();
  const modules = await loadModules();
  const importsMs = Date.now() - importsStartedAt;

  const registrationStartedAt = Date.now();
  app = await buildApp(modules, { stateRoot: layout.stateRoot });
  const registrationMs = Date.now() - registrationStartedAt;

  assertJsonOk(await app.inject({ method: 'GET', url: '/api/health' }), 'GET /api/health (config root = state root)');

  const { body: sessionBody, cookie } = await openOwnerSession(app);
  assert.equal(
    sessionBody.userId,
    OWNER_USER_ID,
    `loopback-proxied /api/session must mint the local owner — ${JSON.stringify(sessionBody)}`,
  );

  assertJsonOk(
    await app.inject({
      method: 'GET',
      url: '/api/capabilities/snapshot',
      headers: proxyHeaders(LOOPBACK_FORWARDED_FOR, cookie),
    }),
    'GET /api/capabilities/snapshot (config root = state root)',
  );
  assertJsonOk(
    await app.inject({
      method: 'GET',
      url: '/api/console-themes/packages',
      headers: proxyHeaders(LOOPBACK_FORWARDED_FOR, cookie),
    }),
    'GET /api/console-themes/packages (config root = state root)',
  );

  const elapsedMs = Date.now() - startedAt;
  t.diagnostic(
    `packaged clean install (CAT_CAFE_CONFIG_ROOT === CAT_CAFE_STATE_ROOT): ${elapsedMs}ms (imports ${importsMs}ms, registration ${registrationMs}ms)`,
  );
  assert.ok(elapsedMs < 10000, `packaged layout smoke must stay under 10s — took ${elapsedMs}ms`);
});
