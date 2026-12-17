import { isDeepStrictEqual } from 'node:util';
import { REVIEWED_MCP_SHA256 } from './reviewed-tool-pin.js';
import { digestGovernanceValue } from './tool-governance-bootstrap.js';
import {
  type FamilyToolDefinition,
  type McpSurfaceSnapshotEntry,
  projectMcpSurfaceEntries,
} from './tool-governance-snapshot.js';

// The only stored copy of these non-executable protocol records is in the existing governance snapshot.
// A new bundle or protocol requires a fresh paired export and review of BOTH pins.
const surfaceDigest: string = 'sha256:8b7908d5943aa8fe7099bc532fec10f5235fff7e7da04402b817c3c1b1952b7e';

export function reviewedSurfaceDigest(entries: readonly McpSurfaceSnapshotEntry[]): string {
  return digestGovernanceValue({ bundle: REVIEWED_MCP_SHA256, entries });
}

function uniqueNames(tools: readonly { name: string }[], hostNames: readonly string[]) {
  const names = new Set(hostNames);
  for (const { name } of tools) {
    if (!name || names.has(name)) throw new Error(`Duplicate or empty reviewed tool: ${name}`);
    names.add(name);
  }
}

/** Only called by the release exporter on the actual digest-verified module. */
export function projectReviewedTools(definitions: readonly FamilyToolDefinition[]): McpSurfaceSnapshotEntry[] {
  uniqueNames(definitions, []);
  return projectMcpSurfaceEntries(definitions, (definition) => {
    if (typeof definition.handler !== 'function' || definition.handler !== definition.implementation.run) {
      throw new Error(`Invalid reviewed tool binding: ${definition.name}`);
    }
    return {
      implementationRef: `bundle:sha256:${REVIEWED_MCP_SHA256}#${definition.name}`,
      protectedImplementationDigest: `sha256:${REVIEWED_MCP_SHA256}`,
    };
  });
}

export function verifyReviewedTools(entries: readonly McpSurfaceSnapshotEntry[], hostNames: readonly string[]) {
  uniqueNames(entries, hostNames);
  if (!entries.length || reviewedSurfaceDigest(entries) !== surfaceDigest) {
    throw new Error('Reviewed MCP protocol digest mismatch. Check the paired release export.');
  }
}

// This route permits ownership transfers only. New tools and policy or schema changes need independent review.
export function assertReviewedTransfer(
  entries: readonly McpSurfaceSnapshotEntry[],
  previous: readonly McpSurfaceSnapshotEntry[],
) {
  const byName = new Map(previous.map((tool) => [tool.name, tool]));
  for (const tool of entries) {
    const before = byName.get(tool.name);
    if (!before) throw new Error(`Unprotected reviewed tool: ${tool.name}`);
    const expected = {
      ...before,
      implementationRef: tool.implementationRef,
      protectedImplementationDigest: tool.protectedImplementationDigest,
      description: tool.description,
      descriptionDigest: tool.descriptionDigest,
      descriptionCharacters: tool.descriptionCharacters,
      descriptionTokensCl100kBase: tool.descriptionTokensCl100kBase,
    };
    if (!isDeepStrictEqual(expected, tool)) throw new Error(`Reviewed protocol drift: ${tool.name}`);
  }
}
