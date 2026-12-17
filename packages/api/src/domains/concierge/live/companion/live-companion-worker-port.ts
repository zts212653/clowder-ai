import { isProviderSemanticEvent } from '@cat-cafe/shared';
import type { AgentAdapterLiveRuntime } from '@clowder-ai/agent-contract';
import type {
  LiveProviderInputOutcome,
  PreparedProviderRequestV1,
  ProviderRequestGenerationCommitV1,
} from '../../../cats/services/types.js';
import { deferred, record } from '../live-call-async.js';
import { type LiveRunPort, LiveStartupCancelledError } from './live-native-port.js';

const LIVE_CONTEXT_TRIGGER =
  'The Host attached source-linked context at its original trust level. Continue this call; this is not a new user request.';

type Scope = { hostSessionId: string; nativeSessionId: string };
type Evidence = Pick<PreparedProviderRequestV1, 'runtime' | 'tools'> & {
  prepare?: (request: PreparedProviderRequestV1) => Promise<ProviderRequestGenerationCommitV1>;
  outcome?: (receipt: LiveProviderInputOutcome) => Promise<void>;
};

/** An admitted adapter holds its duplex attachment while its Worker owns the call. */
export function createLiveCompanionWorkerPort(
  call: LiveRunPort,
  scope: Scope,
  signal: AbortSignal,
  evidence: Evidence,
): AgentAdapterLiveRuntime {
  const ready = deferred<void>();
  const receipts = new Map<string, ProviderRequestGenerationCommitV1>();
  let startAuthorized = false;
  let attached = false;
  let active = false;
  const matchesBinding = (binding: Scope) =>
    binding.hostSessionId === scope.hostSessionId && binding.nativeSessionId === scope.nativeSessionId;

  return {
    async authorizeStart(binding) {
      if (startAuthorized || !matchesBinding(binding)) throw new Error('Live Worker binding unavailable');
      if (signal.aborted || call.startupSignal?.reason instanceof LiveStartupCancelledError) return false;
      call.startupSignal?.throwIfAborted();
      startAuthorized = true;
      return true;
    },
    async attachAndHold(binding, client) {
      signal.throwIfAborted();
      call.startupSignal?.throwIfAborted();
      if (!startAuthorized || attached || !matchesBinding(binding)) throw new Error('Live Worker binding unavailable');

      attached = true;
      active = true;
      try {
        await call.ready(scope.nativeSessionId, client);
        ready.resolve();
        // The execution RPC keeps the Worker's callbacks alive until this method settles.
        await call.finished;
      } catch (error) {
        const failure = error instanceof Error ? error : new Error('Live Worker attachment failed');
        ready.reject(failure);
        await call.fail?.(failure);
        throw error;
      } finally {
        active = false;
        const unconfirmed = [...receipts.values()];
        receipts.clear();
        for (const request of unconfirmed) {
          await evidence.outcome?.({ request, outcome: 'cancelled' }).catch(() => {});
        }
      }
    },
    async prepareInput(input) {
      if (!active || !evidence.prepare) throw new Error('Live input evidence unavailable');
      await ready.promise;
      signal.throwIfAborted();
      if (call.acceptsInput?.() === false) throw new Error('Live call ended');

      const refs = input.kind === 'text' ? [input.sourceRef] : input.sourceRefs;
      if (!input.text || refs.length === 0 || refs.length > 32 || refs.some((ref) => !ref))
        throw new Error('Invalid Live input');
      const body = input.kind === 'text' ? input.text : LIVE_CONTEXT_TRIGGER;
      const request = await evidence.prepare({
        v: 1,
        message:
          input.kind === 'text'
            ? {
                body,
                sourceRefs: [{ owner: 'message', ref: input.sourceRef }],
                injectionDecision: 'app_server_live_typed_input',
              }
            : { body, sourceRefs: [], injectionDecision: 'app_server_live_context_input' },
        nativeInstructions:
          input.kind === 'text'
            ? []
            : [
                {
                  body: input.text,
                  sourceRefs: refs.map((ref) => ({ owner: 'runtime_context', ref })),
                  injectionDecision: 'app_server_live_context',
                },
              ],
        runtime: evidence.runtime,
        tools: evidence.tools,
        providerNativeVisibility: 'unknown',
      });
      if (!active || call.acceptsInput?.() === false || signal.aborted) {
        await evidence.outcome?.({ request, outcome: 'cancelled' }).catch(() => {});
        throw new Error('Live call ended');
      }
      receipts.set(request.requestGenerationId, request);
      return {
        requestId: request.requestGenerationId,
        message: body,
        ...(input.kind === 'context' ? { applicationContext: input.text } : {}),
      };
    },
    async settleInput({ requestId, outcome, nativeTurnId }) {
      const request = receipts.get(requestId);
      if (!request || (outcome === 'accepted' && !nativeTurnId)) throw new Error('Live input receipt unavailable');
      receipts.delete(requestId);
      await evidence.outcome?.({ request, outcome, ...(nativeTurnId ? { nativeTurnId } : {}) }).catch(() => {});
    },
    async observe(message) {
      if (!active) {
        // The final close callback may already be queued when an explicit Stop detaches the call.
        if (
          attached &&
          call.startupSignal?.reason instanceof LiveStartupCancelledError &&
          message.method === 'thread/realtime/closed' &&
          record(message.params).threadId === scope.nativeSessionId
        )
          return;
        throw new Error('Live Worker binding unavailable');
      }
      await ready.promise;
      await call.observe(message);
    },
    async observeSubexecution(event) {
      if (
        !active ||
        !isProviderSemanticEvent(event) ||
        event.kind !== 'subexecution' ||
        event.rootExecutionId !== scope.nativeSessionId
      )
        throw new Error('Live Worker binding unavailable');
      await ready.promise;
      if (!active) return;
      await call.observeSubexecution?.(event);
    },
    async atSafeBoundary(kind, activeNativeTurn) {
      // Stop still consumes the exact terminal notification, whose boundary cannot submit new input.
      if (signal.aborted || call.startupSignal?.aborted) return;
      if (attached && !active) return;
      if (!active) throw new Error('Live Worker binding unavailable');
      await ready.promise;
      if (!active || signal.aborted || call.startupSignal?.aborted) return;
      if (call.hasPendingInboxWake?.() === false) return;
      if (
        kind === 'idle' &&
        activeNativeTurn &&
        !call.hasPendingPageResultWake?.() &&
        !call.hasPendingOwnerVoiceWake?.()
      )
        return;
      await call.onSafeBoundary?.(kind);
    },
  };
}
