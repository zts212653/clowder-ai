import type { SessionStatus } from '@cat-cafe/shared';
import type { FastifyPluginOptions } from 'fastify';
import type { readOwnedSeedAvailability } from '../domains/auto-dream/AutoDreamStore.js';
import type { TranscriptReader } from '../domains/cats/services/session/TranscriptReader.js';
import type { TranscriptWriter } from '../domains/cats/services/session/TranscriptWriter.js';
import type { RequestGenerationSourcePolicyInput } from '../domains/cats/services/session/transcript-index/request-generation-source-policy.js';
import type { IInvocationRecordStore } from '../domains/cats/services/stores/ports/InvocationRecordStore.js';
import type { IMessageStore } from '../domains/cats/services/stores/ports/MessageStore.js';
import type { ISessionChainStore } from '../domains/cats/services/stores/ports/SessionChainStore.js';
import type { IThreadStore } from '../domains/cats/services/stores/ports/ThreadStore.js';
import type { ITurnExecutionStore } from '../domains/cats/services/stores/ports/TurnExecutionStore.js';
import type { MemoryPluginHost } from '../domains/plugin/host-surface/memory/memory-plugin-host.js';

export interface SessionTranscriptRouteOptions extends FastifyPluginOptions {
  sessionChainStore: ISessionChainStore;
  invocationRecordStore: Pick<IInvocationRecordStore, 'get'>;
  threadStore: IThreadStore;
  transcriptReader: TranscriptReader;
  transcriptWriter?: TranscriptWriter;
  messageStore?: Pick<IMessageStore, 'getById'>;
  turnExecutionStore?: Pick<ITurnExecutionStore, 'get'>;
  readProfile?: RequestGenerationSourcePolicyInput['readProfile'];
  peopleSourceProvider?: Pick<MemoryPluginHost, 'attempt'>;
  tasteSourceProvider?: Pick<MemoryPluginHost, 'attempt'>;
  cueSourceProvider?: Pick<MemoryPluginHost, 'attempt'>;
  readOwnedSeedAvailability?: (
    input: Parameters<typeof readOwnedSeedAvailability>[1],
  ) => ReturnType<typeof readOwnedSeedAvailability>;
}

export interface ReadableSession {
  id: string;
  threadId: string;
  catId: string;
  cliSessionId?: string;
  seq: number;
  status: SessionStatus;
}
