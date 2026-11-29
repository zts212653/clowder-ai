'use client';

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { announceCloudBindingChange } from './cloud-binding-events';
import {
  executeRecoveryOperation,
  markConversationBound,
  prepareRecoveryOperation,
  type RecoveryIdentity,
  type RecoveryLoadState,
  type RecoveryPhase,
  readRecoveryState,
  showBound,
} from './cloud-binding-recovery-operations';
import { useRecoveryBindingSession } from './useRecoveryBindingSync';

interface IdentityScopedRecoveryState {
  readKey: string;
  loadState: RecoveryLoadState;
  selectedConversationId: string | null;
  showChoices: boolean;
  phase: RecoveryPhase;
  operationError: string | null;
}

const LOADING_RECOVERY: RecoveryLoadState = { kind: 'loading' };

function loadingState(readKey: string): IdentityScopedRecoveryState {
  return {
    readKey,
    loadState: LOADING_RECOVERY,
    selectedConversationId: null,
    showChoices: false,
    phase: 'idle',
    operationError: null,
  };
}

function selectRecoveryConversation(
  nextState: RecoveryLoadState,
  identityKey: string,
  selection: { identityKey: string; conversationId: string | null },
): string | null {
  if (nextState.kind !== 'ready') return null;
  if (nextState.boundConversationId) return nextState.boundConversationId;
  if (
    selection.identityKey === identityKey &&
    nextState.candidates.some((candidate) => candidate.conversationId === selection.conversationId)
  ) {
    return selection.conversationId;
  }
  return nextState.candidates.length === 1 ? (nextState.candidates[0]?.conversationId ?? null) : null;
}

interface RecoveryReadOptions {
  generation: number;
  initial?: Pick<IdentityScopedRecoveryState, 'loadState' | 'phase' | 'operationError'>;
}

export function useCloudBindingRecovery(identity: RecoveryIdentity, options?: RecoveryReadOptions) {
  const { threadId, sourceMessageId, targetCatId, attemptId } = identity;
  const identityKey = `${threadId}\u0000${sourceMessageId}\u0000${targetCatId}\u0000${attemptId ?? ''}`;
  const terminalDelivery = identity.deliveryStatus === 'sent' || identity.deliveryStatus === 'failed';
  const operationGenerationRef = useRef(0);
  const busyRef = useRef(false);
  const selectionRef = useRef<{ identityKey: string; conversationId: string | null }>({
    identityKey,
    conversationId: null,
  });
  const pollStartedAt = useRef(0);
  const pollIdentityKeyRef = useRef(identityKey);
  const titleSyncRequestedRef = useRef<string | null>(null);
  const source = useId();
  const [refreshGeneration, setRefreshGeneration] = useState(0);
  const keepLastRead = options !== undefined;
  const recoveryReadKey = `${identityKey}\u0000${identity.deliveryStatus ?? ''}\u0000${options?.generation ?? 0}\u0000${refreshGeneration}`;
  const currentReadKeyRef = useRef(recoveryReadKey);
  const [state, setState] = useState<IdentityScopedRecoveryState>(() => {
    const initial = options?.initial;
    return initial
      ? {
          ...loadingState(`${identityKey}\u0000held`),
          loadState: initial.loadState,
          phase: initial.phase,
          operationError: initial.operationError,
        }
      : loadingState(recoveryReadKey);
  });
  const stateIsCurrent = state.readKey === recoveryReadKey;
  // The PDL surface may keep a picture of the last read while remounting. Only
  // the current read can authorize another write.
  const projectedState =
    stateIsCurrent || (keepLastRead && state.readKey.startsWith(`${identityKey}\u0000`))
      ? state
      : loadingState(recoveryReadKey);

  currentReadKeyRef.current = recoveryReadKey;
  if (pollIdentityKeyRef.current !== identityKey) {
    pollIdentityKeyRef.current = identityKey;
    pollStartedAt.current = 0;
  }
  if (stateIsCurrent && state.loadState.kind === 'ready')
    selectionRef.current = { identityKey, conversationId: state.selectedConversationId };

  // The thread panel writes the same binding: what this card shows as bound follows the latest reading
  // — of this identity only; a reading made for the identity the card showed before never lands here.
  const showBinding = useCallback(
    (forIdentity: string, conversationId: string | null) =>
      setState((current) =>
        current.readKey.startsWith(`${forIdentity}\u0000`) && current.loadState.kind === 'ready'
          ? { ...current, loadState: showBound(current.loadState, conversationId) }
          : current,
      ),
    [],
  );
  const binding = useRecoveryBindingSession({
    identityKey,
    threadId,
    targetCatId,
    source,
    listening: !terminalDelivery,
    show: showBinding,
  });

  useEffect(() => {
    const controller = new AbortController();
    const generation = operationGenerationRef.current + 1;
    operationGenerationRef.current = generation;
    busyRef.current = false;
    setState((current) =>
      keepLastRead && current.readKey.startsWith(`${identityKey}\u0000`) ? current : loadingState(recoveryReadKey),
    );

    if (terminalDelivery) return () => controller.abort();

    const syncTitles = titleSyncRequestedRef.current === identityKey;
    titleSyncRequestedRef.current = null;
    const ticket = binding.beginRead();
    void readRecoveryState({ threadId, sourceMessageId, targetCatId, attemptId }, controller.signal, syncTitles)
      .then((read) => {
        if (
          !read ||
          controller.signal.aborted ||
          operationGenerationRef.current !== generation ||
          currentReadKeyRef.current !== recoveryReadKey
        ) {
          return;
        }
        const nextState =
          read.kind === 'ready' ? showBound(read, binding.settleRead(ticket, read.boundConversationId)) : read;
        const selected = selectRecoveryConversation(nextState, identityKey, selectionRef.current);
        setState({
          readKey: recoveryReadKey,
          loadState: nextState,
          selectedConversationId: selected,
          showChoices: nextState.kind === 'ready' && nextState.candidates.length > 1 && selected === null,
          phase: 'idle',
          operationError: null,
        });
      })
      .catch(() => {
        if (
          !controller.signal.aborted &&
          operationGenerationRef.current === generation &&
          currentReadKeyRef.current === recoveryReadKey
        ) {
          setState({
            ...loadingState(recoveryReadKey),
            loadState: { kind: 'error', message: '暂时无法读取已授权会话' },
          });
        }
      });

    return () => {
      controller.abort();
      operationGenerationRef.current += 1;
      busyRef.current = false;
    };
  }, [
    threadId,
    sourceMessageId,
    targetCatId,
    attemptId,
    recoveryReadKey,
    identityKey,
    identity.deliveryStatus,
    terminalDelivery,
    binding,
    keepLastRead,
  ]);

  const refresh = useCallback(() => setRefreshGeneration((current) => current + 1), []);
  const refreshTitles = useCallback(() => {
    if (busyRef.current || projectedState.loadState.kind === 'loading') return;
    busyRef.current = true;
    titleSyncRequestedRef.current = identityKey;
    refresh();
  }, [identityKey, projectedState.loadState.kind, refresh]);
  const pendingDelivery =
    projectedState.phase === 'queued' ||
    (projectedState.loadState.kind === 'ready' && projectedState.loadState.retryState === 'pending');
  useEffect(() => {
    if (!pendingDelivery || terminalDelivery) return;
    if (!pollStartedAt.current) pollStartedAt.current = Date.now();
    if (Date.now() - pollStartedAt.current >= 30_000) return;
    const timer = setTimeout(refresh, 1500);
    return () => clearTimeout(timer);
  }, [pendingDelivery, terminalDelivery, refresh, refreshGeneration]);
  const selectConversation = useCallback(
    (conversationId: string) => {
      setState((current) =>
        current.readKey === recoveryReadKey
          ? { ...current, selectedConversationId: conversationId, operationError: null }
          : current,
      );
    },
    [recoveryReadKey],
  );

  const bindAndRetry = useCallback(
    async (conversationId?: string) => {
      if (terminalDelivery || currentReadKeyRef.current !== recoveryReadKey || state.readKey !== recoveryReadKey)
        return;
      const attemptId = state.loadState.kind === 'ready' ? state.loadState.hydratedAttemptId : undefined;
      const prepared = prepareRecoveryOperation({
        loadState: state.loadState,
        selectedConversationId: conversationId ?? state.selectedConversationId,
        attemptId,
        busy: busyRef.current,
      });
      if (!prepared) return;

      const generation = operationGenerationRef.current + 1;
      operationGenerationRef.current = generation;
      const isCurrent = () =>
        operationGenerationRef.current === generation && currentReadKeyRef.current === recoveryReadKey;
      busyRef.current = true;
      pollStartedAt.current = Date.now();
      setState((current) => (current.readKey === recoveryReadKey ? { ...current, operationError: null } : current));
      const outcome = await executeRecoveryOperation({
        identity,
        prepared,
        isCurrent,
        setPhase: (phase) =>
          setState((current) => (current.readKey === recoveryReadKey ? { ...current, phase } : current)),
        onWriteStart: binding.beginWrite,
        onWriteSettled: () => announceCloudBindingChange(threadId, source),
        onBound: () => {
          // Another surface wrote while this answer was out: the answer may be stale, so it is read again.
          if (!binding.writeLanded(prepared.selected.conversationId)) return;
          setState((current) =>
            current.readKey === recoveryReadKey
              ? {
                  ...current,
                  loadState: markConversationBound(current.loadState, prepared.selected.conversationId),
                }
              : current,
          );
        },
      });
      // The session this operation began in: a card that now shows another identity is not touched.
      binding.operationEnded();
      if (!isCurrent()) return;
      busyRef.current = false;
      if (outcome.kind === 'queued' || outcome.kind === 'connected') {
        setState((current) => (current.readKey === recoveryReadKey ? { ...current, phase: outcome.kind } : current));
      }
      if (outcome.kind === 'reconcile') {
        setState((current) =>
          current.readKey === recoveryReadKey
            ? {
                ...current,
                phase: 'idle',
                operationError: '发送状态已变化，请查看这条消息的最新状态。',
              }
            : current,
        );
      }
      if (outcome.kind === 'error') {
        setState((current) =>
          current.readKey === recoveryReadKey
            ? { ...current, phase: 'idle', operationError: outcome.message }
            : current,
        );
      }
    },
    [identity, identityKey, recoveryReadKey, state, threadId, source, binding, terminalDelivery],
  );

  return {
    loadState: projectedState.loadState,
    canBind: stateIsCurrent && !terminalDelivery && state.loadState.kind === 'ready',
    selectedConversationId: projectedState.selectedConversationId,
    showChoices: projectedState.showChoices,
    phase: projectedState.phase,
    operationError: projectedState.operationError,
    attemptId: stateIsCurrent
      ? projectedState.loadState.kind === 'ready'
        ? projectedState.loadState.hydratedAttemptId
        : undefined
      : undefined,
    refresh,
    refreshTitles,
    selectConversation,
    toggleChoices: () =>
      setState((current) =>
        current.readKey === recoveryReadKey ? { ...current, showChoices: !current.showChoices } : current,
      ),
    bindAndRetry,
  };
}
