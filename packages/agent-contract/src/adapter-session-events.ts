import { isProviderSemanticEvent, type ProviderSubexecutionSemanticEvent } from '@cat-cafe/shared';
import { z } from 'zod';

const id = z.string().trim().min(1).max(512);
const observationTime = z.number().finite().nonnegative();

export const agentAdapterCompactionSchema = z.strictObject({
  eventId: id,
  runtimeSessionId: id,
  evidenceRef: z.string().trim().min(1).max(2048),
});

export const agentAdapterDiagnosticsSchema = z.strictObject({
  timeoutDiagnostics: z
    .strictObject({
      silenceDurationMs: observationTime,
      processAlive: z.boolean(),
      lastEventType: id.optional(),
      firstEventAt: observationTime.optional(),
      lastEventAt: observationTime.optional(),
      cliSessionId: id.optional(),
    })
    .optional(),
  cancellationDiagnostics: z
    .strictObject({
      localWaitCancelled: z.literal(true),
      remoteTermination: z.literal('unconfirmed'),
      remoteExecution: z.strictObject({ kind: z.enum(['a2a_task', 'antigravity_cascade']), id }),
    })
    .optional(),
  upstreamError: z
    .strictObject({
      kind: z.enum(['capacity', 'network', 'stream_interrupted', 'invalid_tool_call', 'unknown']),
      transient: z.boolean(),
      rawReason: z.string().max(8192),
    })
    .optional(),
  requiredToolsUnavailable: z
    .strictObject({
      code: z.literal('required_tools_unavailable'),
      missingTools: z.array(id).min(1).max(256),
    })
    .optional(),
});

export const agentAdapterExtendedEvents = [
  z.strictObject({ type: z.literal('agent_loop') }),
  z.strictObject({ type: z.literal('thinking'), text: z.string().max(65536) }),
  z.strictObject({ type: z.literal('compaction_observed'), observation: agentAdapterCompactionSchema }),
  z.strictObject({
    type: z.literal('subexecution'),
    event: z.custom<ProviderSubexecutionSemanticEvent>(
      (value) => isProviderSemanticEvent(value) && value.kind === 'subexecution',
    ),
  }),
  z.strictObject({
    type: z.literal('file_result_evidence'),
    callId: id,
    name: id,
    evidence: z.strictObject({ kind: z.literal('claude-post-tool-result'), absolutePath: z.string().min(1).max(4096) }),
  }),
  z.strictObject({
    type: z.literal('mcp_status'),
    servers: z
      .array(
        z.strictObject({
          name: id,
          status: z.enum(['connected', 'pending', 'failed', 'disabled', 'needs-auth']),
        }),
      )
      .max(128),
  }),
  z.strictObject({ type: z.literal('diagnostics'), diagnostics: agentAdapterDiagnosticsSchema }),
  z.strictObject({ type: z.literal('recall_input_update'), callId: id, name: id, input: z.record(z.unknown()) }),
] as const;

export type AgentAdapterExtendedEvent = z.infer<(typeof agentAdapterExtendedEvents)[number]>;
