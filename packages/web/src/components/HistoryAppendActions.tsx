'use client';

import { useState } from 'react';
import { reconcileThreadWithServer } from '@/hooks/queue-reconciliation';
import { apiFetch } from '@/utils/api-client';
import { type RepeatKind, useRepeatTargetReadiness } from './useRepeatTargetReadiness';

type ActionKind = 'reconcile' | 'repeat';

interface ActionResponsePayload {
  status?: string;
  error?: string;
  code?: string;
}

function repeatButtonLabel(repeated: boolean, busy: ActionKind | null, repeatKind: RepeatKind): string {
  if (repeated) return '已再次发送';
  if (busy === 'repeat') return '发送中…';
  return repeatKind === 'not_accepted' ? '重新发送' : '再发一次';
}

function repeatHintText(repeatKind: RepeatKind): string {
  return repeatKind === 'incomplete' ? '上次可能已执行一部分，再发可能重复执行' : '如果它其实收到了，会再回一遍';
}

function expectedSuccessStatus(action: ActionKind): string {
  return action === 'repeat' ? 'repeated' : 'checked';
}

async function submitRoutingTargetAction(
  targetPath: string,
  action: ActionKind,
  delivery: { responseMessageId: string; invocationId?: string },
): Promise<{ ok: true } | { ok: false; message: string; retryStopping: boolean }> {
  const result = await apiFetch(`${targetPath}/${action}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      expectedResponseMessageId: delivery.responseMessageId,
      expectedInvocationId: delivery.invocationId,
    }),
  });
  const body = (await result.json().catch(() => ({}))) as ActionResponsePayload;
  if (result.ok && body.status === expectedSuccessStatus(action)) return { ok: true };
  const defaultError = '投递状态已变化，请重新核对';
  return {
    ok: false,
    message: body.error ? body.error : defaultError,
    retryStopping: action === 'repeat' && body.code === 'APPEND_REPEAT_STOPPING',
  };
}

function canStartAction(action: ActionKind, busy: ActionKind | null, repeated: boolean): boolean {
  if (busy !== null) return false;
  return action !== 'repeat' || !repeated;
}

function toActionErrorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : '未能完成，请稍后再试';
}

/** Actions belong to the original History delivery, even when no Queue entry remains. */
export function HistoryAppendActions({
  threadId,
  messageId,
  delivery,
  canRepeat,
  repeatKind = 'unknown',
}: {
  threadId: string;
  messageId: string;
  delivery: { targetId: string; responseMessageId: string; invocationId?: string };
  repeatKind?: RepeatKind;
  canRepeat: boolean;
}) {
  const [busy, setBusy] = useState<ActionKind | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [repeated, setRepeated] = useState(false);
  const [retryEpoch, setRetryEpoch] = useState(0);
  const targetPath = `/api/threads/${encodeURIComponent(threadId)}/messages/${encodeURIComponent(messageId)}/routing-targets/${encodeURIComponent(delivery.targetId)}`;
  const readiness = useRepeatTargetReadiness({
    threadId,
    targetId: delivery.targetId,
    targetPath,
    canRepeat,
    repeatKind,
    retryEpoch,
  });

  const run = async (action: ActionKind) => {
    if (!canStartAction(action, busy, repeated)) return;
    setBusy(action);
    setError(null);
    try {
      const outcome = await submitRoutingTargetAction(targetPath, action, delivery);
      if (outcome.ok) {
        if (action === 'repeat') setRepeated(true);
        return;
      }
      if (outcome.retryStopping) setRetryEpoch((value) => value + 1);
      setError(outcome.message);
    } catch (cause) {
      setError(toActionErrorMessage(cause));
    } finally {
      setBusy(null);
      await reconcileThreadWithServer(threadId, () => false, 'HistoryAppendActions');
    }
  };

  const showReconcile = repeatKind === 'unknown';
  const showRepeat = canRepeat && readiness === 'ready';
  if (!showReconcile && !showRepeat && !error) return null;
  const buttonClass = 'rounded text-xs text-cafe-secondary hover:underline disabled:opacity-60';
  const reconcileLabel = busy === 'reconcile' ? '核对中…' : '核对状态';

  return (
    <span className="inline-flex max-w-full flex-wrap items-center gap-1">
      {showReconcile ? (
        <button type="button" className={buttonClass} disabled={busy !== null} onClick={() => void run('reconcile')}>
          {reconcileLabel}
        </button>
      ) : null}
      {showRepeat ? (
        <>
          <button
            type="button"
            className={buttonClass}
            disabled={busy !== null || repeated}
            onClick={() => void run('repeat')}
          >
            {repeatButtonLabel(repeated, busy, repeatKind)}
          </button>
          {repeatKind !== 'not_accepted' ? (
            <span className="text-xs text-cafe-muted">{repeatHintText(repeatKind)}</span>
          ) : null}
        </>
      ) : null}
      {error ? (
        <span role="alert" className="text-xs text-conn-red-text">
          {error}
        </span>
      ) : null}
    </span>
  );
}
