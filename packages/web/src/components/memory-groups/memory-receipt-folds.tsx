'use client';

import { createContext, type ReactNode, useContext, useMemo } from 'react';
import { foldMemoryReceipts, memoryReceiptRows } from '@/lib/memory-receipt-fold';
import type { ChatMessage } from '@/stores/chat-types';
import { canHostMemoryFold } from './memory-receipt-host';

/** The receipts one row carries: under a reply (`inPlace: false`), or as a receipt row of its own (`inPlace: true`). */
export interface MemoryReceiptFold {
  receipts: readonly ChatMessage[];
  inPlace: boolean;
}

const EMPTY: ReadonlyMap<string, MemoryReceiptFold> = new Map();
const MemoryReceiptFoldContext = createContext<ReadonlyMap<string, MemoryReceiptFold>>(EMPTY);

export function MemoryReceiptFoldProvider({
  value,
  children,
}: {
  value: ReadonlyMap<string, MemoryReceiptFold>;
  children: ReactNode;
}) {
  return <MemoryReceiptFoldContext.Provider value={value}>{children}</MemoryReceiptFoldContext.Provider>;
}

/** The receipts folded into this row, if any. Outside a classic chat surface (an export, a preview) nothing folds. */
export function useMemoryReceiptFold(messageId: string): MemoryReceiptFold | undefined {
  return useContext(MemoryReceiptFoldContext).get(messageId);
}

/**
 * You 11-27 option A for the classic chat. Returns the rows to draw, the receipts each row carries, and for every
 * folded receipt the row that carries it (jumps to a receipt land there). The fold map only changes identity when
 * which receipts sit where, or what they say, changes, so a streaming reply does not redraw every row on each token.
 */
export function useMemoryReceiptFolds(
  messages: readonly ChatMessage[],
  timeline: readonly ChatMessage[],
  threadId?: string,
) {
  const folded = useMemo(
    () => foldMemoryReceipts(messages, (message) => canHostMemoryFold(message, timeline, threadId)),
    [messages, timeline, threadId],
  );
  const byId = useMemo(() => new Map(messages.map((message) => [message.id, message])), [messages]);
  const key = [...folded.folds]
    .map(
      ([host, refs]) =>
        `${host}:${refs.map((ref) => `${ref.mid}=${JSON.stringify(memoryReceiptRows(byId.get(ref.mid) ?? ({} as ChatMessage)))}`).join(',')}`,
    )
    .join('|');
  // biome-ignore lint/correctness/useExhaustiveDependencies: the key captures which receipts sit where and what they say.
  const value = useMemo(() => {
    const map = new Map<string, MemoryReceiptFold>();
    for (const [host, refs] of folded.folds) {
      const receipts = refs.flatMap((ref) => byId.get(ref.mid) ?? []);
      if (receipts.length) map.set(host, { receipts, inPlace: refs[0]?.mid === host });
    }
    return map as ReadonlyMap<string, MemoryReceiptFold>;
  }, [key]);
  const carrierOf = useMemo(() => {
    const carriers = new Map<string, string>();
    for (const [host, fold] of value) for (const receipt of fold.receipts) carriers.set(receipt.id, host);
    return carriers as ReadonlyMap<string, string>;
  }, [value]);
  return { rows: folded.rows, folds: value, carrierOf };
}
