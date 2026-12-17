/**
 * Config Route
 * GET   /api/config              — 返回运行时配置快照
 * PATCH /api/config              — 热更新可变配置 (F4)
 * GET   /api/config/env-summary  — 返回用户可配的 env 变量及当前值 (F12)
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { resolve } from 'node:path';
import { catRegistry } from '@cat-cafe/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { collectConfigSnapshot } from '../config/ConfigRegistry.js';
import { ConfigRevisionConflict, configStore } from '../config/ConfigStore.js';
import {
  clearRuntimeDefaultCatId,
  getDefaultCatId,
  hasRuntimeDefaultCatOverride,
  isCatAvailable,
  setRuntimeDefaultCatId,
} from '../config/cat-config-loader.js';
import { coCreatorMentionInputSchema } from '../config/co-creator-mention.js';
import { configEventBus, createChangeSetId } from '../config/config-event-bus.js';
import type { ConfigSnapshot } from '../config/config-snapshot.js';
import {
  buildEnvSummary,
  buildSystemEnvSummary,
  ENV_CATEGORIES,
  filterSensitiveEditableKeys,
  hasSensitiveEditableVars,
  isEditableEnvVarName,
  SETTINGS_GROUPS,
} from '../config/env-registry.js';
import { updateRuntimeCoCreator } from '../config/runtime-cat-catalog.js';
import { isValidTimeZone } from '../config/time-zone.js';
import { saveCliOutputBubbleDefault } from '../config/user-preferences-store.js';
import { AuditEventTypes, getEventAuditLog } from '../domains/cats/services/orchestration/EventAuditLog.js';
import type { IThreadStore } from '../domains/cats/services/stores/ports/ThreadStore.js';
// F212 Phase F (cloud codex R4 P2-#2 on fc69597675): import logger's captured LOG_DIR
// so env-summary returns the path the active pino destination is actually writing to.
// Reading process.env.LOG_DIR here would diverge from logger after a runtime
// `PATCH /api/config/env` LOG_DIR edit — env-summary would lie about effective path.
import { LOG_DIR_PATH } from '../infrastructure/logger.js';
import { resolveActiveProjectRoot } from '../utils/active-project-root.js';
import { isDirectLoopbackRequest } from '../utils/loopback-request.js';
import { saveSpan } from '../utils/member-save-diagnostics.js';
import { findMonorepoRoot } from '../utils/monorepo-root.js';
import { resolveOwnerGate } from '../utils/owner-gate.js';
import { resolveHeaderUserId, resolveStrictUserId } from '../utils/request-identity.js';
import { getDefaultUploadDir } from '../utils/upload-paths.js';
import { configCatOrderRoutes } from './config-cat-order.js';
import { configChatBackgroundRoutes } from './config-chat-background.js';
import { configConsoleThemeRoutes } from './config-console-themes.js';
import { configConversationViewRoutes } from './config-conversation-view.js';
import { configIgnoredItemRoutes } from './config-ignored-items.js';
import { configLiveProjectRoutes } from './config-live-projects.js';
import { configMessageDispositionRoutes } from './config-message-disposition.js';
import { configOnboardingRoutes } from './config-onboarding.js';
import { configProcessTalkRoutes } from './config-process-talk.js';
import { configQuotaPinRoutes } from './config-quota-pin.js';
import { configThreadAttentionRoutes } from './config-thread-attention.js';
import { consoleThemePackageRoutes } from './console-theme-packages.js';

const patchSchema = z.object({
  key: z.string().min(1),
  value: z.union([z.string(), z.number(), z.boolean()]),
  expectedRevision: z.string().min(1).optional(),
});

const VERSIONED_CLIENT_KEYS = new Set([
  'cli.codexSandboxMode',
  'cli.codexApprovalPolicy',
  'codex.execution.model',
  'codex.execution.authMode',
  'codex.execution.passModelArg',
]);

const PERSISTENT_CLI_OUTPUT_KEY = 'ui.bubble.cliOutput';

type ConfigPatchValue = string | number | boolean;

type ConfigPatchAuthorization = { ok: true; operator: string } | { ok: false; status: number; error: string };

function authorizeConfigPatch(request: FastifyRequest, key: string): ConfigPatchAuthorization {
  const persistentCliOutput = key === PERSISTENT_CLI_OUTPUT_KEY;
  const operator = persistentCliOutput ? resolveStrictUserId(request) : resolveHeaderUserId(request);
  if (!operator) {
    return persistentCliOutput
      ? { ok: false, status: 401, error: 'Authentication required' }
      : { ok: false, status: 400, error: 'Identity required (X-Cat-Cafe-User header)' };
  }
  if (!persistentCliOutput) return { ok: true, operator };
  const gateResult = resolveOwnerGate(operator, {
    errorMessage: 'Only the owner can change the execution-record default',
  });
  return gateResult ? { ok: false, status: gateResult.status, error: gateResult.error } : { ok: true, operator };
}

function applyConfigPatch(projectRoot: string, key: string, value: ConfigPatchValue, expectedRevision?: string): void {
  if (key !== PERSISTENT_CLI_OUTPUT_KEY) {
    configStore.set(key, value, expectedRevision);
    return;
  }
  const normalized = configStore.normalize(key, value);
  if (normalized !== 'expanded' && normalized !== 'collapsed') {
    throw new Error(`invalid value for key '${key}': ${normalized}`);
  }
  saveCliOutputBubbleDefault(projectRoot, normalized);
}

const envPatchSchema = z.object({
  updates: z.array(z.object({ name: z.string().min(1), value: z.string().nullable() })).min(1),
});

const timeZonePatchSchema = z
  .string()
  .trim()
  .min(1)
  .refine(isValidTimeZone, { message: 'timeZone must be a valid IANA timezone' });

const coCreatorPatchSchema = z.object({
  name: z.string().trim().min(1),
  nickname: z.string().trim().min(1).max(64).nullable().optional(),
  aliases: z.array(z.string().trim().min(1)).optional(),
  mentionPatterns: z.array(coCreatorMentionInputSchema).min(1),
  timeZone: timeZonePatchSchema.optional(),
  avatar: z.string().trim().nullable().optional(),
  color: z
    .object({
      primary: z.string().min(1),
      secondary: z.string().min(1),
    })
    .nullable()
    .optional(),
});

const runtimeStatusQuerySchema = z.object({
  category: z.string().optional(),
});

interface ConfigRoutesOptions {
  auditLog?: {
    append(input: { type: string; threadId?: string; data: Record<string, unknown> }): Promise<unknown>;
    getDirectory?(): string;
  };
  envFilePath?: string;
  projectRoot?: string;
  /** Built-in console theme packages (shipped with the web console). */
  builtinThemesRoot?: string;
  /** Tell the owner's other open consoles that the theme documents changed. */
  onConsoleThemesSaved?: (userId: string, active: string) => void;
  threadStore?: Pick<IThreadStore, 'get' | 'list' | 'getThreadMetadata' | 'atomicMergeThreadMetadata'>;
}

function getSnapshotValue(snapshot: ConfigSnapshot, key: string): unknown {
  const path = configStore.getSnapshotPath(key);
  if (!path) return undefined;
  return path.reduce<unknown>((current, segment) => {
    if (current == null || typeof current !== 'object') return undefined;
    return (current as Record<string, unknown>)[segment];
  }, snapshot);
}

function resolveOperator(raw: unknown): string | null {
  if (typeof raw === 'string' && raw.trim().length > 0) return raw.trim();
  if (Array.isArray(raw)) {
    const first = raw.find((value) => typeof value === 'string' && value.trim().length > 0);
    if (typeof first === 'string') return first.trim();
  }
  return null;
}

export function formatEnvFileValue(value: string): string {
  const escapedControlChars = value.replace(/\r/g, '\\r').replace(/\n/g, '\\n');
  if (/^[A-Za-z0-9_./:@-]+$/.test(escapedControlChars)) return escapedControlChars;
  return `"${escapedControlChars
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\$/g, '\\$')
    .replace(/`/g, '\\`')}"`;
}

export function applyEnvUpdatesToFile(contents: string, updates: Map<string, string | null>): string {
  const lines = contents === '' ? [] : contents.split(/\r?\n/);
  const seen = new Set<string>();
  const nextLines: string[] = [];

  for (const line of lines) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/);
    if (!match) {
      nextLines.push(line);
      continue;
    }
    const name = match[1]!;
    if (!updates.has(name)) {
      nextLines.push(line);
      continue;
    }
    seen.add(name);
    const value = updates.get(name);
    if (value == null || value === '') continue;
    nextLines.push(`${name}=${formatEnvFileValue(value)}`);
  }

  for (const [name, value] of updates) {
    if (seen.has(name) || value == null || value === '') continue;
    nextLines.push(`${name}=${formatEnvFileValue(value)}`);
  }

  const normalized = nextLines
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trimEnd();
  return normalized.length > 0 ? `${normalized}\n` : '';
}

export async function configRoutes(app: FastifyInstance, opts: ConfigRoutesOptions = {}): Promise<void> {
  const auditLog = opts.auditLog ?? getEventAuditLog();
  const projectRoot = opts.projectRoot ?? resolveActiveProjectRoot();
  const envFilePath = opts.envFilePath ?? resolve(projectRoot, '.env');

  await app.register(configCatOrderRoutes, { projectRoot });
  await app.register(configLiveProjectRoutes, { projectRoot });
  await app.register(configConversationViewRoutes, { projectRoot, threadStore: opts.threadStore });
  await app.register(configChatBackgroundRoutes, { projectRoot, threadStore: opts.threadStore });
  await app.register(configIgnoredItemRoutes, { projectRoot });
  await app.register(configConsoleThemeRoutes, { projectRoot, onSaved: opts.onConsoleThemesSaved });
  await app.register(consoleThemePackageRoutes, {
    projectRoot,
    builtinRoot: opts.builtinThemesRoot ?? resolve(findMonorepoRoot(process.cwd()), 'packages/web/public/pdl/themes'),
  });
  await app.register(configProcessTalkRoutes, { projectRoot });
  await app.register(configMessageDispositionRoutes, { projectRoot });
  await app.register(configOnboardingRoutes, { projectRoot });
  await app.register(configQuotaPinRoutes, { projectRoot });
  await app.register(configThreadAttentionRoutes, { projectRoot, threadStore: opts.threadStore });

  app.get('/api/config', async () => ({
    config: collectConfigSnapshot(projectRoot),
    revisions: configStore.revisions(),
  }));

  app.patch('/api/config', async (request, reply) => {
    const parsed = patchSchema.safeParse(request.body);
    if (!parsed.success) {
      reply.status(400);
      return { error: 'Invalid request', details: parsed.error.issues };
    }
    const authorization = authorizeConfigPatch(request, parsed.data.key);
    if (!authorization.ok) {
      reply.status(authorization.status);
      return { error: authorization.error };
    }
    if (VERSIONED_CLIENT_KEYS.has(parsed.data.key) && parsed.data.expectedRevision === undefined) {
      return reply.code(428).send({ error: '请重新读取客户端设置，携带 expectedRevision 后再保存。' });
    }

    const before = saveSpan('config.snapshot.before', () => collectConfigSnapshot(projectRoot));
    const oldValue = getSnapshotValue(before, parsed.data.key);
    try {
      saveSpan('config.persist', () =>
        applyConfigPatch(projectRoot, parsed.data.key, parsed.data.value, parsed.data.expectedRevision),
      );
    } catch (err) {
      reply.status(err instanceof ConfigRevisionConflict ? 409 : 400);
      return { error: (err as Error).message };
    }
    const after = saveSpan('config.snapshot.after', () => collectConfigSnapshot(projectRoot));
    const newValue = getSnapshotValue(after, parsed.data.key);
    const riskLevel = configStore.getRiskLevel(parsed.data.key) ?? 'standard';

    if (riskLevel === 'high') {
      request.log.warn(
        {
          key: parsed.data.key,
          operator: authorization.operator,
        },
        'high-risk config key updated',
      );
    }

    try {
      await saveSpan('config.audit', () =>
        auditLog.append({
          type: AuditEventTypes.CONFIG_UPDATED,
          data: {
            key: parsed.data.key,
            oldValue,
            newValue,
            operator: authorization.operator,
            riskLevel,
            source:
              parsed.data.key === PERSISTENT_CLI_OUTPUT_KEY
                ? 'user-preferences'
                : (configStore.source(parsed.data.key) ?? 'default'),
          },
        }),
      );
    } catch (err) {
      request.log.warn({ err, key: parsed.data.key }, 'config audit append failed');
    }

    return { config: after, revisions: configStore.revisions() };
  });

  const handleCoCreatorPatch = async (request: FastifyRequest, reply: FastifyReply) => {
    const parsed = coCreatorPatchSchema.safeParse(request.body);
    if (!parsed.success) {
      reply.status(400);
      return { error: 'Invalid request', details: parsed.error.issues };
    }
    const operator = resolveHeaderUserId(request);
    if (!operator) {
      reply.status(400);
      return { error: 'Identity required (X-Cat-Cafe-User header)' };
    }

    try {
      updateRuntimeCoCreator(projectRoot, {
        name: parsed.data.name,
        ...(parsed.data.nickname !== undefined ? { nickname: parsed.data.nickname } : {}),
        aliases: parsed.data.aliases,
        mentionPatterns: parsed.data.mentionPatterns,
        ...(parsed.data.timeZone !== undefined ? { timeZone: parsed.data.timeZone } : {}),
        ...(parsed.data.avatar !== undefined ? { avatar: parsed.data.avatar } : {}),
        ...(parsed.data.color !== undefined ? { color: parsed.data.color } : {}),
      });
    } catch (err) {
      reply.status(400);
      return { error: err instanceof Error ? err.message : String(err) };
    }

    const next = collectConfigSnapshot(projectRoot);
    try {
      await auditLog.append({
        type: AuditEventTypes.CONFIG_UPDATED,
        data: {
          target: 'coCreator',
          operator,
          name: next.coCreator.name,
          ...(parsed.data.nickname !== undefined ? { nickname: parsed.data.nickname } : {}),
          mentionPatterns: next.coCreator.mentionPatterns,
          timeZone: next.coCreator.timeZone,
        },
      });
    } catch (err) {
      request.log.warn({ err }, 'coCreator config audit append failed');
    }

    return { config: next };
  };

  app.patch('/api/config/co-creator', handleCoCreatorPatch);

  // Backward-compat: old path delegates to same handler (deprecated)
  app.patch('/api/config/owner', async (request, reply) => {
    request.log.warn('DEPRECATED: /api/config/owner — use /api/config/co-creator');
    return handleCoCreatorPatch(request, reply);
  });

  app.get('/api/config/env-summary', async (request) => {
    const { surface } = request.query as { surface?: string };
    if (surface === 'system') {
      return { groups: SETTINGS_GROUPS, variables: buildSystemEnvSummary() };
    }

    const apiCwd = process.cwd();
    const home = os.homedir();
    return {
      categories: ENV_CATEGORIES,
      variables: buildEnvSummary(),
      paths: {
        projectRoot,
        homeDir: home,
        dataDirs: {
          auditLogs: auditLog.getDirectory?.() ?? getEventAuditLog().getDirectory(),
          // F212 Phase F (cloud codex R3 P2 on 3083d7c5f + R4 P2-#2 on fc69597675): use
          // the path the pino destination CAPTURED at logger import. Reading process.env.
          // LOG_DIR directly would let runtime `PATCH /api/config/env` edits change what
          // env-summary returns while pino keeps writing to the import-time value — the
          // AC-F5 hint would then point users to a directory that has no current logs.
          // Single source of truth = LOG_DIR_PATH.
          runtimeLogs: LOG_DIR_PATH,
          cliArchive: resolve(apiCwd, process.env.CLI_RAW_ARCHIVE_DIR ?? './data/cli-raw-archive'),
          redisDevSandbox: resolve(home, '.cat-cafe/redis-dev-sandbox'),
          uploads: getDefaultUploadDir(process.env.UPLOAD_DIR),
        },
      },
    };
  });

  app.patch('/api/config/env', async (request, reply) => {
    const parsed = envPatchSchema.safeParse(request.body);
    if (!parsed.success) {
      reply.status(400);
      return { error: 'Invalid request', details: parsed.error.issues };
    }
    const operator = resolveHeaderUserId(request);
    if (!operator) {
      reply.status(400);
      return { error: 'Identity required (X-Cat-Cafe-User header)' };
    }
    const sessionUserId = (request as FastifyRequest & { sessionUserId?: string }).sessionUserId;
    const sessionOperator = typeof sessionUserId === 'string' && sessionUserId.trim() ? sessionUserId.trim() : null;

    const updates = new Map<string, string | null>();
    for (const update of parsed.data.updates) {
      if (!isEditableEnvVarName(update.name)) {
        reply.status(400);
        return { error: `Env var '${update.name}' is not editable from Hub` };
      }
      updates.set(update.name, update.value);
    }

    // Sensitive env writes require session-auth (not forgeable header identity)
    // + loopback guard: non-localhost requests without a configured owner are
    // rejected to prevent LAN/Tailscale write-through in single-user mode.
    const touchesSensitive = hasSensitiveEditableVars(updates.keys());
    if (touchesSensitive) {
      if (!sessionOperator) {
        reply.status(401);
        return { error: 'Sensitive env writes require session authentication' };
      }
      // Network guard: when DEFAULT_OWNER_USER_ID is unset, only direct
      // loopback requests (no proxy) are trusted. Proxied or remote requests
      // must have a configured owner. Same pattern as connector guards.
      if (!isDirectLoopbackRequest(request) && !process.env.DEFAULT_OWNER_USER_ID?.trim()) {
        reply.status(403);
        return {
          error: 'Sensitive env writes from non-localhost require DEFAULT_OWNER_USER_ID to be configured',
        };
      }
      const gateResult = resolveOwnerGate(sessionOperator, {
        errorMessage: 'Sensitive env vars can only be modified by the owner',
      });
      if (gateResult) {
        reply.status(gateResult.status);
        return { error: gateResult.error };
      }
    }

    // Snapshot old values for no-op detection
    const oldValues = new Map<string, string | undefined>();
    for (const name of updates.keys()) {
      oldValues.set(name, process.env[name]);
    }

    const current = existsSync(envFilePath) ? readFileSync(envFilePath, 'utf8') : '';
    const next = applyEnvUpdatesToFile(current, updates);
    writeFileSync(envFilePath, next, 'utf8');

    for (const [name, value] of updates) {
      if (value == null || value === '') delete process.env[name];
      else process.env[name] = value;
    }

    // Only emit if at least one key actually changed
    const changedKeys = [...updates.entries()]
      .filter(([name, value]) => (value ?? '') !== (oldValues.get(name) ?? ''))
      .map(([name]) => name);
    if (changedKeys.length > 0) {
      configEventBus.emitChange({
        source: 'env',
        scope: 'key',
        changedKeys,
        changeSetId: createChangeSetId(),
        timestamp: Date.now(),
      });
    }

    const auditOperator = touchesSensitive ? sessionOperator! : (sessionOperator ?? operator);
    try {
      await auditLog.append({
        type: AuditEventTypes.CONFIG_UPDATED,
        data: {
          target: '.env',
          keys: [...updates.keys()],
          operator: auditOperator,
        },
      });
      if (touchesSensitive) {
        await auditLog.append({
          type: AuditEventTypes.ENV_SENSITIVE_WRITE,
          data: {
            keys: filterSensitiveEditableKeys(updates.keys()),
            operator: auditOperator,
          },
        });
      }
    } catch (err) {
      request.log.warn({ err, keys: [...updates.keys()] }, 'env config audit append failed');
    }

    return { ok: true, envFilePath, summary: buildEnvSummary() };
  });

  // ── F154 AC-A4: Default cat runtime override (owner-gated) ──────────

  function persistDefaultCatToEnv(catId: string | null): void {
    const current = existsSync(envFilePath) ? readFileSync(envFilePath, 'utf8') : '';
    const updates = new Map<string, string | null>([['DEFAULT_CAT_ID', catId]]);
    const next = applyEnvUpdatesToFile(current, updates);
    writeFileSync(envFilePath, next, 'utf8');
    if (catId) process.env.DEFAULT_CAT_ID = catId;
    else delete process.env.DEFAULT_CAT_ID;
  }

  app.get('/api/config/default-cat', async () => ({
    catId: getDefaultCatId(),
    isOverride: hasRuntimeDefaultCatOverride(),
  }));

  const defaultCatPutSchema = z.object({
    catId: z.string().min(1).nullable(),
  });

  app.put('/api/config/default-cat', async (request: FastifyRequest, reply: FastifyReply) => {
    const operator = resolveHeaderUserId(request);
    if (!operator) {
      reply.status(400);
      return { error: 'Identity required (X-Cat-Cafe-User header)' };
    }

    // Network guard: default-cat writes persist to .env — when
    // DEFAULT_OWNER_USER_ID is unset, restrict to direct loopback to
    // prevent LAN/proxied clients from changing the default cat via
    // forgeable X-Cat-Cafe-User header (#794 P2).
    if (!isDirectLoopbackRequest(request) && !process.env.DEFAULT_OWNER_USER_ID?.trim()) {
      reply.status(403);
      return { error: 'Default cat changes from non-localhost require DEFAULT_OWNER_USER_ID to be configured' };
    }

    const gateResult = resolveOwnerGate(operator, {
      errorMessage: 'Only the owner can change the default cat',
    });
    if (gateResult) {
      reply.status(gateResult.status);
      return { error: gateResult.error };
    }

    const parsed = defaultCatPutSchema.safeParse(request.body);
    if (!parsed.success) {
      reply.status(400);
      return { error: 'Invalid request', details: parsed.error.issues };
    }

    if (parsed.data.catId === null) {
      persistDefaultCatToEnv(null);
      clearRuntimeDefaultCatId();
      return { ok: true, catId: getDefaultCatId(), isOverride: false };
    }

    // Validate catId is registered
    if (!catRegistry.has(parsed.data.catId)) {
      reply.status(400);
      return { error: `Unknown catId: ${parsed.data.catId}` };
    }

    if (!isCatAvailable(parsed.data.catId)) {
      reply.status(400);
      return { error: `Cat ${parsed.data.catId} is unavailable` };
    }

    persistDefaultCatToEnv(parsed.data.catId);
    setRuntimeDefaultCatId(parsed.data.catId);
    return { ok: true, catId: parsed.data.catId, isOverride: true };
  });
}
