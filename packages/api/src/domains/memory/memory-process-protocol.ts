import type { EntityConflictResolutionRequest } from '@cat-cafe/shared';
import type { FileVectorReadWindowSnapshot } from './file-vector-read-window.js';
import type { EmbedModelInfo, EntityMutationContext, EntityRecord, SearchOptions } from './interfaces.js';
import type { MemoryReadDiagnostic } from './memory-read-execution.js';
import type { MessagePassageSearchOptions } from './message-passage-search-types.js';

export type EmbeddingSnapshot = {
  ready: boolean;
  model: EmbedModelInfo;
  mode: 'off' | 'shadow' | 'on';
  passages: boolean;
};
export type MemoryProcessJob =
  | {
      kind: 'search';
      dbPath: string;
      query: string;
      options?: Omit<SearchOptions, 'signal'>;
      sourceRoot?: string;
      sourceRef?: string;
      observeSourceRevision?: boolean;
      embedding?: EmbeddingSnapshot;
      flags: Record<string, string>;
    }
  | {
      kind: 'message-search';
      dbPath: string;
      query: string;
      options: Omit<MessagePassageSearchOptions, 'signal' | 'onReadSnapshot' | 'onCjkRead' | 'onCandidateAudit'>;
      embedding?: EmbeddingSnapshot;
      flags: Record<string, string>;
    }
  | ({ kind: 'project-mentions'; dbPath: string; stagingPath: string } & MentionProjectionInput)
  | ({ kind: 'publish-entity-approval'; dbPath: string } & EntityApprovalPublication)
  | {
      kind: 'persist-embedded-recall';
      dbPath: string;
      arguments: Parameters<import('./recall-correlation-hook.js').PersistRecallEvents>;
    }
  | {
      kind: 'record-profile-read';
      dbPath: string;
      input: Parameters<typeof import('./profile/ProfileReadEvidence.js').recordProfileRead>[1];
    }
  | {
      kind: 'record-memory-cue';
      dbPath: string;
      receipt:
        | { kind: 'event'; input: import('./cue/MemoryCueEpisodeStore.js').MemoryCueEventInput }
        | {
            kind: 'preparation-read';
            input: Parameters<
              import('./cue/MemoryCueEpisodeStore.js').MemoryCueEpisodeStore['appendPreparationRead']
            >[0];
          };
    }
  | { kind: 'checkpoint'; dbPath: string }
  | { kind: 'taste-recall-read'; dbPath: string }
  | { kind: 'vector-repack'; dbPath: string; generationId?: import('./vector-generation-tables.js').VectorGenerationId }
  | {
      kind: 'vector-generation-reconcile';
      dbPath: string;
      generationId: import('./vector-generation-tables.js').VectorGenerationId;
    }
  | {
      kind: 'vector-generation-read';
      operation: 'coverage';
      dbPath: string;
      model: EmbedModelInfo;
      allowBuilding?: boolean;
    }
  | { kind: 'vector-generation-read'; operation: 'pending'; dbPath: string; model: EmbedModelInfo; limit: number }
  | {
      kind: 'scan';
      scanner: 'cat-cafe' | 'generic';
      root: string;
      excludes?: string[];
      options?: Record<string, unknown>;
      singlePath?: string;
    };
export interface ProcessError {
  name: string;
  message: string;
  stack?: string;
  details: Record<string, unknown>;
}
export type ParentMessage =
  | { type: 'run'; id: number; job: MemoryProcessJob; stderrToken: string }
  | {
      type: 'embedding-result';
      id: number;
      value?: unknown;
      ready: boolean;
      model?: EmbedModelInfo;
      error?: ProcessError;
    };
export type ChildMessage =
  | { type: 'message-vectors-started'; id: number }
  | { type: 'read-diagnostic'; id: number; diagnostic: MemoryReadDiagnostic }
  | { type: 'result'; id: number; value?: unknown; error?: ProcessError; readWindow?: FileVectorReadWindowSnapshot }
  | { type: 'started'; id: number; pid: number; readWindow?: FileVectorReadWindowSnapshot }
  | { type: 'embedding'; id: number; method: 'load' | 'reprobeIfNeeded' | 'embed'; texts?: string[] };
export function encodeProcessError(error: unknown): ProcessError {
  return error instanceof Error
    ? { name: error.name, message: error.message, stack: error.stack, details: { ...error } }
    : { name: 'Error', message: String(error), details: {} };
}

export type MentionProjectionInput =
  | { operation: 'entities'; entities: EntityRecord[]; context: EntityMutationContext }
  | {
      operation: 'resolve-entity';
      incoming: EntityRecord;
      resolution: EntityConflictResolutionRequest;
      context: EntityMutationContext;
    }
  | { operation: 'mentions'; docAnchors?: string[] };
export type EntityApprovalPublication = Exclude<MentionProjectionInput, { operation: 'mentions' }>;
export interface MentionProjectionResult {
  sourceRevision: number;
  entityIds?: string[];
  docAnchors?: string[];
  changed: boolean;
}

export interface WalCheckpointResult {
  busy: number;
  log: number;
  checkpointed: number;
}
