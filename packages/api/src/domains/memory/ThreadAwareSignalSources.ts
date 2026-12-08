import type Database from 'better-sqlite3';
import {
  type SignalMessageStore,
  ThreadTrajectoryDecisionSignals,
} from '../plugin/host-surface/memory/trajectories/thread-trajectory-decision-signals.js';
import type { OutputVerifiedSignalSources } from './output-verified-detector.js';
import { SqliteSignalSources } from './SqliteSignalSources.js';

export type {
  SignalMessage,
  SignalMessageStore,
} from '../plugin/host-surface/memory/trajectories/thread-trajectory-decision-signals.js';

export class ThreadAwareSignalSources extends ThreadTrajectoryDecisionSignals implements OutputVerifiedSignalSources {
  private readonly sqliteSources: SqliteSignalSources;

  constructor(db: Database.Database, messageStore: SignalMessageStore) {
    super(messageStore);
    this.sqliteSources = new SqliteSignalSources(db);
  }

  async getInvocationStatus(invocationId: string): Promise<string | null> {
    return this.sqliteSources.getInvocationStatus(invocationId);
  }
}
