import { AsyncLocalStorage } from 'node:async_hooks';
import type { StateDomain, StateOperation, StateWorkerTiming } from '../state-worker/protocol.js';
import {
  type StatePhase,
  type StatePhaseRecord,
  type StateRequestRecord,
  type StateTransactionRecord,
  type StateWorkTrace,
  stateClock,
} from './state-work-records.js';

const context = new AsyncLocalStorage<{
  trace: StateWorkTrace;
  transaction?: StateTransactionRecord;
  disabled?: boolean;
}>();
/** Diagnostic faults must never change a business operation or its settlement. */
export function stateDiagnostic<T>(work: () => T): T | undefined {
  try {
    return work();
  } catch {
    return undefined;
  }
}
export const withStateWork = <T>(trace: StateWorkTrace, work: () => T): T =>
  context.getStore()?.trace === trace ? work() : context.run({ trace }, work);

export function withStateTransaction<T>(domain: StateDomain, work: () => Promise<T>): Promise<T> {
  const current = context.getStore();
  if (!current) return work();
  const transaction = stateDiagnostic(() => current.trace.transaction(domain, current.transaction?.index));
  return context.run({ trace: current.trace, transaction, disabled: !transaction }, work);
}

export function stateTransactionPoint(
  point: 'predecessorReleasedMs' | 'acquiredMs' | 'releasedMs',
  absolute?: number,
): void {
  const current = context.getStore();
  if (!current?.transaction) return;
  stateDiagnostic(() => {
    const value = current.trace.point(absolute);
    if (value !== undefined && current.transaction) current.transaction[point] = value;
  });
}
export const hasStateTransaction = (): boolean => context.getStore()?.transaction !== undefined;
export function stateTransactionStatus(status: 'ok' | 'failed'): void {
  const tx = context.getStore()?.transaction;
  if (!tx) return;
  stateDiagnostic(() => {
    tx.status = status;
  });
}

export function statePhase<T>(phase: StatePhase, work: () => Promise<T>): Promise<T> {
  const current = context.getStore();
  if (!current?.transaction) return work();
  return measuredPhase(current, phase, work);
}
async function measuredPhase<T>(
  current: NonNullable<ReturnType<typeof context.getStore>>,
  phase: StatePhase,
  work: () => Promise<T>,
): Promise<T> {
  const record = stateDiagnostic(() => {
    const startedMs = current.trace.point();
    if (startedMs === undefined) return;
    const record: StatePhaseRecord = { startedMs, status: 'pending' };
    if (current.transaction) current.transaction.phases[phase] = record;
    return record;
  });
  try {
    const value = await work();
    stateDiagnostic(() => {
      if (record) record.status = 'ok';
    });
    return value;
  } catch (error) {
    stateDiagnostic(() => {
      if (record) record.status = 'failed';
    });
    throw error;
  } finally {
    stateDiagnostic(() => {
      if (record) record.finishedMs = current.trace.point();
    });
  }
}

export function stateRequest(operation: StateOperation) {
  const current = context.getStore();
  if (!current) return undefined;
  if (current.disabled) {
    stateDiagnostic(() => current.trace.omitRequest());
    return undefined;
  }
  const record = stateDiagnostic(() => current.trace.request(operation, current.transaction?.index));
  if (!record) return undefined;
  // Capture this request's context now. Worker callbacks execute outside this ALS chain.
  return {
    finish(status: Exclude<StateRequestRecord['status'], 'pending'>, timing?: StateWorkerTiming): void {
      stateDiagnostic(() => {
        record.status = status;
        const received = stateClock();
        record.settledMs = current.trace.point(received);
        if (status !== 'ok' && status !== 'error') return;
        record.receivedMs = record.settledMs;
        record.workerClock = 'unknown';
        if (!timing || received === undefined) return;
        const started = current.trace.point(timing.started);
        if (
          !Number.isFinite(timing.started) ||
          !Number.isFinite(timing.finished) ||
          started === undefined ||
          started < record.sentMs ||
          timing.finished < timing.started ||
          timing.finished > received
        ) {
          record.workerClock = 'incomparable';
          return;
        }
        record.workerClock = 'comparable';
        record.workerStartedMs = started;
        record.workerFinishedMs = current.trace.point(timing.finished);
      });
    },
  };
}
