import { runModuleWorker } from '../../../../../../../utils/run-module-worker.js';
import type { AgyNativeBackgroundReadInput } from './agy-native-background-reader.js';
import type { AgyNativeObservedTurn, AgyNativeStreamObservation } from './agy-native-stream.js';

export type { AgyNativeBackgroundCommand } from './agy-native-background-reader.js';

/** One receipt snapshot per verified turn; transport/cancellation facts stay current. */
export function createAgyBackgroundReceiptReader(profileHome: string, multiTurn: boolean, signal?: AbortSignal) {
  let backgroundCommands: AgyNativeObservedTurn['backgroundCommands'];
  return async (observation: AgyNativeStreamObservation): Promise<AgyNativeStreamObservation> => {
    // Single-turn output is projected only at process end. Continuous input
    // needs receipts at result, then reuses them until that turn closes.
    if (!('observed' in observation) || (observation.kind === 'result' && !multiTurn)) return observation;
    const observed =
      backgroundCommands === undefined
        ? await withAgyBackgroundReceipts(observation.observed, profileHome, signal)
        : { ...observation.observed, backgroundCommands };
    backgroundCommands = observation.kind === 'turn_complete' ? undefined : (observed.backgroundCommands ?? []);
    return { ...observation, observed };
  };
}

/** Approved commands plus native launch evidence never prove a command's final result. */
export async function withAgyBackgroundReceipts(
  observed: AgyNativeObservedTurn,
  profileHome: string,
  signal?: AbortSignal,
): Promise<AgyNativeObservedTurn> {
  const pending = observed.turn.toolCalls.flatMap((call) =>
    call.toolName === 'run_command' &&
    call.state === 'ACTIVE' &&
    !call.completedOnce &&
    call.errorMessage === null &&
    typeof call.parameters.CommandLine === 'string'
      ? [{ stepIndex: call.stepIndex, command: call.parameters.CommandLine }]
      : [],
  );
  if (
    !pending.length ||
    observed.turn.anomalies.length ||
    !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(observed.sessionId)
  )
    return observed;
  try {
    const extension = import.meta.url.endsWith('.ts') ? 'ts' : 'js';
    const input: AgyNativeBackgroundReadInput = { profileHome, sessionId: observed.sessionId, pending };
    const backgroundCommands = await runModuleWorker<NonNullable<AgyNativeObservedTurn['backgroundCommands']>>({
      moduleUrl: new URL(`./agy-native-background-reader.${extension}`, import.meta.url),
      exportName: 'readAgyBackgroundReceipts',
      input,
      isolation: 'process',
      signal,
      timeoutMs: 5000,
    });
    return backgroundCommands.length ? { ...observed, backgroundCommands } : observed;
  } catch {
    // Unreadable, cancelled or timed-out evidence leaves the unconfirmed warning intact.
    return observed;
  }
}
