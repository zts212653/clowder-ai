import {
  EGRESS_BURST_TX_BYTES,
  EGRESS_BURST_WINDOW_MS,
  EGRESS_TOTAL_TX_BYTES,
  type InvocationEgress,
  type InvocationEgressAlert,
} from '@cat-cafe/shared';
import { createModuleLogger } from '../../../../../../infrastructure/logger.js';
import {
  invocationProcessBindings,
  type ProcessBindingChange,
  type ProcessBindingListener,
} from '../../../../../../utils/invocation-process-binding.js';
import { AlertNotices, type EgressAlertEvent, type NoticeState } from './alert-notices.js';
import { type EgressCredit, EgressLedger, type LedgerProcess } from './EgressLedger.js';
import { type EgressRecentStorePort, typicalTxBytes } from './EgressRecentStore.js';
import type { ConnectionReading, ProcessRow } from './host-readings.js';
import { baselineEpoch, creditOwner, OwnerEpochs, startedInLease } from './owner-epochs.js';
import type { ProcessMarkers } from './process-markers.js';
import { processesUnder, processIdentity, type TreeProcess } from './process-tree.js';
import { type RootOwner, TurnProcesses } from './turn-processes.js';

export type { EgressAlertEvent } from './alert-notices.js';

const log = createModuleLogger('invocation-egress');

export const EGRESS_SAMPLE_INTERVAL_MS = 3_000;
/** The reading taken when a reply ends waits at most this long; the reply never waits longer. */
const SNAPSHOT_WAIT_MS = 2_000;

export interface EgressTurnInput {
  invocationId: string;
  catId: string;
  threadId: string;
  userId: string;
}

export interface EgressTurnHandle {
  /** One more reading (bounded wait), then what the turn sent so far, or that none of its processes was found. */
  snapshot(): Promise<InvocationEgress>;
  /** Stops tracking; never waits on storage or the thread notice. */
  end(): void;
}

interface TableRead {
  table: ReadonlyMap<number, ProcessRow>;
  /** Binding sequence when the table was requested (see TurnProcesses). */
  readFrom: number;
}

export interface ProcessBindingsSource {
  current(): ReadonlyMap<number, string>;
  subscribe(listener: ProcessBindingListener): () => void;
}

export interface InvocationEgressMeterDeps {
  recentStore: EgressRecentStorePort;
  notifyAlert(event: EgressAlertEvent): Promise<void>;
  readProcessTable(): Promise<Map<number, ProcessRow> | null>;
  /** What the API's children carry (see process-markers); null when the read failed this time. */
  readMarkers(pids: number[]): Promise<Map<number, ProcessMarkers> | null>;
  readNettop(pids: number[]): Promise<ConnectionReading[] | null>;
  bindings?: ProcessBindingsSource;
  /** The API process: a turn's own processes are its children. */
  hostPid?: number;
  /**
   * Clowder AI's own loopback ports (the API cats call back into). Never a model gateway, whatever a
   * process's environment says — pooled hosts have `CAT_CAFE_API_URL` stripped from theirs.
   */
  homePorts?: ReadonlySet<number>;
  now?: () => number;
  intervalMs?: number;
}

interface TurnState extends EgressTurnInput, NoticeState {
  beganAt: number;
  txBytes: number;
  rxBytes: number;
  observed: boolean;
  /** Median of the cat's recent turns, once the store answered; nothing waits for it. */
  typical?: number;
  /** (time, txBytes) after each reading, kept for the five-minute window. */
  points: Array<{ at: number; txBytes: number }>;
  /** The line was crossed (a fact about the turn), independent of whether the notice got through. */
  alert?: InvocationEgressAlert;
  burstAtAlert: number;
}

/**
 * F325: how many bytes each running cat turn sends out, read from the processes that serve it (a
 * turn's root and all its descendants). A process started for a turn names it (see turn-processes);
 * a pooled host serves whichever turn holds its lease, and its growth is credited only where that
 * owner is certain (see owner-epochs). Readings run one at a time: every few seconds for all running
 * turns, and once whenever a process changes owner. The number can read low but never lands on
 * another turn; a turn none of whose processes was found says so. It only observes: crossing a line
 * posts one notice into the thread; nothing is stopped or changed.
 */
export class InvocationEgressMeter {
  private readonly turns = new Map<string, TurnState>();
  private readonly ledger = new EgressLedger();
  private readonly epochs = new OwnerEpochs();
  private readonly processes: TurnProcesses;
  private readonly notices: AlertNotices;
  private readonly bindings: ProcessBindingsSource;
  private readonly now: () => number;
  private queue: Promise<void> = Promise.resolve();
  private periodicQueued = false;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly deps: InvocationEgressMeterDeps) {
    this.now = deps.now ?? Date.now;
    this.notices = new AlertNotices((event) => deps.notifyAlert(event));
    this.bindings = deps.bindings ?? invocationProcessBindings;
    this.processes = new TurnProcesses(deps.hostPid ?? process.pid, (pids) => deps.readMarkers(pids));
    this.bindings.subscribe((change) => this.onBindingChange(change));
  }

  beginTurn(input: EgressTurnInput): EgressTurnHandle {
    const turn: TurnState = {
      ...input,
      beganAt: this.now(),
      txBytes: 0,
      rxBytes: 0,
      observed: false,
      points: [],
      burstAtAlert: 0,
      notice: 'none',
      noticeFailures: 0,
      event: () => this.alertEvent(turn),
    };
    this.deps.recentStore.recent(input.catId).then(
      (recent) => {
        turn.typical = typicalTxBytes(recent);
      },
      () => {},
    );
    this.turns.set(input.invocationId, turn);
    this.timer ??= setInterval(() => this.queuePeriodic(), this.deps.intervalMs ?? EGRESS_SAMPLE_INTERVAL_MS);
    this.timer.unref?.();
    let ended = false;
    return {
      snapshot: async () => {
        await Promise.race([this.sample(), new Promise((resolve) => setTimeout(resolve, SNAPSHOT_WAIT_MS).unref())]);
        return turn.observed ? this.egressOf(turn) : { unmeasured: true };
      },
      end: () => {
        if (ended) return;
        ended = true;
        this.turns.delete(input.invocationId);
        if (this.turns.size === 0 && this.timer) {
          clearInterval(this.timer);
          this.timer = undefined;
        }
        if (turn.observed) this.deps.recentStore.record(turn.catId, turn.txBytes).catch(() => {});
        this.notices.send(turn);
      },
    };
  }

  /** One reading of every running turn, after everything already queued (owner changes included). */
  sample(): Promise<void> {
    return this.enqueue(() => this.periodic());
  }

  /** Resolves when every queued reading is done (tests). */
  idle(): Promise<void> {
    return this.queue;
  }

  private queuePeriodic(): void {
    if (this.periodicQueued) return;
    this.periodicQueued = true;
    void this.sample();
  }

  private enqueue(job: () => Promise<void>): Promise<void> {
    const run = this.queue.then(job).catch((error: unknown) => log.warn({ err: error }, 'egress reading failed'));
    this.queue = run;
    return run;
  }

  /** Counted synchronously, read as soon as the queue allows: a releasing turn's tail, a new lease's baseline. */
  private onBindingChange(change: ProcessBindingChange): void {
    const at = this.now();
    this.epochs.change(change.pid, change.to, at, change.fresh);
    this.processes.noteBinding(change, at);
    void this.enqueue(async () => {
      const read = await this.readTable();
      const root = read ? this.processes.rootOfChange(change.pid, read.table, this.running) : undefined;
      if (read && root) await this.readTrees(read, new Map([[change.pid, root]]));
    });
  }

  private readonly running = (invocationId: string) => this.turns.has(invocationId);

  /**
   * A process table, with every binding noted before it was requested tied to its process. `readFrom`
   * marks where this reading began: bindings after it are still undecided when the bytes are credited.
   */
  private async readTable(): Promise<TableRead | null> {
    const readFrom = this.processes.beginRead();
    const table = await this.deps.readProcessTable();
    if (!table) return null;
    this.processes.resolve(table, readFrom);
    return { table, readFrom };
  }

  private async periodic(): Promise<void> {
    this.periodicQueued = false;
    this.notices.retryPending();
    if (this.turns.size === 0) return;
    const read = await this.readTable();
    if (!read) return;
    const { table } = read;
    const bound = this.bindings.current();
    this.ledger.retain(new Set([...table.values()].map(processIdentity)));
    this.epochs.retain((pid) => table.has(pid) || bound.has(pid));
    this.processes.retain(table, read.readFrom);
    await this.processes.readNew(table);
    await this.readTrees(read, this.processes.roots(table, bound, this.running));
  }

  /** One nettop reading of every process under `roots`, credited to each root's owner. */
  private async readTrees(read: TableRead, roots: ReadonlyMap<number, RootOwner>): Promise<void> {
    const tree = processesUnder(read.table, new Set(roots.keys()));
    if (tree.length === 0) return;
    const start = new Map([...roots.keys()].map((root) => [root, this.epochs.seq(root)]));
    const readings = await this.deps.readNettop(tree.map((p) => p.pid));
    if (!readings) return;
    const rootOf = new Map(tree.map((p) => [p.pid, roots.get(p.rootPid)]));
    const processes = tree.map((p) =>
      this.ledgerProcess(p, roots.get(p.rootPid), start.get(p.rootPid) ?? 0, read.readFrom),
    );
    const home = this.deps.homePorts ?? NO_PORTS;
    this.credit(
      this.ledger.apply(
        readings.map((r) => throughGateway(r, rootOf.get(r.pid), home)),
        processes,
      ),
      processes,
    );
  }

  private ledgerProcess(
    process: TreeProcess,
    root: RootOwner | undefined,
    start: number,
    readFrom: number,
  ): LedgerProcess {
    if (root?.kind === 'turn') {
      // Started for this turn: every socket under it is the turn's, from the first reading on — unless a
      // binding touched the root at any point of this reading, from requesting the process table to now
      // (a pool may have just taken it over): that stretch belongs to nobody, and the next reading,
      // which ties that binding to the process, decides afresh.
      const settled = this.turns.has(root.invocationId) && !this.processes.changedSince(process.rootPid, readFrom);
      return {
        identity: process.identity,
        pid: process.pid,
        creditTo: settled ? root.invocationId : null,
        startedForTurn: true,
        epoch: 0,
      };
    }
    const end = this.epochs.seq(process.rootPid);
    const owner = creditOwner({
      base: this.ledger.epochOf(process.identity),
      start,
      end,
      ownerAt: (epoch) => this.epochs.ownerAt(process.rootPid, epoch),
    });
    const turn = owner ? this.turns.get(owner) : undefined;
    return {
      identity: process.identity,
      pid: process.pid,
      creditTo: turn ? turn.invocationId : null,
      // A pooled host's process needs its lease as proof that it started for this turn.
      startedForTurn: turn !== undefined && this.provedInLease(process, end),
      epoch: baselineEpoch({ start, end }),
    };
  }

  private provedInLease(process: TreeProcess, epoch: number): boolean {
    const lease = this.epochs.leaseAt(process.rootPid, epoch);
    return lease !== undefined && startedInLease(lease, process.startedMs);
  }

  private credit(credits: ReadonlyMap<string, EgressCredit>, processes: readonly LedgerProcess[]): void {
    const at = this.now();
    for (const invocationId of new Set(processes.map((p) => p.creditTo))) {
      const turn = invocationId ? this.turns.get(invocationId) : undefined;
      if (!turn) continue;
      const credit = credits.get(turn.invocationId);
      turn.observed = true;
      turn.txBytes += credit?.txBytes ?? 0;
      turn.rxBytes += credit?.rxBytes ?? 0;
      this.checkLines(turn, at);
    }
  }

  private egressOf(turn: TurnState): InvocationEgress {
    return {
      txBytes: turn.txBytes,
      rxBytes: turn.rxBytes,
      ...(turn.typical !== undefined ? { typicalTxBytes: turn.typical } : {}),
      ...(turn.alert ? { alert: turn.alert } : {}),
    };
  }

  private checkLines(turn: TurnState, at: number): void {
    turn.points.push({ at, txBytes: turn.txBytes });
    const windowStart = at - EGRESS_BURST_WINDOW_MS;
    while (turn.points.length > 1 && turn.points[1].at <= windowStart) turn.points.shift();
    if (turn.alert) return;
    // Younger than the window: everything it sent so far happened inside it.
    const base = turn.points[0].at <= windowStart ? turn.points[0].txBytes : 0;
    const burstTxBytes = turn.txBytes - base;
    const reason =
      burstTxBytes >= EGRESS_BURST_TX_BYTES ? 'burst' : turn.txBytes >= EGRESS_TOTAL_TX_BYTES ? 'total' : undefined;
    if (!reason) return;
    turn.alert = { reason, txBytes: turn.txBytes, atMs: at };
    turn.burstAtAlert = burstTxBytes;
    turn.notice = 'pending';
    this.notices.send(turn);
  }

  private alertEvent(turn: TurnState): EgressAlertEvent | undefined {
    if (!turn.alert) return undefined;
    return {
      invocationId: turn.invocationId,
      catId: turn.catId,
      threadId: turn.threadId,
      userId: turn.userId,
      alert: turn.alert,
      burstTxBytes: turn.burstAtAlert,
      ...(turn.typical !== undefined ? { typicalTxBytes: turn.typical } : {}),
    };
  }
}

const NO_PORTS: ReadonlySet<number> = new Set();

/** A process's own model gateway on loopback forwards what it is sent out of the machine; Clowder AI's API never does. */
function throughGateway(
  reading: ConnectionReading,
  root: RootOwner | undefined,
  homePorts: ReadonlySet<number>,
): ConnectionReading {
  const port = reading.loopbackPort;
  if (reading.outbound || port === undefined || !root || homePorts.has(port)) return reading;
  return root.gatewayPorts.includes(port) ? { ...reading, outbound: true } : reading;
}
