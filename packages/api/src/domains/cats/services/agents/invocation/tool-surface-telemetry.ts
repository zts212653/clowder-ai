import {
  canonicalJson,
  computeToolSurfaceStats,
  serverOnlyToolSurfaceEntry,
  type ToolSurfaceBySourceEntry,
  type ToolSurfaceCoverage,
  type ToolSurfaceMeasuredTelemetryV1,
  type ToolSurfaceSource,
  type ToolSurfaceTelemetryV1,
  type ToolSurfaceUsageV1,
} from '@cat-cafe/shared';
import { createToolSurfaceDigest, emptyToolSurfaceDigest } from '@cat-cafe/shared/tool-surface-digest';
import type { PreparedProviderRequestV1 } from '../../types.js';
import type { RequestGenerationRecordBoundary } from './request-generation-recorder.js';

/** Measure the gateway's advertised MCP schemas without attributing them to a model request. */
export function measureMemberMcpToolList(body: string) {
  try {
    const response = JSON.parse(body) as { result?: { tools?: unknown } } | null;
    const tools = response?.result?.tools;
    if (Array.isArray(tools))
      return { toolCount: tools.length, totalSchemaBytes: computeToolSurfaceStats(tools).totalSchemaBytes };
  } catch {
    // An undecodable response is not a tool-surface measurement.
  }
}

/**
 * Route-kind inference for tool-surface telemetry.
 *
 * `provider_continuation` is a normal multi-step tool step inside the same
 * provider turn, not a relaunch — it stays ordinary. Every other boundary
 * reason is an adapter-owned follow-up after the previous attempt ended
 * (context overflow, malformed toolcall, session replacement, busy, ...), so it
 * is a recovery route. `compact` is reserved for upstream DSH/compaction
 * summarization requests, which never reach this recorder; `subagent` likewise
 * cannot be distinguished here. Neither is inferred — guessing would corrupt
 * the very attribution this baseline exists to produce.
 */
export function inferToolSurfaceRouteKind(
  boundary: RequestGenerationRecordBoundary,
): ToolSurfaceTelemetryV1['routeKind'] {
  if (boundary.reason === undefined || boundary.reason === 'provider_continuation') return 'ordinary';
  return 'recovery';
}

// `session_init` is deliberately absent: several carriers (e.g. Claude PTY)
// synthesize it locally before/without provider output, including on abort.
const PROVIDER_EVIDENCE_MESSAGE_TYPES: ReadonlySet<string> = new Set(['text', 'thinking', 'tool_use']);

/**
 * True only for provider-produced evidence that the request actually reached
 * the model. Locally synthesized session_init/warning/error/end messages are
 * not evidence of invocation and must never mint an `invoked` telemetry stage.
 */
export function isProviderEvidenceMessage(message: { readonly type: string; readonly metadata?: unknown }): boolean {
  if (!PROVIDER_EVIDENCE_MESSAGE_TYPES.has(message.type)) return false;
  const metadata = message.metadata;
  if (metadata && typeof metadata === 'object' && (metadata as Record<string, unknown>).error) return false;
  return true;
}

function telemetryClient(prepared: PreparedProviderRequestV1): ToolSurfaceTelemetryV1['client'] {
  const hostVersion = prepared.tools.schemaDelivery?.hostVersion;
  return {
    provider: prepared.runtime.provider,
    carrier: prepared.runtime.carrier,
    ...(hostVersion ? { hostVersion } : {}),
  };
}

/**
 * Best-effort attribution of cat-cafe-owned schemas. Secret-free server names
 * declared to the carrier only tell us whether the aggregated cat-cafe facade
 * was present; when exactly one cat-cafe server is declared we can name it,
 * otherwise the entry stays serverName-less rather than guessing.
 */
function catCafeBySourceEntry(tools: PreparedProviderRequestV1['tools']): ToolSurfaceBySourceEntry | undefined {
  const schemas = tools.catCafeSchemas;
  if (!schemas || schemas.length === 0) return undefined;
  const stats = computeToolSurfaceStats(schemas);
  const catCafeServerNames = [...new Set(tools.declaredServerNames ?? [])].filter((name) =>
    name.startsWith('cat-cafe'),
  );
  return {
    source: 'cat-cafe',
    ...(catCafeServerNames.length === 1 && catCafeServerNames[0] ? { serverName: catCafeServerNames[0] } : {}),
    measured: true,
    toolNames: stats.toolNames,
    schemaBytes: stats.totalSchemaBytes,
  };
}

/**
 * Classify a declared server name deterministically. Server names are minted by
 * fixed conventions: managed splits start with `cat-cafe`, plugin MCP servers
 * are encoded as `plugin__<pluginId>__<contribution>` (capability ids use `:`),
 * everything else came from a user/external config.
 */
function declaredServerSource(name: string): ToolSurfaceSource {
  if (name.startsWith('cat-cafe')) return 'cat-cafe';
  if (name.startsWith('plugin__') || name.startsWith('plugin:')) return 'plugin';
  return 'external';
}

/**
 * Declared-stage entries. Measured cat-cafe schemas carry counts; every other
 * declared server is recorded as an explicitly unmeasured server entry, which
 * is what ordinary ACP/DSH launch boundaries can honestly provide.
 */
function declaredBySourceEntries(tools: PreparedProviderRequestV1['tools']): ToolSurfaceBySourceEntry[] {
  const measuredCatCafe = catCafeBySourceEntry(tools);
  const entries: ToolSurfaceBySourceEntry[] = measuredCatCafe ? [measuredCatCafe] : [];
  const declaredNames = [...new Set(tools.declaredServerNames ?? [])].sort();
  for (const name of declaredNames) {
    // Measured cat-cafe schemas already cover every cat-cafe server name.
    if (measuredCatCafe && name.startsWith('cat-cafe')) continue;
    entries.push(serverOnlyToolSurfaceEntry({ source: declaredServerSource(name), serverName: name }));
  }
  return entries;
}

/**
 * Split provider-negotiation schemas into the cat-cafe subset (matched by
 * canonical content against the known cat-cafe schemas) and the remainder,
 * which can only be attributed to the carrier's non-cat-cafe surface. Tool
 * argument values never appear here — schemas are measured and dropped.
 */
function providerObservedBySourceEntries(
  tools: PreparedProviderRequestV1['tools'],
  schemas: readonly unknown[],
): ToolSurfaceBySourceEntry[] {
  const catCafeCanonical = new Set((tools.catCafeSchemas ?? []).map((schema) => canonicalJson(schema)));
  const catCafeMatches: unknown[] = [];
  const remainder: unknown[] = [];
  for (const schema of schemas) {
    (catCafeCanonical.has(canonicalJson(schema)) ? catCafeMatches : remainder).push(schema);
  }
  const entries: ToolSurfaceBySourceEntry[] = [];
  const catCafeEntry = catCafeBySourceEntry({ ...tools, catCafeSchemas: catCafeMatches });
  if (catCafeEntry && catCafeMatches.length > 0) entries.push(catCafeEntry);
  if (remainder.length > 0) {
    const stats = computeToolSurfaceStats(remainder);
    const otherServerNames = [...new Set(tools.declaredServerNames ?? [])].filter(
      (name) => !name.startsWith('cat-cafe'),
    );
    entries.push({
      source: 'external',
      ...(otherServerNames.length === 1 && otherServerNames[0] ? { serverName: otherServerNames[0] } : {}),
      measured: true,
      toolNames: stats.toolNames,
      schemaBytes: stats.totalSchemaBytes,
    });
  }
  return entries;
}

function coverageOf(bySource: readonly ToolSurfaceBySourceEntry[]): ToolSurfaceCoverage {
  if (bySource.length === 0) return 'unknown';
  const measured = bySource.filter((entry) => entry.measured).length;
  if (measured === bySource.length) return 'measured';
  return measured === 0 ? 'declared_servers_only' : 'partial';
}

function summarize(bySource: ToolSurfaceBySourceEntry[]): {
  coverage: ToolSurfaceCoverage;
  toolCount: number;
  totalSchemaBytes: number;
  surfaceDigest: `sha256:${string}`;
} {
  const measured = bySource.filter((entry) => entry.measured);
  return {
    coverage: coverageOf(bySource),
    toolCount: measured.reduce((sum, entry) => sum + entry.toolNames.length, 0),
    totalSchemaBytes: measured.reduce((sum, entry) => sum + entry.schemaBytes, 0),
    surfaceDigest: createToolSurfaceDigest(bySource),
  };
}

/**
 * Declared-stage telemetry: whatever the launch boundary can prove. Measured
 * schemas carry counts; a carrier that only declares server names (ordinary
 * ACP/DSH) reports `declared_servers_only`, never a fake empty surface.
 */
export function buildDeclaredToolSurfaceTelemetry(
  prepared: PreparedProviderRequestV1,
  boundary: RequestGenerationRecordBoundary,
): ToolSurfaceMeasuredTelemetryV1 {
  const bySource = declaredBySourceEntries(prepared.tools);
  return {
    surfaceStage: 'declared',
    client: telemetryClient(prepared),
    routeKind: inferToolSurfaceRouteKind(boundary),
    bySource,
    ...summarize(bySource),
  };
}

/**
 * Provider-sent telemetry. Only a carrier whose final surface is `exact` may
 * report measured values (observed: true); every other carrier records the
 * explicit unknown shape. Copying the declared surface into provider_sent
 * without evidence is exactly the forgery this contract exists to prevent.
 */
export function buildProviderSentToolSurfaceTelemetry(
  prepared: PreparedProviderRequestV1,
  boundary: RequestGenerationRecordBoundary,
): ToolSurfaceTelemetryV1 {
  const client = telemetryClient(prepared);
  const routeKind = inferToolSurfaceRouteKind(boundary);
  const { finalSurface, providerObservedSchemas, catCafeSchemas } = prepared.tools;
  if (finalSurface !== 'exact' || (providerObservedSchemas === undefined && catCafeSchemas === undefined)) {
    return {
      surfaceStage: 'provider_sent',
      observed: false,
      client,
      routeKind,
      coverage: 'unknown',
      toolCount: 0,
      totalSchemaBytes: 0,
      surfaceDigest: emptyToolSurfaceDigest(),
      bySource: [],
    };
  }
  const bySource =
    providerObservedSchemas !== undefined
      ? providerObservedBySourceEntries(prepared.tools, providerObservedSchemas)
      : declaredBySourceEntries(prepared.tools);
  return {
    surfaceStage: 'provider_sent',
    observed: true,
    client,
    routeKind,
    bySource,
    ...summarize(bySource),
    // An exact empty list is evidence even when no per-source entries exist.
    ...(bySource.length === 0 ? { coverage: 'measured' } : {}),
  };
}

/**
 * Normalize provider-reported usage metadata into the telemetry contract.
 *
 * The observation boundary is the only place that knows the provider message
 * metadata shape (`inputTokens` / `cacheReadTokens` / `cacheCreationTokens`).
 * Absent or malformed numbers stay absent — telemetry never invents token
 * counts, and a partial report (e.g. only cache reads) is preserved as-is.
 */
export function toToolSurfaceUsage(raw: unknown): ToolSurfaceUsageV1 | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const nonNegativeInt = (value: unknown): number | undefined =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : undefined;
  const inputTokens = nonNegativeInt(record.inputTokens);
  const cachedReadTokens = nonNegativeInt(record.cacheReadTokens);
  const cacheWriteTokens = nonNegativeInt(record.cacheCreationTokens);
  if (inputTokens === undefined && cachedReadTokens === undefined && cacheWriteTokens === undefined) return undefined;
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(cachedReadTokens !== undefined ? { cachedReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(cachedReadTokens !== undefined ? { cacheHit: cachedReadTokens > 0 } : {}),
  };
}

/**
 * Invoked-stage telemetry: the surface that was actually in play, plus token
 * usage only when the provider actually reported it.
 *
 * Derived from the already-measured declared snapshot instead of re-serializing
 * the raw schemas — the recorder measures each ephemeral schema set exactly
 * once per generation and drops it.
 */
export function withInvokedUsage(
  declared: ToolSurfaceMeasuredTelemetryV1,
  usage?: ToolSurfaceUsageV1,
): ToolSurfaceTelemetryV1 {
  return {
    ...declared,
    surfaceStage: 'invoked',
    ...(usage ? { usage } : {}),
  };
}
