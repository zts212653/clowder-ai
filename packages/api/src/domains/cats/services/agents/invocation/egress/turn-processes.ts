import type { ProcessBindingChange } from '../../../../../../utils/invocation-process-binding.js';
import type { ProcessRow } from './host-readings.js';
import type { ProcessMarkers } from './process-markers.js';
import { processIdentity, startedAtMs } from './process-tree.js';

/**
 * Who a root process sends for. A pooled host (Codex app-server, ACP) serves whichever turn holds its
 * lease, so its bytes follow the owner epochs. Every other process was started for one turn and serves
 * it for life: its whole tree belongs to that turn while the turn runs. Either way the process's own
 * loopback model gateway is a property of the process (see process-markers).
 */
export type RootOwner =
  | { kind: 'lease'; gatewayPorts: readonly number[] }
  | { kind: 'turn'; invocationId: string; gatewayPorts: readonly number[] };

interface NotedBinding {
  pid: number;
  to: string;
  fresh: boolean;
  at: number;
  seq: number;
}

/**
 * F325: which processes serve which running turn. A turn's processes are found by what they carry, not
 * by when or in what order the meter happened to look: each of the API's children has its markers read
 * once (see process-markers) and is matched again at every reading, so a process is found whether it
 * started before its turn was registered, beside a helper the turn also bound, or after an earlier one
 * exited. A per-turn CLI that `spawnCli` bound `fresh` keeps its turn after the binding goes away.
 *
 * Everything here belongs to a process, not to a pid: a pid can be reused between two readings. A
 * binding names only a pid, so it is tied to a process by the first process table read after it: the
 * process holding that pid then, if it started no later than the binding.
 */
export class TurnProcesses {
  private readonly markers = new Map<string, ProcessMarkers>();
  /** Processes a pool has leased: they follow their leases, never their markers. */
  private readonly leased = new Set<string>();
  /** Processes `spawnCli` started for a turn. */
  private readonly spawnedFor = new Map<string, string>();
  private noted: NotedBinding[] = [];
  private bindSeq = 0;
  /** The latest binding change of each pid (bind or release), by sequence. */
  private readonly lastChange = new Map<number, number>();

  constructor(
    private readonly hostPid: number,
    private readonly readMarkers: (pids: number[]) => Promise<Map<number, ProcessMarkers> | null>,
  ) {}

  noteBinding(change: ProcessBindingChange, at: number): void {
    this.bindSeq += 1;
    this.lastChange.set(change.pid, this.bindSeq);
    if (change.to === null) return;
    this.noted.push({ pid: change.pid, to: change.to, fresh: change.fresh, at, seq: this.bindSeq });
  }

  /** Call just before requesting a process table; pass the result to `resolve` with that table. */
  beginRead(): number {
    return this.bindSeq;
  }

  /** Ties the bindings noted before this table was requested to the processes that hold their pids. */
  resolve(table: ReadonlyMap<number, ProcessRow>, readFrom: number): void {
    this.noted = this.noted.filter((binding) => {
      if (binding.seq > readFrom) return true; // after this table was requested: the next one decides
      const row = table.get(binding.pid);
      if (row && startedAtMs(row) <= binding.at) {
        const identity = processIdentity(row);
        if (binding.fresh) this.spawnedFor.set(identity, binding.to);
        else this.leased.add(identity);
      }
      return false;
    });
  }

  /**
   * Whether a binding touched this pid after `readFrom` — while its process table, markers or bytes were
   * being read, whether or not that binding has been tied to a process yet.
   */
  changedSince(pid: number, readFrom: number): boolean {
    return (this.lastChange.get(pid) ?? 0) > readFrom;
  }

  isLeased(row: ProcessRow): boolean {
    return this.leased.has(processIdentity(row));
  }

  /** Reads the markers of the API's children not read yet; one that could not be read is tried again later. */
  async readNew(table: ReadonlyMap<number, ProcessRow>): Promise<void> {
    const pending = [...table.values()].filter(
      (row) => row.ppid === this.hostPid && !this.markers.has(processIdentity(row)),
    );
    if (pending.length === 0) return;
    const read = await this.readMarkers(pending.map((row) => row.pid));
    // One process the read cannot describe (exiting right then) must not keep the others unread.
    const results = read ?? (pending.length > 1 ? await this.readEach(pending) : new Map());
    for (const row of pending) {
      const markers = results.get(row.pid);
      if (markers) this.markers.set(processIdentity(row), markers);
    }
  }

  /** Every root to read now: leased hosts bound to a running turn, and running turns' own processes. */
  roots(
    table: ReadonlyMap<number, ProcessRow>,
    bound: ReadonlyMap<number, string>,
    running: (invocationId: string) => boolean,
  ): Map<number, RootOwner> {
    const roots = new Map<number, RootOwner>();
    for (const [pid, owner] of bound) {
      const row = table.get(pid);
      if (row && this.isLeased(row) && running(owner)) roots.set(pid, this.leaseOf(row));
    }
    for (const row of table.values()) {
      if (row.ppid !== this.hostPid && !this.spawnedFor.has(processIdentity(row))) continue;
      const owner = this.turnOf(row, running);
      if (owner) roots.set(row.pid, owner);
    }
    return roots;
  }

  /** The root a binding change is read under: a leased host follows its lease even while it is idle. */
  rootOfChange(
    pid: number,
    table: ReadonlyMap<number, ProcessRow>,
    running: (invocationId: string) => boolean,
  ): RootOwner | undefined {
    const row = table.get(pid);
    if (!row) return undefined;
    return this.isLeased(row) ? this.leaseOf(row) : this.turnOf(row, running);
  }

  /** Forgets processes that are gone (a change after `readFrom` is kept for the readings still to decide on it). */
  retain(table: ReadonlyMap<number, ProcessRow>, readFrom: number): void {
    for (const [pid, seq] of this.lastChange) if (!table.has(pid) && seq <= readFrom) this.lastChange.delete(pid);
    const live = new Set([...table.values()].map(processIdentity));
    for (const identity of this.markers.keys()) if (!live.has(identity)) this.markers.delete(identity);
    for (const identity of this.leased) if (!live.has(identity)) this.leased.delete(identity);
    for (const identity of this.spawnedFor.keys()) if (!live.has(identity)) this.spawnedFor.delete(identity);
  }

  /** The turn a root was started for, while that turn is running. */
  private turnOf(row: ProcessRow, running: (invocationId: string) => boolean): RootOwner | undefined {
    if (this.isLeased(row)) return undefined;
    const identity = processIdentity(row);
    const markers = this.markers.get(identity);
    const invocationId = markers?.invocationId ?? this.spawnedFor.get(identity);
    if (!invocationId || !running(invocationId)) return undefined;
    return { kind: 'turn', invocationId, gatewayPorts: markers?.gatewayPorts ?? [] };
  }

  private leaseOf(row: ProcessRow): RootOwner {
    return { kind: 'lease', gatewayPorts: this.markers.get(processIdentity(row))?.gatewayPorts ?? [] };
  }

  private async readEach(rows: readonly ProcessRow[]): Promise<Map<number, ProcessMarkers>> {
    const results = new Map<number, ProcessMarkers>();
    for (const row of rows) {
      const markers = (await this.readMarkers([row.pid]))?.get(row.pid);
      if (markers) results.set(row.pid, markers);
    }
    return results;
  }
}
