import { randomUUID } from 'node:crypto';
import type { AcpClient } from '../providers/acp/AcpClient.js';
import { AcpRetirementBarrier, waitForAcpRetirement } from '../providers/acp/lifecycle/acp-retirement-barrier.js';

type Carrier = {
  client: AcpClient;
  startup: AbortController;
  ready: Promise<unknown>;
  sessions: Set<string>;
  leases: number;
  idle?: ReturnType<typeof setTimeout>;
  draining: boolean;
  initializing: boolean;
};

/** One configured member owns the processes. Logical sessions and their turns own only leases. */
export function createAcpStdioLeases(input: {
  createClient: () => AcpClient;
  maxProcesses: number;
  idleTtlMs: number;
  multiplex: boolean;
  lifetime: AbortSignal;
  predecessor?: () => Promise<void> | undefined;
}) {
  const carriers = new Set<Carrier>();
  const owners = new Map<string, Carrier>();
  const active = new Set<string>();
  const releases = new Map<string, Promise<void>>();
  const sealed = new Set<string>();
  const retirement = new AcpRetirementBarrier();
  const scope = 'carrier';
  let retiring = false;
  let resolveEmpty: (() => void) | undefined;
  const empty = new Promise<void>((resolve) => {
    resolveEmpty = resolve;
  });
  let coldStartCount = 0;
  let warmHitCount = 0;
  let evictionCount = 0;
  let zombieCleanupCount = 0;

  const retire = (carrier: Carrier) => {
    clearTimeout(carrier.idle);
    carriers.delete(carrier);
    carrier.startup.abort();
    for (const id of carrier.sessions) if (owners.get(id) === carrier) owners.delete(id);
    const stopped = retirement.track(scope, () => carrier.client.close(), carrier.client.pid);
    if (retiring && !carriers.size) resolveEmpty?.();
    return stopped;
  };

  const stop = async () => {
    const exits = await Promise.allSettled([...carriers].map(retire));
    const failures = exits.filter((exit) => exit.status === 'rejected').map((exit) => exit.reason);
    if (failures.length) throw new AggregateError(failures, 'ACP carrier stop could not be confirmed');
    await retirement.drain();
  };

  const retireWhenIdle = async () => {
    retiring = true;
    for (const carrier of carriers) {
      if (!carrier.leases) void retire(carrier).catch(() => {});
    }
    if (!carriers.size) resolveEmpty?.();
    await empty;
    // The successor bounds its own wait. Exact late child exit can still clear this shared fence.
    await retirement.wait(scope, new AbortController().signal);
  };

  return {
    async acquire(requestedId: string | undefined, signal: AbortSignal) {
      if (retiring) throw new Error('ACP carrier is retiring');
      const admission = AbortSignal.any([input.lifetime, signal, AbortSignal.timeout(30_000)]);
      admission.throwIfAborted();
      const predecessor = input.predecessor?.();
      if (predecessor) await waitForAcpRetirement(predecessor, admission);
      await retirement.wait(scope, admission);

      for (const carrier of carriers) {
        if (carrier.initializing || (carrier.client.isAlive && carrier.client.isCwdIntact)) continue;
        if (carrier.leases) {
          carrier.draining = true;
          continue;
        }
        zombieCleanupCount++;
        void retire(carrier).catch(() => {});
      }
      await retirement.wait(scope, admission);
      admission.throwIfAborted();

      if (retiring) throw new Error('ACP carrier is retiring');
      let sessionId = requestedId;
      const resumeAvailable = !sessionId || !sealed.has(sessionId);
      if (!resumeAvailable) sessionId = undefined;
      if (sessionId && (active.has(sessionId) || releases.has(sessionId)))
        throw new Error('ACP session already has an active or closing turn');

      const canLease = (entry: Carrier) => !entry.draining && (input.multiplex || entry.leases === 0);
      const owner = sessionId ? owners.get(sessionId) : undefined;
      if (owner?.draining) throw new Error('ACP session carrier retirement is still unconfirmed');
      let carrier = owner && canLease(owner) ? owner : [...carriers].find(canLease);
      if (carrier) warmHitCount++;
      else {
        if (carriers.size >= input.maxProcesses) throw new Error('ACP process pool at capacity');
        const client = input.createClient();
        carrier = {
          client,
          startup: new AbortController(),
          sessions: new Set(),
          leases: 0,
          ready: Promise.resolve(),
          draining: false,
          initializing: true,
        };
        const starting = carrier;
        starting.ready = client
          .initialize(AbortSignal.any([input.lifetime, starting.startup.signal]))
          .catch(async (error) => {
            starting.draining = true;
            if (carriers.has(starting)) await retire(starting);
            throw error;
          })
          .finally(() => {
            starting.initializing = false;
          });
        void starting.ready.catch(() => {});
        carriers.add(starting);
        coldStartCount++;
      }
      const entry = carrier;
      const client = entry.client;
      entry.leases++;
      clearTimeout(entry.idle);
      if (sessionId) active.add(sessionId);

      let released = false;
      const release = async () => {
        if (released) return false;
        released = true;
        if (sessionId) {
          active.delete(sessionId);
          if (!client.isSessionSafeForReuse(sessionId)) {
            // A live carrier may still be finishing the cancelled turn, so the session is never
            // reused in place. A single-flight carrier is retired on this release, which leaves
            // nothing live upstream: an agent that loads sessions by id can resume an explicitly
            // cancelled session on the next carrier instead of rebuilding it from replayed history.
            // Multiplexed carriers, other terminations and timeouts keep the session sealed, as does
            // a client that does not report the probe.
            const resumableByLoad =
              !input.multiplex &&
              (client as Partial<AcpClient>).isSessionResumableByLoad?.call(client, sessionId) === true;
            entry.sessions.delete(sessionId);
            if (owners.get(sessionId) === entry) owners.delete(sessionId);
            if (!input.multiplex) entry.draining = true;
            if (!resumableByLoad) sealed.add(sessionId);
          }
        }
        entry.leases--;
        if (entry.leases || !carriers.has(entry)) return false;
        if (entry.draining || retiring || input.lifetime.aborted || client.hasExited) {
          await retire(entry);
          return true;
        }
        entry.idle = setTimeout(() => {
          evictionCount++;
          void retire(entry).catch(() => {});
        }, input.idleTtlMs);
        entry.idle.unref();
        return false;
      };

      try {
        await waitForAcpRetirement(entry.ready, admission);
        admission.throwIfAborted();
      } catch (error) {
        if (entry.initializing && entry.leases === 1) entry.draining = true;
        await release();
        throw error;
      }

      return {
        id: randomUUID(),
        client,
        resumeAvailable,
        remember(nativeId: string) {
          if (nativeId !== sessionId && active.has(nativeId)) throw new Error('ACP session already has an active turn');
          if (sessionId) active.delete(sessionId);
          owners.get(nativeId)?.sessions.delete(nativeId);
          sessionId = nativeId;
          active.add(nativeId);
          owners.set(nativeId, entry);
          entry.sessions.add(nativeId);
        },
        async closeTurn() {
          if (!sessionId) return;
          if (!client.agentCapabilities?.sessionCapabilities?.close) {
            entry.draining = true;
            if (entry.leases > 1) throw new Error('Invocation MCP requires session/close on a shared ACP carrier');
            return;
          }
          try {
            await client.closeSession(sessionId);
          } catch (error) {
            entry.draining = true;
            throw error;
          }
        },
        release,
      };
    },
    async releaseSession(id: string) {
      const pending = releases.get(id);
      if (pending) return pending;
      const owner = owners.get(id);
      if (!owner) return;
      const close = owner.client
        .closeSession(id)
        .then(() => {
          owners.delete(id);
          owner.sessions.delete(id);
        })
        .finally(() => releases.delete(id));
      releases.set(id, close);
      return close;
    },
    stop,
    retireWhenIdle,
    getMetrics() {
      const activeLeaseCount = [...carriers].reduce((total, carrier) => total + carrier.leases, 0);
      return {
        liveProcessCount: carriers.size,
        idleProcessCount: [...carriers].filter(({ leases }) => leases === 0).length,
        activeLeaseCount,
        coldStartCount,
        warmHitCount,
        evictionCount,
        zombieCleanupCount,
      };
    },
  };
}
