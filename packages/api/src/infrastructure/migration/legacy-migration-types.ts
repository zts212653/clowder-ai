/**
 * Shared contract types for the storage-epoch legacy migration primitives.
 *
 * A legacy root is READ-ONLY: nothing in this module tree writes, renames or
 * deletes anything inside a source root. All migration output goes to the
 * active slot (`dataDir`, `projectRoot`, `uploadDir`).
 */
import { z } from 'zod';

export const LEGACY_EXCLUDED_LABELS = ['旧插件库存', '运行态锁', '旧日志'] as const;

export type LegacyRedisLayout = 'legacy-root' | 'multipart' | 'none';

export interface LegacySourceRef {
  id: string;
  epoch: string;
  relativeRoot?: string;
  root: string;
  detectedAt?: number;
  dismissed?: boolean;
}

export interface LegacySourceFileRef {
  /** Path relative to the legacy source root, forward slashes. */
  relativePath: string;
  bytes: number;
  mtime: number;
}

export interface LegacyRedisInventory {
  present: boolean;
  layout: LegacyRedisLayout;
  bytes: number;
  latestMtime: number | null;
  hasRootAof: boolean;
  hasMultipartDir: boolean;
}

export interface LegacySourceInspection {
  id: string;
  epoch: string;
  root: string;
  relativeRoot?: string;
  dismissed?: boolean;
  detectedAt?: number;
  exists: boolean;
  roleCount: number;
  /** Populated by the shadow-reader scan, not by the filesystem-only probe. */
  threadCount?: number;
  lastModifiedAt: number | null;
  inventory: {
    redis: LegacyRedisInventory;
    roleFiles: {
      template: LegacySourceFileRef | null;
      catalog: LegacySourceFileRef | null;
    };
    memories: { count: number; files: LegacySourceFileRef[]; truncated: boolean };
    phrases: { count: number; files: LegacySourceFileRef[]; truncated: boolean };
    rolesCount: number;
  };
  excluded: string[];
  warnings: string[];
}

export interface LegacyStorageInspection {
  activeEpoch: string;
  detected: boolean;
  sources: LegacySourceInspection[];
}

export interface LegacyModelMappingRecommendation {
  legacyModel: string;
  modelAvailable: boolean;
  recommendedModel: string;
  mappingReason: string;
}

export interface LegacyRoleSuggestion {
  legacyId: string;
  name: string;
  displayName?: string;
  nickname?: string;
  roleDescription: string;
  systemPrompt?: string;
  skills: string[];
  legacyModel: string;
  recommendedModel: string;
  modelAvailable: boolean;
  mappingReason: string;
  deprecatedFields: string[];
  avatar?: string;
  color?: { primary: string; secondary: string };
  clientId?: string;
  carrier?: string;
  // Extra non-presentation fields carried so a scan result can be sent back as
  // an import-bundle role without losing identity metadata.
  personality?: string;
  teamStrengths?: string;
  mentionPatterns?: string[];
  defaultModel?: string;
}

export interface LegacyAttachmentRef {
  path: string;
  name?: string;
  mimeType?: string;
}

export type LegacyMessageSender =
  | { kind: 'user'; userId?: string }
  | { kind: 'agent'; catId: string }
  | { kind: 'system'; service?: string };

export interface LegacyMessageImport {
  legacyId?: string;
  from: LegacyMessageSender;
  content: string;
  timestamp?: number;
  attachments?: LegacyAttachmentRef[];
  /**
   * Shadow-reader marker for a broken legacy record. The reader keeps the
   * record in `messages` so the importer can skip exactly it and count it in
   * `skippedItems` / `skippedMessages`.
   */
  corrupt?: boolean;
  corruptReason?: string;
}

export interface LegacyThreadImport {
  legacyId: string;
  title?: string;
  projectPath?: string;
  preferredCats?: string[];
  createdAt?: number;
  messages: LegacyMessageImport[];
}

export interface LegacyMemoryImport {
  legacyId: string;
  content: string;
  kind?: string;
  createdAt?: number;
}

export interface LegacyPhraseImport {
  legacyId: string;
  text: string;
  createdAt?: number;
}

export interface LegacyRoleImport {
  legacyId: string;
  name: string;
  displayName?: string;
  nickname?: string;
  roleDescription?: string;
  personality?: string;
  teamStrengths?: string;
  systemPrompt?: string;
  skills?: string[];
  avatar?: string;
  color?: { primary: string; secondary: string };
  mentionPatterns?: string[];
  clientId?: string;
  carrier?: string;
  defaultModel?: string;
  legacyModel?: string;
  /** Chosen target model; null/omitted => recommendation is used. */
  modelMapping?: string | null;
}

export interface LegacyImportBundle {
  sourceId: string;
  roles?: LegacyRoleImport[];
  threads?: LegacyThreadImport[];
  memories?: LegacyMemoryImport[];
  phrases?: LegacyPhraseImport[];
  copyAttachments?: boolean;
}

export interface LegacySkippedItem {
  entityKind: string;
  legacyId: string;
  reason: string;
  detail?: unknown;
}

export interface LegacyImportCounts {
  roles: number;
  threads: number;
  messages: number;
  memories: number;
  phrases: number;
  attachments: number;
  total: number;
}

export interface LegacyImportedItem {
  entityKind: string;
  legacyId: string;
  targetId: string;
}

export interface LegacyDuplicateItem {
  entityKind: string;
  legacyId: string;
  targetId: string;
}

export interface LegacyModelMappingReport {
  legacyId: string;
  targetCatId?: string;
  legacyModel?: string;
  targetModel?: string;
  modelAvailable?: boolean;
  mappingReason?: string;
  deprecatedFields?: string[];
}

export interface LegacyImportReport {
  sourceId: string;
  startedAt: number;
  finishedAt: number;
  durationMs: number;
  imported: LegacyImportCounts;
  skipped: number;
  duplicates: LegacyDuplicateItem[];
  skippedItems: LegacySkippedItem[];
  importedItems: LegacyImportedItem[];
  modelMappings: LegacyModelMappingReport[];
}

export interface ImportResult {
  ok: true;
  sourceId: string;
  imported: LegacyImportCounts;
  skipped: number;
  duplicates: number;
  failed: number;
  skippedItems: LegacySkippedItem[];
  report: LegacyImportReport;
}

/** Alias kept for route code that names the result explicitly. */
export type LegacyImportResult = ImportResult;

export interface LegacyThreadSummary {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  messageCount: number;
  participants: string[];
  messages: LegacyMessageImport[];
  skippedMessages?: number;
  corruptMessages?: number;
  projectPath?: string;
  preferredCats?: string[];
}

export interface LegacyLabelSummary {
  id: string;
  name?: string;
  color?: string;
  sortOrder?: number;
  createdBy?: string;
  createdAt?: number;
}

export interface LegacySummarySummary {
  id: string;
  threadId?: string;
  topic?: string;
  conclusions?: string[];
  openQuestions?: string[];
  content?: string;
  summary?: string;
  kind?: string;
  createdBy?: string;
  createdAt?: number;
  updatedAt?: number;
}

export interface LegacyReadStateSummary {
  key: string;
  userId?: string;
  threadId?: string;
  lastReadMessageId?: string;
  lastReadVisibilityCursor?: string;
  updatedAt?: number;
}

export interface LegacySkippedRecord {
  kind: string;
  id: string;
  reason: string;
}

export interface LegacyRedisShadowDiagnostics {
  sourceId: string;
  warnings: string[];
  skippedRecords: LegacySkippedRecord[];
  tempDir?: string;
  tempCleanup?: 'removed' | 'failed' | 'not-needed';
  layout?: LegacyRedisLayout;
  redisVersion?: string;
}

export interface LegacyRedisShadowResult {
  threads: LegacyThreadSummary[];
  labels: LegacyLabelSummary[];
  summaries: LegacySummarySummary[];
  readStates: LegacyReadStateSummary[];
  diagnostics: LegacyRedisShadowDiagnostics;
  excluded: string[];
}

// ── Zod schemas (strict at bundle/thread/message level; role entries stay
// passthrough so unknown deprecated fields can be reported and stripped). ──

const sourceIdSchema = z
  .string()
  .min(1)
  .max(128)
  .refine((value) => value !== '.' && value !== '..' && !/[\\/\0]/.test(value), {
    message: 'sourceId must not contain path separators, NUL or be a dot segment',
  });

const legacyColorSchema = z
  .object({
    primary: z.string().min(1),
    secondary: z.string().min(1),
  })
  .strict();

const legacyAttachmentSchema = z
  .object({
    path: z.string(),
    name: z.string().optional(),
    mimeType: z.string().optional(),
  })
  .strict();

const legacyMessageFromSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('user'), userId: z.string().optional() }).strict(),
  z.object({ kind: z.literal('agent'), catId: z.string() }).strict(),
  z.object({ kind: z.literal('system'), service: z.string().optional() }).strict(),
]);

export const legacyMessageImportSchema = z
  .object({
    legacyId: z.string().max(512).optional(),
    from: legacyMessageFromSchema,
    content: z.string(),
    timestamp: z.number().finite().optional(),
    attachments: z.array(legacyAttachmentSchema).optional(),
    corrupt: z.boolean().optional(),
    corruptReason: z.string().optional(),
  })
  .strict();

export const legacyThreadImportSchema = z
  .object({
    legacyId: z.string().min(1).max(512),
    title: z.string().optional(),
    projectPath: z.string().optional(),
    preferredCats: z.array(z.string()).optional(),
    createdAt: z.number().finite().optional(),
    messages: z.array(legacyMessageImportSchema).default([]),
  })
  .strict();

export const legacyRoleImportSchema = z
  .object({
    legacyId: z.string().min(1).max(512),
    name: z.string(),
    displayName: z.string().optional(),
    nickname: z.string().optional(),
    roleDescription: z.string().optional(),
    personality: z.string().optional(),
    teamStrengths: z.string().optional(),
    systemPrompt: z.string().optional(),
    skills: z.array(z.string()).optional(),
    avatar: z.string().optional(),
    color: legacyColorSchema.optional(),
    mentionPatterns: z.array(z.string()).optional(),
    clientId: z.string().optional(),
    carrier: z.string().optional(),
    defaultModel: z.string().optional(),
    legacyModel: z.string().optional(),
    modelMapping: z.string().nullable().optional(),
    // Scan-suggestion extras: accepted, never written to the catalog.
    recommendedModel: z.string().optional(),
    modelAvailable: z.boolean().optional(),
    mappingReason: z.string().optional(),
    deprecatedFields: z.array(z.string()).optional(),
  })
  .passthrough();

export const legacyMemoryImportSchema = z
  .object({
    legacyId: z.string().min(1).max(512),
    content: z.string(),
    kind: z.string().optional(),
    createdAt: z.number().finite().optional(),
  })
  .strict();

export const legacyPhraseImportSchema = z
  .object({
    legacyId: z.string().min(1).max(512),
    text: z.string(),
    createdAt: z.number().finite().optional(),
  })
  .strict();

export const legacyImportBundleSchema = z
  .object({
    sourceId: sourceIdSchema,
    roles: z.array(legacyRoleImportSchema).optional(),
    threads: z.array(legacyThreadImportSchema).optional(),
    memories: z.array(legacyMemoryImportSchema).optional(),
    phrases: z.array(legacyPhraseImportSchema).optional(),
    copyAttachments: z.boolean().optional(),
  })
  .strict();

export type LegacyMessageImportParsed = z.infer<typeof legacyMessageImportSchema>;
export type LegacyThreadImportParsed = z.infer<typeof legacyThreadImportSchema>;
export type LegacyRoleImportParsed = z.infer<typeof legacyRoleImportSchema>;
export type LegacyImportBundleParsed = z.infer<typeof legacyImportBundleSchema>;
