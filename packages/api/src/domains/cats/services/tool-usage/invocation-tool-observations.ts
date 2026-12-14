import { isRecallResultStatus, parseExpansionFunnelMeta } from '@cat-cafe/shared';
import { z } from 'zod';
import type { ToolEvent } from './event-log-types.js';
import { parseShellReadPaths } from './shell-read-paths.js';

const text = z.string().optional().catch(undefined);
const observedInput = z.object({
  query: text,
  mode: text,
  scope: text,
  file_path: text,
  path: text,
  threadId: text,
  sessionId: text,
  invocationId: text,
});
const reference = z.object({
  anchor: z.string(),
  rank: z.number().int().nonnegative(),
  sourcePath: text,
  docKind: text,
  threadId: text,
  sessionId: text,
  invocationId: text,
  passageId: text,
});
const relation = z.object({ from: z.string(), to: z.string(), relation: z.string() });
const observedResult = z.object({
  resultCount: z.number().int().nonnegative().optional().catch(undefined),
  resultStatus: text,
  selectedAnchor: text,
  centerAnchor: text,
  _toolUseId: text,
  _resultMerged: z.literal(true).optional().catch(undefined),
  _f200HasPrivateHits: z.literal(true).optional().catch(undefined),
  _f200Candidates: z.array(z.unknown()).optional().catch(undefined),
  _f200Edges: z.array(z.unknown()).optional().catch(undefined),
  expansionFunnel: z.unknown().optional(),
});
const shellSearch = /grep|rg |ripgrep/i;

/** Project existing diagnostic records without carrying raw commands or tool bodies. */
export function projectInvocationToolObservations(
  scope: { threadId: string; invocationId: string; catId: string },
  events: readonly ToolEvent[],
) {
  return events.flatMap(({ threadId, invocationId, catId, toolName, timestamp, turnIndex, status, summary }) => {
    if (threadId !== scope.threadId || invocationId !== scope.invocationId || catId !== scope.catId) return [];
    const details = summary ?? {};
    const { file_path: filePath, ...input } = observedInput.parse(details);
    const result = observedResult.parse(details);
    const references = result._f200Candidates?.flatMap((item) => {
      const candidate = reference.safeParse(item);
      return candidate.success ? [candidate.data] : [];
    });
    const relations = result._f200Edges?.flatMap((item) => {
      const edge = relation.safeParse(item);
      return edge.success ? [edge.data] : [];
    });
    const expansion = parseExpansionFunnelMeta(result.expansionFunnel);
    const command = 'command' in details && typeof details.command === 'string' ? details.command : undefined;
    const selectedAnchor = result.selectedAnchor || result.centerAnchor;
    return [
      {
        toolName,
        timestamp,
        turnIndex,
        status,
        toolUseId: result._toolUseId,
        input: { ...input, filePath },
        result: {
          count: result.resultCount,
          status: isRecallResultStatus(result.resultStatus) ? result.resultStatus : undefined,
          selectedAnchor,
          merged: result._resultMerged,
          redacted: result._f200HasPrivateHits,
          references,
          relations,
          expansion: expansion ? { ...expansion } : undefined,
        },
        ...(toolName === 'command_execution' && command ? { readPaths: parseShellReadPaths(command) } : {}),
        ...(toolName === 'Bash' && command && shellSearch.test(command) ? { searchCommand: true as const } : {}),
      },
    ];
  });
}
