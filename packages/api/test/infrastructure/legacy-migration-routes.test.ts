import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import Fastify from 'fastify';
import {
  dismissLegacySource,
  readLegacyMigrationState,
  recordLegacyImport,
} from '../../src/infrastructure/legacy-migration-state.js';
import { registerBootStatusRoutes } from '../../src/routes/boot/boot-status.js';
import { legacyMigrationRoutes } from '../../src/routes/legacy-migration/legacy-migration.js';
import {
  buildLegacyMigrationKickoffPrompt,
  loadLegacyMigrationSkillText,
} from '../../src/routes/legacy-migration/legacy-migration-prompt.js';

const tempRoots: string[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

function makeLegacyRoot(): { root: string; dataDir: string; projectRoot: string } {
  const base = tempDir('cat-cafe-legacy-routes-');
  const root = join(base, 'legacy');
  const active = join(base, 'active');
  mkdirSync(join(root, 'data', 'redis', 'appendonlydir'), { recursive: true });
  mkdirSync(join(root, 'project', '.cat-cafe'), { recursive: true });
  writeFileSync(join(root, 'data', 'redis', 'appendonlydir', 'placeholder.aof'), 'legacy-aof-placeholder');
  writeFileSync(
    join(root, 'project', 'cat-template.json'),
    JSON.stringify({
      version: 2,
      roleTemplates: [
        {
          id: 'legacy-cartographer',
          name: '旧版地图师',
          nickname: '墨墨',
          roleDescription: '整理旧版知识地图',
          systemPrompt: '保留旧版系统提示词与技能引用',
          skills: ['memory-search-best-practices'],
          defaultModel: 'claude-2.1',
          spawnInProjectRoot: true,
        },
      ],
    }),
  );
  writeFileSync(
    join(root, 'project', '.cat-cafe', 'cat-catalog.json'),
    JSON.stringify({ version: 2, breeds: [], roster: {} }),
  );
  writeFileSync(join(root, 'project', 'memories.json'), JSON.stringify({ memories: [] }));
  writeFileSync(join(root, 'project', 'phrases.json'), JSON.stringify({ phrases: [] }));
  mkdirSync(join(active, 'project', '.cat-cafe'), { recursive: true });
  mkdirSync(join(active, 'uploads'), { recursive: true });
  return { root, dataDir: join(active, 'data'), projectRoot: join(active, 'project') };
}

after(() => {
  for (const dir of tempRoots) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows may keep a transient handle; this is test scratch space only.
    }
  }
});

describe('legacy migration kickoff context injection', () => {
  it('loads the packaged SKILL.md and injects its full procedure plus sourceId', () => {
    const skillText = loadLegacyMigrationSkillText();
    assert.ok(skillText, 'cat-cafe-skills/legacy-data-migration/SKILL.md must be loadable');
    assert.match(skillText, /只读/);
    assert.match(skillText, /legacy-migration/);
    assert.match(skillText, /import-bundle/);

    const prompt = buildLegacyMigrationKickoffPrompt({
      skillText,
      source: {
        id: 'epoch-v1',
        epoch: 1,
        roleCount: 1,
        threadCount: 2,
        roles: [
          {
            legacyId: 'legacy-cartographer',
            name: '旧版地图师',
            legacyModel: 'claude-2.1',
            recommendedModel: 'claude-sonnet-4-6',
          },
        ],
      },
      apiBaseUrl: 'http://127.0.0.1:43210',
      ownerUserId: 'owner-user',
      activeEpoch: 2,
    });
    // The complete SKILL.md text is embedded verbatim, not discovered from a
    // The client-side skill directory is not mounted.
    assert.ok(prompt.includes(skillText), 'prompt must embed the full SKILL.md text');
    assert.match(prompt, /epoch-v1/);
    assert.match(prompt, /spawnInProjectRoot|只读/);
    assert.match(prompt, /\/api\/legacy-migration\/import-bundle/);
    assert.match(prompt, /\/api\/legacy-migration\/scan/);
    assert.match(prompt, /claude-2\.1\s*→\s*claude-sonnet-4-6/);
    assert.match(prompt, /Epoch v2/);
  });
});

describe('boot status legacyStorage', () => {
  it('reports detected:false when no legacy source exists', async () => {
    const app = Fastify();
    registerBootStatusRoutes(app, {
      readLegacyStorage: async () => ({ activeEpoch: 1, detected: false, sources: [] }),
      now: () => 123,
    });
    const response = await app.inject({ method: 'GET', url: '/api/boot/status' });
    assert.equal(response.statusCode, 200);
    const body = response.json();
    assert.equal(body.status, 'ok');
    assert.deepEqual(body.legacyStorage, { activeEpoch: 1, detected: false, sources: [] });
    const alias = await app.inject({ method: 'GET', url: '/boot/status' });
    assert.equal(alias.statusCode, 200);
    assert.equal(alias.json().legacyStorage.detected, false);
    await app.close();
  });

  it('keeps the liveness surface alive when the legacy probe throws', async () => {
    const app = Fastify();
    registerBootStatusRoutes(app, {
      readLegacyStorage: async () => {
        throw new Error('probe exploded');
      },
    });
    const response = await app.inject({ method: 'GET', url: '/api/boot/status' });
    assert.equal(response.statusCode, 200);
    assert.equal(response.json().legacyStorage.detected, false);
    await app.close();
  });
});

describe('legacy migration state', () => {
  it('merges dismissals and aggregate import counters per source', () => {
    const dir = tempDir('cat-cafe-legacy-state-');
    dismissLegacySource(dir, 'epoch-v1', 100);
    recordLegacyImport(
      dir,
      'epoch-v1',
      { roles: 1, threads: 2, messages: 5, memories: 1, phrases: 1, attachments: 0, total: 10 },
      { skipped: 1, duplicates: 0, now: 200 },
    );
    recordLegacyImport(
      dir,
      'epoch-v1',
      { roles: 0, threads: 1, messages: 2, memories: 0, phrases: 0, attachments: 0, total: 3 },
      { skipped: 0, duplicates: 2, now: 300 },
    );
    const state = readLegacyMigrationState(dir);
    assert.equal(state.dismissed['epoch-v1'], 100);
    assert.equal(state.imports['epoch-v1']?.roles, 1);
    assert.equal(state.imports['epoch-v1']?.threads, 3);
    assert.equal(state.imports['epoch-v1']?.total, 13);
    assert.equal(state.imports['epoch-v1']?.runs, 2);
    assert.equal(state.imports['epoch-v1']?.lastImportAt, 300);
  });
});

describe('POST /api/legacy-migration/start-session', () => {
  it('creates 旧版数据迁移助手, injects SKILL.md + sourceId into the first context and dispatches to the default assistant', async () => {
    const { root, dataDir, projectRoot } = makeLegacyRoot();
    const app = Fastify();
    const dispatched: Array<Record<string, unknown>> = [];
    app.post('/api/messages', async (request, reply) => {
      dispatched.push(request.body as Record<string, unknown>);
      return reply.code(202).send({ ok: true });
    });
    const threads: Array<{ id: string; title: string; preferredCats?: string[]; participants?: string[] }> = [];
    const threadStore = {
      async create(userId: string, title?: string) {
        const thread = { id: `thread-migration-${threads.length + 1}`, title: title ?? '', userId };
        threads.push(thread);
        return thread;
      },
      async updatePreferredCats(threadId: string, cats: string[]) {
        const thread = threads.find((item) => item.id === threadId);
        if (thread) thread.preferredCats = cats;
      },
      async addParticipants(threadId: string, cats: string[]) {
        const thread = threads.find((item) => item.id === threadId);
        if (thread) thread.participants = cats;
      },
    };
    const appended: Array<Record<string, unknown>> = [];
    const messageStore = {
      async append(message: Record<string, unknown>) {
        appended.push(message);
        return { ...message, id: `msg-${appended.length}` };
      },
    };
    const env = {
      ...process.env,
      CAT_CAFE_STORAGE_EPOCH: '2',
      CAT_CAFE_LEGACY_STORAGE_ROOTS: JSON.stringify([
        { id: 'epoch-v1', epoch: 1, root, relativeRoot: '.', detectedAt: 1000, dismissed: false },
      ]),
      CAT_CAFE_DATA_DIR: dataDir,
      CAT_CAFE_LEGACY_MIGRATION_STATE_DIR: dataDir,
    };
    await app.register(legacyMigrationRoutes, {
      ownerUserId: 'owner-user',
      projectRoot,
      dataDir,
      uploadDir: join(dataDir, '..', 'uploads'),
      threadStore: threadStore as never,
      messageStore: messageStore as never,
      env,
      resolveDefaultCatId: () => 'legacy-cartographer',
    });
    const response = await app.inject({
      method: 'POST',
      url: '/api/legacy-migration/start-session',
      headers: { 'x-cat-cafe-user': 'owner-user' },
      payload: { sourceId: 'epoch-v1' },
    });
    assert.equal(response.statusCode, 200, response.body);
    const body = response.json();
    assert.equal(body.threadId, 'thread-migration-1');
    assert.equal(body.title, '旧版数据迁移助手');
    assert.equal(body.catId, 'legacy-cartographer');
    assert.equal(body.sourceId, 'epoch-v1');
    assert.equal(body.dispatched, true);

    const firstThread = threads[0];
    assert.deepEqual(firstThread?.preferredCats, ['legacy-cartographer']);
    assert.equal(dispatched.length, 1);
    const sent = dispatched[0] as { threadId: string; content: string; mentions: string[] };
    assert.equal(sent.threadId, 'thread-migration-1');
    assert.deepEqual(sent.mentions, ['legacy-cartographer']);
    const skillText = loadLegacyMigrationSkillText();
    assert.ok(skillText && sent.content.includes(skillText), 'the dispatched first message must embed SKILL.md');
    assert.match(sent.content, /epoch-v1/);
    assert.match(sent.content, /import-bundle/);
    assert.match(sent.content, /只读/);
    assert.equal(appended.length, 0, 'the normal dispatch path should not need the fallback append');
    await app.close();
  });

  it('requires owner authentication', async () => {
    const { root, dataDir, projectRoot } = makeLegacyRoot();
    const app = Fastify();
    await app.register(legacyMigrationRoutes, {
      ownerUserId: 'owner-user',
      projectRoot,
      dataDir,
      uploadDir: join(dataDir, '..', 'uploads'),
      threadStore: {} as never,
      messageStore: {} as never,
      env: {
        ...process.env,
        CAT_CAFE_LEGACY_STORAGE_ROOTS: JSON.stringify([{ id: 'epoch-v1', epoch: 1, root }]),
        CAT_CAFE_DATA_DIR: dataDir,
        CAT_CAFE_LEGACY_MIGRATION_STATE_DIR: dataDir,
      },
    });
    const noIdentity = await app.inject({ method: 'POST', url: '/api/legacy-migration/start-session' });
    assert.equal(noIdentity.statusCode, 401);
    const scanWithoutAuth = await app.inject({ method: 'POST', url: '/api/legacy-migration/scan' });
    assert.equal(scanWithoutAuth.statusCode, 401);
    const dismissWithoutAuth = await app.inject({
      method: 'POST',
      url: '/api/legacy-migration/dismiss',
      payload: { sourceId: 'epoch-v1' },
    });
    assert.equal(dismissWithoutAuth.statusCode, 401);
    await app.close();
  });
});

describe('POST /api/legacy-migration/scan shadow temp root', () => {
  function scanAppWithShadow(env: NodeJS.ProcessEnv) {
    const { root, dataDir, projectRoot } = makeLegacyRoot();
    const captured: Array<{ id: string; tempRoot?: string }> = [];
    const app = Fastify();
    return app
      .register(legacyMigrationRoutes, {
        ownerUserId: 'owner-user',
        projectRoot,
        dataDir,
        uploadDir: join(dataDir, '..', 'uploads'),
        threadStore: {} as never,
        messageStore: {} as never,
        env: {
          CAT_CAFE_STORAGE_EPOCH: '2',
          CAT_CAFE_LEGACY_STORAGE_ROOTS: JSON.stringify([{ id: 'epoch-v1', epoch: 1, root }]),
          CAT_CAFE_DATA_DIR: dataDir,
          CAT_CAFE_LEGACY_MIGRATION_STATE_DIR: dataDir,
          ...env,
        },
        readLegacyRedisShadow: async (ref, opts) => {
          captured.push({ id: String(ref.id), tempRoot: opts?.tempRoot });
          return {
            threads: [
              {
                id: 'thread-legacy-scan',
                title: '旧会话',
                createdAt: 1,
                updatedAt: 2,
                messageCount: 0,
                participants: [],
                messages: [],
              },
            ],
            labels: [],
            summaries: [],
            readStates: [],
            diagnostics: { sourceId: String(ref.id), warnings: [], skippedRecords: [] },
            excluded: ['旧插件库存', '运行态锁', '旧日志'],
          };
        },
      })
      .then(() => ({ app, captured, dataDir }));
  }

  it('defaults to <options.dataDir>/legacy-migration/shadow-tmp when CAT_CAFE_LEGACY_MIGRATION_TMPDIR is unset', async () => {
    const { app, captured, dataDir } = await scanAppWithShadow({});
    const response = await app.inject({
      method: 'POST',
      url: '/api/legacy-migration/scan',
      headers: { 'x-cat-cafe-user': 'owner-user' },
      payload: { sourceId: 'epoch-v1' },
    });
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(captured.length, 1);
    assert.equal(captured[0]?.id, 'epoch-v1');
    assert.equal(
      captured[0]?.tempRoot,
      join(dataDir, 'legacy-migration', 'shadow-tmp'),
      'scan must keep the shadow Redis copy inside the active data slot by default',
    );
    const body = response.json() as {
      sources: Array<{ id: string; threads: Array<{ title: string }> }>;
    };
    assert.equal(body.sources[0]?.id, 'epoch-v1');
    assert.equal(body.sources[0]?.threads[0]?.title, '旧会话');
    await app.close();
  });

  it('honors and trims an explicit CAT_CAFE_LEGACY_MIGRATION_TMPDIR override', async () => {
    const custom = tempDir('cat-cafe-shadow-custom-');
    const customRoot = join(custom, 'explicit-shadow-root');
    const { app, captured } = await scanAppWithShadow({
      CAT_CAFE_LEGACY_MIGRATION_TMPDIR: `  ${customRoot}  `,
    });
    const response = await app.inject({
      method: 'POST',
      url: '/api/legacy-migration/scan',
      headers: { 'x-cat-cafe-user': 'owner-user' },
      payload: { sourceId: 'epoch-v1' },
    });
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(captured[0]?.tempRoot, customRoot);
    await app.close();
  });
});
