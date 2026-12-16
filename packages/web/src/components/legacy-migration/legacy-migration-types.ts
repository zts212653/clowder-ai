/**
 * Shared shapes and tolerant readers for the legacy migration read APIs.
 *
 * The overlay is advisory UI on top of `/api/boot/status` and
 * `/api/legacy-migration/*`. A malformed payload (or a missing optional field)
 * must never take the console down, so every reader validates field by field and
 * drops only what it cannot understand. Import counters are accepted in several
 * equivalent shapes (`importedCount`, `imported.{roles,threads,...}`,
 * `migrated`, `lastImportAt`) so the UI keeps working while the API surface
 * settles on one of them.
 */

export interface LegacyImportedTotals {
  roles: number;
  threads: number;
  messages: number;
  memories: number;
  phrases: number;
  attachments: number;
  total: number;
}

export interface LegacyMigrationSource {
  id: string;
  epoch: string;
  dismissed: boolean;
  roleCount?: number;
  threadCount?: number;
  lastModifiedAt?: number;
  imported: LegacyImportedTotals;
  importedCount: number;
  migrated: boolean;
  lastImportAt?: number;
}

export interface LegacyStorageStatus {
  activeEpoch: string;
  detected: boolean;
  sources: LegacyMigrationSource[];
}

export interface LegacySourcesResult {
  activeEpoch?: string;
  detected?: boolean;
  sources: LegacyMigrationSource[];
}

export interface LegacyScanRole {
  name: string;
  legacyModel?: string;
  recommendedModel?: string;
  mappingReason?: string;
  modelAvailable?: boolean;
}

export interface LegacyScanThread {
  title: string;
  messageCount?: number;
}

export interface LegacyScanSummary {
  sourceId: string;
  epoch?: string;
  roleCount: number;
  roles: LegacyScanRole[];
  threadCount: number;
  threads: LegacyScanThread[];
  excluded: string[];
  warnings: string[];
  skippedRecords: number;
}

export interface LegacyScanResult {
  generatedAt?: number;
  activeEpoch?: string;
  availableModels: string[];
  sources: LegacyScanSummary[];
}

const ZERO_IMPORTED: LegacyImportedTotals = {
  roles: 0,
  threads: 0,
  messages: 0,
  memories: 0,
  phrases: 0,
  attachments: 0,
  total: 0,
};

type UnknownRecord = Record<string, unknown>;

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readText(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
}

function readCount(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return Math.floor(value);
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed) && parsed >= 0) return Math.floor(parsed);
  }
  return undefined;
}

/** A count may also arrive as an array of entries or as `{ count }`. */
function countFrom(value: unknown): number | undefined {
  const direct = readCount(value);
  if (direct !== undefined) return direct;
  if (Array.isArray(value)) return value.length;
  if (isRecord(value)) return readCount(value.count) ?? readCount(value.total);
  return undefined;
}

function readTimestamp(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const trimmed = value.trim();
    if (/^\d+$/.test(trimmed)) {
      const numeric = Number(trimmed);
      if (Number.isFinite(numeric) && numeric > 0) return numeric;
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return undefined;
}

function readTextList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const items: string[] = [];
  for (const entry of value) {
    const text =
      (typeof entry === 'string' && entry.trim() !== '' ? entry.trim() : undefined) ??
      (isRecord(entry) ? (readText(entry.label) ?? readText(entry.name) ?? readText(entry.id)) : undefined);
    if (text !== undefined) items.push(text);
  }
  return items;
}

function parseImportedTotals(value: unknown): LegacyImportedTotals | undefined {
  if (typeof value === 'number' || typeof value === 'string') {
    const count = readCount(value);
    return count !== undefined && count > 0 ? { ...ZERO_IMPORTED, total: count } : undefined;
  }
  if (!isRecord(value)) return undefined;
  const roles = readCount(value.roles) ?? 0;
  const threads = readCount(value.threads) ?? 0;
  const messages = readCount(value.messages) ?? 0;
  const memories = readCount(value.memories) ?? 0;
  const phrases = readCount(value.phrases) ?? 0;
  const attachments = readCount(value.attachments) ?? 0;
  const sum = roles + threads + messages + memories + phrases + attachments;
  const explicit = readCount(value.total) ?? readCount(value.count) ?? readCount(value.importedCount);
  const total = Math.max(explicit ?? 0, sum);
  if (total <= 0) return undefined;
  return { roles, threads, messages, memories, phrases, attachments, total };
}

/** Read one legacy source summary; unknown fields are ignored, unidentifiable entries are dropped. */
export function parseLegacyMigrationSource(raw: unknown): LegacyMigrationSource | null {
  if (!isRecord(raw)) return null;
  const id = readText(raw.id) ?? readText(raw.sourceId);
  if (id === undefined) return null;

  const inventory = isRecord(raw.inventory) ? raw.inventory : undefined;
  const roleCount =
    readCount(raw.roleCount) ?? countFrom(raw.roles) ?? countFrom(inventory?.roles) ?? countFrom(inventory?.roleCount);
  const threadCount =
    readCount(raw.threadCount) ??
    countFrom(raw.threads) ??
    countFrom(inventory?.threads) ??
    countFrom(inventory?.threadCount);
  const lastModifiedAt = readTimestamp(raw.lastModifiedAt) ?? readTimestamp(raw.lastModified);

  const imported =
    parseImportedTotals(raw.imported) ??
    parseImportedTotals(raw.importedStats) ??
    parseImportedTotals(raw.importState) ??
    parseImportedTotals(raw.import);

  let importedCount = readCount(raw.importedCount) ?? readCount(raw.importCount) ?? 0;
  if (imported !== undefined) importedCount = Math.max(importedCount, imported.total);

  const importedLastAt = isRecord(raw.imported) ? readTimestamp(raw.imported.lastImportAt) : undefined;
  const lastImportAt =
    readTimestamp(raw.lastImportAt) ??
    readTimestamp(raw.lastImportedAt) ??
    readTimestamp(raw.importedAt) ??
    importedLastAt;
  const migrated = raw.migrated === true || importedCount > 0 || (lastImportAt !== undefined && lastImportAt > 0);

  return {
    id,
    epoch: readText(raw.epoch) ?? '1',
    dismissed: raw.dismissed === true,
    ...(roleCount !== undefined ? { roleCount } : {}),
    ...(threadCount !== undefined ? { threadCount } : {}),
    ...(lastModifiedAt !== undefined ? { lastModifiedAt } : {}),
    imported: imported !== undefined ? imported : { ...ZERO_IMPORTED },
    importedCount,
    migrated,
    ...(lastImportAt !== undefined ? { lastImportAt } : {}),
  };
}

export function parseLegacyStorageStatus(raw: unknown): LegacyStorageStatus | null {
  if (!isRecord(raw)) return null;
  const sources = Array.isArray(raw.sources)
    ? raw.sources.map(parseLegacyMigrationSource).filter((source): source is LegacyMigrationSource => source !== null)
    : [];
  const detected = typeof raw.detected === 'boolean' ? raw.detected : sources.length > 0;
  return { activeEpoch: readText(raw.activeEpoch) ?? '1', detected, sources };
}

/** Read the optional `legacyStorage` block of `GET /api/boot/status`. Missing/broken -> null (hide). */
export function parseLegacyBootStatus(payload: unknown): LegacyStorageStatus | null {
  if (!isRecord(payload)) return null;
  return parseLegacyStorageStatus(payload.legacyStorage);
}

/** Read the body of `GET /api/legacy-migration/sources`; requires the `sources` array. */
export function parseLegacySourcesPayload(payload: unknown): LegacySourcesResult | null {
  if (!isRecord(payload) || !Array.isArray(payload.sources)) return null;
  const sources = payload.sources
    .map(parseLegacyMigrationSource)
    .filter((source): source is LegacyMigrationSource => source !== null);
  const activeEpoch = readText(payload.activeEpoch);
  const detected = typeof payload.detected === 'boolean' ? payload.detected : undefined;
  return {
    ...(activeEpoch !== undefined ? { activeEpoch } : {}),
    ...(detected !== undefined ? { detected } : {}),
    sources,
  };
}

interface ParsedRoleList {
  roles: LegacyScanRole[];
  count?: number;
}

function readRoleList(value: unknown): ParsedRoleList {
  if (Array.isArray(value)) {
    const roles: LegacyScanRole[] = [];
    for (const item of value) {
      if (typeof item === 'string') {
        if (item.trim()) roles.push({ name: item.trim() });
        continue;
      }
      if (!isRecord(item)) continue;
      const name = readText(item.name) ?? readText(item.displayName) ?? readText(item.legacyId) ?? readText(item.id);
      if (name === undefined) continue;
      const legacyModel = readText(item.legacyModel) ?? readText(item.legacy_model) ?? readText(item.model);
      const recommendedModel =
        readText(item.recommendedModel) ?? readText(item.suggestedModel) ?? readText(item.targetModel);
      const mappingReason = readText(item.mappingReason);
      const modelAvailable = typeof item.modelAvailable === 'boolean' ? item.modelAvailable : undefined;
      roles.push({
        name,
        ...(legacyModel !== undefined ? { legacyModel } : {}),
        ...(recommendedModel !== undefined ? { recommendedModel } : {}),
        ...(mappingReason !== undefined ? { mappingReason } : {}),
        ...(modelAvailable !== undefined ? { modelAvailable } : {}),
      });
    }
    return { roles, count: value.length };
  }
  const count = countFrom(value);
  return { roles: [], ...(count !== undefined ? { count } : {}) };
}

interface ParsedThreadList {
  threads: LegacyScanThread[];
  count?: number;
}

function readThreadList(value: unknown): ParsedThreadList {
  if (Array.isArray(value)) {
    const threads: LegacyScanThread[] = [];
    for (const item of value) {
      if (typeof item === 'string') {
        if (item.trim()) threads.push({ title: item.trim() });
        continue;
      }
      if (!isRecord(item)) continue;
      const title = readText(item.title) ?? readText(item.name) ?? readText(item.id) ?? readText(item.legacyId);
      if (title === undefined) continue;
      const messageCount = readCount(item.messageCount) ?? countFrom(item.messages);
      threads.push({ title, ...(messageCount !== undefined ? { messageCount } : {}) });
    }
    return { threads, count: value.length };
  }
  const count = countFrom(value);
  return { threads: [], ...(count !== undefined ? { count } : {}) };
}

function parseScanSource(raw: unknown, fallbackSourceId?: string): LegacyScanSummary | null {
  if (!isRecord(raw)) return null;
  const sourceId = readText(raw.id) ?? readText(raw.sourceId) ?? fallbackSourceId;
  if (sourceId === undefined) return null;

  const roleList = readRoleList(raw.roles);
  const threadList = readThreadList(raw.threads);
  const diagnostics = isRecord(raw.diagnostics) ? raw.diagnostics : undefined;
  const skippedRecords = diagnostics !== undefined ? (countFrom(diagnostics.skippedRecords) ?? 0) : 0;
  const warnings = [...readTextList(diagnostics?.warnings), ...readTextList(raw.warnings)];
  const epoch = readText(raw.epoch);

  return {
    sourceId,
    ...(epoch !== undefined ? { epoch } : {}),
    roleCount: readCount(raw.roleCount) ?? roleList.count ?? roleList.roles.length,
    roles: roleList.roles,
    threadCount: readCount(raw.threadCount) ?? threadList.count ?? threadList.threads.length,
    threads: threadList.threads,
    excluded: readTextList(raw.excluded),
    warnings: [...new Set(warnings)],
    skippedRecords,
  };
}

/**
 * Read the body of `POST /api/legacy-migration/scan`: `{ generatedAt, activeEpoch, sources: [{ id, epoch,
 * roles, threads, diagnostics, excluded }], availableModels }`. Also tolerates a single-source body.
 */
export function parseLegacyScanResult(payload: unknown, requestedSourceId?: string): LegacyScanResult | null {
  if (!isRecord(payload)) return null;
  let sources: LegacyScanSummary[] = [];
  if (Array.isArray(payload.sources)) {
    sources = payload.sources
      .map((item) => parseScanSource(item, requestedSourceId))
      .filter((source): source is LegacyScanSummary => source !== null);
  } else if (Array.isArray(payload.roles) || Array.isArray(payload.threads)) {
    const single = parseScanSource(payload, requestedSourceId);
    if (single !== null) sources = [single];
  }
  if (sources.length === 0) return null;

  const generatedAt = readTimestamp(payload.generatedAt);
  const activeEpoch = readText(payload.activeEpoch);
  return {
    ...(generatedAt !== undefined ? { generatedAt } : {}),
    ...(activeEpoch !== undefined ? { activeEpoch } : {}),
    availableModels: readTextList(payload.availableModels),
    sources,
  };
}
