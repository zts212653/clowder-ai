'use client';
import type { MatterMutationReceipt, MatterWriteInput } from '@cat-cafe/shared';
import { useRef, useState } from 'react';
import { notifyMatterMemoryChanged } from '@/hooks/matter-memory-events';
import { apiFetch } from '@/utils/api-client';

type Change = MatterWriteInput extends infer T ? (T extends MatterWriteInput ? Omit<T, 'requestId'> : never) : never;
/** Why the last change was refused, for the entry it addressed; the server names the entry that replaced it. */
export interface MatterRefusal {
  error: string;
  /** The refused change's operation: a source-form refusal (append, correct) follows the form's input. */
  operation: MatterWriteInput['operation'];
  entryId?: string;
  currentEntryId?: string;
  /** The page revision the refused change was made against: the answer describes the page from then on. */
  expectedRevision?: number;
  /** What the caller attached to this change when it was sent (for a source form: the input it saved). */
  context?: unknown;
}
/**
 * One change at a time. A caller may attach a context to a change; the same context comes back with that change's
 * receipt or refusal, so an answer is always read against the input it answers, whatever the page holds by then.
 */
export function useMatterMutation(onApplied: (receipt: MatterMutationReceipt, context?: unknown) => void) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [refusal, setRefusal] = useState<MatterRefusal | null>(null);
  const pending = useRef<MatterWriteInput | null>(null);
  const pendingContext = useRef<unknown>(undefined);
  const running = useRef(false);
  const execute = async () => {
    if (!pending.current || running.current) return;
    running.current = true;
    setBusy(true);
    setError('');
    setRefusal(null);
    const input = pending.current;
    const context = pendingContext.current;
    try {
      const response = await apiFetch('/api/memory/matters/write', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(pending.current),
      });
      const body = await response.json();
      if (!response.ok) {
        setRefusal({
          error: String(body.error),
          operation: input.operation,
          ...('entryId' in input ? { entryId: input.entryId } : {}),
          ...('expectedRevision' in input ? { expectedRevision: input.expectedRevision } : {}),
          ...(typeof body.currentEntryId === 'string' ? { currentEntryId: body.currentEntryId } : {}),
          ...(context !== undefined ? { context } : {}),
        });
        setError(
          body.error === 'stale_revision'
            ? '内容已更新，请重新读取。'
            : body.error === 'not_available'
              ? '来源已不可用，请重新读取。'
              : body.error === 'entry_superseded'
                ? '这一条已被更正过，请重新读取，再改到当前那条。'
                : body.error === 'entry_retired'
                  ? '这一条已标为不再适用，请重新读取。'
                  : '修改未成功，请检查内容后重试。',
        );
        if (response.status < 500) pending.current = null;
        return;
      }
      if (!body.matter || !['applied', 'forgotten'].includes(body.outcome)) throw new Error('Unconfirmed response');
      pending.current = null;
      notifyMatterMemoryChanged(body.matter.matterId);
      onApplied(body as MatterMutationReceipt, context);
    } catch {
      setError('尚未确认修改结果，可以重试这次操作。');
    } finally {
      running.current = false;
      setBusy(false);
    }
  };
  return {
    busy,
    error,
    refusal,
    retryable: Boolean(error && pending.current),
    retry: execute,
    /** Sends the change unless one is running or waits for a retry; says whether it was sent. */
    submit: (change: Change, context?: unknown): boolean => {
      if (running.current || pending.current) return false;
      pending.current = { ...change, requestId: crypto.randomUUID() } as MatterWriteInput;
      pendingContext.current = context;
      void execute();
      return true;
    },
  };
}
