/**
 * Legacy storage migration primitives — unit + real-shadow-redis tests.
 *
 * All temp dirs are fresh mkdtemp directories (never real data roots); all
 * Redis instances bind a random loopback port only. The real shadow test
 * skips only when no bundled/portable redis-server binary can be resolved.
 */

import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Redis } from 'ioredis';
import {
  importLegacyBundle,
  LegacyBundleValidationError,
  type LegacyMessageStorePort,
  type LegacyThreadStorePort,
  legacyImportBundleSchema,
} from '../../src/infrastructure/migration/legacy-bundle-importer.js';
import { openLegacyContentStore } from '../../src/infrastructure/migration/legacy-content-store.js';
import { LEGACY_EXCLUDED_LABELS } from '../../src/infrastructure/migration/legacy-migration-types.js';
import {
  applyLegacyAofLayoutOnCopy,
  LegacyRedisShadowError,
  legacyRedisServerCandidates,
  readLegacyRedisShadow,
  resolveLegacyRedisServerPath,
} from '../../src/infrastructure/migration/legacy-redis-shadow-reader.js';
import {
  DEFAULT_AVAILABLE_MODELS,
  readAvailableModels,
  readLegacyRoles,
  recommendRoleModelMapping,
} from '../../src/infrastructure/migration/legacy-role-reader.js';
import {
  inspectLegacySource,
  inspectLegacyStorage,
  parseLegacySourcesFromEnv,
  readLegacySourcesFromEnv,
} from '../../src/infrastructure/migration/legacy-storage-inspector.js';
import { openMigrationLedger } from '../../src/infrastructure/migration/migration-ledger.js';

const testDir = dirname(fileURLToPath(import.meta.url));
const worktreeRoot = resolve(testDir, '../../../..');

/**
 * Redis on Windows cannot create `appendonlydir` under %TEMP% in this
 * environment (EACCES), so redis-using tests prefer the harness-provided
 * `CAT_CAFE_LEGACY_MIGRATION_TMPDIR` or a worktree-local scratch root. Each
 * test still gets its own mkdtemp directory and removes it afterwards.
 */
function tempBase(): string {
  const configured = process.env.CAT_CAFE_LEGACY_MIGRATION_TMPDIR?.trim();
  return configured ? resolve(configured) : join(worktreeRoot, '.tmp-storage-epoch', 'legacy-migration-tests');
}

function makeTempDir(prefix: string): string {
  const base = tempBase();
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, prefix));
}

function removeDir(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    // best-effort cleanup
  }
}

interface TreeEntry {
  sha256: string;
  mtimeMs: number;
  size: number;
}

function captureTree(root: string): Record<string, TreeEntry> {
  const out: Record<string, TreeEntry> = {};
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        const stat = statSync(full);
        out[relative(root, full).split(sep).join('/')] = {
          sha256: createHash('sha256').update(readFileSync(full)).digest('hex'),
          mtimeMs: stat.mtimeMs,
          size: stat.size,
        };
      }
    }
  };
  walk(root);
  return out;
}

const REVIEW_POLICY = {
  requireDifferentFamily: false,
  preferActiveInThread: false,
  preferLead: false,
  excludeUnavailable: false,
};

const ACTIVE_BASE_CATALOG = {
  version: 2,
  breeds: [],
  roster: {},
  reviewPolicy: REVIEW_POLICY,
};

/** Build a legacy root fixture (roles + inventory + excluded trees + content files). */
function writeLegacyRootFixture(root: string): void {
  const project = join(root, 'project');
  mkdirSync(join(project, '.cat-cafe'), { recursive: true });

  const template = {
    version: 2,
    roleTemplates: [
      {
        id: 'custom-archivist',
        name: '档案管理员',
        displayName: '档案管理员',
        nickname: '小档',
        legacyDisplayName: '旧档案员',
        spawnInProjectRoot: true,
        showInProjectRoot: true,
        roleDescription: '整理旧档案',
        personality: '耐心',
        teamStrengths: '整理',
        systemPrompt: '你是旧版档案管理员。请保留原始提示词。',
        skills: ['archive-index', 'legacy-search'],
        avatar: '/avatars/custom.png',
        color: { primary: '#123456', secondary: '#abcdef' },
        defaultModel: 'claude-2.1',
        clientId: 'claude-code',
        mentionPatterns: ['@archivist'],
      },
    ],
    cats: [
      {
        id: 'cat-from-cats',
        name: '旧版目录猫',
        displayName: '旧版目录猫',
        roleDescription: '来自 cats 数组的角色',
        defaultModel: 'gemini-1.0-legacy',
        clientId: 'gemini',
        skills: ['legacy-cat-skill'],
      },
    ],
    breeds: [
      {
        id: 'legacy-breed',
        catId: 'legacy-cat',
        name: '旧猫',
        displayName: '旧猫',
        nickname: '旧',
        avatar: '/avatars/old.png',
        color: { primary: '#111111', secondary: '#eeeeee' },
        mentionPatterns: ['@legacy-cat'],
        roleDescription: '旧角色说明',
        defaultVariantId: 'legacy-variant',
        variants: [
          {
            id: 'legacy-variant',
            catId: 'legacy-cat',
            clientId: 'openai',
            defaultModel: 'gpt-3.5-turbo-legacy',
            mcpSupport: false,
            personality: '旧性格',
          },
        ],
      },
    ],
    roster: {},
    reviewPolicy: REVIEW_POLICY,
  };
  writeFileSync(join(project, 'cat-template.json'), `${JSON.stringify(template, null, 2)}\n`);

  const catalog = {
    version: 2,
    breeds: [
      {
        id: 'catalog-breed',
        catId: 'catalog-cat',
        name: '目录猫',
        displayName: '目录猫',
        avatar: '/avatars/cat.png',
        color: { primary: '#222222', secondary: '#dddddd' },
        mentionPatterns: ['@catalog-cat'],
        roleDescription: '目录角色',
        defaultVariantId: 'catalog-v1',
        variants: [
          {
            id: 'catalog-v1',
            catId: 'catalog-cat',
            clientId: 'anthropic',
            defaultModel: 'claude-2.1',
            mcpSupport: false,
          },
        ],
      },
    ],
    roster: {},
    reviewPolicy: REVIEW_POLICY,
  };
  writeFileSync(join(project, '.cat-cafe', 'cat-catalog.json'), `${JSON.stringify(catalog, null, 2)}\n`);

  // AOF-like layout for the read-only probe. (Real shadow tests build their own.)
  mkdirSync(join(root, 'data', 'redis', 'appendonlydir'), { recursive: true });
  writeFileSync(
    join(root, 'data', 'redis', 'appendonlydir', 'appendonly.aof.manifest'),
    'file appendonly.aof.1.incr.aof seq 1 type i\n',
  );
  writeFileSync(join(root, 'data', 'redis', 'appendonlydir', 'appendonly.aof.1.incr.aof'), '*1\r\n$4\r\nPING\r\n');
  writeFileSync(join(root, 'data', 'redis', '.lock'), 'LOCK_BODY_SHOULD_NOT_APPEAR');
  writeFileSync(join(root, 'data', 'redis', 'appendonly.aof.legacy.bak'), 'OLD_AOF_BACKUP');

  // Excluded trees that must never be opened or leak content.
  mkdirSync(join(root, 'data', 'plugins', '旧插件库存'), { recursive: true });
  writeFileSync(join(root, 'data', 'plugins', 'broken-plugin.json'), '{"secret":"PLUGIN_SECRET_BODY"}');
  writeFileSync(join(root, 'data', 'plugins', '旧插件库存', 'broken.bin'), 'INVENTORY_SECRET_BODY');
  mkdirSync(join(root, 'data', 'logs'), { recursive: true });
  writeFileSync(join(root, 'data', 'logs', 'old.log'), 'LOG_SECRET_BODY');
  mkdirSync(join(root, '旧插件库存'), { recursive: true });
  writeFileSync(join(root, '旧插件库存', 'damaged.bin'), 'INVENTORY_SECRET_BODY');
  mkdirSync(join(root, '运行态锁'), { recursive: true });
  writeFileSync(join(root, '运行态锁', 'runtime.lock'), 'LOCK_SECRET_BODY');
  mkdirSync(join(root, '旧日志'), { recursive: true });
  writeFileSync(join(root, '旧日志', 'a.log'), 'OLDLOG_SECRET_BODY');

  // Memory / phrase files (bodies must never appear in probe output).
  writeFileSync(join(project, 'memories.json'), JSON.stringify([{ content: 'MEMORY_BODY_SHOULD_NOT_APPEAR' }]));
  mkdirSync(join(project, 'memories'), { recursive: true });
  writeFileSync(join(project, 'memories', 'note.json'), '[]');
  writeFileSync(join(project, 'phrases.json'), JSON.stringify([{ text: 'PHRASE_BODY_SHOULD_NOT_APPEAR' }]));
  writeFileSync(join(root, 'data', 'quick-phrases.json'), '[]');

  mkdirSync(join(project, 'legacy-files'), { recursive: true });
  writeFileSync(join(project, 'legacy-files', 'guide.txt'), 'legacy attachment body');
}

function makeActiveSlot(temp: string): { projectRoot: string; dataDir: string; uploadDir: string } {
  const projectRoot = join(temp, 'active', 'project');
  const dataDir = join(temp, 'active', 'data');
  const uploadDir = join(temp, 'active', 'uploads');
  mkdirSync(join(projectRoot, '.cat-cafe'), { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(uploadDir, { recursive: true });
  writeFileSync(
    join(projectRoot, '.cat-cafe', 'cat-catalog.json'),
    `${JSON.stringify(ACTIVE_BASE_CATALOG, null, 2)}\n`,
  );
  writeFileSync(join(projectRoot, 'cat-template.json'), `${JSON.stringify(ACTIVE_BASE_CATALOG, null, 2)}\n`);
  return { projectRoot, dataDir, uploadDir };
}

interface FakeThreadRecord {
  id: string;
  createdBy: string;
  title: string | null;
  projectPath: string;
  participants: string[];
  preferredCats: string[];
}

interface FakeMessageRecord {
  id: string;
  threadId: string;
  userId: string;
  from: unknown;
  content: string;
  mentions: readonly unknown[];
  timestamp: number;
}

interface FakeStores {
  threads: FakeThreadRecord[];
  messages: FakeMessageRecord[];
  threadStore: LegacyThreadStorePort;
  messageStore: LegacyMessageStorePort;
}

function createFakeStores(): FakeStores {
  const threads: FakeThreadRecord[] = [];
  const messages: FakeMessageRecord[] = [];
  let seq = 0;
  const threadStore = {
    create(userId: string, title?: string, projectPath?: string): FakeThreadRecord {
      seq += 1;
      const thread: FakeThreadRecord = {
        id: `thread-new-${seq}`,
        createdBy: userId,
        title: title ?? null,
        projectPath: projectPath ?? 'default',
        participants: [],
        preferredCats: [],
      };
      threads.push(thread);
      return thread;
    },
    addParticipants(threadId: string, catIds: string[]): void {
      const thread = threads.find((item) => item.id === threadId);
      if (!thread) return;
      for (const catId of catIds) {
        if (!thread.participants.includes(catId)) thread.participants.push(catId);
      }
    },
    updatePreferredCats(threadId: string, catIds: string[]): void {
      const thread = threads.find((item) => item.id === threadId);
      if (thread) thread.preferredCats = [...catIds];
    },
  };
  const messageStore = {
    append(input: {
      threadId?: string;
      userId: string;
      from: unknown;
      content: string;
      mentions?: readonly unknown[];
      timestamp: number;
    }): FakeMessageRecord {
      seq += 1;
      const message: FakeMessageRecord = {
        id: `msg-new-${seq}`,
        threadId: input.threadId ?? '',
        userId: input.userId,
        from: input.from,
        content: input.content,
        mentions: input.mentions ?? [],
        timestamp: input.timestamp,
      };
      messages.push(message);
      return message;
    },
  };
  return {
    threads,
    messages,
    threadStore: threadStore as unknown as LegacyThreadStorePort,
    messageStore: messageStore as unknown as LegacyMessageStorePort,
  };
}

// ── 1. read-only probe ─────────────────────────────────────────────────────

test('legacy probe is read-only, redacted and marks excluded trees', async (t) => {
  const temp = makeTempDir('probe-');
  t.after(() => removeDir(temp));
  const legacyRoot = join(temp, 'legacy-root');
  mkdirSync(legacyRoot, { recursive: true });
  writeLegacyRootFixture(legacyRoot);
  const before = captureTree(legacyRoot);

  const env = {
    CAT_CAFE_STORAGE_EPOCH: '2',
    CAT_CAFE_LEGACY_STORAGE_ROOTS: JSON.stringify([
      { id: 'old-1', epoch: '1', root: legacyRoot, relativeRoot: 'userData', detectedAt: 1700000000000 },
    ]),
  };
  const inspection = await inspectLegacyStorage({ env });
  assert.equal(inspection.activeEpoch, '2');
  assert.equal(inspection.detected, true);
  assert.equal(inspection.sources.length, 1);
  const source = inspection.sources[0];
  assert.equal(source.id, 'old-1');
  assert.equal(source.epoch, '1');
  assert.equal(source.root, resolve(legacyRoot));
  assert.equal(source.exists, true);
  assert.equal(source.roleCount, 4);
  assert.equal(source.inventory.rolesCount, 4);
  assert.equal(source.inventory.redis.present, true);
  assert.equal(source.inventory.redis.layout, 'multipart');
  assert.ok(source.inventory.redis.bytes > 0);
  assert.equal(typeof source.inventory.redis.latestMtime, 'number');
  assert.ok(source.inventory.roleFiles.template?.relativePath.includes('cat-template.json'));
  assert.ok(source.inventory.roleFiles.catalog?.relativePath.includes('cat-catalog.json'));
  assert.equal(source.inventory.memories.count, 2);
  assert.equal(source.inventory.phrases.count, 2);
  assert.deepEqual(source.excluded, [...LEGACY_EXCLUDED_LABELS]);
  assert.deepEqual(source.excluded, ['旧插件库存', '运行态锁', '旧日志']);
  assert.equal(typeof source.lastModifiedAt, 'number');

  const serialized = JSON.stringify(source);
  for (const forbidden of [
    'MEMORY_BODY_SHOULD_NOT_APPEAR',
    'PHRASE_BODY_SHOULD_NOT_APPEAR',
    'PLUGIN_SECRET_BODY',
    'INVENTORY_SECRET_BODY',
    'LOG_SECRET_BODY',
    'OLDLOG_SECRET_BODY',
    'LOCK_SECRET_BODY',
    'LOCK_BODY_SHOULD_NOT_APPEAR',
    'legacy attachment body',
    '你是旧版档案管理员',
  ]) {
    assert.equal(serialized.includes(forbidden), false, `probe leaked protected content: ${forbidden}`);
  }
  assert.equal(serialized.includes('spawnInProjectRoot'), false);
  // strictly read-only: every file hash + mtime identical
  assert.deepEqual(captureTree(legacyRoot), before);

  // Bad env JSON is tolerated with a warning and yields no sources.
  const badJson = parseLegacySourcesFromEnv({ CAT_CAFE_LEGACY_STORAGE_ROOTS: '{not json' });
  assert.deepEqual(badJson.sources, []);
  assert.equal(badJson.warnings.length, 1);
  assert.deepEqual(readLegacySourcesFromEnv({ CAT_CAFE_LEGACY_STORAGE_ROOTS: '{"a":1}' }), []);
  assert.deepEqual(parseLegacySourcesFromEnv({ CAT_CAFE_LEGACY_STORAGE_ROOTS: '[]' }).sources, []);

  // Missing root is reported, not thrown.
  const missing = await inspectLegacySource({ id: 'gone', epoch: '1', root: join(temp, 'nope') }, { env });
  assert.equal(missing.exists, false);
  assert.equal(missing.roleCount, 0);
  assert.ok(missing.warnings.some((warning) => warning.includes('does not exist')));

  // Pointer file only supplies read-only defaults (epoch + dismissed).
  const pointerPath = join(temp, 'storage-epoch.json');
  writeFileSync(pointerPath, JSON.stringify({ activeEpoch: '3', legacySources: [{ id: 'old-1', dismissed: true }] }));
  const pointerEnv = {
    CAT_CAFE_STORAGE_EPOCH_FILE: pointerPath,
    CAT_CAFE_LEGACY_STORAGE_ROOTS: JSON.stringify([{ id: 'old-1', epoch: '1', root: legacyRoot }]),
  };
  const pointerInspection = await inspectLegacyStorage({ env: pointerEnv });
  assert.equal(pointerInspection.activeEpoch, '3');
  assert.equal(pointerInspection.sources[0].dismissed, true);
  assert.deepEqual(captureTree(legacyRoot), before);
});

// ── 2. role reader + model mapping + deprecated fields ─────────────────────

test('legacy role reader maps offline models and strips deprecated presentation fields', async (t) => {
  const temp = makeTempDir('roles-');
  t.after(() => removeDir(temp));
  const legacyRoot = join(temp, 'legacy-root');
  mkdirSync(legacyRoot, { recursive: true });
  writeLegacyRootFixture(legacyRoot);

  const available = ['claude-opus-4-6', 'claude-sonnet-4-6', 'gpt-5.4', 'gemini-3.1-pro'];
  const roles = await readLegacyRoles({ root: legacyRoot }, { availableModels: available });
  assert.deepEqual(roles.map((role) => role.legacyId).sort(), [
    'cat-from-cats',
    'catalog-cat',
    'custom-archivist',
    'legacy-cat',
  ]);

  const archivist = roles.find((role) => role.legacyId === 'custom-archivist');
  assert.ok(archivist);
  assert.equal(archivist.name, '档案管理员');
  assert.equal(archivist.displayName, '档案管理员');
  assert.equal(archivist.nickname, '小档');
  assert.equal(archivist.legacyModel, 'claude-2.1');
  assert.equal(archivist.modelAvailable, false);
  assert.equal(archivist.recommendedModel, 'claude-opus-4-6');
  assert.equal(archivist.mappingReason, 'legacy_model_unavailable_family_match');
  assert.equal(archivist.systemPrompt, '你是旧版档案管理员。请保留原始提示词。');
  assert.deepEqual(archivist.skills, ['archive-index', 'legacy-search']);
  assert.equal(archivist.roleDescription, '整理旧档案');
  assert.equal(archivist.clientId, 'claude-code');
  assert.ok(archivist.deprecatedFields.includes('spawnInProjectRoot'));
  assert.ok(archivist.deprecatedFields.includes('showInProjectRoot'));
  assert.ok(archivist.deprecatedFields.includes('legacyDisplayName'));
  assert.equal('spawnInProjectRoot' in archivist, false);
  assert.equal('showInProjectRoot' in archivist, false);
  assert.equal('legacyDisplayName' in archivist, false);
  assert.equal(Object.hasOwn(archivist, 'spawnInProjectRoot'), false);
  assert.ok(!JSON.stringify(archivist).includes('"spawnInProjectRoot":true'));

  // cats[] shape is tolerated
  const fromCats = roles.find((role) => role.legacyId === 'cat-from-cats');
  assert.ok(fromCats);
  assert.equal(fromCats.legacyModel, 'gemini-1.0-legacy');
  assert.equal(fromCats.recommendedModel, 'gemini-3.1-pro');
  assert.deepEqual(fromCats.skills, ['legacy-cat-skill']);

  // breeds[].variants[] shape is tolerated (cli.model also accepted)
  const fromBreeds = roles.find((role) => role.legacyId === 'legacy-cat');
  assert.ok(fromBreeds);
  assert.equal(fromBreeds.name, '旧猫');
  assert.equal(fromBreeds.legacyModel, 'gpt-3.5-turbo-legacy');
  assert.equal(fromBreeds.recommendedModel, 'gpt-5.4');

  // catalog breed variant shape
  const fromCatalog = roles.find((role) => role.legacyId === 'catalog-cat');
  assert.ok(fromCatalog);
  assert.equal(fromCatalog.legacyModel, 'claude-2.1');
  assert.equal(fromCatalog.recommendedModel, 'claude-opus-4-6');

  // recommendRoleModelMapping direct cases
  assert.deepEqual(recommendRoleModelMapping({ legacyModel: 'claude-2.1' }, available), {
    legacyModel: 'claude-2.1',
    modelAvailable: false,
    recommendedModel: 'claude-opus-4-6',
    mappingReason: 'legacy_model_unavailable_family_match',
  });
  const explicit = recommendRoleModelMapping({ legacyModel: 'claude-2.1', modelMapping: 'gpt-5.4' }, available);
  assert.equal(explicit.legacyModel, 'claude-2.1');
  assert.equal(explicit.modelAvailable, false);
  assert.equal(explicit.recommendedModel, 'gpt-5.4');
  assert.equal(explicit.mappingReason, 'explicit_mapping_legacy_unavailable');
  const current = recommendRoleModelMapping({ legacyModel: 'claude-sonnet-4-6' }, available);
  assert.equal(current.modelAvailable, true);
  assert.equal(current.recommendedModel, 'claude-sonnet-4-6');
  assert.equal(current.mappingReason, 'legacy_model_available');
  const unknownFamily = recommendRoleModelMapping({ legacyModel: 'totally-unknown-model' }, available);
  assert.equal(unknownFamily.modelAvailable, false);
  assert.equal(unknownFamily.recommendedModel, 'claude-opus-4-6');
  assert.equal(unknownFamily.mappingReason, 'legacy_model_unavailable_default');

  // readAvailableModels: env override > discovery > built-in fallback
  assert.deepEqual(readAvailableModels({ CAT_CAFE_AVAILABLE_MODELS: 'model-a, model-b' }), ['model-a', 'model-b']);
  const discovered = readAvailableModels({}, join(legacyRoot, 'project'));
  assert.ok(discovered.includes('claude-2.1'));
  assert.ok(discovered.includes('gpt-3.5-turbo-legacy'));
  assert.ok(discovered.includes('gemini-1.0-legacy'));
  assert.deepEqual(readAvailableModels({}, join(temp, 'no-such-project')), [...DEFAULT_AVAILABLE_MODELS]);
});

// ── 3. ledger ──────────────────────────────────────────────────────────────

test('migration ledger is persistent and idempotent per (source, kind, legacyId)', (t) => {
  const temp = makeTempDir('ledger-');
  t.after(() => removeDir(temp));
  const ledger = openMigrationLedger(temp);
  assert.equal(ledger.path, join(resolve(temp), 'migration-ledger.sqlite'));

  const first = ledger.record({
    sourceId: 'old-1',
    entityKind: 'role',
    legacyId: 'role-a',
    targetId: 'cat-a',
    status: 'imported',
    detail: { model: 'claude-opus-4-6' },
  });
  assert.equal(first.status, 'imported');
  assert.equal(first.targetId, 'cat-a');
  assert.deepEqual(first.detail, { model: 'claude-opus-4-6' });
  assert.equal(ledger.get('old-1', 'role', 'role-a')?.targetId, 'cat-a');
  assert.equal(ledger.get('old-1', 'role', 'missing'), undefined);

  // Upsert keeps the composite primary key unique.
  ledger.record({
    sourceId: 'old-1',
    entityKind: 'role',
    legacyId: 'role-a',
    targetId: 'cat-a',
    status: 'skipped',
    detail: { reason: 'retry' },
  });
  assert.equal(ledger.listBySource('old-1').length, 1);
  assert.equal(ledger.get('old-1', 'role', 'role-a')?.status, 'skipped');
  ledger.record({ sourceId: 'old-1', entityKind: 'role', legacyId: 'role-a', targetId: 'cat-a', status: 'imported' });
  ledger.record({ sourceId: 'old-1', entityKind: 'thread', legacyId: 'thread-a', targetId: 't-a', status: 'imported' });
  ledger.record({
    sourceId: 'other',
    entityKind: 'role',
    legacyId: 'role-a',
    targetId: 'cat-other',
    status: 'imported',
  });
  assert.equal(ledger.listBySource('old-1').length, 2);
  assert.equal(ledger.listBySource('old-1', 'role').length, 1);
  assert.equal(ledger.listBySource('other').length, 1);
  ledger.close();

  const reopened = openMigrationLedger(temp);
  assert.equal(reopened.get('old-1', 'role', 'role-a')?.status, 'imported');
  assert.equal(reopened.listBySource('old-1').length, 2);
  reopened.close();
});

// ── 4. importer: roles + threads + skip + attachments + idempotent re-import ─

function buildImportBundle() {
  return {
    sourceId: 'old-1',
    roles: [
      {
        legacyId: 'custom-archivist',
        name: '档案管理员',
        displayName: '档案管理员',
        nickname: '小档',
        roleDescription: '整理旧档案',
        personality: '耐心',
        teamStrengths: '整理',
        systemPrompt: '你是旧版档案管理员。请保留原始提示词。',
        skills: ['archive-index', 'legacy-search'],
        avatar: '/avatars/custom.png',
        color: { primary: '#123456', secondary: '#abcdef' },
        mentionPatterns: ['@archivist'],
        clientId: 'claude-code',
        carrier: 'cli',
        legacyModel: 'claude-2.1',
        // Unknown deprecated fields are accepted by the schema and stripped on write.
        spawnInProjectRoot: true,
        legacyDisplayName: '旧档案员',
      },
    ],
    threads: [
      {
        legacyId: 'legacy-t1',
        title: '旧版迁移对话',
        projectPath: 'default',
        createdAt: 1700000000000,
        preferredCats: ['custom-archivist'],
        messages: [
          {
            legacyId: 'm1',
            from: { kind: 'user', userId: 'legacy-owner' },
            content: '请帮我把旧数据整理一下',
            timestamp: 1700000001000,
          },
          {
            legacyId: 'm2',
            from: { kind: 'agent', catId: 'custom-archivist' },
            content: '好的，我先盘点旧档案。',
            timestamp: 1700000002000,
            attachments: [{ path: 'project/legacy-files/guide.txt', name: 'guide.txt', mimeType: 'text/plain' }],
          },
          {
            legacyId: 'bad-draft',
            from: { kind: 'user', userId: 'legacy-owner' },
            content: '',
            timestamp: 1700000003000,
            corrupt: true,
            corruptReason: 'empty_content',
          },
        ],
      },
    ],
    memories: [{ legacyId: 'mem-1', content: '旧版记忆内容', kind: 'note', createdAt: 1700000004000 }],
    phrases: [{ legacyId: 'phr-1', text: '旧版快捷短语', createdAt: 1700000005000 }],
    copyAttachments: true,
  };
}

test('importer writes roles/threads formally, skips corrupt records and is idempotent', async (t) => {
  const temp = makeTempDir('import-');
  let ledger: ReturnType<typeof openMigrationLedger> | undefined;
  // Close sqlite before deleting the temp tree (Windows keeps WAL files locked).
  t.after(() => {
    try {
      ledger?.close();
    } catch {
      // ignore
    }
    removeDir(temp);
  });
  const legacyRoot = join(temp, 'legacy-root');
  mkdirSync(legacyRoot, { recursive: true });
  writeLegacyRootFixture(legacyRoot);
  const { projectRoot, dataDir, uploadDir } = makeActiveSlot(temp);
  const stores = createFakeStores();
  ledger = openMigrationLedger(dataDir);

  const bundle = buildImportBundle();
  // Schema is strict but role entries pass through unknown deprecated fields.
  const parsed = legacyImportBundleSchema.parse(bundle);
  assert.equal((parsed.roles?.[0] as Record<string, unknown>).spawnInProjectRoot, true);
  assert.equal(legacyImportBundleSchema.safeParse({ ...bundle, sourceId: '../escape' }).success, false);
  assert.equal(legacyImportBundleSchema.safeParse({ ...bundle, unexpectedTopLevel: true }).success, false);

  const before = captureTree(legacyRoot);
  const options = {
    bundle,
    sourceRoot: legacyRoot,
    sourceId: 'old-1',
    projectRoot,
    dataDir,
    uploadDir,
    ownerUserId: 'owner-active',
    threadStore: stores.threadStore,
    messageStore: stores.messageStore,
    availableModels: ['claude-opus-4-6', 'claude-sonnet-4-6', 'gpt-5.4'],
    ledger,
    env: {},
    now: 1800000000000,
  };

  const first = await importLegacyBundle(options);
  assert.equal(first.ok, true);
  assert.equal(first.sourceId, 'old-1');
  assert.deepEqual(first.imported, {
    roles: 1,
    threads: 1,
    messages: 2,
    memories: 1,
    phrases: 1,
    attachments: 1,
    total: 7,
  });
  assert.equal(first.skipped, 1);
  assert.equal(first.failed, 0);
  assert.equal(first.duplicates, 0);
  assert.equal(first.skippedItems.length, 1);
  assert.equal(first.skippedItems[0].entityKind, 'message');
  assert.equal(first.skippedItems[0].legacyId, 'bad-draft');
  assert.equal(first.skippedItems[0].reason, 'empty_content');

  // Threads/messages went through the injected formal stores only.
  assert.equal(stores.threads.length, 1);
  assert.equal(stores.threads[0].title, '旧版迁移对话');
  assert.equal(stores.threads[0].createdBy, 'owner-active');
  assert.deepEqual(stores.threads[0].participants, ['custom-archivist']);
  assert.deepEqual(stores.threads[0].preferredCats, ['custom-archivist']);
  assert.equal(stores.messages.length, 2);
  assert.equal(stores.messages[0].threadId, stores.threads[0].id);
  assert.equal(stores.messages[0].userId, 'owner-active');
  assert.deepEqual(stores.messages[0].from, { kind: 'user', userId: 'owner-active' });
  assert.equal(stores.messages[0].content, '请帮我把旧数据整理一下');
  assert.equal(stores.messages[0].timestamp, 1700000001000);
  assert.deepEqual(stores.messages[0].mentions, []);
  assert.deepEqual(stores.messages[1].from, { kind: 'agent', catId: 'custom-archivist' });
  assert.equal(stores.messages[1].timestamp, 1700000002000);

  // Role written via the formal catalog path, mapped model, deprecated fields stripped.
  const catalogRaw = readFileSync(join(projectRoot, '.cat-cafe', 'cat-catalog.json'), 'utf8');
  assert.equal(catalogRaw.includes('spawnInProjectRoot'), false);
  assert.equal(catalogRaw.includes('legacyDisplayName'), false);
  const catalog = JSON.parse(catalogRaw) as {
    breeds: Array<{
      id: string;
      catId: string;
      name: string;
      displayName: string;
      nickname?: string;
      roleDescription: string;
      mentionPatterns: string[];
      variants: Array<{
        id: string;
        catId?: string;
        clientId: string;
        carrier?: string;
        defaultModel: string;
        cli?: { command: string };
        mcpSupport: boolean;
      }>;
    }>;
  };
  const importedRole = catalog.breeds.find((breed) => breed.catId === 'custom-archivist');
  assert.ok(importedRole);
  assert.equal(importedRole.name, '档案管理员');
  assert.equal(importedRole.displayName, '档案管理员');
  assert.equal(importedRole.nickname, '小档');
  assert.equal(importedRole.roleDescription, '整理旧档案');
  assert.deepEqual(importedRole.mentionPatterns, ['@archivist']);
  assert.equal(importedRole.variants.length, 1);
  assert.equal(importedRole.variants[0].id, 'custom-archivist-default');
  assert.equal(importedRole.variants[0].catId ?? importedRole.catId, 'custom-archivist');
  assert.equal(importedRole.variants[0].clientId, 'anthropic');
  assert.equal(importedRole.variants[0].carrier, 'cli');
  assert.equal(importedRole.variants[0].defaultModel, 'claude-opus-4-6');
  assert.equal(importedRole.variants[0].mcpSupport, false);
  assert.equal(importedRole.variants[0].cli?.command, 'claude');
  // Base catalog content still present, no unrelated breed lost.
  assert.equal(catalog.breeds.length, 1);

  // systemPrompt + skills preserved in the append-only extras store (not catalog fields).
  const roleExtras = JSON.parse(readFileSync(join(dataDir, 'legacy-migration', 'role-extras.json'), 'utf8')) as {
    entries: Array<Record<string, unknown>>;
  };
  assert.equal(roleExtras.entries.length, 1);
  assert.equal(roleExtras.entries[0].targetCatId, 'custom-archivist');
  assert.equal(roleExtras.entries[0].systemPrompt, '你是旧版档案管理员。请保留原始提示词。');
  assert.deepEqual(roleExtras.entries[0].skills, ['archive-index', 'legacy-search']);
  assert.deepEqual(roleExtras.entries[0].deprecatedFields, ['legacyDisplayName', 'spawnInProjectRoot']);

  // Attachment copied into <uploadDir>/legacy/<sourceId>/ safely.
  const uploadLegacyDir = join(uploadDir, 'legacy', 'old-1');
  const copiedFiles = readdirSync(uploadLegacyDir);
  assert.equal(copiedFiles.length, 1);
  assert.equal(readFileSync(join(uploadLegacyDir, copiedFiles[0]), 'utf8'), 'legacy attachment body');
  assert.equal(copiedFiles[0].includes('..'), false);
  assert.equal(copiedFiles[0].includes('/'), false);
  assert.equal(copiedFiles[0].includes('\\'), false);

  // Memories / phrases land in the active slot JSON store.
  const memories = JSON.parse(readFileSync(join(dataDir, 'legacy-migration', 'memories.json'), 'utf8')) as {
    entries: Array<Record<string, unknown>>;
  };
  assert.equal(memories.entries.length, 1);
  assert.equal(memories.entries[0].content, '旧版记忆内容');
  assert.equal(memories.entries[0].sourceId, 'old-1');
  const phrases = JSON.parse(readFileSync(join(dataDir, 'legacy-migration', 'phrases.json'), 'utf8')) as {
    entries: Array<Record<string, unknown>>;
  };
  assert.equal(phrases.entries.length, 1);
  assert.equal(phrases.entries[0].text, '旧版快捷短语');

  // Ledger rows: every imported/skipped item recorded.
  const sourceRows = ledger.listBySource('old-1');
  const byKey = new Map(sourceRows.map((row) => [`${row.entityKind}:${row.legacyId}`, row]));
  assert.equal(byKey.get('role:custom-archivist')?.status, 'imported');
  assert.equal(byKey.get('role:custom-archivist')?.targetId, 'custom-archivist');
  assert.equal(byKey.get('thread:legacy-t1')?.status, 'imported');
  assert.equal(byKey.get('thread:legacy-t1')?.targetId, stores.threads[0].id);
  assert.equal(byKey.get('message:m1')?.status, 'imported');
  assert.equal(byKey.get('message:m2')?.status, 'imported');
  assert.equal(byKey.get('message:bad-draft')?.status, 'skipped');
  assert.equal(byKey.get('memory:mem-1')?.status, 'imported');
  assert.equal(byKey.get('phrase:phr-1')?.status, 'imported');
  assert.equal(byKey.get('attachment:m2:att:0')?.status, 'imported');
  assert.equal(byKey.get('attachment:m2:att:0')?.targetId, `legacy/old-1/${copiedFiles[0]}`);

  // Report shape.
  assert.equal(first.report.sourceId, 'old-1');
  assert.equal(first.report.startedAt, 1800000000000);
  assert.equal(first.report.finishedAt, 1800000000000);
  assert.equal(first.report.durationMs, 0);
  assert.equal(first.report.duplicates.length, 0);
  assert.equal(first.report.importedItems.length, 7);
  assert.deepEqual(first.report.skippedItems, first.skippedItems);
  assert.equal(first.report.modelMappings.length, 1);
  assert.equal(first.report.modelMappings[0].legacyModel, 'claude-2.1');
  assert.equal(first.report.modelMappings[0].targetModel, 'claude-opus-4-6');
  assert.equal(first.report.modelMappings[0].mappingReason, 'legacy_model_unavailable_family_match');

  // ── Re-import: duplicates, no second role/thread/message ─────────────────
  const catalogBefore = readFileSync(join(projectRoot, '.cat-cafe', 'cat-catalog.json'), 'utf8');
  const ledgerCountBefore = ledger.listBySource('old-1').length;
  const second = await importLegacyBundle(options);
  assert.equal(second.ok, true);
  assert.deepEqual(second.imported, {
    roles: 0,
    threads: 0,
    messages: 0,
    memories: 0,
    phrases: 0,
    attachments: 0,
    total: 0,
  });
  assert.equal(second.failed, 0);
  assert.equal(second.duplicates, 4);
  assert.deepEqual(second.report.duplicates.map((item) => `${item.entityKind}:${item.legacyId}`).sort(), [
    'memory:mem-1',
    'phrase:phr-1',
    'role:custom-archivist',
    'thread:legacy-t1',
  ]);
  assert.equal(stores.threads.length, 1);
  assert.equal(stores.messages.length, 2);
  assert.equal(readFileSync(join(projectRoot, '.cat-cafe', 'cat-catalog.json'), 'utf8'), catalogBefore);
  assert.equal(ledger.listBySource('old-1').length, ledgerCountBefore);
  assert.deepEqual(readdirSync(uploadLegacyDir), copiedFiles);
  assert.equal(
    (JSON.parse(readFileSync(join(dataDir, 'legacy-migration', 'memories.json'), 'utf8')) as { entries: unknown[] })
      .entries.length,
    1,
  );
  assert.equal(
    (JSON.parse(readFileSync(join(dataDir, 'legacy-migration', 'phrases.json'), 'utf8')) as { entries: unknown[] })
      .entries.length,
    1,
  );

  // Legacy root untouched by importer + shadow-free operations.
  assert.deepEqual(captureTree(legacyRoot), before);
});

test('importer skips individual bad messages and unknown agent cats, continuing the thread', async (t) => {
  const temp = makeTempDir('skip-');
  let ledger: ReturnType<typeof openMigrationLedger> | undefined;
  t.after(() => {
    try {
      ledger?.close();
    } catch {
      // ignore
    }
    removeDir(temp);
  });
  const { projectRoot, dataDir, uploadDir } = makeActiveSlot(temp);
  const stores = createFakeStores();
  const bundle = {
    sourceId: 'old-2',
    threads: [
      {
        legacyId: 't-mixed',
        title: '混合好坏记录',
        messages: [
          {
            legacyId: 'good-1',
            from: { kind: 'user', userId: 'u' },
            content: '第一条好消息',
            timestamp: 1700000100000,
          },
          { legacyId: 'empty', from: { kind: 'user', userId: 'u' }, content: '   ', timestamp: 1700000101000 },
          {
            legacyId: 'bad-sender',
            from: { kind: 'agent', catId: '' },
            content: '坏发送者',
            timestamp: 1700000102000,
          },
          {
            legacyId: 'unknown-cat',
            from: { kind: 'agent', catId: 'no-such-cat' },
            content: '未知猫',
            timestamp: 1700000103000,
          },
          { legacyId: 'bad-ts', from: { kind: 'user', userId: 'u' }, content: '坏时间戳', timestamp: -5 },
          {
            legacyId: 'corrupt-1',
            from: { kind: 'user', userId: 'u' },
            content: '',
            corrupt: true,
            corruptReason: 'invalid_timestamp',
          },
          {
            legacyId: 'good-2',
            from: { kind: 'system', service: 'legacy-job' },
            content: '系统消息',
            timestamp: 1700000104000,
          },
        ],
      },
    ],
  };
  const result = await importLegacyBundle({
    bundle,
    sourceRoot: temp,
    sourceId: 'old-2',
    projectRoot,
    dataDir,
    uploadDir,
    ownerUserId: 'owner-active',
    threadStore: stores.threadStore,
    messageStore: stores.messageStore,
    availableModels: ['claude-opus-4-6'],
    env: {},
  });
  assert.equal(result.ok, true);
  assert.equal(result.imported.threads, 1);
  assert.equal(result.imported.messages, 2);
  assert.equal(result.failed, 0);
  assert.equal(stores.messages.length, 2);
  assert.deepEqual(
    stores.messages.map((message) => message.content),
    ['第一条好消息', '系统消息'],
  );
  assert.deepEqual(stores.messages[1].from, { kind: 'system', service: 'legacy-job' });
  const reasons = Object.fromEntries(result.skippedItems.map((item) => [item.legacyId, item.reason]));
  assert.deepEqual(reasons, {
    empty: 'empty_content',
    'bad-sender': 'invalid_sender',
    'unknown-cat': 'unmapped_agent_cat',
    'bad-ts': 'invalid_timestamp',
    'corrupt-1': 'invalid_timestamp',
  });
  assert.equal(result.skipped, 5);
  assert.equal(result.skippedItems.length, 5);
  // Thread still imported with its 2 valid messages.
  assert.equal(stores.threads.length, 1);
  assert.equal(stores.messages[0].threadId, stores.threads[0].id);
  // Skipped ledger rows exist; no fake message ids recorded for them.
  ledger = openMigrationLedger(dataDir);
  const rows = ledger.listBySource('old-2');
  assert.equal(rows.filter((row) => row.entityKind === 'message' && row.status === 'skipped').length, 5);
  assert.equal(rows.filter((row) => row.entityKind === 'message' && row.status === 'imported').length, 2);
  assert.equal(rows.find((row) => row.entityKind === 'thread')?.status, 'imported');
});

test('role catId collision with a pre-existing role is skipped deterministically (no overwrite)', async (t) => {
  const temp = makeTempDir('collision-');
  t.after(() => removeDir(temp));
  const { projectRoot, dataDir, uploadDir } = makeActiveSlot(temp);
  // Pre-existing role with catId "existing-cat" in the active catalog.
  const base = JSON.parse(readFileSync(join(projectRoot, '.cat-cafe', 'cat-catalog.json'), 'utf8')) as {
    breeds: unknown[];
  };
  base.breeds.push({
    id: 'existing-cat',
    catId: 'existing-cat',
    name: '已有角色',
    displayName: '已有角色',
    avatar: '/avatars/existing.png',
    color: { primary: '#010203', secondary: '#fefefe' },
    mentionPatterns: ['@existing-cat'],
    roleDescription: '不能被覆盖',
    defaultVariantId: 'existing-cat-default',
    variants: [
      {
        id: 'existing-cat-default',
        clientId: 'anthropic',
        defaultModel: 'claude-sonnet-4-6',
        mcpSupport: false,
      },
    ],
  });
  writeFileSync(join(projectRoot, '.cat-cafe', 'cat-catalog.json'), `${JSON.stringify(base, null, 2)}\n`);
  const stores = createFakeStores();
  const bundle = {
    sourceId: 'old-3',
    roles: [
      { legacyId: 'existing-cat', name: '试图覆盖', roleDescription: '覆盖', legacyModel: 'claude-2.1' },
      { legacyId: '品牌新角色', name: '新角色', roleDescription: '新角色说明', legacyModel: 'claude-2.1' },
    ],
    threads: [
      {
        legacyId: 't-existing',
        title: '引用已有猫的会话',
        messages: [
          {
            legacyId: 'em1',
            from: { kind: 'agent', catId: 'existing-cat' },
            content: '已有猫发言',
            timestamp: 1700000200000,
          },
        ],
      },
    ],
  };
  const result = await importLegacyBundle({
    bundle,
    sourceRoot: temp,
    sourceId: 'old-3',
    projectRoot,
    dataDir,
    uploadDir,
    ownerUserId: 'owner-active',
    threadStore: stores.threadStore,
    messageStore: stores.messageStore,
    availableModels: ['claude-opus-4-6'],
    env: {},
  });
  assert.equal(result.imported.roles, 1);
  assert.equal(result.imported.threads, 1);
  assert.equal(result.imported.messages, 1);
  assert.ok(
    result.skippedItems.some(
      (item) => item.entityKind === 'role' && item.legacyId === 'existing-cat' && item.reason === 'role_cat_id_exists',
    ),
  );
  const catalog = JSON.parse(readFileSync(join(projectRoot, '.cat-cafe', 'cat-catalog.json'), 'utf8')) as {
    breeds: Array<{ catId: string; name: string; variants: Array<{ defaultModel: string }> }>;
  };
  const existing = catalog.breeds.find((breed) => breed.catId === 'existing-cat');
  assert.ok(existing);
  assert.equal(existing.name, '已有角色');
  assert.equal(existing.variants[0].defaultModel, 'claude-sonnet-4-6');
  const nonAsciiRole = catalog.breeds.find((breed) => breed.catId.startsWith('legacy-'));
  assert.ok(nonAsciiRole, 'non-ASCII legacyId gets a deterministic legacy-<hash> catId');
  assert.equal(nonAsciiRole.variants[0].defaultModel, 'claude-opus-4-6');
  // Message from the colliding legacy cat still maps to the pre-existing cat.
  assert.deepEqual(stores.messages[0].from, { kind: 'agent', catId: 'existing-cat' });
});

// ── 5. validation before any write ─────────────────────────────────────────

test('attachment path traversal / absolute paths reject with 400 before any write', async (t) => {
  const temp = makeTempDir('traversal-');
  t.after(() => removeDir(temp));
  const legacyRoot = join(temp, 'legacy-root');
  mkdirSync(join(legacyRoot, 'project'), { recursive: true });
  writeFileSync(join(legacyRoot, 'project', 'ok.txt'), 'ok');
  const { projectRoot, dataDir, uploadDir } = makeActiveSlot(temp);

  const makeBundle = (path: string) => ({
    sourceId: 'old-1',
    threads: [
      {
        legacyId: 't1',
        messages: [
          {
            legacyId: 'm1',
            from: { kind: 'user', userId: 'u' },
            content: '带附件',
            timestamp: 1700000001000,
            attachments: [{ path }],
          },
        ],
      },
    ],
  });

  for (const badPath of [
    '../outside.txt',
    'project/../../outside.txt',
    '/etc/passwd',
    'C:\\Windows\\system.ini',
    '\\\\server\\share\\secret.txt',
    'project/ok.txt\0.png',
  ]) {
    const stores = createFakeStores();
    await assert.rejects(
      () =>
        importLegacyBundle({
          bundle: makeBundle(badPath),
          sourceRoot: legacyRoot,
          sourceId: 'old-1',
          projectRoot,
          dataDir,
          uploadDir,
          ownerUserId: 'owner-active',
          threadStore: stores.threadStore,
          messageStore: stores.messageStore,
          env: {},
        }),
      (error: unknown) => {
        assert.ok(error instanceof LegacyBundleValidationError);
        assert.equal(error.statusCode, 400);
        assert.equal(error.code, 'LEGACY_ATTACHMENT_PATH_INVALID');
        assert.ok(error.issues.length >= 1);
        assert.ok(error.issues[0].path.endsWith('.path'));
        return true;
      },
    );
    // Nothing written: no ledger file, no thread, no message, no upload file.
    assert.equal(existsSync(join(dataDir, 'migration-ledger.sqlite')), false);
    assert.equal(existsSync(join(dataDir, 'legacy-migration')), false);
    assert.equal(stores.threads.length, 0);
    assert.equal(stores.messages.length, 0);
    assert.equal(existsSync(uploadDir) ? readdirSync(uploadDir).length : 0, 0);
  }

  // Authorized source root is mandatory when attachments are to be copied.
  const stores = createFakeStores();
  await assert.rejects(
    () =>
      importLegacyBundle({
        bundle: makeBundle('project/ok.txt'),
        sourceId: 'old-1',
        projectRoot,
        dataDir,
        uploadDir,
        ownerUserId: 'owner-active',
        threadStore: stores.threadStore,
        messageStore: stores.messageStore,
        env: {},
      }),
    (error: unknown) => {
      assert.ok(error instanceof LegacyBundleValidationError);
      assert.equal(error.statusCode, 400);
      assert.equal(error.code, 'LEGACY_ATTACHMENT_PATH_INVALID');
      return true;
    },
  );
  assert.equal(existsSync(join(dataDir, 'migration-ledger.sqlite')), false);
  assert.equal(stores.threads.length, 0);

  // Strict schema / sourceId mismatch rejection.
  await assert.rejects(
    () =>
      importLegacyBundle({
        bundle: { sourceId: 'bad/id', threads: [] },
        sourceRoot: legacyRoot,
        projectRoot,
        dataDir,
        uploadDir,
        ownerUserId: 'owner-active',
        threadStore: stores.threadStore,
        messageStore: stores.messageStore,
        env: {},
      }),
    (error: unknown) => {
      assert.ok(error instanceof LegacyBundleValidationError);
      assert.equal(error.statusCode, 400);
      assert.equal(error.code, 'INVALID_BUNDLE');
      assert.ok(error.issues.some((issue) => issue.path === 'sourceId'));
      return true;
    },
  );
  await assert.rejects(
    () =>
      importLegacyBundle({
        bundle: makeBundle('project/ok.txt'),
        sourceRoot: legacyRoot,
        sourceId: 'other-source',
        projectRoot,
        dataDir,
        uploadDir,
        ownerUserId: 'owner-active',
        threadStore: stores.threadStore,
        messageStore: stores.messageStore,
        env: {},
      }),
    (error: unknown) => {
      assert.ok(error instanceof LegacyBundleValidationError);
      assert.equal(error.code, 'SOURCE_ID_MISMATCH');
      assert.equal(error.statusCode, 400);
      return true;
    },
  );
  assert.equal(existsSync(join(dataDir, 'migration-ledger.sqlite')), false);
});

test('symlink attachment escaping the legacy root is rejected before any write', async (t) => {
  const temp = makeTempDir('symlink-');
  t.after(() => removeDir(temp));
  const legacyRoot = join(temp, 'legacy-root');
  mkdirSync(join(legacyRoot, 'project'), { recursive: true });
  const outside = join(temp, 'outside-secret.txt');
  writeFileSync(outside, 'TOP_SECRET_OUTSIDE_ROOT');
  const linkPath = join(legacyRoot, 'project', 'link.txt');
  try {
    symlinkSync(outside, linkPath, 'file');
  } catch (error) {
    t.skip(`cannot create symlink in this environment: ${(error as Error).message}`);
    return;
  }
  const { projectRoot, dataDir, uploadDir } = makeActiveSlot(temp);
  const stores = createFakeStores();
  await assert.rejects(
    () =>
      importLegacyBundle({
        bundle: {
          sourceId: 'old-1',
          threads: [
            {
              legacyId: 't1',
              messages: [
                {
                  legacyId: 'm1',
                  from: { kind: 'user', userId: 'u' },
                  content: '带符号链接附件',
                  timestamp: 1700000001000,
                  attachments: [{ path: 'project/link.txt' }],
                },
              ],
            },
          ],
        },
        sourceRoot: legacyRoot,
        sourceId: 'old-1',
        projectRoot,
        dataDir,
        uploadDir,
        ownerUserId: 'owner-active',
        threadStore: stores.threadStore,
        messageStore: stores.messageStore,
        env: {},
      }),
    (error: unknown) => {
      assert.ok(error instanceof LegacyBundleValidationError);
      assert.equal(error.statusCode, 400);
      assert.equal(error.code, 'LEGACY_ATTACHMENT_PATH_INVALID');
      assert.ok(error.issues.some((issue) => /symlink|real path/i.test(issue.message)));
      return true;
    },
  );
  assert.equal(existsSync(join(dataDir, 'migration-ledger.sqlite')), false);
  assert.equal(stores.threads.length, 0);
  assert.equal(existsSync(uploadDir) ? readdirSync(uploadDir).length : 0, 0);
  assert.equal(readFileSync(outside, 'utf8'), 'TOP_SECRET_OUTSIDE_ROOT');
});

// ── 6. AOF layout semantics on an isolated copy ────────────────────────────

test('AOF layout on copy follows desktop mtime-margin semantics without touching the source', (t) => {
  const base = makeTempDir('aof-layout-');
  t.after(() => removeDir(base));

  // root AOF newer than multipart by >1s -> keep root, archive multipart on the copy
  const rootNewer = join(base, 'root-newer');
  mkdirSync(join(rootNewer, 'appendonlydir'), { recursive: true });
  writeFileSync(join(rootNewer, 'appendonly.aof'), 'ROOT_AOF_NEW');
  writeFileSync(join(rootNewer, 'appendonlydir', 'appendonly.aof.manifest'), 'manifest');
  const oldTime = new Date(Date.now() - 10_000);
  utimesSync(join(rootNewer, 'appendonlydir'), oldTime, oldTime);
  utimesSync(join(rootNewer, 'appendonlydir', 'appendonly.aof.manifest'), oldTime, oldTime);
  const newerTime = new Date();
  utimesSync(join(rootNewer, 'appendonly.aof'), newerTime, newerTime);
  const rootNewerResult = applyLegacyAofLayoutOnCopy(rootNewer, { now: 12345 });
  assert.equal(rootNewerResult.layout, 'legacy-root');
  assert.equal(rootNewerResult.reason, 'root_aof_newer');
  assert.ok(rootNewerResult.archivedPath);
  assert.equal(existsSync(join(rootNewer, 'appendonlydir')), false);
  assert.equal(existsSync(rootNewerResult.archivedPath as string), true);
  assert.equal(readFileSync(join(rootNewer, 'appendonly.aof'), 'utf8'), 'ROOT_AOF_NEW');

  // multipart newer -> keep multipart, archive root on the copy
  const dirNewer = join(base, 'dir-newer');
  mkdirSync(join(dirNewer, 'appendonlydir'), { recursive: true });
  writeFileSync(join(dirNewer, 'appendonly.aof'), 'ROOT_AOF_OLD');
  writeFileSync(join(dirNewer, 'appendonlydir', 'appendonly.aof.manifest'), 'manifest');
  utimesSync(join(dirNewer, 'appendonly.aof'), oldTime, oldTime);
  utimesSync(join(dirNewer, 'appendonlydir'), newerTime, newerTime);
  utimesSync(join(dirNewer, 'appendonlydir', 'appendonly.aof.manifest'), newerTime, newerTime);
  const dirNewerResult = applyLegacyAofLayoutOnCopy(dirNewer, { now: 12345 });
  assert.equal(dirNewerResult.layout, 'multipart');
  assert.equal(dirNewerResult.reason, 'multipart_newer');
  assert.equal(existsSync(join(dirNewer, 'appendonly.aof')), false);
  assert.equal(existsSync(join(dirNewer, 'appendonlydir')), true);

  // ambiguous (within 1s) -> refuse to guess
  const ambiguous = join(base, 'ambiguous');
  mkdirSync(join(ambiguous, 'appendonlydir'), { recursive: true });
  writeFileSync(join(ambiguous, 'appendonly.aof'), 'root');
  writeFileSync(join(ambiguous, 'appendonlydir', 'appendonly.aof.manifest'), 'manifest');
  const same = new Date();
  utimesSync(join(ambiguous, 'appendonly.aof'), same, same);
  utimesSync(join(ambiguous, 'appendonlydir', 'appendonly.aof.manifest'), same, same);
  utimesSync(join(ambiguous, 'appendonlydir'), same, same);
  assert.throws(
    () => applyLegacyAofLayoutOnCopy(ambiguous, { now: 12345 }),
    (error: unknown) => {
      assert.ok(error instanceof LegacyRedisShadowError);
      assert.equal(error.code, 'AOF_LAYOUT_CONFLICT');
      assert.equal(error.reason, 'ambiguous-mtimes');
      return true;
    },
  );
  // Neither layout was renamed when the conflict was refused.
  assert.equal(existsSync(join(ambiguous, 'appendonly.aof')), true);
  assert.equal(existsSync(join(ambiguous, 'appendonlydir')), true);

  // single layouts pass through untouched
  const onlyRoot = join(base, 'only-root');
  mkdirSync(onlyRoot, { recursive: true });
  writeFileSync(join(onlyRoot, 'appendonly.aof'), 'root');
  assert.equal(applyLegacyAofLayoutOnCopy(onlyRoot).layout, 'legacy-root');
  const onlyDir = join(base, 'only-dir');
  mkdirSync(join(onlyDir, 'appendonlydir'), { recursive: true });
  writeFileSync(join(onlyDir, 'appendonlydir', 'appendonly.aof.manifest'), 'manifest');
  assert.equal(applyLegacyAofLayoutOnCopy(onlyDir).layout, 'multipart');
});

// ── 7. real shadow Redis reader ────────────────────────────────────────────

function freeLoopbackPort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close((error) => {
        if (error) reject(error);
        else if (port > 0) resolvePort(port);
        else reject(new Error('no free loopback port'));
      });
    });
  });
}

async function waitForProcessExit(proc: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (proc.exitCode !== null) return true;
  return new Promise((resolveExit) => {
    const timer = setTimeout(() => {
      proc.off('exit', onExit);
      resolveExit(false);
    }, timeoutMs);
    const onExit = (): void => {
      clearTimeout(timer);
      resolveExit(true);
    };
    proc.once('exit', onExit);
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

interface RunningRedis {
  proc: ChildProcess;
  port: number;
  client: Redis;
}

async function startFixtureRedis(serverPath: string, dir: string): Promise<RunningRedis> {
  const port = await freeLoopbackPort();
  const proc = spawn(
    serverPath,
    [
      '--port',
      String(port),
      '--bind',
      '127.0.0.1',
      '--protected-mode',
      'no',
      '--dir',
      dir,
      '--save',
      '',
      '--appendonly',
      'yes',
      '--appendfsync',
      'always',
      '--auto-aof-rewrite-percentage',
      '0',
      '--daemonize',
      'no',
      '--loglevel',
      'warning',
    ],
    { cwd: dir, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let output = '';
  proc.stdout?.on('data', (chunk: Buffer | string) => {
    output += String(chunk);
  });
  proc.stderr?.on('data', (chunk: Buffer | string) => {
    output += String(chunk);
  });
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) throw new Error(`fixture redis exited early (${proc.exitCode}): ${output}`);
    const client = new Redis({
      host: '127.0.0.1',
      port,
      lazyConnect: true,
      connectTimeout: 500,
      maxRetriesPerRequest: 1,
      retryStrategy: () => null,
      enableOfflineQueue: false,
      enableReadyCheck: false,
    });
    client.on('error', () => {});
    try {
      await client.connect();
      const pong = await client.ping();
      if (pong === 'PONG') return { proc, port, client };
      client.disconnect();
    } catch {
      try {
        client.disconnect();
      } catch {
        // ignore
      }
    }
    await sleep(75);
  }
  try {
    proc.kill();
  } catch {
    // ignore
  }
  throw new Error(`fixture redis not ready: ${output}`);
}

async function stopFixtureRedis(redis: RunningRedis): Promise<void> {
  try {
    await Promise.race([redis.client.shutdown('NOSAVE'), sleep(1500)]);
  } catch {
    // SHUTDOWN closes the connection; ioredis rejects even on success
  }
  try {
    redis.client.disconnect();
  } catch {
    // ignore
  }
  if (await waitForProcessExit(redis.proc, 3000)) return;
  try {
    redis.proc.kill();
  } catch {
    // ignore
  }
  await waitForProcessExit(redis.proc, 2000);
}

test('shadow reader loads a real multipart AOF on an isolated copy, skips corrupt drafts and leaves no residue', async (t) => {
  const serverPath = resolveLegacyRedisServerPath(process.env);
  if (!serverPath) {
    t.skip('redis-server binary absent (set CAT_CAFE_LEGACY_MIGRATION_REDIS_SERVER)');
    return;
  }
  const temp = makeTempDir('shadow-multipart-');
  t.after(() => removeDir(temp));
  const legacyRoot = join(temp, 'legacy-root');
  const redisDir = join(legacyRoot, 'data', 'redis');
  mkdirSync(redisDir, { recursive: true });
  // Some decoy excluded trees exist too; shadow reader never touches them.
  mkdirSync(join(legacyRoot, 'data', 'plugins'), { recursive: true });
  writeFileSync(join(legacyRoot, 'data', 'plugins', 'broken.json'), '{"secret":"PLUGIN_SECRET"}');
  mkdirSync(join(legacyRoot, 'data', 'logs'), { recursive: true });
  writeFileSync(join(legacyRoot, 'data', 'logs', 'old.log'), 'OLD_LOG_SECRET');

  const t0 = 1700000000000;
  const fixture = await startFixtureRedis(serverPath, redisDir);
  try {
    const { client } = fixture;
    await client.hset('cat-cafe:thread:legacy-t1', {
      id: 'legacy-t1',
      title: '旧版会话',
      projectPath: 'default',
      createdBy: 'owner',
      createdAt: String(t0),
      lastActiveAt: String(t0 + 5000),
      titleSource: 'user',
      titleCatId: '',
      userTitleRevision: '0',
      pinned: 'false',
      favorited: 'false',
      thinkingMode: 'debug',
    });
    await client.sadd('cat-cafe:thread:legacy-t1:participants', 'custom-archivist');
    await client.zadd(
      'cat-cafe:msg:thread:legacy-t1',
      String(t0 + 1000),
      'm1',
      String(t0 + 2000),
      'm2',
      String(t0 + 3000),
      'bad-draft',
    );
    await client.hset('cat-cafe:msg:m1', {
      id: 'm1',
      threadId: 'legacy-t1',
      userId: 'owner',
      from: JSON.stringify({ kind: 'user', userId: 'owner' }),
      catId: '',
      content: '请整理旧数据',
      mentions: '[]',
      timestamp: String(t0 + 1000),
    });
    await client.hset('cat-cafe:msg:m2', {
      id: 'm2',
      threadId: 'legacy-t1',
      userId: 'owner',
      from: JSON.stringify({ kind: 'agent', catId: 'custom-archivist' }),
      catId: 'custom-archivist',
      content: '好的，开始整理。',
      mentions: '[]',
      timestamp: String(t0 + 2000),
    });
    // Broken draft: referenced by the thread zset but the hash lacks content/timestamp.
    await client.hset('cat-cafe:msg:bad-draft', {
      id: 'bad-draft',
      threadId: 'legacy-t1',
      userId: 'owner',
      from: JSON.stringify({ kind: 'user', userId: 'owner' }),
    });
    // Unprefixed legacy keys (older roots) with no `from` field (legacy inference).
    await client.hset('thread:legacy-unprefixed', {
      id: 'legacy-unprefixed',
      title: '无前缀会话',
      projectPath: 'default',
      createdAt: String(t0 + 100),
      lastActiveAt: String(t0 + 900),
    });
    await client.zadd('msg:thread:legacy-unprefixed', String(t0 + 500), 'u1', String(t0 + 600), 'u2');
    await client.hset('msg:u1', {
      id: 'u1',
      threadId: 'legacy-unprefixed',
      userId: 'owner',
      catId: '',
      content: '旧版无前缀消息',
      mentions: '[]',
      timestamp: String(t0 + 500),
    });
    await client.hset('msg:u2', {
      id: 'u2',
      threadId: 'legacy-unprefixed',
      userId: 'legacy-cat',
      catId: 'legacy-cat',
      content: '旧版猫回复',
      mentions: '[]',
      timestamp: String(t0 + 600),
    });
    await client.hset('cat-cafe:label:l1', {
      id: 'l1',
      name: '旧标签',
      color: '#ff8800',
      sortOrder: '1',
      createdBy: 'owner',
      createdAt: String(t0),
    });
    await client.hset('cat-cafe:summary:s1', {
      id: 's1',
      threadId: 'legacy-t1',
      topic: '旧纪要',
      conclusions: '["结论一"]',
      openQuestions: '[]',
      createdAt: String(t0 + 4000),
      createdBy: 'owner',
    });
    await client.hset('cat-cafe:read-state:owner:legacy-t1', {
      lastReadMessageId: 'm2',
      updatedAt: String(t0 + 4500),
    });
  } finally {
    await stopFixtureRedis(fixture);
  }
  // Sanity: real multipart layout exists on disk before the shadow read.
  assert.equal(existsSync(join(redisDir, 'appendonlydir', 'appendonly.aof.manifest')), true);
  const legacyBefore = captureTree(legacyRoot);

  const shadowTempRoot = join(temp, 'shadow-tmp');
  mkdirSync(shadowTempRoot, { recursive: true });
  const env = {
    ...process.env,
    CAT_CAFE_LEGACY_MIGRATION_REDIS_SERVER: serverPath,
    CAT_CAFE_LEGACY_MIGRATION_TMPDIR: shadowTempRoot,
    CAT_CAFE_LEGACY_MIGRATION_SHADOW_TIMEOUT_MS: '60000',
  };
  const result = await readLegacyRedisShadow({ id: 'old-1', epoch: '1', root: legacyRoot }, { env });

  assert.equal(result.diagnostics.sourceId, 'old-1');
  assert.equal(result.diagnostics.layout, 'multipart');
  assert.equal(result.diagnostics.tempCleanup, 'removed');
  assert.deepEqual(readdirSync(shadowTempRoot), [], 'shadow temp copy must be removed in finally');
  // Old root byte + mtime map unchanged.
  assert.deepEqual(captureTree(legacyRoot), legacyBefore);

  assert.deepEqual(result.excluded, ['旧插件库存', '运行态锁', '旧日志']);
  const t1 = result.threads.find((thread) => thread.id === 'legacy-t1');
  assert.ok(t1, 'thread:legacy-t1 should be read from the shadow copy');
  assert.equal(t1.title, '旧版会话');
  assert.equal(t1.messageCount, 3);
  assert.equal(t1.skippedMessages, 1);
  assert.equal(t1.corruptMessages, 1);
  assert.deepEqual(t1.participants, ['custom-archivist']);
  assert.equal(t1.createdAt, t0);
  assert.equal(t1.updatedAt, t0 + 5000);

  const m1 = t1.messages.find((message) => message.legacyId === 'm1');
  assert.ok(m1);
  assert.deepEqual(m1.from, { kind: 'user', userId: 'owner' });
  assert.equal(m1.content, '请整理旧数据');
  assert.equal(m1.timestamp, t0 + 1000);
  assert.equal(m1.corrupt, undefined);
  const m2 = t1.messages.find((message) => message.legacyId === 'm2');
  assert.ok(m2);
  assert.deepEqual(m2.from, { kind: 'agent', catId: 'custom-archivist' });
  assert.equal(m2.content, '好的，开始整理。');
  assert.equal(m2.timestamp, t0 + 2000);

  // Corrupt draft is included with an explicit marker + recorded in diagnostics.
  const bad = t1.messages.find((message) => message.legacyId === 'bad-draft');
  assert.ok(bad);
  assert.equal(bad.corrupt, true);
  assert.equal(bad.corruptReason, 'empty_content');
  assert.equal(bad.content, '');
  // Sender was parseable on the broken draft; only the corrupt marker/empty content identifies it.
  assert.deepEqual(bad.from, { kind: 'user', userId: 'owner' });
  assert.ok(
    result.diagnostics.skippedRecords.some(
      (record) => record.kind === 'message' && record.id === 'bad-draft' && record.reason === 'empty_content',
    ),
  );

  // Unprefixed legacy keys are accepted with legacy sender inference.
  const unprefixed = result.threads.find((thread) => thread.id === 'legacy-unprefixed');
  assert.ok(unprefixed);
  assert.equal(unprefixed.title, '无前缀会话');
  assert.equal(unprefixed.messages.length, 2);
  const u1 = unprefixed.messages.find((message) => message.legacyId === 'u1');
  assert.ok(u1);
  assert.deepEqual(u1.from, { kind: 'user', userId: 'owner' });
  const u2 = unprefixed.messages.find((message) => message.legacyId === 'u2');
  assert.ok(u2);
  assert.deepEqual(u2.from, { kind: 'agent', catId: 'legacy-cat' });

  assert.equal(result.labels.length, 1);
  assert.equal(result.labels[0].id, 'l1');
  assert.equal(result.labels[0].name, '旧标签');
  assert.equal(result.labels[0].sortOrder, 1);
  assert.equal(result.summaries.length, 1);
  assert.equal(result.summaries[0].id, 's1');
  assert.equal(result.summaries[0].topic, '旧纪要');
  assert.deepEqual(result.summaries[0].conclusions, ['结论一']);
  assert.equal(result.readStates.length, 1);
  assert.equal(result.readStates[0].userId, 'owner');
  assert.equal(result.readStates[0].threadId, 'legacy-t1');
  assert.equal(result.readStates[0].lastReadMessageId, 'm2');
});

test('shadow reader loads a legacy root appendonly.aof (legacy-root layout) on an isolated copy', async (t) => {
  const serverPath = resolveLegacyRedisServerPath(process.env);
  if (!serverPath) {
    t.skip('redis-server binary absent (set CAT_CAFE_LEGACY_MIGRATION_REDIS_SERVER)');
    return;
  }
  const temp = makeTempDir('shadow-root-aof-');
  t.after(() => removeDir(temp));
  const legacyRoot = join(temp, 'legacy-root');
  const redisDir = join(legacyRoot, 'data', 'redis');
  mkdirSync(redisDir, { recursive: true });

  const t0 = 1700000100000;
  const resp = (...args: string[]): string =>
    `*${args.length}\r\n${args.map((arg) => `$${Buffer.byteLength(arg)}\r\n${arg}\r\n`).join('')}`;
  const rootAof =
    resp(
      'HSET',
      'thread:legacy-root-1',
      'id',
      'legacy-root-1',
      'title',
      '根AOF会话',
      'projectPath',
      'default',
      'createdAt',
      String(t0),
      'lastActiveAt',
      String(t0 + 5000),
    ) +
    resp('ZADD', 'msg:thread:legacy-root-1', String(t0 + 1000), 'r1') +
    resp(
      'HSET',
      'msg:r1',
      'id',
      'r1',
      'threadId',
      'legacy-root-1',
      'userId',
      'owner',
      'content',
      '来自根AOF的消息',
      'catId',
      '',
      'timestamp',
      String(t0 + 1000),
      'mentions',
      '[]',
    );
  writeFileSync(join(redisDir, 'appendonly.aof'), rootAof);
  const legacyBefore = captureTree(legacyRoot);

  const shadowTempRoot = join(temp, 'shadow-tmp');
  mkdirSync(shadowTempRoot, { recursive: true });
  const result = await readLegacyRedisShadow(
    { id: 'old-root', epoch: '1', root: legacyRoot },
    {
      env: {
        ...process.env,
        CAT_CAFE_LEGACY_MIGRATION_REDIS_SERVER: serverPath,
        CAT_CAFE_LEGACY_MIGRATION_TMPDIR: shadowTempRoot,
        CAT_CAFE_LEGACY_MIGRATION_SHADOW_TIMEOUT_MS: '60000',
      },
    },
  );
  assert.equal(result.diagnostics.layout, 'legacy-root');
  assert.equal(result.diagnostics.tempCleanup, 'removed');
  assert.deepEqual(readdirSync(shadowTempRoot), []);
  const thread = result.threads.find((item) => item.id === 'legacy-root-1');
  assert.ok(thread, 'legacy-root appendonly.aof must be loaded from the shadow copy');
  assert.equal(thread.title, '根AOF会话');
  assert.equal(thread.messages.length, 1);
  assert.equal(thread.messages[0].legacyId, 'r1');
  assert.equal(thread.messages[0].content, '来自根AOF的消息');
  assert.deepEqual(thread.messages[0].from, { kind: 'user', userId: 'owner' });
  assert.deepEqual(captureTree(legacyRoot), legacyBefore);
});

test('content store appends atomically and dedupes by (sourceId, legacyId)', (t) => {
  const temp = makeTempDir('content-');
  t.after(() => removeDir(temp));
  const store = openLegacyContentStore(temp);
  const first = store.append(
    'memories',
    [
      { sourceId: 's1', legacyId: 'm1', content: 'one' },
      { sourceId: 's1', legacyId: 'm2', content: 'two' },
    ],
    111,
  );
  assert.equal(first.appended.length, 2);
  assert.equal(first.duplicates.length, 0);
  const second = store.append(
    'memories',
    [
      { sourceId: 's1', legacyId: 'm1', content: 'changed-but-ignored' },
      { sourceId: 's1', legacyId: 'm3', content: 'three' },
      { sourceId: 's2', legacyId: 'm1', content: 'other-source-same-id' },
    ],
    222,
  );
  assert.equal(second.appended.length, 2);
  assert.equal(second.duplicates.length, 1);
  const entries = store.read('memories');
  assert.equal(entries.length, 4);
  // Append-only: original content never rewritten.
  assert.equal(entries.find((entry) => entry.sourceId === 's1' && entry.legacyId === 'm1')?.content, 'one');
  assert.equal(store.pathFor('memories'), join(resolve(temp), 'legacy-migration', 'memories.json'));
  const onDisk = JSON.parse(readFileSync(store.pathFor('memories'), 'utf8')) as { version: number; entries: unknown[] };
  assert.equal(onDisk.version, 1);
  assert.equal(onDisk.entries.length, 4);
});

// ── portable shadow Redis path resolution (packaged / macOS / external cwd) ──

function platformRedisSegment(platform: NodeJS.Platform = process.platform, arch: string = process.arch): string {
  return platform === 'win32' ? 'windows' : `darwin-${arch === 'arm64' ? 'arm64' : 'x64'}`;
}

function platformRedisExe(platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? 'redis-server.exe' : 'redis-server';
}

function writeDummyRedisBinary(root: string, relativePath: string): string {
  const full = join(root, ...relativePath.split('/'));
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, '');
  return full;
}

test('resolveLegacyRedisServerPath prefers explicit/env override, then CAT_CAFE_RUNTIME_ROOT over external cwd', (t) => {
  const temp = makeTempDir('redis-resolve-runtime-');
  t.after(() => removeDir(temp));
  const install = join(temp, 'install');
  const externalProject = join(temp, 'external-project');
  const farModule = join(temp, 'somewhere', 'else', 'entry-dir');
  mkdirSync(externalProject, { recursive: true });
  mkdirSync(farModule, { recursive: true });
  const seg = platformRedisSegment();
  const exe = platformRedisExe();
  const runtimeBinary = writeDummyRedisBinary(install, `.cat-cafe/redis/${seg}/${exe}`);
  const explicitBinary = writeDummyRedisBinary(temp, `explicit/${exe}`);
  const envBinary = writeDummyRedisBinary(temp, `env/${exe}`);

  const lookedUp = { cwd: externalProject, moduleDir: farModule };
  // CAT_CAFE_RUNTIME_ROOT is the primary runtime root candidate even when the
  // process cwd is an unrelated project directory.
  assert.equal(resolveLegacyRedisServerPath({ CAT_CAFE_RUNTIME_ROOT: install }, undefined, lookedUp), runtimeBinary);
  // The candidate order also exposes <runtimeRoot>/bundled/redis/... .
  const candidates = legacyRedisServerCandidates({ CAT_CAFE_RUNTIME_ROOT: install }, undefined, lookedUp);
  assert.equal(candidates[0], runtimeBinary);
  assert.ok(
    candidates.includes(join(install, 'bundled', 'redis', exe)),
    'bundled/redis candidate must be derived from CAT_CAFE_RUNTIME_ROOT',
  );
  assert.ok(candidates.includes(join(install, 'bundled', 'redis', seg, exe)));

  // Env override beats the runtime-root binary …
  assert.equal(
    resolveLegacyRedisServerPath(
      { CAT_CAFE_RUNTIME_ROOT: install, CAT_CAFE_LEGACY_MIGRATION_REDIS_SERVER: envBinary },
      undefined,
      lookedUp,
    ),
    envBinary,
  );
  // … and an explicit path argument beats both env values.
  assert.equal(
    resolveLegacyRedisServerPath(
      { CAT_CAFE_RUNTIME_ROOT: install, CAT_CAFE_LEGACY_MIGRATION_REDIS_SERVER: envBinary },
      explicitBinary,
      lookedUp,
    ),
    explicitBinary,
  );
});

test('resolveLegacyRedisServerPath resolves macOS darwin-arm64 / darwin-x64 and Windows layouts', (t) => {
  const temp = makeTempDir('redis-resolve-platforms-');
  t.after(() => removeDir(temp));
  const isolated = join(temp, 'isolated-cwd');
  const farModule = join(temp, 'isolated-module');
  mkdirSync(isolated, { recursive: true });
  mkdirSync(farModule, { recursive: true });

  const macInstall = join(temp, 'mac-install');
  const armPath = writeDummyRedisBinary(macInstall, '.cat-cafe/redis/darwin-arm64/redis-server');
  const x64Path = writeDummyRedisBinary(macInstall, '.cat-cafe/redis/darwin-x64/redis-server');
  const macLookup = {
    platform: 'darwin' as NodeJS.Platform,
    runtimeRoot: macInstall,
    cwd: isolated,
    moduleDir: farModule,
  };
  assert.equal(resolveLegacyRedisServerPath({}, undefined, { ...macLookup, arch: 'arm64' }), armPath);
  assert.equal(resolveLegacyRedisServerPath({}, undefined, { ...macLookup, arch: 'x64' }), x64Path);
  // Unknown arch falls back to x64 rather than inventing a directory.
  assert.equal(resolveLegacyRedisServerPath({}, undefined, { ...macLookup, arch: 'ia32' }), x64Path);

  const winInstall = join(temp, 'win-install');
  const winPath = writeDummyRedisBinary(winInstall, '.cat-cafe/redis/windows/redis-server.exe');
  assert.equal(
    resolveLegacyRedisServerPath({}, undefined, {
      platform: 'win32',
      arch: 'x64',
      runtimeRoot: winInstall,
      cwd: isolated,
      moduleDir: farModule,
    }),
    winPath,
  );
  // Windows bundled candidates (bundled/redis/redis-server.exe and
  // bundled/redis/windows/redis-server.exe) are still discoverable.
  const winBundledInstall = join(temp, 'win-bundled-install');
  const bundledPath = writeDummyRedisBinary(winBundledInstall, 'bundled/redis/windows/redis-server.exe');
  assert.equal(
    resolveLegacyRedisServerPath({ CAT_CAFE_RUNTIME_ROOT: winBundledInstall }, undefined, {
      platform: 'win32',
      arch: 'x64',
      cwd: isolated,
      moduleDir: farModule,
    }),
    bundledPath,
  );
});

test('resolveLegacyRedisServerPath finds <installRoot>/.cat-cafe/redis from 3- and 5-level packaged/source ancestors', (t) => {
  const temp = makeTempDir('redis-resolve-ancestors-');
  t.after(() => removeDir(temp));
  const externalProject = join(temp, 'external-project');
  mkdirSync(externalProject, { recursive: true });
  const install = join(temp, 'desktop-install');
  const seg = platformRedisSegment();
  const exe = platformRedisExe();
  const portable = writeDummyRedisBinary(install, `.cat-cafe/redis/${seg}/${exe}`);
  // The esbuild-packed API entry lives at packages/api/dist/index.desktop.js:
  // its module directory is 3 ancestors below the install root.
  const packagedModuleDir = join(install, 'packages', 'api', 'dist');
  mkdirSync(packagedModuleDir, { recursive: true });
  assert.equal(
    resolveLegacyRedisServerPath({}, undefined, { moduleDir: packagedModuleDir, cwd: externalProject }),
    portable,
    '3-level bundled entry must locate <installRoot>/.cat-cafe/redis/...',
  );
  // The unbundled source module lives 5 ancestors below the repo/install root.
  const sourceModuleDir = join(install, 'packages', 'api', 'src', 'infrastructure', 'migration');
  mkdirSync(sourceModuleDir, { recursive: true });
  assert.equal(
    resolveLegacyRedisServerPath({}, undefined, { moduleDir: sourceModuleDir, cwd: externalProject }),
    portable,
    '5-level src module must keep locating <installRoot>/.cat-cafe/redis/...',
  );
  // A module directory outside the install tree does not accidentally resolve
  // the process cwd's unrelated project directory (use a scratch root outside
  // the worktree so the repo's own bundled Redis is not an ancestor candidate).
  const outside = mkdtempSync(join(tmpdir(), 'redis-resolve-unrelated-'));
  t.after(() => removeDir(outside));
  const unrelated = join(outside, 'unrelated', 'module');
  const unrelatedCwd = join(outside, 'external-project');
  mkdirSync(unrelated, { recursive: true });
  mkdirSync(unrelatedCwd, { recursive: true });
  assert.equal(resolveLegacyRedisServerPath({}, undefined, { moduleDir: unrelated, cwd: unrelatedCwd }), null);
});
