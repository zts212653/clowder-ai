import type { ConnectionReading } from './host-readings.js';

/** One process in a reading, and the turn its growth since the previous reading belongs to. */
export interface LedgerProcess {
  /** `pid@startedAt`: a reused pid is a different process. */
  identity: string;
  pid: number;
  /** Turn to credit; null = growth belongs to nobody (idle pooled host) and is only absorbed. */
  creditTo: string | null;
  /** The process started during the credited turn, so all its sockets were opened in that turn. */
  startedForTurn: boolean;
  /** Owner epoch this reading becomes the baseline of (see owner-epochs); null = uncertain. */
  epoch: number | null;
}

export interface EgressCredit {
  txBytes: number;
  rxBytes: number;
}

/**
 * F325: per-socket counters of every process the meter has read, so totals come from growth and never
 * from nettop's per-process sum (which drops when a connection closes and forgets it).
 *
 * Each reading covers some processes; for those, growth of each outbound socket since the previous
 * reading goes to the process's current owner, and the reading becomes their new baseline. Processes
 * left out keep their baseline: an idle pooled host is not read, and its idle growth is absorbed by
 * the reading taken when its next lease begins. A socket not seen before belongs whole to the owner
 * when the process had been read before (it opened since), or when the process started for that turn;
 * on a never-read older process it is only a baseline.
 */
export class EgressLedger {
  private readonly sockets = new Map<string, { epoch: number | null; counters: Map<string, EgressCredit> }>();

  /** Epoch of a process's baseline; undefined = never read. */
  epochOf(identity: string): number | null | undefined {
    return this.sockets.get(identity)?.epoch;
  }

  apply(readings: readonly ConnectionReading[], processes: readonly LedgerProcess[]): Map<string, EgressCredit> {
    const byPid = new Map<number, ConnectionReading[]>();
    for (const reading of readings) byPid.set(reading.pid, [...(byPid.get(reading.pid) ?? []), reading]);
    const credits = new Map<string, EgressCredit>();
    for (const process of processes) {
      const previous = this.sockets.get(process.identity)?.counters;
      const next = new Map<string, EgressCredit>();
      for (const reading of byPid.get(process.pid) ?? []) {
        next.set(reading.key, { txBytes: reading.txBytes, rxBytes: reading.rxBytes });
        if (!reading.outbound || process.creditTo === null) continue;
        const credit = growth(reading, previous, process.startedForTurn);
        if (!credit) continue;
        const total = credits.get(process.creditTo) ?? { txBytes: 0, rxBytes: 0 };
        total.txBytes += credit.txBytes;
        total.rxBytes += credit.rxBytes;
        credits.set(process.creditTo, total);
      }
      this.sockets.set(process.identity, { epoch: process.epoch, counters: next });
    }
    return credits;
  }

  /** Drops processes that are gone. */
  retain(live: ReadonlySet<string>): void {
    for (const identity of this.sockets.keys()) if (!live.has(identity)) this.sockets.delete(identity);
  }
}

function growth(
  reading: ConnectionReading,
  previous: ReadonlyMap<string, EgressCredit> | undefined,
  startedForTurn: boolean,
): EgressCredit | undefined {
  const last = previous?.get(reading.key);
  if (last) {
    // A smaller counter under the same endpoints is a new socket that reused the port.
    return {
      txBytes: reading.txBytes >= last.txBytes ? reading.txBytes - last.txBytes : reading.txBytes,
      rxBytes: reading.rxBytes >= last.rxBytes ? reading.rxBytes - last.rxBytes : reading.rxBytes,
    };
  }
  return previous || startedForTurn ? { txBytes: reading.txBytes, rxBytes: reading.rxBytes } : undefined;
}
