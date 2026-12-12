import type { SessionRecord } from '@cat-cafe/shared';
import type { AgentContextCapability } from '../../types.js';
import type { AuthoritativeCompactionEvent } from './ContextEpochOwner.js';

export type AuthoritativeCompactionEventSource =
  | 'claude_compact_boundary'
  | 'claude_precompact_hook'
  /**
   * F296 B4b: a `contextCompaction` thread item observed on the Codex
   * app-server wire. Admitted only because Gate 0 (2026-08-20, codex-cli
   * 0.147.0) dynamically observed the item, its `(threadId, turnId, item.id)`
   * envelope coordinates, and a consumable window before the next `turn/start`.
   */
  | 'codex_app_server_context_compaction'
  /** Fixed AGY 1.3.5 /compact and post-compaction request wire qualification (F325). */
  | 'agy_native_checkpoint'
  | 'adapter_native_checkpoint';

export type AuthoritativeCompactionSupport =
  | { readonly status: 'supported'; readonly eventSource: AuthoritativeCompactionEventSource }
  | {
      readonly status: 'unsupported';
      readonly reason:
        | 'typed_event_unroutable'
        | 'carrier_event_delivery_unproven'
        | 'hook_authentication_unavailable'
        | 'hook_carrier_unavailable'
        | 'hook_invocation_attestation_unavailable';
    };

function resolveClaudeHookSupport(input: {
  eventSource: AuthoritativeCompactionEventSource;
  hookAuthenticationReady: boolean;
  hookCarrierReady: boolean;
  hookInvocationAttested: boolean;
}): AuthoritativeCompactionSupport {
  if (!input.hookAuthenticationReady) {
    return { status: 'unsupported', reason: 'hook_authentication_unavailable' };
  }
  if (!input.hookCarrierReady) {
    return { status: 'unsupported', reason: 'hook_carrier_unavailable' };
  }
  if (!input.hookInvocationAttested) {
    return { status: 'unsupported', reason: 'hook_invocation_attestation_unavailable' };
  }
  return { status: 'supported', eventSource: input.eventSource };
}

/**
 * A capability declaration is not an event route. A carrier earns epoch
 * authority by having its event delivery dynamically proven end to end, never
 * by declaring `observesCompression=true` or by appearing in a schema enum.
 *
 * The Claude print carrier (typed boundary +
 * authenticated project hook), the Claude Agent SDK carrier (typed boundary +
 * the PreCompact hook it runs in-process, F117 K2, f117-notes/phase2b-sdk-precompact)
 * and Codex app-server (F296 B4 Gate 0) qualify. AGY stream-json reports its
 * checkpoint through an observation from the verified native turn (F325).
 */
export function resolveAuthoritativeCompactionSupport(input: {
  readonly capability?: Pick<AgentContextCapability, 'provider' | 'carrier'>;
  readonly eventSource: AuthoritativeCompactionEventSource;
  /** Live readiness of the authenticated project hook that mints Claude's sequence. */
  readonly hookAuthenticationReady?: boolean;
  /** Project-local PreCompact carrier readiness for the active invocation workspace. */
  readonly hookCarrierReady?: boolean;
  /** This exact invocation has a fresh authenticated seal observation. */
  readonly hookInvocationAttested?: boolean;
  /** Attached to a declared observation from the active shipped adapter and bound native session. */
  readonly adapterAttested?: boolean;
}): AuthoritativeCompactionSupport {
  const {
    capability,
    eventSource,
    hookAuthenticationReady = false,
    hookCarrierReady = false,
    hookInvocationAttested = false,
    adapterAttested = false,
  } = input;
  if (eventSource === 'adapter_native_checkpoint' && adapterAttested) return { status: 'supported', eventSource };
  if (!capability) return { status: 'unsupported', reason: 'typed_event_unroutable' };
  if (
    capability.provider === 'anthropic' &&
    (capability.carrier === 'print_sdk' || capability.carrier === 'agent_sdk') &&
    (eventSource === 'claude_compact_boundary' || eventSource === 'claude_precompact_hook')
  ) {
    return resolveClaudeHookSupport({
      eventSource,
      hookAuthenticationReady,
      hookCarrierReady,
      hookInvocationAttested,
    });
  }
  // The app-server source is bound to the app-server carrier. A Codex
  // exec_json invocation can never route this event, and no other event source
  // can borrow the app-server's proof.
  if (eventSource === 'agy_native_checkpoint') {
    return capability.provider === 'google' && capability.carrier === 'agy_stream_json'
      ? { status: 'supported', eventSource }
      : { status: 'unsupported', reason: 'typed_event_unroutable' };
  }
  if (eventSource === 'codex_app_server_context_compaction') {
    return capability.provider === 'openai' && capability.carrier === 'app_server'
      ? { status: 'supported', eventSource }
      : { status: 'unsupported', reason: 'typed_event_unroutable' };
  }
  if (
    eventSource === 'claude_precompact_hook' &&
    capability.provider === 'anthropic' &&
    (capability.carrier === 'bg' || capability.carrier === 'interactive_pty')
  ) {
    return { status: 'unsupported', reason: 'carrier_event_delivery_unproven' };
  }
  return { status: 'unsupported', reason: 'typed_event_unroutable' };
}

/**
 * Return the sequence only when the latest authenticated hook observation was
 * minted by this invocation and still describes the record's current sequence.
 */
export function authenticatedCompactionSequenceForInvocation(
  record: Pick<SessionRecord, 'compressionCount' | 'hybridProgress' | 'compressionObservation'>,
  invocationId: string,
): number | null {
  const sequence = authenticatedCompactionSequenceFromSession(record);
  return sequence !== null && record.compressionObservation?.invocationId === invocationId ? sequence : null;
}

/** Validate that the persisted observation and current counter are one atomic fact. */
export function authenticatedCompactionSequenceFromSession(
  record: Pick<SessionRecord, 'compressionCount' | 'hybridProgress' | 'compressionObservation'>,
): number | null {
  const counterSequence = record.compressionCount ?? record.hybridProgress?.observedCount;
  const observation = record.compressionObservation;
  if (!observation || !Number.isSafeInteger(observation.sequence) || observation.sequence < 1) {
    return null;
  }
  if (counterSequence !== undefined && observation.sequence !== counterSequence) {
    return null;
  }
  return observation.sequence;
}

/**
 * The hook increments SessionRecord compression telemetry before the provider
 * emits `compact_boundary`, so both paths derive the same event id. That makes
 * hook + stream delivery a replay of one event rather than two epoch advances.
 */
export function authoritativeCompactionEventFromSession(
  record: Pick<SessionRecord, 'id' | 'cliSessionId' | 'compressionCount' | 'hybridProgress' | 'compressionObservation'>,
  eventSource: AuthoritativeCompactionEventSource,
): AuthoritativeCompactionEvent {
  const sequence = authenticatedCompactionSequenceFromSession(record);
  if (typeof sequence !== 'number' || !Number.isSafeInteger(sequence) || sequence < 1) {
    throw new Error(`authoritative_compaction_sequence_unavailable:${record.id}`);
  }
  if (!record.cliSessionId) {
    throw new Error(`authoritative_compaction_runtime_unavailable:${record.id}`);
  }
  return {
    eventId: `context-compaction:${record.id}:${sequence}`,
    runtimeSessionId: record.cliSessionId,
    evidenceRef: `${eventSource}:${record.id}:${sequence}`,
  };
}
