/**
 * F325: owner changes are announced synchronously, but a reading of the process happens later, so a
 * reading never sits exactly on a change. Each bound root pid counts its owner changes (epochs); every
 * baseline remembers the epoch it was taken in, and growth between a baseline and a reading is only
 * credited when its owner is certain.
 */
const KEPT_EPOCHS = 8;

export interface Lease {
  owner: string | null;
  /** When this epoch began (the bind or release call). */
  startedAt: number;
  /** The root was started for this owner, so its whole tree belongs to it. */
  fresh: boolean;
}

export class OwnerEpochs {
  private readonly byPid = new Map<number, { seq: number; leases: Map<number, Lease> }>();

  change(pid: number, to: string | null, at: number, fresh: boolean): void {
    const record = this.byPid.get(pid) ?? { seq: 0, leases: new Map<number, Lease>() };
    record.seq += 1;
    record.leases.set(record.seq, { owner: to, startedAt: at, fresh: to !== null && fresh });
    record.leases.delete(record.seq - KEPT_EPOCHS);
    this.byPid.set(pid, record);
  }

  /** 0 for a pid that never changed owner. */
  seq(pid: number): number {
    return this.byPid.get(pid)?.seq ?? 0;
  }

  /** undefined = not known (never bound, or too old to remember). */
  ownerAt(pid: number, epoch: number): string | null | undefined {
    return this.byPid.get(pid)?.leases.get(epoch)?.owner;
  }

  leaseAt(pid: number, epoch: number): Lease | undefined {
    return this.byPid.get(pid)?.leases.get(epoch);
  }

  retain(live: (pid: number) => boolean): void {
    for (const pid of this.byPid.keys()) if (!live(pid)) this.byPid.delete(pid);
  }
}

export interface EpochSpan {
  /** Epoch of the process's baseline; undefined = never read, null = taken while its owner changed. */
  base: number | null | undefined;
  /** Root's epoch when this reading began and when its counters came back. */
  start: number;
  end: number;
  ownerAt: (epoch: number) => string | null | undefined;
}

/**
 * Who the growth since the baseline belongs to; null = nobody can be sure, so it is dropped (the number
 * reads low, never high and never on another cat):
 * - no owner change since the baseline: that owner;
 * - exactly one change, and the process sat idle after it (a lease returned): the owner before it —
 *   the releasing turn's last bytes; only an idle host's own traffic in the moments before this
 *   reading could ride along;
 * - a never-read process: its current owner; the ledger counts it whole only if it provably started
 *   in this lease (see startedInLease), otherwise its first reading is only a baseline;
 * - anything else, including an owner change while this reading ran: dropped.
 */
export function creditOwner(span: EpochSpan): string | null {
  if (span.start !== span.end) return null;
  if (span.base === undefined || span.base === span.end) return span.ownerAt(span.end) ?? null;
  if (span.base === span.end - 1 && span.ownerAt(span.end) === null) return span.ownerAt(span.base) ?? null;
  return null;
}

/** The epoch a reading's counters become the baseline of; null when the owner moved while it ran. */
export function baselineEpoch(span: Pick<EpochSpan, 'start' | 'end'>): number | null {
  return span.start === span.end ? span.end : null;
}

/**
 * A never-read process of a pooled host belongs whole to the current owner only when it provably
 * started during this lease: under a root started for it (`fresh`), or with a start time strictly after
 * the lease began. `ps` start times have one-second resolution, so a process from the same second as the
 * lease is not proof: an invocation may begin preparing long before it acquires a host whose previous
 * user just started that process. (Processes started for one turn never come here; see turn-processes.)
 */
export function startedInLease(lease: Lease | undefined, processStartedMs: number): boolean {
  return lease !== undefined && (lease.fresh || processStartedMs > lease.startedAt);
}
