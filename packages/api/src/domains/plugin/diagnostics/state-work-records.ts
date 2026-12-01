import type { StateDomain, StateOperation } from '../state-worker/protocol.js';

export type StatePhase = 'ready' | 'begin' | 'callback' | 'commit' | 'rollback' | 'outcome';
type Status = 'pending' | 'ok' | 'failed';
export interface StatePhaseRecord {
  startedMs: number;
  finishedMs?: number;
  status: Status;
}
export interface StateTransactionRecord {
  index: number;
  parent?: number;
  domain: StateDomain;
  queuedMs: number;
  predecessorReleasedMs?: number;
  acquiredMs?: number;
  releasedMs?: number;
  status: Status;
  phases: Partial<Record<StatePhase, StatePhaseRecord>>;
}
export interface StateRequestRecord {
  index: number;
  transaction?: number;
  domain: StateDomain;
  op: StateOperation['op'];
  sentMs: number;
  workerStartedMs?: number;
  workerFinishedMs?: number;
  receivedMs?: number;
  settledMs?: number;
  workerClock?: 'comparable' | 'unknown' | 'incomparable';
  status: 'pending' | 'ok' | 'error' | 'worker-exit' | 'post-failed';
}
export interface StateWorkSummary {
  clock: 'process-hrtime';
  transactions: StateTransactionRecord[];
  requests: StateRequestRecord[];
  omittedTransactions: number;
  omittedRequests: number;
  capped: boolean;
}

/** Main and worker sample the same process monotonic clock; no wall-clock subtraction. */
export function stateClock(): number | undefined {
  try {
    return Number(process.hrtime.bigint()) / 1e6;
  } catch {
    return undefined;
  }
}

const OPERATIONS = new Set<StateOperation['op']>([
  'open',
  'hasRecords',
  'verifyAdmission',
  'outcome',
  'begin',
  'commit',
  'rollback',
  'get',
  'list',
  'put',
  'authority',
  'connection',
  'activation',
  'features',
  'putFeatures',
]);

/** Per-observation fixed budget, not a history buffer. No values, ids, paths or error text. */
export class StateWorkTrace {
  private readonly origin = stateClock();
  private readonly summary: StateWorkSummary = {
    clock: 'process-hrtime',
    transactions: [],
    requests: [],
    omittedTransactions: 0,
    omittedRequests: 0,
    capped: false,
  };

  point(absolute = stateClock()): number | undefined {
    if (this.origin === undefined || absolute === undefined || !Number.isFinite(absolute)) return undefined;
    const elapsed = absolute - this.origin;
    if (elapsed < 0 || elapsed > 86_400_000) this.summary.capped = true;
    return Math.round(Math.max(0, Math.min(86_400_000, elapsed)) * 1000) / 1000;
  }

  transaction(domain: StateDomain, parent?: number): StateTransactionRecord | undefined {
    if (this.summary.transactions.length === 4) {
      this.summary.capped = true;
      this.summary.omittedTransactions = Math.min(65_535, this.summary.omittedTransactions + 1);
      return undefined;
    }
    const queuedMs = this.point();
    if (queuedMs === undefined) return undefined;
    const record: StateTransactionRecord = {
      index: this.summary.transactions.length,
      ...(parent === undefined ? {} : { parent }),
      domain,
      queuedMs,
      status: 'pending',
      phases: {},
    };
    this.summary.transactions.push(record);
    return record;
  }

  request(operation: StateOperation, transaction?: number): StateRequestRecord | undefined {
    if (!OPERATIONS.has(operation.op) || !['inventory', 'broker'].includes(operation.domain)) return undefined;
    if (this.summary.requests.length === 24) {
      this.omitRequest();
      return undefined;
    }
    const sentMs = this.point();
    if (sentMs === undefined) return undefined;
    const record: StateRequestRecord = {
      index: this.summary.requests.length,
      ...(transaction === undefined ? {} : { transaction }),
      domain: operation.domain,
      op: operation.op,
      sentMs,
      status: 'pending',
    };
    this.summary.requests.push(record);
    return record;
  }

  omitRequest(): void {
    this.summary.capped = true;
    this.summary.omittedRequests = Math.min(65_535, this.summary.omittedRequests + 1);
  }

  snapshot(): StateWorkSummary | undefined {
    return this.summary.transactions.length || this.summary.requests.length ? structuredClone(this.summary) : undefined;
  }
}
