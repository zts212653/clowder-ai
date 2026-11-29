/**
 * Skills write-route owner gate tests (AC-E4)
 * POST /api/skills/sync must require DEFAULT_OWNER_USER_ID match (fail-closed).
 */

import assert from 'node:assert/strict';
import { lstat, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { DEFAULT_MOUNT_RULES } from '@cat-cafe/shared';
import Fastify from 'fastify';
import { writeCapabilitiesConfig } from '../dist/config/capabilities/capability-orchestrator.js';
import { writeMountRules } from '../dist/config/mount/mount-rules-store.js';
import { skillsRoutes } from '../dist/routes/skills.js';
import { skillsWriteRoutes } from '../dist/routes/skills-write.js';
import { resolveStartupProjectRoot } from '../dist/utils/startup-root.js';

const OWNER_ID = 'owner-user';
const NON_OWNER_ID = 'random-visitor';
const LOCAL_WRITE_HEADERS = {
  'x-test-session-user': OWNER_ID,
  origin: 'http://localhost:3003',
  host: 'localhost:3003',
};

const CHECKOUT_CAPABILITIES_PATH = join(resolveStartupProjectRoot(), '.cat-cafe', 'capabilities.json');

async function readCheckoutCapabilitiesBytes() {
  try {
    return await readFile(CHECKOUT_CAPABILITIES_PATH);
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
}

async function buildSkillsApp(opts = {}) {
  const app = Fastify();
  app.addHook('preHandler', async (request) => {
    const sessionUser = request.headers['x-test-session-user'];
    if (typeof sessionUser === 'string' && sessionUser.trim()) {
      request.sessionUserId = sessionUser.trim();
    }
  });
  await app.register(skillsRoutes, opts);
  await app.register(skillsWriteRoutes, opts);
  await app.ready();
  return app;
}

async function pathExists(path) {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

describe('Skills write-route owner gate (AC-E4)', () => {
  /** @type {Buffer | null} */
  let checkoutCapabilitiesBefore;
  /** @type {string} */
  let defaultMainRoot;

  beforeEach(async () => {
    checkoutCapabilitiesBefore = await readCheckoutCapabilitiesBytes();
    defaultMainRoot = await realpath(await mkdtemp(join(tmpdir(), 'skills-owner-gate-main-')));
  });

  afterEach(async () => {
    try {
      const checkoutCapabilitiesAfter = await readCheckoutCapabilitiesBytes();
      if (checkoutCapabilitiesBefore === null) {
        assert.equal(
          checkoutCapabilitiesAfter,
          null,
          'skills-owner-gate tests must never create checkout-root .cat-cafe/capabilities.json',
        );
      } else {
        assert.ok(
          checkoutCapabilitiesAfter?.equals(checkoutCapabilitiesBefore),
          'skills-owner-gate tests must never modify checkout-root .cat-cafe/capabilities.json',
        );
      }
    } finally {
      await rm(defaultMainRoot, { recursive: true, force: true });
    }
  });

  it('POST /api/skills/sync returns 403 when user is not owner', async () => {
    const prev = process.env.DEFAULT_OWNER_USER_ID;
    process.env.DEFAULT_OWNER_USER_ID = OWNER_ID;

    const app = await buildSkillsApp({ mainProjectRoot: defaultMainRoot });
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/api/skills/sync',
        headers: { ...LOCAL_WRITE_HEADERS, 'x-test-session-user': NON_OWNER_ID },
        payload: {},
      });

      assert.equal(res.statusCode, 403, 'non-owner should get 403');
      const body = JSON.parse(res.body);
      assert.ok(body.error, 'should return error message');
    } finally {
      if (prev === undefined) delete process.env.DEFAULT_OWNER_USER_ID;
      else process.env.DEFAULT_OWNER_USER_ID = prev;
      await app.close();
    }
  });

  it('POST /api/skills/sync allows access in single-user mode when DEFAULT_OWNER_USER_ID is unset (issue #794)', async () => {
    const prev = process.env.DEFAULT_OWNER_USER_ID;
    delete process.env.DEFAULT_OWNER_USER_ID;

    const app = await buildSkillsApp({ mainProjectRoot: defaultMainRoot });
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/api/skills/sync',
        headers: { ...LOCAL_WRITE_HEADERS, 'x-test-session-user': 'any-user' },
        payload: {},
      });

      assert.equal(res.statusCode, 200, res.body);
      assert.equal(
        await pathExists(join(defaultMainRoot, '.cat-cafe/capabilities.json')),
        true,
        'sync writes must stay confined to the isolated temporary root',
      );
    } finally {
      if (prev === undefined) delete process.env.DEFAULT_OWNER_USER_ID;
      else process.env.DEFAULT_OWNER_USER_ID = prev;
      await app.close();
    }
  });

  it('POST /api/skills/sync rejects owner writes from non-local browser origins before syncing', async () => {
    const prev = process.env.DEFAULT_OWNER_USER_ID;
    process.env.DEFAULT_OWNER_USER_ID = OWNER_ID;
    const projectDir = await mkdtemp(join(tmpdir(), 'skills-sync-route-remote-origin-'));

    const app = await buildSkillsApp({ mainProjectRoot: defaultMainRoot });
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/api/skills/sync',
        headers: {
          'x-test-session-user': OWNER_ID,
          origin: 'https://cafe.example.com',
          host: 'localhost:3003',
        },
        payload: { projectPath: projectDir },
      });

      assert.equal(res.statusCode, 403);
      assert.equal(await pathExists(join(projectDir, '.claude/skills')), false, 'remote write must not sync skills');
    } finally {
      if (prev === undefined) delete process.env.DEFAULT_OWNER_USER_ID;
      else process.env.DEFAULT_OWNER_USER_ID = prev;
      await app.close();
      await rm(projectDir, { recursive: true, force: true });
    }
  });

  it('POST /api/skills/sync-skill rejects owner writes from non-local browser origins before mounting', async () => {
    const prev = process.env.DEFAULT_OWNER_USER_ID;
    process.env.DEFAULT_OWNER_USER_ID = OWNER_ID;
    const mainRoot = await mkdtemp(join(tmpdir(), 'skills-sync-skill-remote-origin-main-'));
    const projectDir = await mkdtemp(join(tmpdir(), 'skills-sync-skill-remote-origin-'));
    await writeCapabilitiesConfig(mainRoot, {
      version: 2,
      capabilities: [{ id: 'debugging', type: 'skill', enabled: true, source: 'cat-cafe' }],
    });

    const app = await buildSkillsApp({ mainProjectRoot: mainRoot });
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/api/skills/sync-skill',
        headers: {
          'x-test-session-user': OWNER_ID,
          origin: 'https://cafe.example.com',
          host: 'localhost:3003',
        },
        payload: { projectPath: projectDir, skillName: 'debugging' },
      });

      assert.equal(res.statusCode, 403);
      assert.equal(
        await pathExists(join(projectDir, '.claude/skills/debugging')),
        false,
        'remote write must not mount the requested skill',
      );
    } finally {
      if (prev === undefined) delete process.env.DEFAULT_OWNER_USER_ID;
      else process.env.DEFAULT_OWNER_USER_ID = prev;
      await app.close();
      await rm(mainRoot, { recursive: true, force: true });
      await rm(projectDir, { recursive: true, force: true });
    }
  });

  it('POST /api/skills/sync rejects header-only (forgeable) identity', async () => {
    const prev = process.env.DEFAULT_OWNER_USER_ID;
    process.env.DEFAULT_OWNER_USER_ID = OWNER_ID;

    const app = await buildSkillsApp({ mainProjectRoot: defaultMainRoot });
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/api/skills/sync',
        headers: {
          origin: LOCAL_WRITE_HEADERS.origin,
          host: LOCAL_WRITE_HEADERS.host,
          'x-cat-cafe-user': OWNER_ID,
        },
        payload: {},
      });
      assert.equal(res.statusCode, 401, 'header-only identity should be rejected');
    } finally {
      if (prev === undefined) delete process.env.DEFAULT_OWNER_USER_ID;
      else process.env.DEFAULT_OWNER_USER_ID = prev;
      await app.close();
    }
  });

  it('POST /api/skills/sync succeeds when user matches owner via session', async () => {
    const prev = process.env.DEFAULT_OWNER_USER_ID;
    process.env.DEFAULT_OWNER_USER_ID = OWNER_ID;

    const app = await buildSkillsApp({ mainProjectRoot: defaultMainRoot });
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/api/skills/sync',
        headers: LOCAL_WRITE_HEADERS,
        payload: {},
      });

      assert.equal(res.statusCode, 200, res.body);
      assert.equal(
        await pathExists(join(defaultMainRoot, '.cat-cafe/capabilities.json')),
        true,
        'sync writes must stay confined to the isolated temporary root',
      );
    } finally {
      if (prev === undefined) delete process.env.DEFAULT_OWNER_USER_ID;
      else process.env.DEFAULT_OWNER_USER_ID = prev;
      await app.close();
    }
  });

  it('POST /api/skills/sync honors selected project mount rules', async () => {
    const prev = process.env.DEFAULT_OWNER_USER_ID;
    process.env.DEFAULT_OWNER_USER_ID = OWNER_ID;
    const projectDir = await mkdtemp(join(tmpdir(), 'skills-sync-route-rules-'));
    const rules = {
      ...DEFAULT_MOUNT_RULES,
      mountPoints: {
        ...DEFAULT_MOUNT_RULES.mountPoints,
        kimi: { enabled: false, path: '.kimi/skills' },
      },
    };
    await writeMountRules(projectDir, rules);

    const app = await buildSkillsApp({ mainProjectRoot: defaultMainRoot });
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/api/skills/sync',
        headers: LOCAL_WRITE_HEADERS,
        payload: { projectPath: projectDir },
      });

      assert.equal(res.statusCode, 200);
      assert.equal(await pathExists(join(projectDir, '.claude/skills')), true, 'enabled provider should be synced');
      assert.equal(await pathExists(join(projectDir, '.kimi/skills')), false, 'disabled provider must not be synced');
    } finally {
      if (prev === undefined) delete process.env.DEFAULT_OWNER_USER_ID;
      else process.env.DEFAULT_OWNER_USER_ID = prev;
      await app.close();
      await rm(projectDir, { recursive: true, force: true });
    }
  });

  it('POST /api/skills/sync redirects runtime-root writes to the persistent workspace', async () => {
    const prevOwner = process.env.DEFAULT_OWNER_USER_ID;
    const prevRuntimeRoot = process.env.CAT_CAFE_RUNTIME_ROOT;
    const prevWorkspaceRoot = process.env.CAT_CAFE_WORKSPACE_ROOT;
    process.env.DEFAULT_OWNER_USER_ID = OWNER_ID;
    const runtimeRoot = await mkdtemp(join(tmpdir(), 'skills-sync-runtime-root-'));
    const workspaceRoot = await mkdtemp(join(tmpdir(), 'skills-sync-workspace-root-'));
    process.env.CAT_CAFE_RUNTIME_ROOT = runtimeRoot;
    process.env.CAT_CAFE_WORKSPACE_ROOT = workspaceRoot;

    const app = await buildSkillsApp({ mainProjectRoot: workspaceRoot });
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/api/skills/sync',
        headers: LOCAL_WRITE_HEADERS,
        payload: { projectPath: runtimeRoot },
      });

      assert.equal(res.statusCode, 200, res.body);
      assert.equal(await pathExists(join(workspaceRoot, '.claude/skills')), true);
      assert.equal(
        await pathExists(join(runtimeRoot, '.claude/skills')),
        false,
        'runtime checkout must remain untouched',
      );
    } finally {
      if (prevOwner === undefined) delete process.env.DEFAULT_OWNER_USER_ID;
      else process.env.DEFAULT_OWNER_USER_ID = prevOwner;
      if (prevRuntimeRoot === undefined) delete process.env.CAT_CAFE_RUNTIME_ROOT;
      else process.env.CAT_CAFE_RUNTIME_ROOT = prevRuntimeRoot;
      if (prevWorkspaceRoot === undefined) delete process.env.CAT_CAFE_WORKSPACE_ROOT;
      else process.env.CAT_CAFE_WORKSPACE_ROOT = prevWorkspaceRoot;
      await app.close();
      await rm(runtimeRoot, { recursive: true, force: true });
      await rm(workspaceRoot, { recursive: true, force: true });
    }
  });

  it('POST /api/skills/sync mounts configured custom paths', async () => {
    const prev = process.env.DEFAULT_OWNER_USER_ID;
    process.env.DEFAULT_OWNER_USER_ID = OWNER_ID;
    const mainRoot = await mkdtemp(join(tmpdir(), 'skills-sync-custom-paths-main-'));
    const projectDir = await mkdtemp(join(tmpdir(), 'skills-sync-route-custom-paths-'));
    const customDir = join('custom-client', 'skills');
    const customDirPath = join(projectDir, customDir);
    const rules = {
      ...DEFAULT_MOUNT_RULES,
      mountPoints: Object.fromEntries(
        Object.entries(DEFAULT_MOUNT_RULES.mountPoints).map(([id, provider]) => [id, { ...provider, enabled: false }]),
      ),
      customPaths: [{ alias: 'acp', path: customDir }],
    };
    await writeMountRules(projectDir, rules);
    // Global config: debugging enabled without per-skill mountPaths restriction
    await writeCapabilitiesConfig(mainRoot, {
      version: 2,
      capabilities: [{ id: 'debugging', type: 'skill', enabled: true, source: 'cat-cafe' }],
    });

    const app = await buildSkillsApp({ mainProjectRoot: mainRoot });
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/api/skills/sync',
        headers: LOCAL_WRITE_HEADERS,
        payload: { projectPath: projectDir },
      });

      assert.equal(res.statusCode, 200, res.body);
      assert.equal(
        await pathExists(join(customDirPath, 'debugging')),
        true,
        'custom mount path should receive managed skill symlinks during sync',
      );
    } finally {
      if (prev === undefined) delete process.env.DEFAULT_OWNER_USER_ID;
      else process.env.DEFAULT_OWNER_USER_ID = prev;
      await app.close();
      await rm(mainRoot, { recursive: true, force: true });
      await rm(projectDir, { recursive: true, force: true });
    }
  });
});
