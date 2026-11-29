import type {
  TurnExecutionRecord,
  WatcherPanelMemberEntry,
  WatcherPanelRound,
  WatcherSealingDecision,
  WatcherSealingReset,
} from '@cat-cafe/shared';
import type { InvocationRegistry } from '../../../cats/services/agents/invocation/InvocationRegistry.js';
import type { TranscriptWriter } from '../../../cats/services/session/TranscriptWriter.js';
import type { IMessageStore, StoredMessage } from '../../../cats/services/stores/ports/MessageStore.js';
import type { ISessionChainStore } from '../../../cats/services/stores/ports/SessionChainStore.js';
import type { IThreadStore } from '../../../cats/services/stores/ports/ThreadStore.js';
import type { ITurnExecutionStore } from '../../../cats/services/stores/ports/TurnExecutionStore.js';
import type { AgentService } from '../../../cats/services/types.js';
import type { WatcherPanelGuidance } from './watcher-panel-prompt.js';

export interface WatcherPanelMemberOwners {
  registry: InvocationRegistry;
  executions: ITurnExecutionStore;
  sessions: ISessionChainStore;
  messages: IMessageStore;
  threads: IThreadStore;
  transcript: TranscriptWriter;
  apiUrl: string;
  service(catId: string): AgentService | undefined;
}

export interface WatcherPanelMemberInput {
  round: Pick<WatcherPanelRound, 'roundId' | 'userId' | 'threadId' | 'workerCatId' | 'quiet'> & { cutoffAt: number };
  source: TurnExecutionRecord;
  cutoff: StoredMessage;
  threadTitle?: string;
  catId: string;
  accountRef?: string;
  sealing?: WatcherSealingDecision;
  guidance: WatcherPanelGuidance;
  /** This member's last completed look at the thread (ledger) and the replies settled since then. */
  previous?: {
    cutoffAt: number;
    settledReplyIds: readonly string[];
    sessionId: string;
    contextInputTokens?: number | null;
  };
  /** The callback principal exists; the nudge route can now find this member's ledger entry. */
  onAdmitted?(invocationId: string): void;
  onContext?(originals: readonly StoredMessage[]): void;
  launch?<T>(operation: () => Promise<{ run: Promise<T> }>): Promise<{ run: Promise<T> }>;
  signal: AbortSignal;
}

/** `quiet` means the turn finished; whether the member spoke is what the nudge route recorded meanwhile. */
export type WatcherPanelMemberResult = Pick<
  WatcherPanelMemberEntry,
  | 'invocationId'
  | 'sessionId'
  | 'failure'
  | 'actions'
  | 'context'
  | 'executionStatus'
  | 'contextInputTokens'
  | 'contextInputError'
> & { status: 'quiet' | 'failed' | 'interrupted'; sealingReset?: WatcherSealingReset };
