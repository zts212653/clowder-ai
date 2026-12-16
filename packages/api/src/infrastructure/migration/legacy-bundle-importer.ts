/**
 * Controlled, idempotent import of a legacy bundle into the ACTIVE slot.
 *
 * - Strict Zod validation of the bundle happens BEFORE any write.
 * - Attachment paths are validated (relative, no traversal, real-path
 *   containment) BEFORE any write; violations throw
 *   `LegacyBundleValidationError` with `statusCode = 400`.
 * - Roles are written through the new slot's formal role path:
 *   `planRoleCreation` + `assertUniqueMentionAliases` + validated atomic write
 *   of `<projectRoot>/.cat-cafe/cat-catalog.json` (`writeFileAtomic` with
 *   `loadCatConfig` verify), serialized by `withRuntimeCatMutationLock`.
 * - Threads/messages use injected formal `ThreadStore`/`MessageStore` ports
 *   only; this module NEVER writes Redis keys directly.
 * - Attachments are copied into `<uploadDir>/legacy/<sourceId>/`.
 * - Memories/phrases/role-extras land in append-only JSON under
 *   `<activeDataDir>/legacy-migration/`.
 * - Every imported entity is recorded in the migration ledger; re-importing
 *   the same legacy id reports a duplicate and creates nothing new.
 */
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { type CatCafeConfig, type CatCarrier, getCatCarrierOptions } from '@cat-cafe/shared';
import { z } from 'zod';
import { readCatCatalog, resolveCatCatalogPath } from '../../config/cat-catalog-store.js';
import { loadCatConfig } from '../../config/cat-config-loader.js';
import { readRuntimeCatCatalog, withRuntimeCatMutationLock } from '../../config/runtime-cat-catalog.js';
import { writeFileAtomic } from '../../config/write-file-atomic.js';
import {
  assertUniqueMentionAliases,
  planRoleCreation,
  type RuntimeCatInput,
} from '../../domains/cats/roles/role-mutations.js';
import type { AppendMessageInput, StoredMessage } from '../../domains/cats/services/stores/ports/MessageStore.js';
import type { Thread } from '../../domains/cats/services/stores/ports/ThreadStore.js';
import { type LegacyContentStore, openLegacyContentStore } from './legacy-content-store.js';
import {
  type ImportResult,
  type LegacyDuplicateItem,
  type LegacyImportBundle,
  type LegacyImportCounts,
  type LegacyImportedItem,
  type LegacyImportReport,
  type LegacyModelMappingRecommendation,
  type LegacyModelMappingReport,
  type LegacyRoleImport,
  type LegacyRoleSuggestion,
  type LegacySkippedItem,
  type LegacySourceRef,
  legacyImportBundleSchema,
} from './legacy-migration-types.js';
import {
  classifyModelFamily,
  DEPRECATED_ROLE_FIELDS,
  normalizeAvailableModels,
  readAvailableModels,
  recommendRoleModelMapping,
} from './legacy-role-reader.js';
import { parseLegacySourcesFromEnv } from './legacy-storage-inspector.js';
import { type MigrationLedger, type MigrationLedgerRecordInput, openMigrationLedger } from './migration-ledger.js';

export type LegacyImportResult = ImportResult;

export interface LegacyBundleValidationIssue {
  path: string;
  message: string;
}

/** Thrown for whole-request validation failures; routes should map to HTTP 400. */
export class LegacyBundleValidationError extends Error {
  readonly statusCode = 400;
  readonly code: string;
  readonly issues: LegacyBundleValidationIssue[];
  constructor(code: string, message: string, issues: LegacyBundleValidationIssue[] = []) {
    super(message);
    this.name = 'LegacyBundleValidationError';
    this.code = code;
    this.issues = issues;
  }
}

export interface LegacyThreadCreateResult {
  id: string;
}

/** Minimal formal port required from the active slot's ThreadStore. */
export interface LegacyThreadStorePort {
  create(
    userId: string,
    title?: string,
    projectPath?: string,
  ): LegacyThreadCreateResult | Thread | Promise<LegacyThreadCreateResult | Thread>;
  addParticipants?(threadId: string, catIds: string[]): void | Promise<void>;
  updatePreferredCats?(threadId: string, catIds: string[]): void | Promise<void>;
}

/** Minimal formal port required from the active slot's MessageStore. */
export interface LegacyMessageStorePort {
  append(input: AppendMessageInput): StoredMessage | Promise<StoredMessage>;
}

export interface ImportLegacyBundleOptions {
  bundle: unknown;
  /** Authorized legacy source root for attachments. */
  sourceRoot?: string;
  /** Alternative to `sourceRoot`: array of roots or map keyed by sourceId. */
  sourceRoots?: string[] | Record<string, string>;
  /** Optional guard: must match `bundle.sourceId` when provided. */
  sourceId?: string;
  projectRoot: string;
  /** Active data dir (ledger + `legacy-migration/` content store). */
  dataDir?: string;
  activeDataDir?: string;
  uploadDir: string;
  ownerUserId: string;
  threadStore: LegacyThreadStorePort;
  messageStore: LegacyMessageStorePort;
  availableModels?: string[];
  ledger?: MigrationLedger;
  env?: Record<string, string | undefined>;
  now?: number | (() => number);
}

interface PlannedRole {
  legacyId: string;
  targetCatId: string;
  input: RuntimeCatInput;
  mapping: LegacyModelMappingRecommendation;
  extras: { systemPrompt?: string; skills: string[]; deprecatedFields: string[] };
}

const DEFAULT_AVATAR = '/avatars/opus.png';
const DEFAULT_COLOR = { primary: '#9B7EBD', secondary: '#E8DFF5' } as const;

const VALID_CLIENT_IDS = new Set([
  'anthropic',
  'openai',
  'google',
  'kimi',
  'antigravity',
  'opencode',
  'catagent',
  'a2a',
  'codeagent',
  'acp',
  'pi',
]);

const CLIENT_ALIASES: Record<string, string> = {
  claude: 'anthropic',
  'claude-code': 'anthropic',
  'anthropic-cli': 'anthropic',
  codex: 'openai',
  'openai-codex': 'openai',
  gemini: 'google',
  agy: 'google',
  'kimi-code': 'kimi',
  moonshot: 'kimi',
};

const DEFAULT_CLI: Record<string, NonNullable<RuntimeCatInput['cli']>> = {
  anthropic: {
    command: 'claude',
    outputFormat: 'stream-json',
    defaultArgs: ['--output-format', 'stream-json'],
    effort: 'max',
  },
  openai: {
    command: 'codex',
    outputFormat: 'json',
    defaultArgs: ['exec', '--json'],
    effort: 'xhigh',
  },
  google: {
    command: 'agy',
    outputFormat: 'plainText',
    defaultArgs: [],
  },
  opencode: {
    command: 'opencode',
    outputFormat: 'ndjson',
    defaultArgs: ['run', '--format', 'json'],
  },
  kimi: {
    command: 'kimi',
    outputFormat: 'stream-json',
    defaultArgs: ['--print', '--output-format', 'stream-json'],
  },
};

const SAFE_CAT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sanitizePathSegment(value: string, maxLength = 64): string {
  const cleaned = value
    .normalize('NFKC')
    .replace(/[^A-Za-z0-9._-]+/gu, '-')
    .replace(/^[-._]+/u, '')
    .replace(/-+$/u, '')
    .slice(0, maxLength)
    .replace(/[-._]+$/u, '');
  if (cleaned.length > 0) return cleaned;
  return `legacy-${createHash('sha1').update(value).digest('hex').slice(0, 12)}`;
}

/** Deterministic target catId for a legacy role id. */
export function legacyRoleTargetCatId(legacyId: string): string {
  const trimmed = legacyId.trim();
  if (SAFE_CAT_ID_RE.test(trimmed)) return trimmed;
  const hash = createHash('sha1').update(trimmed).digest('hex').slice(0, 12);
  return `legacy-${hash}`;
}

function resolveClientId(role: LegacyRoleImport, legacyModel: string): string {
  const given = role.clientId?.trim().toLowerCase();
  if (given) {
    if (VALID_CLIENT_IDS.has(given)) return given;
    if (CLIENT_ALIASES[given]) return CLIENT_ALIASES[given];
  }
  const family = classifyModelFamily(legacyModel);
  switch (family) {
    case 'claude':
      return 'anthropic';
    case 'gpt':
      return 'openai';
    case 'gemini':
      return 'google';
    case 'kimi':
      return 'kimi';
    case 'glm':
      return 'opencode';
    default:
      return 'anthropic';
  }
}

function resolveCarrier(role: LegacyRoleImport, clientId: string): CatCarrier {
  const allowed = getCatCarrierOptions(clientId);
  const requested = role.carrier?.trim() as CatCarrier | undefined;
  if (requested && allowed.includes(requested)) return requested;
  return allowed[0] ?? 'cli';
}

function buildMentionPatterns(raw: readonly string[] | undefined, catId: string): string[] {
  const out: string[] = [];
  for (const item of raw ?? []) {
    if (typeof item !== 'string') continue;
    let pattern = item.trim();
    if (!pattern) continue;
    if (!pattern.startsWith('@')) pattern = `@${pattern}`;
    if (pattern.length < 2 || pattern.startsWith('@@')) continue;
    if (!out.includes(pattern)) out.push(pattern);
  }
  if (out.length === 0) out.push(`@${catId}`);
  return out;
}

function buildRoleInput(
  role: LegacyRoleImport,
  legacyId: string,
  targetCatId: string,
  mapping: LegacyModelMappingRecommendation,
): {
  input: RuntimeCatInput;
  extras: { systemPrompt?: string; skills: string[]; deprecatedFields: string[] };
} {
  const name = nonEmpty(role.name) ?? nonEmpty(role.displayName) ?? legacyId;
  const displayName = nonEmpty(role.displayName) ?? name;
  const nickname = nonEmpty(role.nickname);
  const personality = nonEmpty(role.personality);
  const teamStrengths = nonEmpty(role.teamStrengths);
  const roleDescription = nonEmpty(role.roleDescription) ?? personality ?? name;
  const avatar = nonEmpty(role.avatar) ?? DEFAULT_AVATAR;
  const color =
    role.color && nonEmpty(role.color.primary) && nonEmpty(role.color.secondary)
      ? { primary: role.color.primary, secondary: role.color.secondary }
      : { ...DEFAULT_COLOR };
  const clientId = resolveClientId(role, mapping.legacyModel || mapping.recommendedModel);
  const carrier = resolveCarrier(role, clientId);
  const defaultModel = mapping.recommendedModel || mapping.legacyModel || '';
  const cli = carrier === 'cli' && DEFAULT_CLI[clientId] ? structuredClone(DEFAULT_CLI[clientId]) : undefined;
  const systemPrompt =
    typeof role.systemPrompt === 'string' && role.systemPrompt.length > 0 ? role.systemPrompt : undefined;
  const skills = Array.isArray(role.skills)
    ? Array.from(
        new Set(
          role.skills
            .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
            .map((item) => item.trim()),
        ),
      )
    : [];
  const deprecatedFieldsValue = (role as { deprecatedFields?: unknown }).deprecatedFields;
  const deprecatedFieldSet = new Set<string>(
    Array.isArray(deprecatedFieldsValue)
      ? deprecatedFieldsValue.filter((item): item is string => typeof item === 'string')
      : [],
  );
  // Deprecated keys may be present on the raw role entry (passthrough schema);
  // report them as stripped even when a scan suggestion did not pre-compute the list.
  const deprecatedFieldNames = new Set<string>(DEPRECATED_ROLE_FIELDS);
  for (const key of Object.keys(role as object)) {
    if (deprecatedFieldNames.has(key)) deprecatedFieldSet.add(key);
  }
  const deprecatedFields = [...deprecatedFieldSet].sort();

  const input: RuntimeCatInput = {
    catId: targetCatId,
    name,
    displayName,
    ...(nickname ? { nickname } : {}),
    avatar,
    color,
    mentionPatterns: buildMentionPatterns(role.mentionPatterns, targetCatId),
    roleDescription,
    ...(personality ? { personality } : {}),
    ...(teamStrengths ? { teamStrengths } : {}),
    clientId: clientId as RuntimeCatInput['clientId'],
    carrier,
    defaultModel,
    mcpSupport: false,
    ...(cli ? { cli } : {}),
  };
  return {
    input,
    extras: { ...(systemPrompt !== undefined ? { systemPrompt } : {}), skills, deprecatedFields },
  };
}

function loadRoleCatalogForImport(projectRoot: string): CatCafeConfig {
  const stored = readCatCatalog(projectRoot);
  if (stored) return stored;
  try {
    const projected = readRuntimeCatCatalog(projectRoot);
    if (projected) return projected;
  } catch {
    // no template available in this project root
  }
  return {
    version: 2,
    breeds: [],
    roster: {},
    reviewPolicy: {
      requireDifferentFamily: false,
      preferActiveInThread: false,
      preferLead: false,
      excludeUnavailable: false,
    },
  } as unknown as CatCafeConfig;
}

function collectCatalogCatIds(projectRoot: string): Set<string> {
  const ids = new Set<string>();
  const add = (catalog: CatCafeConfig | null | undefined) => {
    if (!catalog) return;
    for (const breed of catalog.breeds ?? []) {
      if (breed.catId) ids.add(breed.catId);
      for (const variant of breed.variants ?? []) {
        if (variant.catId) ids.add(variant.catId);
        if (variant.id) ids.add(variant.id);
      }
    }
  };
  try {
    add(readCatCatalog(projectRoot));
  } catch {
    // ignore unreadable catalog; role import phase reports its own failures
  }
  try {
    add(readRuntimeCatCatalog(projectRoot));
  } catch {
    // template unavailable
  }
  return ids;
}

// ── Attachment validation / copy ───────────────────────────────────────────

function isPathInside(root: string, candidate: string): boolean {
  const rel = relative(resolve(root), resolve(candidate));
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function checkAttachmentPathSyntax(value: unknown): string | null {
  if (typeof value !== 'string') return 'attachment path must be a string';
  if (value.length === 0 || value.trim().length === 0) return 'attachment path must be non-empty';
  if (value.includes('\0')) return 'attachment path must not contain NUL';
  if (/^[A-Za-z]:/u.test(value)) return 'attachment path must be relative (drive letter is not allowed)';
  if (value.startsWith('/') || value.startsWith('\\')) {
    return 'attachment path must be relative (absolute / UNC paths are not allowed)';
  }
  if (isAbsolute(value)) return 'attachment path must be relative';
  const segments = value.split(/[\\/]+/u);
  if (segments.includes('..')) return 'attachment path must not contain ".." segments';
  return null;
}

function findAttachmentSource(
  roots: readonly string[],
  relativePath: string,
): { realPath: string; root: string } | null {
  for (const root of roots) {
    const rootAbs = resolve(root);
    const candidate = resolve(rootAbs, relativePath);
    if (!isPathInside(rootAbs, candidate)) {
      throw new LegacyBundleValidationError(
        'LEGACY_ATTACHMENT_PATH_INVALID',
        `attachment path escapes the authorized legacy source root: ${relativePath}`,
        [{ path: relativePath, message: 'path resolves outside the authorized legacy source root' }],
      );
    }
    if (!existsSync(candidate)) continue;
    let realRoot: string;
    let realCandidate: string;
    try {
      realRoot = realpathSync.native(rootAbs);
      realCandidate = realpathSync.native(candidate);
    } catch {
      realRoot = realpathSync(rootAbs);
      realCandidate = realpathSync(candidate);
    }
    if (!isPathInside(realRoot, realCandidate)) {
      throw new LegacyBundleValidationError(
        'LEGACY_ATTACHMENT_PATH_INVALID',
        `attachment real path escapes the authorized legacy source root: ${relativePath}`,
        [{ path: relativePath, message: 'symlink target resolves outside the authorized legacy source root' }],
      );
    }
    let stat: ReturnType<typeof statSync>;
    try {
      stat = statSync(realCandidate);
    } catch {
      continue;
    }
    if (!stat.isFile()) return null;
    return { realPath: realCandidate, root: realRoot };
  }
  return null;
}

function resolveAuthorizedRoots(
  opts: ImportLegacyBundleOptions,
  sourceId: string,
  env: Record<string, string | undefined>,
): string[] {
  const roots: string[] = [];
  const push = (value: unknown) => {
    const valueStr = nonEmpty(value);
    if (!valueStr) return;
    const resolved = resolve(valueStr);
    if (!roots.includes(resolved)) roots.push(resolved);
  };
  push(opts.sourceRoot);
  if (Array.isArray(opts.sourceRoots)) {
    for (const root of opts.sourceRoots) push(root);
  } else if (opts.sourceRoots && typeof opts.sourceRoots === 'object') {
    const byId = (opts.sourceRoots as Record<string, string>)[sourceId];
    if (byId) push(byId);
    if (roots.length === 0) {
      for (const root of Object.values(opts.sourceRoots)) push(root);
    }
  }
  if (roots.length === 0) {
    for (const source of parseLegacySourcesFromEnv(env).sources) {
      if (source.id === sourceId) push(source.root);
    }
  }
  return roots;
}

function validateAttachmentsBeforeWrites(
  parsed: ReturnType<typeof legacyImportBundleSchema.parse>,
  roots: readonly string[],
  copyAttachments: boolean,
): void {
  const issues: LegacyBundleValidationIssue[] = [];
  let attachmentCount = 0;
  (parsed.threads ?? []).forEach((thread, threadIndex) => {
    (thread.messages ?? []).forEach((message, messageIndex) => {
      (message.attachments ?? []).forEach((attachment, attachmentIndex) => {
        attachmentCount += 1;
        const issuePath = `threads[${threadIndex}].messages[${messageIndex}].attachments[${attachmentIndex}].path`;
        const syntaxError = checkAttachmentPathSyntax(attachment.path);
        if (syntaxError) {
          issues.push({ path: issuePath, message: syntaxError });
          return;
        }
        for (const root of roots) {
          const rootAbs = resolve(root);
          const candidate = resolve(rootAbs, attachment.path);
          if (!isPathInside(rootAbs, candidate)) {
            issues.push({ path: issuePath, message: 'path resolves outside the authorized legacy source root' });
            return;
          }
          if (!existsSync(candidate)) continue;
          try {
            const realRoot = realpathSync(rootAbs);
            const realCandidate = realpathSync(candidate);
            if (!isPathInside(realRoot, realCandidate)) {
              issues.push({
                path: issuePath,
                message: 'real path escapes the authorized legacy source root (symlink traversal)',
              });
              return;
            }
          } catch {
            // Unreadable but syntactically valid: copy time treats it as missing/skipped.
          }
        }
      });
    });
  });
  if (attachmentCount > 0 && copyAttachments && roots.length === 0) {
    issues.push({
      path: 'threads',
      message: 'an authorized legacy source root is required to copy attachments',
    });
  }
  if (issues.length > 0) {
    throw new LegacyBundleValidationError(
      'LEGACY_ATTACHMENT_PATH_INVALID',
      `legacy attachment path validation failed (${issues.length} issue(s))`,
      issues,
    );
  }
}

function safeAttachmentFileName(messageId: string, index: number, sourcePath: string): string {
  const base = basename(sourcePath.replace(/\\/gu, '/'));
  const cleanedBase =
    base
      .replace(/[^A-Za-z0-9._\-\u4e00-\u9fff]+/gu, '_')
      .replace(/^\.+/u, '')
      .slice(0, 80) || 'attachment';
  const prefix =
    messageId
      .replace(/[^A-Za-z0-9._-]+/gu, '_')
      .replace(/^[._-]+/u, '')
      .slice(0, 40) || 'msg';
  return `${prefix}-${index + 1}-${cleanedBase}`;
}

/**
 * Import a legacy bundle into the active slot. Strict validation happens
 * before ANY write; per-item corruption is skipped and reported.
 */
export async function importLegacyBundle(opts: ImportLegacyBundleOptions): Promise<ImportResult> {
  if (!opts || typeof opts !== 'object') {
    throw new LegacyBundleValidationError('INVALID_IMPORT_OPTIONS', 'import options are required');
  }
  const env = opts.env ?? process.env;
  const nowFn: () => number =
    typeof opts.now === 'function' ? opts.now : opts.now !== undefined ? () => opts.now as number : () => Date.now();
  const startedAt = nowFn();
  const missingOptions: LegacyBundleValidationIssue[] = [];
  if (!nonEmpty(opts.projectRoot)) missingOptions.push({ path: 'projectRoot', message: 'projectRoot is required' });
  if (!nonEmpty(opts.uploadDir)) missingOptions.push({ path: 'uploadDir', message: 'uploadDir is required' });
  if (!nonEmpty(opts.ownerUserId)) missingOptions.push({ path: 'ownerUserId', message: 'ownerUserId is required' });
  if (!opts.threadStore || typeof opts.threadStore.create !== 'function') {
    missingOptions.push({ path: 'threadStore', message: 'threadStore with create() is required' });
  }
  if (!opts.messageStore || typeof opts.messageStore.append !== 'function') {
    missingOptions.push({ path: 'messageStore', message: 'messageStore with append() is required' });
  }
  if (missingOptions.length > 0) {
    throw new LegacyBundleValidationError('INVALID_IMPORT_OPTIONS', 'import options are incomplete', missingOptions);
  }

  // 1) strict Zod validation BEFORE any write
  let parsed: ReturnType<typeof legacyImportBundleSchema.parse>;
  try {
    parsed = legacyImportBundleSchema.parse(opts.bundle);
  } catch (error) {
    if (error instanceof z.ZodError) {
      const issues: LegacyBundleValidationIssue[] = error.issues.map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message,
      }));
      throw new LegacyBundleValidationError('INVALID_BUNDLE', 'legacy import bundle failed validation', issues);
    }
    throw error;
  }
  const sourceId = parsed.sourceId;
  if (opts.sourceId !== undefined && opts.sourceId !== sourceId) {
    throw new LegacyBundleValidationError('SOURCE_ID_MISMATCH', 'options.sourceId does not match bundle.sourceId', [
      { path: 'sourceId', message: `expected "${sourceId}" from bundle, got "${String(opts.sourceId)}"` },
    ]);
  }

  // 2) attachment path policy BEFORE any write
  const sourceRoots = resolveAuthorizedRoots(opts, sourceId, env);
  const copyAttachments = parsed.copyAttachments !== false;
  validateAttachmentsBeforeWrites(parsed, sourceRoots, copyAttachments);

  // 3) resolve active data dir (ledger + content store)
  const explicitDataDir = nonEmpty(opts.dataDir) ?? nonEmpty(opts.activeDataDir);
  const fallbackDataDir =
    opts.ledger?.dataDir ?? nonEmpty(env.CAT_CAFE_LEGACY_MIGRATION_STATE_DIR) ?? nonEmpty(env.CAT_CAFE_DATA_DIR);
  const dataDir = explicitDataDir ? resolve(explicitDataDir) : fallbackDataDir ? resolve(fallbackDataDir) : '';
  if (!dataDir) {
    throw new LegacyBundleValidationError(
      'MISSING_DATA_DIR',
      'dataDir/activeDataDir (or CAT_CAFE_DATA_DIR) is required for the migration ledger',
      [{ path: 'dataDir', message: 'missing active data dir' }],
    );
  }

  const projectRoot = resolve(opts.projectRoot);
  const uploadRoot = resolve(opts.uploadDir);
  const sourceSegment = sanitizePathSegment(sourceId);
  const attachmentsRoot = join(uploadRoot, 'legacy', sourceSegment);
  const availableModels =
    opts.availableModels !== undefined
      ? normalizeAvailableModels(opts.availableModels)
      : readAvailableModels(env, projectRoot);

  // 4) open ledger / content store (first writes happen only from here on)
  let ledger: MigrationLedger;
  let ownsLedger = false;
  if (opts.ledger) {
    ledger = opts.ledger;
  } else {
    ledger = openMigrationLedger(dataDir);
    ownsLedger = true;
  }
  const contentStore: LegacyContentStore = openLegacyContentStore(dataDir);

  const imported: LegacyImportCounts = {
    roles: 0,
    threads: 0,
    messages: 0,
    memories: 0,
    phrases: 0,
    attachments: 0,
    total: 0,
  };
  const skippedItems: LegacySkippedItem[] = [];
  const duplicates: LegacyDuplicateItem[] = [];
  const importedItems: LegacyImportedItem[] = [];
  const modelMappings: LegacyModelMappingReport[] = [];
  let failed = 0;
  let failedInSkipped = 0;

  const recordSkipped = (
    entityKind: string,
    legacyId: string,
    reason: string,
    detail?: unknown,
    extra?: { targetId?: string | null },
  ): void => {
    skippedItems.push({ entityKind, legacyId, reason, ...(detail !== undefined ? { detail } : {}) });
    const ledgerDetail: Record<string, unknown> = { reason };
    if (detail !== undefined) ledgerDetail.detail = detail;
    const input: MigrationLedgerRecordInput = {
      sourceId,
      entityKind,
      legacyId,
      status: 'skipped',
      importedAt: nowFn(),
      detail: ledgerDetail,
    };
    if (extra?.targetId !== undefined) input.targetId = extra.targetId;
    ledger.record(input);
  };

  try {
    // ── Roles ─────────────────────────────────────────────────────────────
    const roles = parsed.roles ?? [];
    if (roles.length > 0) {
      await withRuntimeCatMutationLock(projectRoot, async () => {
        let catalog = loadRoleCatalogForImport(projectRoot);
        const planned: PlannedRole[] = [];
        for (const role of roles) {
          const legacyId = role.legacyId;
          const existingRow = ledger.get(sourceId, 'role', legacyId);
          if (existingRow?.status === 'imported' && existingRow.targetId) {
            duplicates.push({ entityKind: 'role', legacyId, targetId: existingRow.targetId });
            continue;
          }
          const targetCatId = legacyRoleTargetCatId(legacyId);
          const mapping = recommendRoleModelMapping(role, availableModels);
          const built = buildRoleInput(role, legacyId, targetCatId, mapping);
          modelMappings.push({
            legacyId,
            targetCatId,
            legacyModel: mapping.legacyModel,
            targetModel: mapping.recommendedModel,
            modelAvailable: mapping.modelAvailable,
            mappingReason: mapping.mappingReason,
            deprecatedFields: built.extras.deprecatedFields,
          });
          try {
            const next = planRoleCreation(() => catalog, built.input);
            assertUniqueMentionAliases(next);
            catalog = next;
            planned.push({
              legacyId,
              targetCatId,
              input: built.input,
              mapping,
              extras: built.extras,
            });
          } catch (error) {
            const message = errorMessage(error);
            const reason = /already exists/i.test(message)
              ? 'role_cat_id_exists'
              : /mention alias/i.test(message)
                ? 'role_mention_alias_conflict'
                : `role_rejected:${message}`;
            recordSkipped('role', legacyId, reason, { targetCatId, message }, { targetId: null });
          }
        }
        if (planned.length > 0) {
          try {
            const catalogPath = resolveCatCatalogPath(projectRoot);
            mkdirSync(dirname(catalogPath), { recursive: true });
            writeFileAtomic(catalogPath, `${JSON.stringify(catalog, null, 2)}\n`, {
              verify: (tempPath) => {
                loadCatConfig(tempPath);
              },
            });
          } catch (error) {
            const message = errorMessage(error);
            for (const p of planned) {
              failed += 1;
              failedInSkipped += 1;
              skippedItems.push({
                entityKind: 'role',
                legacyId: p.legacyId,
                reason: 'role_catalog_write_failed',
                detail: { targetCatId: p.targetCatId, message },
              });
              ledger.record({
                sourceId,
                entityKind: 'role',
                legacyId: p.legacyId,
                status: 'failed',
                importedAt: nowFn(),
                detail: { targetCatId: p.targetCatId, error: message },
              });
            }
            planned.length = 0;
          }
        }
        for (const p of planned) {
          let extrasStored = true;
          try {
            contentStore.append(
              'role-extras',
              [
                {
                  sourceId,
                  legacyId: p.legacyId,
                  targetCatId: p.targetCatId,
                  ...(p.extras.systemPrompt !== undefined ? { systemPrompt: p.extras.systemPrompt } : {}),
                  skills: p.extras.skills,
                  legacyModel: p.mapping.legacyModel,
                  targetModel: p.mapping.recommendedModel,
                  deprecatedFields: p.extras.deprecatedFields,
                },
              ],
              nowFn(),
            );
          } catch {
            extrasStored = false;
          }
          ledger.record({
            sourceId,
            entityKind: 'role',
            legacyId: p.legacyId,
            targetId: p.targetCatId,
            status: 'imported',
            importedAt: nowFn(),
            detail: {
              name: p.input.name,
              displayName: p.input.displayName,
              legacyModel: p.mapping.legacyModel,
              targetModel: p.mapping.recommendedModel,
              modelAvailable: p.mapping.modelAvailable,
              mappingReason: p.mapping.mappingReason,
              deprecatedFields: p.extras.deprecatedFields,
              systemPrompt: p.extras.systemPrompt,
              skills: p.extras.skills,
              extrasStored,
            },
          });
          imported.roles += 1;
          importedItems.push({ entityKind: 'role', legacyId: p.legacyId, targetId: p.targetCatId });
        }
      });
    }

    // ── Threads & messages ────────────────────────────────────────────────
    const catalogCatIds = collectCatalogCatIds(projectRoot);
    const roleMapping = new Map<string, string>();
    for (const row of ledger.listBySource(sourceId, 'role')) {
      if (row.status === 'imported' && row.targetId) roleMapping.set(row.legacyId, row.targetId);
    }
    const mapAgentCatId = (legacyCatId: string): string | undefined =>
      roleMapping.get(legacyCatId) ?? (catalogCatIds.has(legacyCatId) ? legacyCatId : undefined);

    for (const thread of parsed.threads ?? []) {
      const threadLegacyId = thread.legacyId;
      const existingThreadRow = ledger.get(sourceId, 'thread', threadLegacyId);
      if (existingThreadRow?.status === 'imported' && existingThreadRow.targetId) {
        duplicates.push({ entityKind: 'thread', legacyId: threadLegacyId, targetId: existingThreadRow.targetId });
        continue;
      }
      const title = nonEmpty(thread.title) ?? '未命名对话';
      const projectPath = nonEmpty(thread.projectPath) ?? 'default';
      let threadId: string;
      try {
        const created = await opts.threadStore.create(opts.ownerUserId, title, projectPath);
        const createdId = created && typeof created === 'object' ? (created as { id?: unknown }).id : undefined;
        if (typeof createdId !== 'string' || createdId.length === 0) {
          throw new Error('threadStore.create returned no thread id');
        }
        threadId = createdId;
      } catch (error) {
        const message = errorMessage(error);
        failed += 1;
        failedInSkipped += 1;
        skippedItems.push({
          entityKind: 'thread',
          legacyId: threadLegacyId,
          reason: 'thread_create_failed',
          detail: { message },
        });
        ledger.record({
          sourceId,
          entityKind: 'thread',
          legacyId: threadLegacyId,
          status: 'failed',
          importedAt: nowFn(),
          detail: { error: message },
        });
        continue;
      }

      const messages = thread.messages ?? [];
      let importedMessages = 0;
      const agentParticipants = new Set<string>();

      for (let messageIndex = 0; messageIndex < messages.length; messageIndex += 1) {
        const message = messages[messageIndex];
        if (!message) continue;
        const msgLegacyId = nonEmpty(message.legacyId) ?? `${threadLegacyId}:m${messageIndex}`;
        if (message.corrupt === true) {
          recordSkipped(
            'message',
            msgLegacyId,
            message.corruptReason || 'corrupt_message',
            { threadId, threadLegacyId },
            { targetId: null },
          );
          continue;
        }
        const existingMsgRow = ledger.get(sourceId, 'message', msgLegacyId);
        if (existingMsgRow?.status === 'imported') {
          duplicates.push({ entityKind: 'message', legacyId: msgLegacyId, targetId: existingMsgRow.targetId ?? '' });
          continue;
        }
        const content = typeof message.content === 'string' ? message.content : '';
        if (content.trim().length === 0) {
          recordSkipped('message', msgLegacyId, 'empty_content', { threadId }, { targetId: null });
          continue;
        }
        const from = message.from;
        if (!from || typeof from !== 'object') {
          recordSkipped('message', msgLegacyId, 'invalid_sender', { threadId }, { targetId: null });
          continue;
        }
        let appendFrom: AppendMessageInput['from'];
        let mappedCatId: string | undefined;
        let legacyCatId: string | undefined;
        if (from.kind === 'user') {
          appendFrom = { kind: 'user', userId: opts.ownerUserId };
        } else if (from.kind === 'agent') {
          legacyCatId = typeof from.catId === 'string' ? from.catId.trim() : '';
          if (!legacyCatId) {
            recordSkipped('message', msgLegacyId, 'invalid_sender', { threadId }, { targetId: null });
            continue;
          }
          mappedCatId = mapAgentCatId(legacyCatId);
          if (!mappedCatId) {
            recordSkipped('message', msgLegacyId, 'unmapped_agent_cat', { threadId, legacyCatId }, { targetId: null });
            continue;
          }
          appendFrom = { kind: 'agent', catId: mappedCatId } as AppendMessageInput['from'];
        } else if (from.kind === 'system') {
          const service =
            typeof from.service === 'string' && from.service.trim().length > 0 ? from.service.trim() : 'legacy';
          appendFrom = { kind: 'system', service };
        } else {
          recordSkipped('message', msgLegacyId, 'invalid_sender', { threadId }, { targetId: null });
          continue;
        }

        let timestamp: number;
        if (message.timestamp !== undefined) {
          if (typeof message.timestamp !== 'number' || !Number.isFinite(message.timestamp) || message.timestamp <= 0) {
            recordSkipped('message', msgLegacyId, 'invalid_timestamp', { threadId }, { targetId: null });
            continue;
          }
          timestamp = message.timestamp;
        } else {
          const base =
            typeof thread.createdAt === 'number' && Number.isFinite(thread.createdAt) && thread.createdAt > 0
              ? thread.createdAt
              : nowFn();
          timestamp = base + messageIndex;
        }

        let stored: StoredMessage;
        try {
          stored = await opts.messageStore.append({
            threadId,
            userId: opts.ownerUserId,
            from: appendFrom,
            content,
            mentions: [],
            timestamp,
          });
        } catch (error) {
          const messageText = errorMessage(error);
          failed += 1;
          failedInSkipped += 1;
          skippedItems.push({
            entityKind: 'message',
            legacyId: msgLegacyId,
            reason: 'message_append_failed',
            detail: { threadId, message: messageText },
          });
          ledger.record({
            sourceId,
            entityKind: 'message',
            legacyId: msgLegacyId,
            status: 'failed',
            importedAt: nowFn(),
            detail: { threadId, error: messageText },
          });
          continue;
        }
        importedMessages += 1;
        imported.messages += 1;
        importedItems.push({ entityKind: 'message', legacyId: msgLegacyId, targetId: stored.id });
        ledger.record({
          sourceId,
          entityKind: 'message',
          legacyId: msgLegacyId,
          targetId: stored.id,
          status: 'imported',
          importedAt: nowFn(),
          detail: {
            threadId,
            threadLegacyId,
            senderKind: from.kind,
            ...(legacyCatId ? { legacyCatId } : {}),
            ...(mappedCatId ? { mappedCatId } : {}),
            timestamp,
          },
        });
        if (mappedCatId) agentParticipants.add(mappedCatId);

        // Attachments: copy to <uploadDir>/legacy/<sourceId>/ after the message exists.
        const attachments = message.attachments ?? [];
        for (let attachmentIndex = 0; attachmentIndex < attachments.length; attachmentIndex += 1) {
          if (!copyAttachments) continue;
          const attachment = attachments[attachmentIndex];
          if (!attachment) continue;
          const attLegacyId = `${msgLegacyId}:att:${attachmentIndex}`;
          const existingAttRow = ledger.get(sourceId, 'attachment', attLegacyId);
          if (existingAttRow?.status === 'imported') {
            duplicates.push({
              entityKind: 'attachment',
              legacyId: attLegacyId,
              targetId: existingAttRow.targetId ?? '',
            });
            continue;
          }
          try {
            const sourceFile = findAttachmentSource(sourceRoots, attachment.path);
            if (!sourceFile) {
              recordSkipped(
                'attachment',
                attLegacyId,
                'attachment_missing_or_not_file',
                { threadId, messageId: stored.id, path: attachment.path },
                { targetId: null },
              );
              continue;
            }
            const fileName = safeAttachmentFileName(msgLegacyId, attachmentIndex, attachment.path);
            mkdirSync(attachmentsRoot, { recursive: true });
            const destPath = join(attachmentsRoot, fileName);
            if (!isPathInside(attachmentsRoot, destPath)) {
              throw new LegacyBundleValidationError(
                'LEGACY_ATTACHMENT_PATH_INVALID',
                'attachment destination escapes the upload directory',
                [{ path: attachment.path, message: 'unsafe attachment name' }],
              );
            }
            copyFileSync(sourceFile.realPath, destPath);
            const relativeTarget = `legacy/${sourceSegment}/${fileName}`;
            imported.attachments += 1;
            importedItems.push({ entityKind: 'attachment', legacyId: attLegacyId, targetId: relativeTarget });
            ledger.record({
              sourceId,
              entityKind: 'attachment',
              legacyId: attLegacyId,
              targetId: relativeTarget,
              status: 'imported',
              importedAt: nowFn(),
              detail: {
                threadId,
                messageId: stored.id,
                sourcePath: attachment.path,
                targetPath: destPath,
                ...(attachment.name ? { name: attachment.name } : {}),
                ...(attachment.mimeType ? { mimeType: attachment.mimeType } : {}),
              },
            });
          } catch (error) {
            if (error instanceof LegacyBundleValidationError) throw error;
            const messageText = errorMessage(error);
            failed += 1;
            failedInSkipped += 1;
            skippedItems.push({
              entityKind: 'attachment',
              legacyId: attLegacyId,
              reason: 'attachment_copy_failed',
              detail: { threadId, path: attachment.path, message: messageText },
            });
            ledger.record({
              sourceId,
              entityKind: 'attachment',
              legacyId: attLegacyId,
              status: 'failed',
              importedAt: nowFn(),
              detail: { threadId, path: attachment.path, error: messageText },
            });
          }
        }
      }

      if (agentParticipants.size > 0 && typeof opts.threadStore.addParticipants === 'function') {
        try {
          await opts.threadStore.addParticipants(threadId, [...agentParticipants]);
        } catch {
          // participant projection is non-fatal; messages already landed
        }
      }
      if (
        Array.isArray(thread.preferredCats) &&
        thread.preferredCats.length > 0 &&
        typeof opts.threadStore.updatePreferredCats === 'function'
      ) {
        const mapped = [
          ...new Set(
            thread.preferredCats
              .map((catId) => mapAgentCatId(catId))
              .filter((value): value is string => typeof value === 'string' && value.length > 0),
          ),
        ];
        if (mapped.length > 0) {
          try {
            await opts.threadStore.updatePreferredCats(threadId, mapped);
          } catch {
            // non-fatal projection
          }
        }
      }
      ledger.record({
        sourceId,
        entityKind: 'thread',
        legacyId: threadLegacyId,
        targetId: threadId,
        status: 'imported',
        importedAt: nowFn(),
        detail: { title, projectPath, messageCount: messages.length, importedMessages },
      });
      imported.threads += 1;
      importedItems.push({ entityKind: 'thread', legacyId: threadLegacyId, targetId: threadId });
    }

    // ── Memories / phrases (append-only JSON store) ───────────────────────
    for (const memory of parsed.memories ?? []) {
      const legacyId = memory.legacyId;
      const existingRow = ledger.get(sourceId, 'memory', legacyId);
      if (existingRow?.status === 'imported') {
        duplicates.push({ entityKind: 'memory', legacyId, targetId: existingRow.targetId ?? '' });
        continue;
      }
      if (typeof memory.content !== 'string' || memory.content.trim().length === 0) {
        recordSkipped('memory', legacyId, 'empty_memory_content', undefined, { targetId: null });
        continue;
      }
      try {
        const result = contentStore.append(
          'memories',
          [
            {
              sourceId,
              legacyId,
              content: memory.content,
              ...(memory.kind ? { kind: memory.kind } : {}),
              ...(memory.createdAt !== undefined ? { createdAt: memory.createdAt } : {}),
            },
          ],
          nowFn(),
        );
        const targetId = `legacy-migration/memories.json#${legacyId}`;
        if (result.appended.length > 0) {
          imported.memories += 1;
          importedItems.push({ entityKind: 'memory', legacyId, targetId });
          ledger.record({
            sourceId,
            entityKind: 'memory',
            legacyId,
            targetId,
            status: 'imported',
            importedAt: nowFn(),
            detail: { kind: memory.kind, createdAt: memory.createdAt },
          });
        } else {
          duplicates.push({ entityKind: 'memory', legacyId, targetId });
          ledger.record({
            sourceId,
            entityKind: 'memory',
            legacyId,
            targetId,
            status: 'imported',
            importedAt: nowFn(),
            detail: { replayedFromContentStore: true },
          });
        }
      } catch (error) {
        const messageText = errorMessage(error);
        failed += 1;
        failedInSkipped += 1;
        skippedItems.push({
          entityKind: 'memory',
          legacyId,
          reason: 'memory_store_failed',
          detail: { message: messageText },
        });
        ledger.record({
          sourceId,
          entityKind: 'memory',
          legacyId,
          status: 'failed',
          importedAt: nowFn(),
          detail: { error: messageText },
        });
      }
    }

    for (const phrase of parsed.phrases ?? []) {
      const legacyId = phrase.legacyId;
      const existingRow = ledger.get(sourceId, 'phrase', legacyId);
      if (existingRow?.status === 'imported') {
        duplicates.push({ entityKind: 'phrase', legacyId, targetId: existingRow.targetId ?? '' });
        continue;
      }
      if (typeof phrase.text !== 'string' || phrase.text.trim().length === 0) {
        recordSkipped('phrase', legacyId, 'empty_phrase_text', undefined, { targetId: null });
        continue;
      }
      try {
        const result = contentStore.append(
          'phrases',
          [
            {
              sourceId,
              legacyId,
              text: phrase.text,
              ...(phrase.createdAt !== undefined ? { createdAt: phrase.createdAt } : {}),
            },
          ],
          nowFn(),
        );
        const targetId = `legacy-migration/phrases.json#${legacyId}`;
        if (result.appended.length > 0) {
          imported.phrases += 1;
          importedItems.push({ entityKind: 'phrase', legacyId, targetId });
          ledger.record({
            sourceId,
            entityKind: 'phrase',
            legacyId,
            targetId,
            status: 'imported',
            importedAt: nowFn(),
            detail: { createdAt: phrase.createdAt },
          });
        } else {
          duplicates.push({ entityKind: 'phrase', legacyId, targetId });
          ledger.record({
            sourceId,
            entityKind: 'phrase',
            legacyId,
            targetId,
            status: 'imported',
            importedAt: nowFn(),
            detail: { replayedFromContentStore: true },
          });
        }
      } catch (error) {
        const messageText = errorMessage(error);
        failed += 1;
        failedInSkipped += 1;
        skippedItems.push({
          entityKind: 'phrase',
          legacyId,
          reason: 'phrase_store_failed',
          detail: { message: messageText },
        });
        ledger.record({
          sourceId,
          entityKind: 'phrase',
          legacyId,
          status: 'failed',
          importedAt: nowFn(),
          detail: { error: messageText },
        });
      }
    }

    imported.total =
      imported.roles +
      imported.threads +
      imported.messages +
      imported.memories +
      imported.phrases +
      imported.attachments;
    const finishedAt = nowFn();
    const skipped = Math.max(0, skippedItems.length - failedInSkipped);
    const report: LegacyImportReport = {
      sourceId,
      startedAt,
      finishedAt,
      durationMs: Math.max(0, finishedAt - startedAt),
      imported,
      skipped,
      duplicates,
      skippedItems,
      importedItems,
      modelMappings,
    };
    return {
      ok: true,
      sourceId,
      imported,
      skipped,
      duplicates: duplicates.length,
      failed,
      skippedItems,
      report,
    };
  } finally {
    if (ownsLedger) {
      try {
        ledger.close();
      } catch {
        // ignore close failure
      }
    }
  }
}

/** Convenience re-exports for route wiring. */
export { legacyImportBundleSchema } from './legacy-migration-types.js';
export type { LegacyImportBundle, LegacyRoleSuggestion, LegacySourceRef };
