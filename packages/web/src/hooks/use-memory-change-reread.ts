'use client';
import { useEffect } from 'react';
import {
  MATTER_MEMORY_CHANGED,
  shouldRefreshMatterWriteReceipt,
  shouldRefreshMatterWriteReceiptFromStorage,
} from './matter-memory-events';
import { MEMORY_CHANGED, MEMORY_CHANGED_STORAGE_KEY } from './memory-changed';

/** Sent after the socket reconnects; matters also get notifyAllMattersChanged then, a person has only this. */
const SOCKET_RECONNECTED = 'cat-cafe:socket-reconnected';

/**
 * Reread a memory read when that memory changes, in this window or another (or anywhere, while this window was offline), so a page forgotten or edited elsewhere
 * does not keep showing its old name or content. A matter listens for its own signal; a person listens for the
 * memory signal, since person changes carry no id. `reread` should clear the old value while it reads (useMemoryRead's
 * `retry`), so nothing stale shows meanwhile.
 */
export function useRereadOnMemoryChange(target: { matterId?: string; personId?: string }, reread: () => void) {
  const { matterId, personId } = target;
  useEffect(() => {
    if (!matterId && !personId) return;
    const onMatter = (event: Event) => {
      if (matterId && shouldRefreshMatterWriteReceipt(event, matterId)) reread();
    };
    const onMemory = () => {
      if (!matterId) reread();
    };
    const onStorage = (event: StorageEvent) => {
      if (
        matterId
          ? shouldRefreshMatterWriteReceiptFromStorage(event, matterId)
          : event.key === MEMORY_CHANGED_STORAGE_KEY && Boolean(event.newValue)
      )
        reread();
    };
    window.addEventListener(MATTER_MEMORY_CHANGED, onMatter);
    window.addEventListener(MEMORY_CHANGED, onMemory);
    window.addEventListener(SOCKET_RECONNECTED, onMemory);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener(MATTER_MEMORY_CHANGED, onMatter);
      window.removeEventListener(MEMORY_CHANGED, onMemory);
      window.removeEventListener(SOCKET_RECONNECTED, onMemory);
      window.removeEventListener('storage', onStorage);
    };
  }, [matterId, personId, reread]);
}
