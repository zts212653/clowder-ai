'use client';

import { useEffect, useState } from 'react';
import { selectSameTargetExecutionSignature, subscribeTargetStoppingEvent } from '@/lib/target-stop-event';
import { useActiveExecutionStore } from '@/stores/activeExecutionStore';
import { apiFetch } from '@/utils/api-client';

const STOPPING_POLL_MS = 300;
const TERMINAL_DENIED_STATUSES = new Set([401, 403, 404]);
const SOCKET_RECONNECTED_EVENT = 'cat-cafe:socket-reconnected';

export type RepeatKind = 'unknown' | 'not_accepted' | 'incomplete';
export type RepeatReadiness = 'checking' | 'stopping' | 'ready' | 'unavailable';

interface RoutingTargetStatusPayload {
  status?: unknown;
  canRepeat?: unknown;
  stopping?: unknown;
}

function isTargetStillStopping(record: RoutingTargetStatusPayload, repeatKind: RepeatKind): boolean {
  if (record.stopping === true) return true;
  if (record.status === 'running') return true;
  return repeatKind === 'incomplete' && record.status === 'unconfirmed';
}

function transientRetryDelayMs(failureCount: number): number {
  if (failureCount <= 4) return 1_000;
  if (failureCount <= 8) return 2_000;
  return 5_000;
}

function isDocumentHidden(): boolean {
  return typeof document !== 'undefined' && document.visibilityState === 'hidden';
}

async function fetchTargetReadiness(
  targetPath: string,
  signal: AbortSignal,
  repeatKind: RepeatKind,
  afterCurrentGet: boolean,
): Promise<'ready' | 'stopping' | 'unavailable'> {
  const response = await apiFetch(targetPath, { signal }, afterCurrentGet ? { afterCurrentGet: true } : undefined);
  if (TERMINAL_DENIED_STATUSES.has(response.status)) return 'unavailable';
  if (!response.ok) throw new Error(`Routing target status failed (${response.status})`);
  const record = (await response.json()) as RoutingTargetStatusPayload;
  if (record.canRepeat === true) return 'ready';
  return isTargetStillStopping(record, repeatKind) ? 'stopping' : 'unavailable';
}

export function useRepeatTargetReadiness({
  threadId,
  targetId,
  targetPath,
  canRepeat,
  repeatKind,
  retryEpoch,
}: {
  threadId: string;
  targetId: string;
  targetPath: string;
  canRepeat: boolean;
  repeatKind: RepeatKind;
  retryEpoch: number;
}): RepeatReadiness {
  const sameTargetSignature = useActiveExecutionStore((state) =>
    selectSameTargetExecutionSignature(state.executionsByKey, state.cancelPendingByKey, threadId, targetId),
  );
  const [prevSignature, setPrevSignature] = useState(sameTargetSignature);
  const [reverifyEpoch, setReverifyEpoch] = useState(0);
  const [readiness, setReadiness] = useState<RepeatReadiness>('checking');

  // Synchronously withdraw stale ready state whenever an active execution for the exact same
  // (threadId, targetId) enters cancellation, changes, or leaves activeExecutionStore.
  if (prevSignature !== sameTargetSignature) {
    const hadActiveSameTarget = prevSignature !== '';
    setPrevSignature(sameTargetSignature);
    if (hadActiveSameTarget && canRepeat) {
      setReadiness('checking');
      setReverifyEpoch((value) => value + 1);
    }
  }

  useEffect(() => {
    if (!canRepeat) return;
    const invalidate = () => {
      setReadiness('checking');
      setReverifyEpoch((value) => value + 1);
    };
    const unsubscribeStopping = subscribeTargetStoppingEvent(threadId, targetId, invalidate);
    window.addEventListener(SOCKET_RECONNECTED_EVENT, invalidate);
    return () => {
      unsubscribeStopping();
      window.removeEventListener(SOCKET_RECONNECTED_EVENT, invalidate);
    };
  }, [canRepeat, threadId, targetId]);

  const queryGeneration = retryEpoch + reverifyEpoch;

  useEffect(() => {
    if (!canRepeat) {
      setReadiness('checking');
      return;
    }
    let disposed = false;
    let settled = false;
    let transientFailures = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let inFlight: AbortController | null = null;
    setReadiness('checking');

    const scheduleNext = (delayMs: number) => {
      clearTimeout(timer);
      if (isDocumentHidden()) return;
      timer = setTimeout(() => startRead(true), delayMs);
    };

    const startRead = (afterCurrentGet: boolean) => {
      if (disposed) return;
      if (isDocumentHidden()) return;
      inFlight?.abort();
      clearTimeout(timer);
      const reqController = new AbortController();
      inFlight = reqController;
      void fetchTargetReadiness(targetPath, reqController.signal, repeatKind, afterCurrentGet)
        .then((nextState) => {
          if (reqController.signal.aborted) return;
          inFlight = null;
          transientFailures = 0;
          setReadiness(nextState);
          if (nextState === 'stopping') {
            settled = false;
            scheduleNext(STOPPING_POLL_MS);
            return;
          }
          settled = true;
        })
        .catch(() => {
          if (reqController.signal.aborted) return;
          inFlight = null;
          settled = false;
          setReadiness('stopping');
          transientFailures += 1;
          scheduleNext(transientRetryDelayMs(transientFailures));
        });
    };

    const resumeOnVisibleOrFocus = () => {
      if (settled) return;
      if (inFlight !== null) return;
      if (isDocumentHidden()) return;
      transientFailures = 0;
      startRead(true);
    };

    const resumeOnOnline = () => {
      if (settled) return;
      if (isDocumentHidden()) return;
      transientFailures = 0;
      startRead(true);
    };

    startRead(queryGeneration > 0);
    window.addEventListener('focus', resumeOnVisibleOrFocus);
    window.addEventListener('online', resumeOnOnline);
    document.addEventListener('visibilitychange', resumeOnVisibleOrFocus);
    return () => {
      disposed = true;
      inFlight?.abort();
      clearTimeout(timer);
      window.removeEventListener('focus', resumeOnVisibleOrFocus);
      window.removeEventListener('online', resumeOnOnline);
      document.removeEventListener('visibilitychange', resumeOnVisibleOrFocus);
    };
  }, [canRepeat, targetPath, repeatKind, queryGeneration]);

  return readiness;
}
