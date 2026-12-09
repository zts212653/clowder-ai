import type { IThreadStore } from '../cats/services/stores/ports/ThreadStore.js';
import {
  ensureOwnerSystemThread,
  ownerSystemThreadId,
} from '../plugin/host-surface/conversation/owner-system-thread.js';

export const MEMORY_OPERATIONS_THREAD_TITLE = '记忆整理';

export function memoryOperationsThreadId(ownerUserId: string): string {
  return ownerSystemThreadId(ownerUserId, 'memory_ops');
}

export function ensureMemoryOperationsThread(threadStore: IThreadStore, ownerUserId: string): Promise<string> {
  return ensureOwnerSystemThread(threadStore, ownerUserId, 'memory_ops', MEMORY_OPERATIONS_THREAD_TITLE);
}
