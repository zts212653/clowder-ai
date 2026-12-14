import type { MemoryPluginHost } from '../domains/plugin/host-surface/memory/memory-plugin-host.js';
import type { createTasteBrowseProvider } from '../domains/plugin/host-surface/memory/taste-browse-provider.js';
import type { MessageSearchReader } from './memory/message-search-provider.js';

export type MemorySearchType = 'memory' | 'documents' | 'conversations';
export interface MemorySearchQuery {
  q: string;
  type: MemorySearchType | 'all';
  depth: 'summary' | 'raw';
  limit: number;
}
export interface MemorySearchSources {
  pageDocumentsProvider?: Pick<MemoryPluginHost, 'attempt'>;
  readLibrary?: ReturnType<typeof import('./memory/library-read-provider.js').libraryReadProvider>;
  tasteBrowse?: Pick<ReturnType<typeof createTasteBrowseProvider>, 'search'>;
  messageSearchService?: MessageSearchReader;
}
export interface MemorySearchOptions extends MemorySearchSources {
  ownerUserId: string;
}
export interface MemorySearchResult {
  id: string;
  title: string;
  snippet: string;
  displayType: string;
  authority: string | null;
  updatedAt: string | number | null;
  destination:
    | { kind: 'taste'; id: string; revision: string }
    | { kind: 'document'; collection: string; anchor: string }
    | { kind: 'message'; threadId: string; messageId: string; contentRevision: string }
    | null;
  graph: { anchor: string; collection: string } | null;
}
export interface MemorySearchGroup {
  type: MemorySearchType;
  status: 'ready' | 'partial' | 'unavailable';
  results: MemorySearchResult[];
  hasMore: boolean;
  degraded?: boolean;
}
export interface SearchExecution {
  signal?: AbortSignal;
  deadlineAt?: number;
}
export function checkMemorySearchExecution(execution: SearchExecution) {
  execution.signal?.throwIfAborted();
  if (execution.deadlineAt !== undefined && Date.now() >= execution.deadlineAt)
    throw new DOMException('Search deadline exceeded', 'TimeoutError');
}
