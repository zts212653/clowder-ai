import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import {
  hasStateTransaction,
  statePhase,
  stateTransactionPoint,
  stateTransactionStatus,
  withStateTransaction,
} from '../diagnostics/state-work-context.js';
import { stateClock } from '../diagnostics/state-work-records.js';
import { canonicalInventoryPath } from '../host-inventory/writer-lease.js';
import { PluginStateClient, PluginStateWorkerExit } from './client.js';
import type { StateDomain, StateEntity, StateQuery } from './protocol.js';

interface QueueEntry {
  tail: Promise<void>;
  watched?: boolean;
  releasedAt?: number;
}
const queues = new Map<string, QueueEntry>();
const acknowledged = new Map<string, string>();
async function committedOutcome(domain: StateDomain, path: string, transaction: string): Promise<boolean> {
  const reader = new PluginStateClient();
  try {
    return await reader.request<boolean>({ op: 'outcome', domain, path, transaction });
  } finally {
    await reader.close();
  }
}
export class StateStore {
  readonly path: string;
  private readonly queueKey: string;
  constructor(
    readonly domain: StateDomain,
    path: string,
    readonly client: PluginStateClient,
  ) {
    this.path = resolve(path);
    this.queueKey = canonicalInventoryPath(path);
  }
  async ready(): Promise<void> {
    await this.client.open(this.domain, this.path);
  }
  async get<T>(query: StateQuery, transaction?: string): Promise<T> {
    await this.ready();
    return this.client.request({ op: 'get', domain: this.domain, query, transaction });
  }
  async list<T>(query: StateQuery, transaction?: string): Promise<T[]> {
    await this.ready();
    const result: T[] = [];
    // Compatibility list callers explicitly request all matches. The worker only sends bounded row pages.
    const limit = 64;
    let afterRowid: number | undefined;
    for (;;) {
      const page = await this.client.request<{ records: T[]; afterRowid?: number }>({
        op: 'list',
        domain: this.domain,
        query: { ...query, limit, afterRowid },
        transaction,
      });
      result.push(...page.records);
      if (page.afterRowid === undefined) return result;
      afterRowid = page.afterRowid;
    }
  }
  async put(entity: StateEntity, value: unknown, transaction?: string): Promise<void> {
    if (!transaction) throw new Error('Plugin state read port cannot write');
    await this.client.request({ op: 'put', domain: this.domain, entity, value, transaction });
  }
  run<T>(work: (transaction: string) => Promise<T>, onCommitFailure?: () => void): Promise<T> {
    return withStateTransaction(this.domain, () => this.runTransaction(work, onCommitFailure));
  }
  private async runTransaction<T>(work: (transaction: string) => Promise<T>, onCommitFailure?: () => void): Promise<T> {
    const previous = queues.get(this.queueKey);
    let release = () => {};
    const tail = new Promise<void>((done) => {
      release = done;
    });
    const queued: QueueEntry = { tail };
    queues.set(this.queueKey, queued);
    if (previous && hasStateTransaction()) previous.watched = true;
    await previous?.tail;
    if (previous?.releasedAt !== undefined) stateTransactionPoint('predecessorReleasedMs', previous.releasedAt);
    stateTransactionPoint('acquiredMs');
    const transaction = randomUUID();
    let active = false;
    let commitRequested = false;
    let result: T | undefined;
    try {
      await statePhase('ready', () => this.ready());
      await statePhase('begin', () =>
        this.client.request({
          op: 'begin',
          domain: this.domain,
          transaction,
          acknowledgedTransaction: acknowledged.get(this.queueKey),
        }),
      );
      active = true;
      result = await statePhase('callback', () => work(transaction));
      commitRequested = true;
      await statePhase('commit', () => this.client.request({ op: 'commit', domain: this.domain, transaction }));
      active = false;
      acknowledged.set(this.queueKey, transaction);
      stateTransactionStatus('ok');
      return result;
    } catch (error) {
      stateTransactionStatus('failed');
      if (commitRequested && error instanceof PluginStateWorkerExit) {
        if (await statePhase('outcome', () => committedOutcome(this.domain, this.path, transaction))) {
          acknowledged.set(this.queueKey, transaction);
          stateTransactionStatus('ok');
          return result as T;
        }
      }
      try {
        onCommitFailure?.();
      } finally {
        if (active && this.client.running)
          await statePhase('rollback', () => this.client.request({ op: 'rollback', domain: this.domain, transaction }));
      }
      throw error;
    } finally {
      stateTransactionPoint('releasedMs');
      if (queued.watched) queued.releasedAt = stateClock();
      release();
      if (queues.get(this.queueKey) === queued) queues.delete(this.queueKey);
    }
  }
}
