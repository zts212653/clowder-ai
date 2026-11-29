/**
 * F325: which process is serving which cat turn right now, read by the egress meter. A carrier binds
 * the root of the process tree it uses for a turn and unbinds when the turn lets go of it: a
 * per-turn CLI binds at spawn, a pooled host (Codex app-server, ACP) binds while its lease is held,
 * so a host that outlives the turn is never charged for the next one. One process serves one turn
 * at a time; a later bind of the same pid takes it over.
 *
 * Every change is announced with the owner before and after it, so the meter can read the process
 * at that moment and split its bytes between them (see InvocationEgressMeter).
 */
export interface ProcessBindingChange {
  pid: number;
  /** Turn that held the process until now; null = nobody (idle pooled host or a fresh spawn). */
  from: string | null;
  to: string | null;
  /** The process was started for `to` (a per-turn CLI), so everything under it belongs to that turn. */
  fresh: boolean;
}

export interface BindOptions {
  /** Set by spawners that started this process for the turn; pooled hosts leave it unset. */
  fresh?: boolean;
}

export type ProcessBindingListener = (change: ProcessBindingChange) => void;

export class InvocationProcessBindings {
  private readonly ownerByPid = new Map<number, string>();
  private readonly listeners = new Set<ProcessBindingListener>();

  bind(invocationId: string | undefined, pid: number | undefined, options: BindOptions = {}): () => void {
    if (!invocationId || !pid || !Number.isSafeInteger(pid) || pid <= 0) return () => {};
    const from = this.ownerByPid.get(pid) ?? null;
    this.ownerByPid.set(pid, invocationId);
    if (from !== invocationId) this.announce({ pid, from, to: invocationId, fresh: options.fresh === true });
    return () => {
      if (this.ownerByPid.get(pid) !== invocationId) return;
      this.ownerByPid.delete(pid);
      this.announce({ pid, from: invocationId, to: null, fresh: false });
    };
  }

  current(): ReadonlyMap<number, string> {
    return this.ownerByPid;
  }

  subscribe(listener: ProcessBindingListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private announce(change: ProcessBindingChange): void {
    for (const listener of this.listeners) listener(change);
  }
}

export const invocationProcessBindings = new InvocationProcessBindings();

export function bindInvocationProcess(
  invocationId: string | undefined,
  pid: number | undefined,
  options?: BindOptions,
): () => void {
  return invocationProcessBindings.bind(invocationId, pid, options);
}
