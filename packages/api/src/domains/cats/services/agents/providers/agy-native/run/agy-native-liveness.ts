import type { NativeExecutionSilence, NativeExecutionStepObservation } from '@cat-cafe/shared';
import type { LivenessWarningEvent } from '../../../../../../../utils/ProcessLivenessProbe.js';
import type { AuditContext } from '../../../../types.js';
import type { AgyStreamJsonEvent } from '../../agy-stream-json-parser.js';

type ActiveOwner = Pick<AuditContext, 'threadId' | 'catId' | 'invocationId'>;

const observations = new Map<string, { owner: ActiveOwner; warning: NativeExecutionSilence }>();

export function recordAgyNativeSilence(owner: ActiveOwner, warning: NativeExecutionSilence): void {
  observations.set(owner.invocationId, { owner, warning });
}

export function clearAgyNativeSilence(owner: ActiveOwner): void {
  if (observations.get(owner.invocationId)?.owner === owner) observations.delete(owner.invocationId);
}

export function readAgyNativeSilence(
  threadId: string,
  catId: string,
  invocationId: string,
): NativeExecutionSilence | undefined {
  const entry = observations.get(invocationId);
  return entry?.owner.threadId === threadId && entry.owner.catId === catId ? entry.warning : undefined;
}

/** Keeps the socket diagnostic and the active-execution snapshot in agreement. */
export class AgyInvocationLiveness {
  private lastEventType: string | undefined;
  private lastStep: NativeExecutionStepObservation | undefined;
  private lastRecoveredActivity = 0;

  constructor(private readonly owner: ActiveOwner | undefined) {}

  clear(): void {
    if (this.owner) clearAgyNativeSilence(this.owner);
  }

  transportEvent(type: string): void {
    this.lastEventType = type;
  }

  step(event: Extract<AgyStreamJsonEvent, { kind: 'step' }>): void {
    this.clear();
    this.lastStep = {
      stepIndex: event.stepIndex,
      stepType: event.stepType,
      toolName: event.toolName,
      state: event.state,
      firstObservedAt: this.lastStep?.stepIndex === event.stepIndex ? this.lastStep.firstObservedAt : Date.now(),
    };
  }

  recoveredActivity(): void {
    this.lastRecoveredActivity = Date.now();
    this.clear();
  }

  warning(
    event: LivenessWarningEvent,
    timestamp: number,
  ): LivenessWarningEvent & {
    lastNativeStep?: NativeExecutionStepObservation;
  } {
    const lastNativeStep = this.lastStep;
    if (!lastNativeStep) return event;
    const wireSince = event.lastEventAt ?? timestamp - event.silenceDurationMs;
    const since = Math.max(wireSince, this.lastRecoveredActivity);
    if (this.owner) {
      recordAgyNativeSilence(this.owner, { level: event.level, since, observedAt: timestamp, lastNativeStep });
    }
    return {
      ...event,
      ...(this.lastEventType === 'step_update' && event.lastEventType == null ? { lastEventType: 'step_update' } : {}),
      ...(since > wireSince ? { lastEventAt: since, silenceDurationMs: Math.max(0, timestamp - since) } : {}),
      lastNativeStep,
    };
  }
}
