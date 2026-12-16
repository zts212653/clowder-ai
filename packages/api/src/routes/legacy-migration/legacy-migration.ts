/**
 * Owner-only HTTP surface for migrating sealed legacy storage into the active
 * epoch. Every read of a legacy root is read-only; the only write path into the
 * new slot is `importLegacyBundle`, which uses the formal role and thread/message
 * store interfaces.
 */

import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { CatId } from '@cat-cafe/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { getDefaultCatId, getRoster } from '../../config/cat-config-loader.js';
import type { IMessageStore } from '../../domains/cats/services/stores/ports/MessageStore.js';
import type { IThreadStore } from '../../domains/cats/services/stores/ports/ThreadStore.js';
import { findLegacySourceRef, listLegacySourceSummaries } from '../../infrastructure/legacy-migration-sources.js';
import {
  dismissLegacySource,
  recordLegacyImport,
  resolveLegacyMigrationStateDir,
} from '../../infrastructure/legacy-migration-state.js';
import {
  importLegacyBundle,
  LegacyBundleValidationError,
  type LegacyImportBundle,
  type LegacyImportResult,
  legacyImportBundleSchema,
} from '../../infrastructure/migration/legacy-bundle-importer.js';
import { readLegacyRedisShadow } from '../../infrastructure/migration/legacy-redis-shadow-reader.js';
import { readAvailableModels, readLegacyRoles } from '../../infrastructure/migration/legacy-role-reader.js';
import { readLegacySourcesFromEnv } from '../../infrastructure/migration/legacy-storage-inspector.js';
import { resolveLocalConsoleOwnerUserId } from '../local-owner-gate.js';
import { buildLegacyMigrationKickoffPrompt, loadLegacyMigrationSkillText } from './legacy-migration-prompt.js';

export interface LegacyMigrationRoutesOptions {
  ownerUserId: string;
  projectRoot: string;
  dataDir: string;
  uploadDir: string;
  threadStore: IThreadStore;
  messageStore: IMessageStore;
  apiBaseUrl?: string;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  /** Test seam: override how the default assistant cat is chosen. */
  resolveDefaultCatId?: () => string | null;
  /** Test seam: override reading the injected skill text. */
  readSkillText?: () => string | null;
  /** Test seam: override the read-only shadow Redis scan. */
  readLegacyRedisShadow?: typeof readLegacyRedisShadow;
}

type LegacySourceRef = {
  id: string;
  epoch: string | number;
  root: string;
  relativeRoot?: string;
  detectedAt?: number;
  dismissed?: boolean;
};

function epochNumber(value: string | number): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
}

const scanRequestSchema = z.object({ sourceId: z.string().min(1).max(200).optional() }).strict();
const dismissRequestSchema = z.object({ sourceId: z.string().min(1).max(200) }).strict();
const startSessionRequestSchema = z
  .object({ sourceId: z.string().min(1).max(200).optional() })
  .strict()
  .default({});

interface MigrationJob {
  jobId: string;
  status: 'queued' | 'running' | 'succeeded' | 'failed';
  createdAt: number;
  updatedAt: number;
  sourceId: string;
  result?: LegacyImportResult;
  error?: string;
}

function authOwner(request: FastifyRequest, reply: FastifyReply): string | null {
  const ownerId = resolveLocalConsoleOwnerUserId(request);
  if (ownerId) return ownerId;
  const hasSession = Boolean((request as FastifyRequest & { sessionUserId?: string }).sessionUserId);
  void reply.code(hasSession ? 403 : 401).send({
    error: hasSession ? 'owner_required' : 'authentication_required',
    code: hasSession ? 'OWNER_REQUIRED' : 'AUTHENTICATION_REQUIRED',
  });
  return null;
}

function pickDefaultAssistantCat(): string | null {
  try {
    const chosen = String(getDefaultCatId() ?? '');
    if (chosen && chosen !== '__none__') return chosen;
    const roster = getRoster();
    const available = Object.keys(roster).find((catId) => roster[catId]?.available !== false);
    return available ?? null;
  } catch {
    return null;
  }
}

function extractBundleInput(body: unknown): { bundle: unknown; async: boolean } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { bundle: body, async: false };
  const record = body as Record<string, unknown>;
  const hasWrappedBundle = Object.hasOwn(record, 'bundle') && !('sourceId' in record);
  if (!hasWrappedBundle) {
    const { async: asyncFlag, mode, ...rest } = record;
    return { bundle: rest, async: asyncFlag === true || mode === 'async' };
  }
  return { bundle: record.bundle, async: record.async === true || record.mode === 'async' };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function legacyMigrationRoutes(
  app: FastifyInstance,
  options: LegacyMigrationRoutesOptions,
): Promise<void> {
  const env = options.env ?? process.env;
  const now = options.now ?? (() => Date.now());
  const stateDir = resolveLegacyMigrationStateDir(env);
  const apiBaseUrl = (
    options.apiBaseUrl ??
    env.CAT_CAFE_API_BASE_URL?.trim() ??
    `http://127.0.0.1:${env.API_SERVER_PORT?.trim() || '3004'}`
  ).replace(/\/+$/, '');
  const jobs = new Map<string, MigrationJob>();

  const runImport = async (source: LegacySourceRef, bundle: LegacyImportBundle): Promise<LegacyImportResult> => {
    const result = await importLegacyBundle({
      bundle,
      sourceRoot: source.root,
      sourceId: source.id,
      projectRoot: options.projectRoot,
      dataDir: options.dataDir,
      uploadDir: options.uploadDir,
      ownerUserId: options.ownerUserId,
      threadStore: options.threadStore,
      messageStore: options.messageStore,
      env,
      now: now(),
    });
    recordLegacyImport(stateDir, source.id, result.imported, {
      skipped: result.skipped,
      duplicates: result.duplicates,
      now: now(),
    });
    return result;
  };

  app.get('/api/legacy-migration/sources', async (request, reply) => {
    if (!authOwner(request, reply)) return;
    reply.header('cache-control', 'no-store');
    return listLegacySourceSummaries(env);
  });

  app.post('/api/legacy-migration/scan', async (request, reply) => {
    if (!authOwner(request, reply)) return;
    const parsed = scanRequestSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid_scan_request', details: parsed.error.issues });
    }
    const refs = readLegacySourcesFromEnv(env);
    const selected = parsed.data.sourceId
      ? refs.filter((ref) => ref.id === parsed.data.sourceId)
      : refs.filter((ref) => ref.dismissed !== true);
    if (parsed.data.sourceId && selected.length === 0) {
      return reply.code(404).send({ error: 'unknown_source', code: 'UNKNOWN_LEGACY_SOURCE' });
    }
    const availableModels = readAvailableModels(env);
    const summaries = await listLegacySourceSummaries(env);
    const summaryById = new Map(summaries.sources.map((source) => [source.id, source]));
    // Keep shadow temp copies out of %TEMP% (Redis may hit EACCES creating
    // appendonlydir on Windows). An explicit operator override still wins.
    const shadowTempRoot =
      env.CAT_CAFE_LEGACY_MIGRATION_TMPDIR?.trim() || join(options.dataDir, 'legacy-migration', 'shadow-tmp');
    const readShadow = options.readLegacyRedisShadow ?? readLegacyRedisShadow;
    const sources = [];
    for (const ref of selected) {
      const summary = summaryById.get(ref.id);
      let roles: Awaited<ReturnType<typeof readLegacyRoles>> = [];
      const diagnostics: Array<{ kind: string; id?: string; reason: string }> = [];
      try {
        roles = await readLegacyRoles(ref, { env, projectRoot: options.projectRoot, availableModels });
      } catch (error) {
        diagnostics.push({ kind: 'roles', reason: errorMessage(error) });
      }
      try {
        const shadow = await readShadow(ref, { env, tempRoot: shadowTempRoot });
        sources.push({
          id: ref.id,
          epoch: epochNumber(ref.epoch),
          root: ref.root,
          dismissed: summary?.dismissed === true,
          roleCount: summary?.roleCount ?? 0,
          lastModifiedAt: summary?.lastModifiedAt ?? null,
          roles,
          threads: shadow.threads ?? [],
          labels: shadow.labels ?? [],
          summaries: shadow.summaries ?? [],
          readStates: shadow.readStates ?? [],
          diagnostics: {
            ...(shadow.diagnostics ?? {}),
            warnings: [...(shadow.diagnostics?.warnings ?? []), ...diagnostics.map((item) => item.reason)],
            skippedRecords: shadow.diagnostics?.skippedRecords ?? [],
          },
          excluded: shadow.excluded ?? summary?.excluded ?? [],
        });
      } catch (error) {
        sources.push({
          id: ref.id,
          epoch: epochNumber(ref.epoch),
          root: ref.root,
          dismissed: summary?.dismissed === true,
          roleCount: summary?.roleCount ?? 0,
          lastModifiedAt: summary?.lastModifiedAt ?? null,
          roles,
          threads: [],
          labels: [],
          summaries: [],
          readStates: [],
          diagnostics: {
            sourceId: ref.id,
            warnings: [...diagnostics.map((item) => item.reason), errorMessage(error)],
            skippedRecords: [],
          },
          excluded: summary?.excluded ?? [],
        });
      }
    }
    return {
      generatedAt: now(),
      activeEpoch: summaries.activeEpoch,
      availableModels,
      detected: sources.length > 0,
      sources,
    };
  });

  app.post('/api/legacy-migration/import-bundle', async (request, reply) => {
    if (!authOwner(request, reply)) return;
    const { bundle, async: wantsAsync } = extractBundleInput(request.body);
    const parsed = legacyImportBundleSchema.safeParse(bundle);
    if (!parsed.success) {
      return reply.code(400).send({
        error: 'invalid_bundle',
        code: 'INVALID_LEGACY_BUNDLE',
        details: parsed.error.issues,
      });
    }
    const source = findLegacySourceRef(env, parsed.data.sourceId);
    if (!source) {
      return reply.code(400).send({
        error: 'unknown_source',
        code: 'UNKNOWN_LEGACY_SOURCE',
        message: `sourceId "${parsed.data.sourceId}" is not an authorized legacy source on this machine`,
      });
    }

    if (wantsAsync) {
      const jobId = randomUUID();
      const job: MigrationJob = {
        jobId,
        status: 'queued',
        createdAt: now(),
        updatedAt: now(),
        sourceId: source.id,
      };
      jobs.set(jobId, job);
      setImmediate(() => {
        job.status = 'running';
        job.updatedAt = now();
        void runImport(source, parsed.data)
          .then((result) => {
            job.result = result;
            job.status = 'succeeded';
            job.updatedAt = now();
          })
          .catch((error) => {
            job.status = 'failed';
            job.error = errorMessage(error);
            job.updatedAt = now();
          });
      });
      return reply.code(202).send({ jobId, status: 'queued' });
    }

    try {
      const result = await runImport(source, parsed.data);
      return result;
    } catch (error) {
      if (error instanceof LegacyBundleValidationError || (error as { statusCode?: number })?.statusCode === 400) {
        const typed = error as LegacyBundleValidationError;
        return reply.code(400).send({
          error: 'invalid_bundle',
          code: typed.code ?? 'INVALID_LEGACY_BUNDLE',
          message: errorMessage(error),
          ...(typed.issues ? { details: typed.issues } : {}),
        });
      }
      request.log.error({ err: error }, '[legacy-migration] import failed');
      return reply.code(500).send({ error: 'import_failed', message: errorMessage(error) });
    }
  });

  app.get('/api/legacy-migration/jobs/:jobId', async (request, reply) => {
    if (!authOwner(request, reply)) return;
    const { jobId } = request.params as { jobId?: string };
    const job = jobId ? jobs.get(jobId) : undefined;
    if (!job) return reply.code(404).send({ error: 'job_not_found', code: 'JOB_NOT_FOUND' });
    reply.header('cache-control', 'no-store');
    return job;
  });

  app.post('/api/legacy-migration/dismiss', async (request, reply) => {
    if (!authOwner(request, reply)) return;
    const parsed = dismissRequestSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid_dismiss_request', details: parsed.error.issues });
    }
    const source = findLegacySourceRef(env, parsed.data.sourceId);
    if (!source || source.id !== parsed.data.sourceId) {
      return reply.code(404).send({ error: 'unknown_source', code: 'UNKNOWN_LEGACY_SOURCE' });
    }
    dismissLegacySource(stateDir, source.id, now());
    return { ok: true, sourceId: source.id, dismissed: true };
  });

  app.post('/api/legacy-migration/start-session', async (request, reply) => {
    const ownerId = authOwner(request, reply);
    if (!ownerId) return;
    const parsed = startSessionRequestSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid_start_request', details: parsed.error.issues });
    }

    const summaries = await listLegacySourceSummaries(env);
    const detected = summaries.sources.filter((source) => !source.dismissed);
    const summary = parsed.data.sourceId
      ? summaries.sources.find((source) => source.id === parsed.data.sourceId)
      : (detected[0] ?? summaries.sources[0]);
    if (!summary) {
      return reply.code(404).send({ error: 'unknown_source', code: 'UNKNOWN_LEGACY_SOURCE' });
    }
    const source = findLegacySourceRef(env, summary.id);
    if (!source) {
      return reply.code(404).send({ error: 'unknown_source', code: 'UNKNOWN_LEGACY_SOURCE' });
    }

    const skillText = options.readSkillText ? options.readSkillText() : loadLegacyMigrationSkillText();
    if (!skillText) {
      return reply.code(503).send({
        error: 'skill_unavailable',
        code: 'LEGACY_MIGRATION_SKILL_UNAVAILABLE',
        message: 'legacy-data-migration Skill 未随安装包提供，无法注入迁移操作规程。',
      });
    }

    const resolveCat = options.resolveDefaultCatId ?? pickDefaultAssistantCat;
    let catId: string | null = null;
    try {
      catId = resolveCat();
    } catch {
      catId = null;
    }
    if (!catId) {
      return reply.code(409).send({
        error: 'no_default_assistant',
        code: 'NO_DEFAULT_ASSISTANT',
        message: '当前没有可用的默认助手，无法创建迁移会话。',
      });
    }

    const availableModels = readAvailableModels(env);
    let roles: Array<{
      legacyId: string;
      name?: string;
      legacyModel?: string;
      recommendedModel?: string;
    }> = [];
    try {
      const suggestions = await readLegacyRoles(source, { env, projectRoot: options.projectRoot, availableModels });
      roles = suggestions.map((role) => ({
        legacyId: role.legacyId,
        name: role.displayName ?? role.name,
        legacyModel: role.legacyModel,
        recommendedModel: role.recommendedModel,
      }));
    } catch {
      roles = [];
    }

    const prompt = buildLegacyMigrationKickoffPrompt({
      skillText,
      source: {
        id: source.id,
        epoch: epochNumber(source.epoch),
        roleCount: summary.roleCount,
        threadCount: summary.threadCount,
        lastModifiedAt: summary.lastModifiedAt,
        roles,
      },
      apiBaseUrl,
      ownerUserId: ownerId,
      activeEpoch: summaries.activeEpoch,
      activeEpochRoot: env.CAT_CAFE_STATE_ROOT ? env.CAT_CAFE_STATE_ROOT.replace(/[\\/]project$/, '') : undefined,
      now: now(),
    });

    const title = '旧版数据迁移助手';
    let threadId: string;
    try {
      const thread = await options.threadStore.create(ownerId, title, 'default');
      threadId = thread.id;
      await options.threadStore.updatePreferredCats?.(threadId, [catId as CatId]);
      await options.threadStore.addParticipants?.(threadId, [catId as CatId]);
    } catch (error) {
      request.log.error({ err: error }, '[legacy-migration] failed to create migration thread');
      return reply.code(500).send({ error: 'thread_create_failed', message: errorMessage(error) });
    }

    // Inject the full SKILL.md procedure + this machine's sourceId as the first
    // context of the new thread, then dispatch to the default assistant through
    // the same message route the chat composer uses.
    const injected = await app.inject({
      method: 'POST',
      url: '/api/messages',
      headers: {
        ...(typeof request.headers.cookie === 'string' ? { cookie: request.headers.cookie } : {}),
        'x-cat-cafe-user': ownerId,
        'content-type': 'application/json',
      },
      payload: {
        threadId,
        content: prompt,
        mentions: [catId],
        idempotencyKey: randomUUID(),
      },
    });
    const dispatched = injected.statusCode >= 200 && injected.statusCode < 300;
    let fallbackStored = false;
    if (!dispatched) {
      request.log.warn(
        { statusCode: injected.statusCode, body: injected.body.slice(0, 300) },
        '[legacy-migration] kickoff dispatch failed; recording context directly',
      );
      try {
        await options.messageStore.append({
          from: { kind: 'user', userId: ownerId },
          userId: ownerId,
          threadId,
          content: prompt,
          mentions: [catId as CatId],
          timestamp: now(),
        });
        fallbackStored = true;
      } catch (error) {
        request.log.warn({ err: error }, '[legacy-migration] failed to persist kickoff context');
      }
    }

    return {
      threadId,
      title,
      catId,
      sourceId: source.id,
      prompt,
      dispatched,
      dispatchStatus: injected.statusCode,
      fallbackStored,
    };
  });
}

export default legacyMigrationRoutes;
