/** Internal / unstable session contract (#1647). */
import type { CliDiagnostics, ProviderOutputMessage, RichMediaGalleryBlock } from '@cat-cafe/shared';
import type { AgentAdapterExtendedEvent } from '@clowder-ai/agent-contract';
import type * as Service from '../../types.js';
import type { ServedModelFacts } from './served-model.js';
export type Support = 'supported' | 'unsupported';
export interface McpServerDescriptor {
  name: string;
  [k: string]: unknown;
}

export type HostSessionId = string;

export type HostInvocationId = string;
type ExecutionPreferences = Pick<
  NonNullable<Service.AgentServiceOptions['executionPreferences']>,
  'model' | 'effort' | 'carrier' | 'workspaceWriteApproval'
>;

export interface AgentSessionCapabilities {
  input: Support;
  steer?: Support;
  inputReadReceipt: Support;
  inputCompletionReceipt?: Support;
  inspectInput: Support;
  cancelTurn: Support;
  compact: Support;
  observesCompaction: boolean;

  continuityEvidence: 'pre_send' | 'none';
}

export interface AgentSessionProvider {
  readonly revalidateInstructions?: boolean;
  readonly restoresHistoryOnIdentityChange?: boolean;
  /** A Host adapter can load and verify the requested exact session before sending any input. */
  readonly checksExactResumeBeforeInput?: boolean;
  requiresExactSavedResume?(options: Service.AgentServiceOptions): boolean;
  readonly usesSessionInstructions?: boolean;
  readonly usesExecutionPreferences?: boolean;
  requiresReopenForExecutionPreferences?(
    previous: ExecutionPreferences | undefined,
    next: ExecutionPreferences | undefined,
  ): boolean;
  openSession(input: OpenSessionInput, signal: AbortSignal): Promise<OpenSessionResult>;
  startTurn(sessionId: HostSessionId, input: TurnInput, signal: AbortSignal): Promise<StartTurnResult>;
  input(sessionId: HostSessionId, expected: TurnRef, message: SupplementInput): Promise<InputResult>;
  inspectInput?(
    sessionId: HostSessionId,
    expected: TurnRef,
    deliveryId: string,
  ): Promise<'accepted' | 'not_accepted' | 'unknown'>;
  cancelTurn(sessionId: HostSessionId, expected: TurnRef, reason: string): Promise<CancelResult>;
  compact?(sessionId: HostSessionId, opts: CompactOptions): Promise<CompactResult>;
  release(
    sessionId: HostSessionId,
    reason: string,
  ): Promise<{ ok: true } | { ok: false; code: 'unsupported' | 'failed'; reason: string }>;
  capabilities(sessionId: HostSessionId): AgentSessionCapabilities;
}

export interface OpenSessionInput {
  /** Host-admitted account snapshot. It is never a Worker parameter. */
  executionAccount?: Service.AgentServiceOptions['executionAccount'];
  sessionId: HostSessionId;
  hostOptions?: Service.AgentServiceOptions;
  resume?: { nativeSessionId: string; onUnavailable: 'fail' | 'start_new' };
  instructions: string;
  model?: string;
  config?: Record<string, unknown>;
  cwd: string;
}

export type OpenSessionResult =
  | {
      ok: true;
      binding: NativeBinding;
      resumeFallback?: { previousSessionId: string; reason: 'stale' | 'unverifiable' | 'unavailable' };
    }
  | {
      ok: false;
      code: 'resume_unavailable' | 'resume_requires_history' | 'session_busy' | 'failed';
      reason: string;
      identityStatus?: Service.AgentMessage['resumeIdentityStatus'];
    };

export type NativeBinding = { state: 'bound'; nativeSessionId: string } | { state: 'pending_first_input' };

export interface TurnRef {
  invocationId: HostInvocationId;
  nativeTurnId?: string;
}

export interface TurnInput {
  /** Host-owned only: never serialize or expose to plugin code. */
  hostOptions?: Service.AgentServiceOptions;
  invocation: {
    invocationId: HostInvocationId;

    callbackEnv: Record<string, string>;

    mcpServers: McpServerDescriptor[];
    toolExecutionPolicy?: Service.ToolExecutionPolicy;
    requiredTools?: readonly string[];
  };
  prompt: PromptSource;
  deliveryId?: string;
  images?: readonly string[];
}

export type PromptSource =
  | { kind: 'frozen'; text: string }
  | ({ kind: 'deferred' } & Service.ProviderContinuityPreflight);

export type PreSendFacts = Parameters<Service.ProviderContinuityPreflight['settle']>[0];

/** A Host session failure whose code and public message survive the bridge. */
export class SessionFailure extends Error {
  constructor(
    readonly code: string,
    reason?: string,
    readonly resumeIdentityStatus?: Service.AgentMessage['resumeIdentityStatus'],
  ) {
    super(reason ?? code);
  }
}

/** Host proof that the exact turn can no longer launch its native provider. */
export class HostProviderLaunchRejected extends Error {}

export type StartTurnResult =
  | { ok: true; turn: TurnRef; events: AsyncIterable<AgentSessionEvent>; initialInputRead?: Promise<number> }
  | { ok: false; code: 'busy' | 'session_unavailable' | 'failed'; reason?: string };

export interface SupplementInput {
  text: string;
  images?: readonly string[];
  messageIds: readonly string[];

  deliveryId: string;
  force?: true;
}

export type InputResult =
  | { status: 'accepted' }
  | { status: 'unsupported' }
  | { status: 'rejected'; reason: 'invalid_input' | 'provider_rejected' }
  | { status: 'turn_ended' }
  | { status: 'unknown' };

export type CancelResult = { ok: true } | { ok: false; code: 'unsupported' | 'turn_ended' | 'failed' };

export interface CompactOptions {
  invocationId: HostInvocationId;
  timeoutMs: number;
  signal: AbortSignal;

  onObserved?: (o: Service.ProviderCompactionObservation) => Promise<void>;
}

export type CompactResult =
  | { status: 'completed'; observation: Service.ProviderCompactionObservation }
  | { status: 'accepted' }
  | { status: 'unsupported' }
  | { status: 'busy' }
  | { status: 'session_unavailable' }
  | { status: 'failed'; reason: string; observed?: Service.ProviderCompactionObservation };

export type SessionEvent = { scope: 'session'; sessionId: HostSessionId; seq: number; nativeTurnRef?: string } & (
  | {
      type: 'native_bound';
      nativeSessionId: string;
      nativeSessionBinding?: Service.AgentMessage['nativeSessionBinding'];
      ephemeralSession?: boolean;
    }
  | { type: 'continuity'; evidence: Service.ProviderContinuityEvidence }
  | {
      type: 'compaction_observed';
      observation: Service.ProviderCompactionObservation;
      adapterAttested?: true;
    }
  | { type: 'context'; usage?: Service.TokenUsage; windowTokens?: number; model?: string }
);

export type TurnEvent = { scope: 'turn'; sessionId: HostSessionId; turn: TurnRef; seq: number } & (
  | {
      type: 'output';
      text: string;

      textMode: 'append' | 'replace';

      message?: Omit<ProviderOutputMessage, 'provider' | 'runtimeSessionId' | 'turnId' | 'channel'> & {
        channel?: 'final' | 'commentary' | 'unknown';
      };
      hostOutput?: Service.AgentMessage['hostOutput'];
      nativeSignatureSuffix?: string;
    }
  | {
      type: 'tool_call';
      callId?: string;
      name?: string;
      input?: unknown;
      source?: Service.AgentMessage['toolSource'];
      rawPayload?: Service.AgentMessage['toolRawPayload'];
    }
  | {
      type: 'tool_result';
      callId?: string;
      errorCode?: Service.AgentMessage['toolResultErrorCode'];
      name?: string;
      status: 'ok' | 'error' | 'unknown';
      output?: unknown;
      input?: unknown;
      source?: Service.AgentMessage['toolSource'];
      rawPayload?: Service.AgentMessage['toolRawPayload'];
    }
  | { type: 'provider_summary'; text: string }
  | { type: 'native_generated_image'; block: RichMediaGalleryBlock }
  | { type: 'status'; phase?: string; detail?: string }
  | { type: 'system_info' | 'provider_signal' | 'liveness_signal' | 'agent_loop'; content?: string }
  | {
      type: 'handoff';
      content?: string;
      targetCatId?: Service.AgentMessage['targetCatId'];
      routing?: Service.AgentMessage['routing'];
    }
  | { type: 'input_read'; deliveryId: string }
  | { type: 'input_completion'; deliveryId: string; completed: boolean }
  | Exclude<AgentAdapterExtendedEvent, { type: 'compaction_observed' | 'agent_loop' }>
  | {
      type: 'error';
      code: string;
      message: string;
      disposition: 'transient' | 'terminal';
      cliDiagnostics?: CliDiagnostics;
    }
  | {
      type: 'done';
      outcome: 'completed' | 'cancelled' | 'failed';
      errorCode?: string;
      providerTeardown?: Service.AgentMessage['providerTeardown'];
    }
);

export type AgentSessionEvent = (SessionEvent | TurnEvent) & {
  /** Usage belongs to this emitted message, never to the cached session context. */
  messageUsage?: Service.TokenUsage;
  /** Terminal facts issued by the trusted native Host, never accepted from Worker wire. */
  nativeServedModel?: ServedModelFacts;
};
