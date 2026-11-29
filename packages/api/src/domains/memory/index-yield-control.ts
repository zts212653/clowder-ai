import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { type IndexProducer, IndexYieldAdmission } from './index-yield-admission.js';

export const blockMs = 3 * 60 * 60_000;
export const pairedStates = [false, true, true, false, true, false, false, true] as const;
type State = {
  revision: number;
  enabled: boolean;
  effectiveAt: number;
  trialId: string | null;
  trialStart: number | null;
  block: number | null;
};
type Change = State & {
  event: 'switch' | 'block' | 'restore' | 'trial-end';
  previous: boolean;
  requestedAt: number;
  reason: string;
  actor: string;
  bootId: string | null;
  instance: string;
  previousTrialId: string | null;
};
export class IndexYieldRevisionConflict extends Error {}
type Log = (fields: Record<string, unknown>) => void;
export class IndexYieldControl {
  readonly instance = randomUUID();
  private readonly gate = new IndexYieldAdmission();
  private state: State;
  private proofs = { sources: new Set<string>(), encoders: new Map<string, string>() };
  proofsFor(trialId: string | null) {
    return trialId && trialId === this.state.trialId ? this.proofs : undefined;
  }
  private clearProofs() {
    // A batch already in flight keeps its original book until its commit returns.
    this.proofs = { sources: new Set<string>(), encoders: new Map<string, string>() };
  }
  private timer?: ReturnType<typeof setTimeout>;
  private available = true;
  private lastId = 0;
  constructor(
    private readonly db: Database.Database,
    readonly bootId: string | null,
    private readonly log: Log,
    private readonly now: () => number = Date.now,
  ) {
    db.exec('CREATE TABLE IF NOT EXISTS index_yield_changes (id INTEGER PRIMARY KEY, record TEXT NOT NULL)');
    const last = db.prepare('SELECT id,record FROM index_yield_changes ORDER BY id DESC LIMIT 1').get() as
      | { id: number; record: string }
      | undefined;
    this.lastId = last?.id ?? 0;
    const time = now();
    const saved: Change | undefined = last && JSON.parse(last.record);
    this.state = saved
      ? {
          enabled: saved.enabled,
          revision: saved.revision,
          effectiveAt: saved.effectiveAt,
          trialId: saved.trialId,
          trialStart: saved.trialStart,
          block: saved.block,
        }
      : { enabled: false, revision: 0, effectiveAt: time, trialId: null, trialStart: null, block: null };
    if (this.state.trialId) this.end('restart-during-trial');
    else this.record({ ...this.state, effectiveAt: time }, 'restore', 'runtime', 'process-start', time);
  }

  get() {
    this.advance();
    return { ...this.state, available: this.available };
  }
  history(): Change[] {
    return (
      this.db.prepare('SELECT record FROM index_yield_changes ORDER BY id DESC').all() as { record: string }[]
    ).map((r) => JSON.parse(r.record));
  }
  set(enabled: boolean, expectedRevision: number, actor: string, reason: string): Readonly<State> {
    const time = this.now();
    this.advance();
    if (!this.available) throw new Error('Index yield audit unavailable');
    if (this.state.enabled === enabled && !this.state.trialId) return this.get();
    this.checkRevision(expectedRevision);
    this.change({ enabled, trialId: null, trialStart: null, block: null }, 'trial-end', actor, reason, time);
    return this.get();
  }
  startTrial(expectedRevision: number, actor: string) {
    const time = this.now();
    this.advance();
    if (!this.available) throw new Error('Index yield audit unavailable');
    if (this.state.trialId) return this.get();
    this.checkRevision(expectedRevision);
    if (this.state.enabled) throw new IndexYieldRevisionConflict('Begin from confirmed OFF');
    this.change(
      { enabled: false, trialId: randomUUID(), trialStart: time, block: 0 },
      'block',
      actor,
      'trial-start',
      time,
    );
    return this.get();
  }
  failure(reason: string, affectedTrialId?: string | null) {
    // A late completion from an old trial cannot turn off an unrelated later trial.
    if (this.state.trialId && (affectedTrialId === undefined || affectedTrialId === this.state.trialId))
      this.end(reason);
  }
  producers(endpoint: string) {
    return this.gate.producers(endpoint);
  }
  submit<T>(endpoint: string, producer: IndexProducer, signal: AbortSignal, work: () => Promise<T>) {
    this.advance();
    return this.gate.submit(endpoint, producer, signal, work);
  }
  sample(fields: Record<string, unknown>) {
    try {
      this.log({
        module: 'index-yield',
        at: this.now(),
        monoMs: performance.now(),
        bootId: this.bootId,
        instance: this.instance,
        ...fields,
      });
    } catch {
      if (this.available && this.state.trialId) this.end('workload-audit-unavailable');
    }
  }
  close() {
    this.clearProofs();
    clearTimeout(this.timer);
    this.gate.setEnabled(false);
  }
  private unavailable(
    reason: 'owner-changed' | 'ledger-read-failed' | 'ledger-write-failed',
    requestedAt = this.now(),
  ) {
    if (!this.available) return;
    const previous = this.state;
    const effectiveAt = this.now();
    this.clearProofs();
    this.available = false;
    clearTimeout(this.timer);
    this.state = { ...previous, enabled: false, effectiveAt, trialId: null, trialStart: null, block: null };
    this.gate.setEnabled(false);
    // The independent API log describes this instance only. A new owner's durable state may differ.
    this.sample({
      event: 'admission-unavailable',
      previous: previous.enabled,
      enabled: false,
      previousTrialId: previous.trialId,
      lastConfirmedRevision: previous.revision,
      requestedAt,
      effectiveAt,
      reason,
      available: false,
    });
  }
  private checkRevision(expected: number) {
    if (expected !== this.state.revision) throw new IndexYieldRevisionConflict('Setting revision changed');
  }
  private end(reason: string) {
    this.change(
      { enabled: false, trialId: null, trialStart: null, block: null },
      'trial-end',
      'safety',
      reason,
      this.now(),
    );
  }
  private advance() {
    if (!this.available) return;
    if (this.state.enabled || this.state.trialId) {
      try {
        const last = this.db.prepare('SELECT max(id) AS id FROM index_yield_changes').get() as { id: number };
        if (last.id !== this.lastId) return this.unavailable('owner-changed');
      } catch {
        return this.unavailable('ledger-read-failed');
      }
    }
    if (this.state.trialStart === null || this.state.block === null) return;
    const now = this.now();
    const block = Math.floor((now - this.state.trialStart) / blockMs);
    if (block === this.state.block) return;
    if (block === pairedStates.length && this.state.block === pairedStates.length - 1)
      return this.end('trial-complete');
    const enabled = pairedStates[block];
    if (block !== this.state.block + 1 || typeof enabled !== 'boolean') return this.end('missed-block');
    this.change({ ...this.state, enabled, block }, 'block', 'trial', 'paired-block', now);
  }
  private change(
    next: Pick<State, 'enabled' | 'trialId' | 'trialStart' | 'block'>,
    event: Change['event'],
    actor: string,
    reason: string,
    time: number,
  ) {
    this.record(
      { ...this.state, ...next, revision: this.state.revision + 1, effectiveAt: this.now() },
      this.state.enabled !== next.enabled ? 'switch' : event,
      actor,
      reason,
      time,
    );
  }
  private record(next: State, event: Change['event'], actor: string, reason: string, requestedAt: number) {
    const change: Change = {
      ...next,
      event,
      previous: this.state.enabled,
      previousTrialId: this.state.trialId,
      requestedAt,
      bootId: this.bootId,
      instance: this.instance,
      actor,
      reason,
    };
    // The decision and audit have a single durable record. No async turn separates commit and admission.
    try {
      const id = this.db
        .transaction(() => {
          const last = this.db.prepare('SELECT max(id) AS id FROM index_yield_changes').get() as { id: number | null };
          if ((last.id ?? 0) !== this.lastId) throw new IndexYieldRevisionConflict('Index yield owner changed');
          change.effectiveAt = this.now();
          return this.db.prepare('INSERT INTO index_yield_changes(record) VALUES(?)').run(JSON.stringify(change))
            .lastInsertRowid;
        })
        .immediate();
      this.lastId = Number(id);
    } catch (error) {
      this.unavailable(
        error instanceof IndexYieldRevisionConflict ? 'owner-changed' : 'ledger-write-failed',
        requestedAt,
      );
      return;
    }
    if (next.trialId !== this.state.trialId) this.clearProofs();
    this.state = { ...next, effectiveAt: change.effectiveAt };
    this.gate.setEnabled(next.enabled);
    this.sample({ change, confirmedAt: this.now() });
    if (this.state.revision !== next.revision || !this.available) return;
    this.scheduleBoundary(next);
  }
  private scheduleBoundary(next: State) {
    clearTimeout(this.timer);
    if (next.trialStart !== null && next.block !== null) {
      this.timer = setTimeout(
        () => {
          this.advance();
          if (this.available && this.state.revision === next.revision) this.scheduleBoundary(next);
        },
        Math.max(1, next.trialStart + (next.block + 1) * blockMs - this.now()),
      );
      this.timer.unref();
    }
  }
}
