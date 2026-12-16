import type { CatId } from '@cat-cafe/shared';
import { estimateCostFromTokens } from '../../../../../config/model-pricing.js';
import { type AgentMessage, appendProviderSubexecutionEvent, type MessageMetadata } from '../../types.js';
import { withNativeSignatureRemoval } from '../message-output-native-finalization.js';
import { buildServedModelMismatchEvent } from './served-model.js';
import type { AgentSessionEvent } from './types.js';

export function projectSessionEvent(
  event: AgentSessionEvent,
  ctx: { catId: CatId; metadata: MessageMetadata },
): AgentMessage[] {
  const { metadata } = ctx;
  let message: Omit<AgentMessage, 'catId' | 'metadata' | 'timestamp'>;
  switch (event.type) {
    case 'native_bound':
      metadata.sessionId = event.nativeSessionId;
      message = {
        type: 'session_init',
        sessionId: event.nativeSessionId,
        nativeSessionBinding: event.nativeSessionBinding,
        ephemeralSession: event.ephemeralSession,
      };
      break;
    case 'context':
      if (Object.hasOwn(event, 'usage')) metadata.usage = event.usage;
      // A blank runtime observation is not evidence that the requested model disappeared.
      if (event.model?.trim()) metadata.model = event.model;
      return [];
    case 'continuity':
    case 'input_read':
    case 'input_completion':
      return [];
    case 'compaction_observed':
      if (!event.adapterAttested) return [];
      message = {
        type: 'status',
        content: 'thinking',
        contextCompaction: {
          eventSource: 'adapter_native_checkpoint',
          event: event.observation,
          adapterAttested: true,
        },
      };
      break;
    case 'thinking':
      message = { type: 'system_info', content: JSON.stringify({ type: 'thinking', text: event.text }) };
      break;
    case 'subexecution':
      appendProviderSubexecutionEvent(metadata, event.event);
      message = { type: 'provider_signal', semanticEvent: event.event };
      break;
    case 'diagnostics':
      Object.assign(metadata, event.diagnostics);
      return [];
    case 'file_result_evidence':
      message = {
        type: 'tool_result',
        toolUseId: event.callId,
        toolName: event.name,
        toolResultStatus: 'ok',
        fileResultEvidence: event.evidence,
      };
      break;
    case 'mcp_status':
      message = { type: 'system_info', content: JSON.stringify({ type: event.type, servers: event.servers }) };
      break;
    case 'rich_block':
    case 'native_generated_image':
      message = { type: 'system_info', content: JSON.stringify({ type: 'rich_block', block: event.block }) };
      break;
    case 'semantic':
      message = { type: 'provider_signal', semanticEvent: event.event };
      break;
    case 'native_goal_observed':
      message = { type: 'provider_signal', nativeGoalObservation: event.observation };
      break;
    case 'task_progress':
      message = {
        type: 'system_info',
        content: JSON.stringify({ type: 'task_progress', catId: ctx.catId, action: 'snapshot', tasks: event.tasks }),
      };
      break;
    case 'web_search':
      message = { type: 'system_info', content: JSON.stringify({ type: 'web_search', catId: ctx.catId, count: 1 }) };
      break;
    case 'warning':
    case 'reconnecting':
      message = {
        type: 'system_info',
        content: JSON.stringify({
          type: event.type,
          catId: ctx.catId,
          message: event.message,
          ...(event.type === 'reconnecting' && event.attempt !== undefined ? { attempt: event.attempt } : {}),
        }),
      };
      break;
    case 'recall_input_update':
      message = { type: event.type, toolUseId: event.callId, toolName: event.name, toolInput: event.input };
      break;
    case 'output':
      message = {
        type: 'text',
        content: event.text,
        textMode: event.textMode,
        ...(event.hostOutput ? { hostOutput: event.hostOutput } : {}),
      };
      if (event.message)
        message.outputMessage = {
          ...event.message,
          provider: metadata.provider,
          runtimeSessionId: metadata.sessionId,
          turnId: event.turn.nativeTurnId,
        };
      break;
    case 'tool_call':
      message = {
        type: 'tool_use',
        toolName: event.name,
        toolUseId: event.callId,
        toolSource: event.source,
        toolRawPayload: event.rawPayload,
        toolInput: projectToolInput(event.input),
      };
      break;
    case 'tool_result':
      message = {
        type: 'tool_result',
        toolName: event.name,
        toolUseId: event.callId,
        toolSource: event.source,
        toolRawPayload: event.rawPayload,
        toolResultStatus: event.status,
        ...(event.errorCode ? { toolResultErrorCode: event.errorCode } : {}),
        toolInput: projectToolInput(event.input),
        content: typeof event.output === 'string' ? event.output : JSON.stringify(event.output),
      };
      break;
    case 'provider_summary':
      message = { type: 'text', content: event.text, textMode: 'append', textSource: 'provider_summary' };
      break;
    case 'status':
      message = { type: 'status', content: event.detail ?? event.phase };
      break;
    case 'system_info':
    case 'provider_signal':
    case 'liveness_signal':
    case 'agent_loop':
      message = { type: event.type, content: event.content };
      break;
    case 'handoff':
      message = {
        type: 'a2a_handoff',
        content: event.content,
        targetCatId: event.targetCatId,
        routing: event.routing,
      };
      break;
    case 'error':
      message = { type: 'error', error: event.message, errorCode: event.code, errorDisposition: event.disposition };
      break;
    case 'done':
      message = {
        type: 'done',
        providerOutcome: event.outcome,
        ...(event.outcome !== 'completed' ? { errorCode: event.errorCode ?? event.outcome } : {}),
        ...(event.providerTeardown ? { providerTeardown: event.providerTeardown } : {}),
      };
      break;
  }
  const timestamp = Date.now();
  const projectedMetadata = {
    ...metadata,
    ...(event.type === 'error' && event.cliDiagnostics ? { cliDiagnostics: event.cliDiagnostics } : {}),
    ...(Object.hasOwn(event, 'messageUsage') ? { usage: event.messageUsage } : {}),
  };
  const servedModel = event.type === 'done' && event.outcome === 'completed' ? event.nativeServedModel : undefined;
  if (event.type === 'done' && projectedMetadata.usage)
    projectedMetadata.usage = estimateTerminalUsage(
      projectedMetadata.usage,
      servedModel?.servedModel ?? metadata.model,
    );
  const projected: AgentMessage = {
    ...message,
    catId: ctx.catId,
    metadata: projectedMetadata,
    timestamp,
  };
  if (event.type === 'output' && event.nativeSignatureSuffix)
    return [withNativeSignatureRemoval(projected, event.nativeSignatureSuffix)];
  if (event.type !== 'done' || !servedModel) return [projected];
  const { provider, carrier, eventType, ...observation } = servedModel;
  Object.assign(projectedMetadata, observation, { modelVerified: true });
  const warning =
    metadata.model &&
    buildServedModelMismatchEvent({
      catId: ctx.catId,
      requestedModel: metadata.model,
      ...observation,
      provider,
      carrier,
      eventType,
      occurredAt: timestamp,
      invocationId: event.turn.invocationId,
    });
  return warning
    ? [{ type: 'provider_signal', catId: ctx.catId, semanticEvent: warning, timestamp }, projected]
    : [projected];
}

function estimateTerminalUsage(usage: NonNullable<MessageMetadata['usage']>, model: MessageMetadata['model']) {
  const inputTokens = usage.inputTokens ?? 0;
  const outputTokens = usage.outputTokens ?? 0;
  if (usage.costUsd != null || !model || inputTokens + outputTokens === 0) return usage;
  const costUsd = estimateCostFromTokens(model, inputTokens, outputTokens, usage.cacheReadTokens);
  return costUsd == null ? usage : { ...usage, costUsd, costEstimated: true };
}

function projectToolInput(input: unknown): Record<string, unknown> | undefined {
  if (input === undefined) return undefined;
  return input !== null && typeof input === 'object' && !Array.isArray(input)
    ? (input as Record<string, unknown>)
    : { value: input };
}
