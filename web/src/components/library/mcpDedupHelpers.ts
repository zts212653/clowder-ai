import type {
  LibraryBuiltinMCPResidual,
  LibraryDiscoveredMCPGroup,
  LibraryDiscoveredMCPVariant,
  LibraryProblem,
  LibraryTargetInfo,
} from "../../lib/api";

export interface BuiltinResidualProps {
  residual?: LibraryBuiltinMCPResidual;
  targetById?: Map<string, LibraryTargetInfo>;
  failedAgents?: Set<string>;
  onCleanupResidual?: () => void;
}

export function normalizeConfigPath(p?: string): string {
  return (p ?? "").replace(/\\/g, "/").replace(/\/+/g, "/").toLowerCase().trim();
}

/**
 * Returns a non-null array of agent IDs for a discovered MCP variant even if
 * an older server snapshot serialized nil as null.
 */
export function safeVariantAgents(variant?: Pick<LibraryDiscoveredMCPVariant, "agents"> | null): string[] {
  return Array.isArray(variant?.agents) ? variant.agents : [];
}

/**
 * Matches MCP write-back failures by either resource name (cleanup/takeover)
 * or target config file path (syncMCPGroup writes Problem.Item = file path).
 */
export function collectFailedMcpAgents(
  problems: LibraryProblem[] | undefined,
  targets: LibraryTargetInfo[],
  itemName: string,
  candidateAgents?: string[],
): Set<string> {
  const failed = new Set<string>();
  if (!problems?.length) return failed;
  const targetById = new Map(targets.map((t) => [t.id, t]));
  const allowed = candidateAgents ? new Set(candidateAgents) : null;

  for (const p of problems) {
    if (p.kind !== "mcp") continue;
    const scope = p.scope;
    if (!scope) continue;
    if (allowed && !allowed.has(scope)) continue;
    if (p.item === itemName) {
      failed.add(scope);
      continue;
    }
    const t = targetById.get(scope);
    const problemPath = normalizeConfigPath(p.path || p.item);
    const targetPath = normalizeConfigPath(t?.mcpPath);
    if (problemPath && targetPath && problemPath === targetPath) {
      failed.add(scope);
    }
  }
  return failed;
}

export function canTakeoverVariant(
  group: Pick<LibraryDiscoveredMCPGroup, "inLibrary" | "agents">,
  variant: Pick<LibraryDiscoveredMCPVariant, "parseIncomplete" | "sameAsLibrary"> | undefined,
  selectedAgents: string[],
  busy: boolean,
): boolean {
  if (busy || group.inLibrary || !variant) return false;
  if (variant.parseIncomplete || variant.sameAsLibrary) return false;
  const validTargets = selectedAgents.filter((id) => (group.agents ?? []).includes(id));
  return validTargets.length > 0;
}

export interface BatchAddOutcome {
  name: string;
  ok: boolean;
  error?: string;
}

export function summarizeBatchAddResults(outcomes: BatchAddOutcome[]): {
  kind: "ok" | "err";
  okCount: number;
  failed: BatchAddOutcome[];
  detail: string;
} {
  const failed = outcomes.filter((o) => !o.ok);
  const okCount = outcomes.length - failed.length;
  if (failed.length === 0) {
    return {
      kind: "ok",
      okCount,
      failed,
      detail: `${okCount}/${outcomes.length}`,
    };
  }
  const summary = failed.map((f) => (f.error ? `${f.name}: ${f.error}` : f.name)).join("；");
  return {
    kind: "err",
    okCount,
    failed,
    detail: summary,
  };
}
