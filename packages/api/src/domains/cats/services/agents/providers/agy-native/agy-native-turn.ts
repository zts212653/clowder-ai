import type { CatId } from '@cat-cafe/shared';
import { sanitizeCliStderr } from '../../../../../../utils/sanitize-cli-stderr.js';
import type { AgentMessage, MessageMetadata } from '../../../types.js';
import type { AgyStreamJsonTurn } from '../agy-stream-json-parser.js';
import { asRecord } from './agy-native-stream-validation.js';
import { agyNativeToolIdentity, agyNativeToolResultContent } from './agy-native-tool-result.js';
import { AGY_NATIVE_MCP_TOOLS, AGY_NATIVE_TOOLS, canonicalAgyNativeFileToolName } from './agy-native-tools.js';
import type { AgyNativeObservedTurn } from './run/agy-native-stream.js';

export { type AgyNativeObservedTurn, observeAgyNativeTurn, readAgyNativeTurn } from './run/agy-native-stream.js';

const MISSING_FILE_ERROR_PREFIX =
  'declaring permissions: cortex tool view_file: convert tool call for permissions: model output error: ' +
  'invalid tool call error (invalid_args) failed to read file: stat ';

function projectToolMessages(
  catId: CatId,
  metadata: MessageMetadata,
  turn: AgyStreamJsonTurn,
  backgroundTasks: ReadonlyMap<number, string>,
): AgentMessage[] {
  return turn.toolCalls.flatMap((call) => {
    const toolUseId = `${metadata.sessionId}:${call.stepIndex}`;
    const identity = agyNativeToolIdentity(call.toolName, call.parameters);
    const backgroundTask = backgroundTasks.get(call.stepIndex);
    return [
      {
        type: 'tool_use' as const,
        catId,
        toolName: identity.toolName,
        toolUseId,
        toolInput: identity.toolInput,
        toolSource: identity.toolSource,
        metadata,
        timestamp: Date.now(),
      },
      {
        type: 'tool_result' as const,
        catId,
        toolName: identity.toolName,
        toolUseId,
        content: backgroundTask
          ? [
              call.output,
              `Native command handed off to background task ${backgroundTask}; its final result has not been reported.`,
            ]
              .filter(Boolean)
              .join('\n\n')
          : agyNativeToolResultContent(call.output, call.errorMessage, call.state === 'DONE' || call.state === 'ERROR'),
        toolResultStatus: backgroundTask
          ? ('unknown' as const)
          : call.state === 'DONE' && call.errorMessage === null
            ? ('ok' as const)
            : ('error' as const),
        metadata,
        timestamp: Date.now(),
      },
    ];
  });
}

// These keys identify the hook wire protocol, not deployment copy. Keep emitted
// and persisted refusals recognizable across deployment brand changes.
const HOST_GUARD_REFUSAL_PREFIXES = Object.keys({
  'Clowder AI native guard:': true,
  'Clowder AI native guard could not validate this tool call': true,
  'native_auth_mutation:': true,
});

const PRE_TOOL_HOOK_DENIAL_PREFIX = 'tool call denied by pre-tool hook: ';

function isAttributablePreExecutionRefusal(call: AgyStreamJsonTurn['toolCalls'][number]): boolean {
  if (call.state !== 'ERROR') return false;
  if (call.completedOnce === true) return false;
  if (call.output !== '') return false;
  if (!call.errorMessage) return false;
  const raw = call.errorMessage.trim();
  const stripped = raw.startsWith(PRE_TOOL_HOOK_DENIAL_PREFIX) ? raw.slice(PRE_TOOL_HOOK_DENIAL_PREFIX.length) : raw;
  if (HOST_GUARD_REFUSAL_PREFIXES.some((prefix) => stripped.startsWith(prefix))) return true;
  if (raw.startsWith('JSON hook "jsonhook__cat-cafe-native-effect_PreToolUse_')) return true;
  return raw === `unknown tool: ${JSON.stringify(call.toolName)} — check spelling`;
}

/** A missing file is a read observation, not evidence that another tool repaired a failure. */
function isMissingFileObservation(call: AgyStreamJsonTurn['toolCalls'][number]): boolean {
  if (canonicalAgyNativeFileToolName(call.toolName) !== 'read_file' || call.errorMessage === null || call.output)
    return false;
  const path =
    call.toolName === 'read_file' ? call.parameters.Path : (call.parameters.AbsolutePath ?? call.parameters.TargetFile);
  if (typeof path !== 'string' || !path.trim()) return false;
  // Match the observed 1.5.2 message and legacy file-not-found results exactly.
  // This diagnostic label never changes tool or carrier success.
  return (
    call.errorMessage === 'File not found' ||
    (call.toolName === 'read_file' && call.errorMessage === 'file does not exist') ||
    call.errorMessage === `${MISSING_FILE_ERROR_PREFIX}${path}: no such file or directory`
  );
}

/** Keep tool evidence, usable output and carrier outcome distinct. */
export function projectAgyNativeTurn(
  catId: CatId,
  metadata: MessageMetadata,
  observed: AgyNativeObservedTurn,
  cancelled: boolean,
  declaredNativeTools: readonly string[] = [...AGY_NATIVE_TOOLS, ...AGY_NATIVE_MCP_TOOLS],
  compactionRequested = false,
): AgentMessage[] {
  const { turn, transportError } = observed;
  const backgroundTasks = new Map(
    (observed.backgroundCommands ?? [])
      .filter((receipt) =>
        turn.toolCalls.some(
          (call) =>
            call.stepIndex === receipt.stepIndex &&
            call.toolName === 'run_command' &&
            call.state === 'ACTIVE' &&
            !call.completedOnce &&
            call.errorMessage === null,
        ),
      )
      .map((receipt) => [receipt.stepIndex, receipt.taskId]),
  );
  const retainedErrorEvidence = turn.sessionTurnCount > 1 || turn.recoveredErrorSteps.length > 0;
  const completedCompactionEvidence =
    compactionRequested &&
    typeof turn.completedCompactionStep === 'number' &&
    turn.deniedActions.length === 0 &&
    turn.unknownEvents.length === 0 &&
    !cancelled;
  // Official 1.3.5 also exits 3 after a completed /compact when result carries
  // a previous or recovered attempt's error. This is only for the proven checkpoint,
  // never ordinary work, timeout/signal, an incomplete step or a new error step.
  const retainedCompactionExit =
    completedCompactionEvidence &&
    turn.upstreamStatus === 'ERROR' &&
    retainedErrorEvidence &&
    observed.transportExit?.code === 3 &&
    observed.transportExit.signal === null;
  const transportFailed = Boolean(transportError) && !retainedCompactionExit;
  const completedCompaction = completedCompactionEvidence && !transportFailed;
  const retainedSessionError =
    turn.outcome === 'error' &&
    turn.upstreamStatus === 'ERROR' &&
    retainedErrorEvidence &&
    (typeof turn.completedResponseStep === 'number' || completedCompaction) &&
    turn.unknownEvents.length === 0 &&
    !transportFailed &&
    !cancelled;
  const outcome =
    retainedSessionError || (completedCompaction && turn.outcome === 'empty' && turn.upstreamStatus === 'SUCCESS')
      ? 'ok'
      : turn.outcome;
  const readObservations = turn.toolCalls.filter(isMissingFileObservation).map((call) => ({
    stepIndex: call.stepIndex,
    toolName: call.toolName,
    outcome: 'not_found' as const,
  }));
  metadata.sessionId = observed.sessionId;
  metadata.diagnostics = {
    ...metadata.diagnostics,
    agyNative: {
      ...asRecord(metadata.diagnostics?.agyNative),
      upstreamStatus: turn.upstreamStatus,
      outcome,
      ...(outcome === 'unconfirmed' && turn.upstreamStatus === 'ERROR'
        ? { retainedUnconfirmedError: sanitizeCliStderr(turn.upstreamError ?? turn.diagnosis).slice(0, 2000) }
        : {}),
      ...(retainedSessionError
        ? {
            upstreamOutcome: turn.outcome,
            retainedSessionError: sanitizeCliStderr(turn.upstreamError ?? turn.diagnosis).slice(0, 2000),
            completedResponseStep: turn.completedResponseStep,
            recoveredErrorSteps: turn.recoveredErrorSteps,
            ...(retainedCompactionExit
              ? { retainedCompactionExit: observed.transportExit, upstreamTransportError: transportError }
              : {}),
          }
        : {}),
      // A terminal result confirms only observed tool completion, never effect deduplication.
      toolResultsConfirmed:
        turn.stepsComplete && turn.toolCalls.every((call) => call.state === 'DONE' && call.errorMessage === null),
      backgroundCommands: [...backgroundTasks].map(([stepIndex, taskId]) => ({ stepIndex, taskId })),
      upstreamUnauthenticated:
        /\b401\b/.test(turn.upstreamError ?? '') && /\bUNAUTHENTICATED\b/.test(turn.upstreamError ?? ''),
      deniedActions: turn.deniedActions,
      sessionUsage: turn.usage,
      unknownEvents: turn.unknownEvents,
      ...(observed.unrecognizedAdvertisedTools?.length
        ? { unrecognizedAdvertisedTools: observed.unrecognizedAdvertisedTools }
        : {}),
      ...(turn.unconfirmedStepIndices?.length ? { unconfirmedStepIndices: turn.unconfirmedStepIndices } : {}),
      ...(readObservations.length ? { readObservations } : {}),
    },
  };
  if (turn.turnUsage) {
    const inputTokens = turn.turnUsage.inputTokens + turn.turnUsage.cacheReadTokens;
    metadata.usage = {
      inputTokens,
      outputTokens: turn.turnUsage.outputTokens,
      totalTokens: inputTokens + turn.turnUsage.outputTokens,
      cacheReadTokens: turn.turnUsage.cacheReadTokens,
      ...(turn.lastTurnInputTokens !== null ? { lastTurnInputTokens: turn.lastTurnInputTokens } : {}),
    };
  }
  const messages: AgentMessage[] = [
    { type: 'session_init', catId, sessionId: observed.sessionId, metadata, timestamp: Date.now() },
    ...projectToolMessages(catId, metadata, turn, backgroundTasks),
  ];
  const incompleteTools = turn.toolCalls.filter(
    (call) => call.state !== 'DONE' && call.state !== 'ERROR' && !backgroundTasks.has(call.stepIndex),
  );
  if (incompleteTools.length) {
    messages.push({
      type: 'system_info',
      catId,
      timestamp: Date.now(),
      semanticEvent: {
        v: 1,
        id: `${observed.sessionId}:unconfirmed-tools`,
        kind: 'warning',
        occurredAt: Date.now(),
        provenance: { provider: 'google', carrier: 'native', nativeType: 'result' },
        category: 'warning',
        severity: 'warning',
        message: `Native tool results unconfirmed at turn end: ${incompleteTools.map((call) => call.toolName).join(', ')}`,
      },
    });
  }
  const tools = new Set(declaredNativeTools.map(canonicalAgyNativeFileToolName));
  if (turn.unconfirmedStepIndices?.length) {
    messages.push({
      type: 'system_info',
      catId,
      timestamp: Date.now(),
      semanticEvent: {
        v: 1,
        id: `${observed.sessionId}:unidentified-steps`,
        kind: 'warning',
        occurredAt: Date.now(),
        provenance: { provider: 'google', carrier: 'native', nativeType: 'step_update' },
        category: 'warning',
        severity: 'warning',
        message: `Native 步骤身份未确认（${turn.unconfirmedStepIndices.join(', ')}）；不据此确认工具结果或自动恢复。`,
      },
    });
  }
  // Only an attributable pre-execution guard/dispatcher refusal (terminal ERROR,
  // never DONE, empty output, and explicit guard/unknown-tool refusal reason) is
  // exempted as a handled non-execution; ordinary tool errors or DONE steps that
  // retain an earlier errorMessage still fail closed with AGY_UNEXPECTED_TOOL.
  const unexpectedTool = turn.toolCalls.find(
    (call) => !tools.has(canonicalAgyNativeFileToolName(call.toolName)) && !isAttributablePreExecutionRefusal(call),
  );
  if (turn.finalText) {
    messages.push({ type: 'text', catId, content: turn.finalText, metadata, timestamp: Date.now() });
  }
  // A tool failure is an observation for the model, not a failed carrier turn.
  // Completion does not certify tool success. A retained session error is
  // normalized only with matching current DONE evidence and a clean transport.
  if ((outcome === 'ok' || outcome === 'unconfirmed') && !transportFailed && !cancelled && !unexpectedTool) {
    messages.push({ type: 'done', catId, metadata, timestamp: Date.now() });
    return messages;
  }
  const errorCode = cancelled
    ? 'AGY_CANCELLED'
    : turn.outcome === 'denied'
      ? 'AGY_PERMISSION_DENIED'
      : unexpectedTool
        ? 'AGY_UNEXPECTED_TOOL'
        : 'AGY_NATIVE_FAILED';
  if (!cancelled && observed.cliDiagnostics) metadata.cliDiagnostics = observed.cliDiagnostics;
  messages.push({
    type: 'error',
    catId,
    errorCode,
    error: cancelled
      ? 'AGY native turn was cancelled before its terminal result'
      : unexpectedTool
        ? `AGY emitted undeclared native tool ${unexpectedTool.toolName}`
        : errorCode === 'AGY_NATIVE_FAILED' && metadata.cliDiagnostics?.reasonCode
          ? metadata.cliDiagnostics.publicSummary
          : (transportError ?? turn.diagnosis),
    metadata,
    timestamp: Date.now(),
  });
  messages.push({ type: 'done', catId, errorCode, metadata, timestamp: Date.now() });
  return messages;
}
