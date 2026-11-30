import { z } from 'zod';

// NOTE: sha256 digest helpers live in the server-only
// `@cat-cafe/shared/tool-surface-digest` subpath. They import `node:crypto`,
// which must never leak into the root barrel (browser bundles). Everything in
// this module is pure and safe for every consumer.

/**
 * Canonical JSON serialization (sorted object keys, recursively).
 *
 * This is the single shared implementation. The request-generation recorder
 * and the MCP schema-delivery capability both depend on this module instead of
 * keeping private copies, so digest inputs cannot drift apart.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('canonical_json_non_finite_number');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(',')}}`;
  }
  throw new Error('canonical_json_non_json_value');
}

const nonEmpty = z.string().trim().min(1);
const publicDigest = z.string().regex(/^sha256:[a-f0-9]{64}$/);

export const TOOL_SURFACE_STAGES = ['declared', 'provider_sent', 'invoked'] as const;
export const TOOL_SURFACE_ROUTE_KINDS = ['ordinary', 'compact', 'subagent', 'recovery'] as const;
export const TOOL_SURFACE_SOURCES = ['cat-cafe', 'plugin', 'external', 'native'] as const;

export type ToolSurfaceStage = (typeof TOOL_SURFACE_STAGES)[number];
export type ToolSurfaceRouteKind = (typeof TOOL_SURFACE_ROUTE_KINDS)[number];
export type ToolSurfaceSource = (typeof TOOL_SURFACE_SOURCES)[number];

/**
 * MCP tool-surface telemetry, phase 1 (declared / provider_sent / invoked).
 *
 * Privacy discipline (hard rule): telemetry carries only sanitized metadata —
 * server names, tool names, schema byte counts, counts, digests, client
 * identity and observed token usage. It never carries prompt bodies, tool
 * argument values, credentials, or message content. Raw JSON schemas are
 * measured (UTF-8 byte length of their canonical form) and immediately
 * dropped; they are never persisted.
 *
 * Honest-observability discipline (hard rule): when the host cannot observe
 * the final provider request body, `provider_sent` MUST be recorded in the
 * explicit unknown shape (`observed: false` with zeroed measurements and an
 * empty bySource) — never silently filled in with the declared surface. The
 * zod union below enforces this at the schema level:
 *  - `declared` / `invoked` require complete measurements and forbid `observed`;
 *  - measured `provider_sent` requires `observed: true` plus complete measurements;
 *  - unknown `provider_sent` requires `observed: false` plus zeroed measurements.
 */

const toolSurfaceClientSchema = z
  .object({
    provider: nonEmpty.max(80),
    carrier: nonEmpty.max(80),
    hostVersion: nonEmpty.max(160).optional(),
  })
  .strict();

const toolSurfaceUsageSchema = z
  .object({
    inputTokens: z.number().int().nonnegative().optional(),
    cachedReadTokens: z.number().int().nonnegative().optional(),
    cacheWriteTokens: z.number().int().nonnegative().optional(),
    cacheHit: z.boolean().optional(),
  })
  .strict();

export const toolSurfaceBySourceEntrySchema = z
  .object({
    source: z.enum(TOOL_SURFACE_SOURCES),
    serverName: nonEmpty.max(160).optional(),
    toolNames: z.array(nonEmpty.max(320)).max(1024),
    schemaBytes: z.number().int().nonnegative(),
  })
  .strict();

export type ToolSurfaceBySourceEntry = z.infer<typeof toolSurfaceBySourceEntrySchema>;

const measuredFields = {
  client: toolSurfaceClientSchema,
  routeKind: z.enum(TOOL_SURFACE_ROUTE_KINDS),
  taskBundles: z.array(nonEmpty.max(160)).max(64).optional(),
  toolCount: z.number().int().nonnegative(),
  totalSchemaBytes: z.number().int().nonnegative(),
  surfaceDigest: publicDigest,
  bySource: z.array(toolSurfaceBySourceEntrySchema).max(256),
  usage: toolSurfaceUsageSchema.optional(),
} as const;

const declaredTelemetrySchema = z
  .object({
    surfaceStage: z.literal('declared'),
    ...measuredFields,
  })
  .strict();

const invokedTelemetrySchema = z
  .object({
    surfaceStage: z.literal('invoked'),
    ...measuredFields,
  })
  .strict();

const measuredProviderSentTelemetrySchema = z
  .object({
    surfaceStage: z.literal('provider_sent'),
    observed: z.literal(true),
    ...measuredFields,
  })
  .strict();

const unknownProviderSentTelemetrySchema = z
  .object({
    surfaceStage: z.literal('provider_sent'),
    observed: z.literal(false),
    client: toolSurfaceClientSchema,
    routeKind: z.enum(TOOL_SURFACE_ROUTE_KINDS),
    taskBundles: z.array(nonEmpty.max(160)).max(64).optional(),
    toolCount: z.literal(0),
    totalSchemaBytes: z.literal(0),
    surfaceDigest: publicDigest,
    bySource: z.array(toolSurfaceBySourceEntrySchema).length(0),
  })
  .strict();

// NOTE: zod v3 discriminated unions require unique discriminator values, so
// the two provider_sent shapes (observed:true / observed:false) are joined
// with a plain union — the strict object schemas themselves carry the
// type-level honest-observability guarantee.
export const toolSurfaceTelemetryV1Schema = z.union([
  declaredTelemetrySchema,
  measuredProviderSentTelemetrySchema,
  unknownProviderSentTelemetrySchema,
  invokedTelemetrySchema,
]);

export type ToolSurfaceTelemetryV1 = z.infer<typeof toolSurfaceTelemetryV1Schema>;
export type ToolSurfaceMeasuredTelemetryV1 =
  | z.infer<typeof declaredTelemetrySchema>
  | z.infer<typeof invokedTelemetrySchema>;
export type ToolSurfaceUsageV1 = z.infer<typeof toolSurfaceUsageSchema>;
export type ToolSurfaceClientV1 = z.infer<typeof toolSurfaceClientSchema>;

export interface ToolSurfaceStats {
  readonly totalSchemaBytes: number;
  readonly toolNames: string[];
}

/**
 * Measure ephemeral tool schemas: canonical UTF-8 byte length plus the sorted,
 * deduplicated tool-name list. The schemas themselves are never retained —
 * callers must not persist them, only these statistics.
 */
export function computeToolSurfaceStats(tools: readonly unknown[]): ToolSurfaceStats {
  const names = new Set<string>();
  let totalSchemaBytes = 0;
  for (const tool of tools) {
    totalSchemaBytes += new TextEncoder().encode(canonicalJson(tool)).byteLength;
    if (tool && typeof tool === 'object' && !Array.isArray(tool)) {
      const name = (tool as Record<string, unknown>).name;
      if (typeof name === 'string' && name.trim().length > 0) names.add(name);
    }
  }
  return { totalSchemaBytes, toolNames: [...names].sort() };
}

export interface ToolSurfaceGroupInput {
  readonly source: ToolSurfaceSource;
  readonly serverName?: string;
  readonly tools: readonly unknown[];
}

/**
 * Group ephemeral tool schemas into sanitized bySource entries. Schemas are
 * consumed for measurement only; the returned entries carry no schema content.
 */
export function groupToolSurfaceBySource(groups: readonly ToolSurfaceGroupInput[]): ToolSurfaceBySourceEntry[] {
  return groups.map((group) => {
    const stats = computeToolSurfaceStats(group.tools);
    return {
      source: group.source,
      ...(group.serverName ? { serverName: group.serverName } : {}),
      toolNames: stats.toolNames,
      schemaBytes: stats.totalSchemaBytes,
    };
  });
}

/**
 * Durable transcript event for one tool-surface telemetry observation. Events
 * are append-only facts about one request generation at one surface stage.
 */
export const toolSurfaceTelemetryEventSchema = z
  .object({
    type: z.literal('tool_surface_telemetry'),
    requestGenerationId: z.string().uuid(),
    generationOrdinal: z.number().int().positive().optional(),
    surfaceStage: z.enum(TOOL_SURFACE_STAGES),
    telemetry: toolSurfaceTelemetryV1Schema,
    recordedAt: z.number().int().nonnegative(),
  })
  .strict();

export type ToolSurfaceTelemetryEvent = z.infer<typeof toolSurfaceTelemetryEventSchema>;
