import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  readUnixProcessSnapshot,
  resolveCatCafeDataRoot,
  sameUnixProcess,
  type UnixProcessIdentity,
} from '../../../../../../../utils/cli-process-ownership.js';
import { currentWindowsApiJob } from '../../../../../../../utils/windows-job-owner.js';
import {
  AgyNativeProfileBusyError,
  type AgyNativeTurnScope,
  isNativeTurnRetiredFromSnapshot,
  nativeTurnEnvironmentMarkers,
  openNativeTurnStore,
  type ProfileTurnOwner,
  parseNativeTurnOwner,
  retireOrphanCredentials,
} from './store.js';
import { isWin32NativeTurnRetired, readWin32ProcessIdentity } from './win32-process-identity.js';

let ownIdentity: UnixProcessIdentity | undefined;
function sqliteBusy(error: unknown): boolean {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
  return code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED';
}

async function isRetired(owner: ProfileTurnOwner, home: string): Promise<boolean> {
  // A verified birth identity is stable for this API's entire lifetime.
  if (owner.identity.pid === process.pid && sameUnixProcess(owner.identity, ownIdentity)) return false;
  if (process.platform === 'win32') return isWin32NativeTurnRetired(owner, home);
  const exact = await readUnixProcessSnapshot({ pids: [owner.identity.pid] });
  if (!exact || sameUnixProcess(owner.identity, exact.get(owner.identity.pid))) return false;
  const snapshot = await readUnixProcessSnapshot({
    includeEnvironment: true,
    environmentMarkers: nativeTurnEnvironmentMarkers(owner, home),
  });
  return snapshot !== null && isNativeTurnRetiredFromSnapshot(owner, home, snapshot);
}

export type AsyncProfileTurnLease = (() => Promise<void>) & {
  bindRun?: (runHome: string, runId: string, signal?: AbortSignal) => Promise<void>;
};

/** Async proof happens outside the write transaction; exact token+owner CAS fences the subsequent claim. */
export async function acquireAgyNativeProfileTurnAsync(
  home: string,
  invocationId?: string,
  scope: AgyNativeTurnScope = {},
  signal?: AbortSignal,
): Promise<AsyncProfileTurnLease> {
  signal?.throwIfAborted();
  ownIdentity ??=
    process.platform === 'win32'
      ? ((await readWin32ProcessIdentity(process.pid)) ?? undefined)
      : (await readUnixProcessSnapshot({ pids: [process.pid] }))?.get(process.pid);
  if (!ownIdentity) throw new Error('Native profile ownership requires a verified process birth identity');
  const identity = ownIdentity;
  let store: ReturnType<typeof openNativeTurnStore>;
  try {
    store = openNativeTurnStore(home, scope, 0);
  } catch (error) {
    if (sqliteBusy(error)) throw new AgyNativeProfileBusyError('Native profile database is busy');
    throw error;
  }
  const { db, table, key, value } = store;
  const token = randomUUID();
  try {
    const previous = db.prepare(`SELECT token, owner FROM ${table} WHERE ${key} = ?`).get(value) as
      | { token: string; owner: string }
      | undefined;
    const owner = previous ? parseNativeTurnOwner(previous.owner, home) : undefined;
    if (owner && !(await isRetired(owner, home)))
      throw new AgyNativeProfileBusyError('Another native turn still owns this conversation or preparation');
    signal?.throwIfAborted();
    db.transaction(() => {
      const current = db.prepare(`SELECT token, owner FROM ${table} WHERE ${key} = ?`).get(value) as
        | { token: string; owner: string }
        | undefined;
      if (current?.token !== previous?.token || current?.owner !== previous?.owner)
        throw new AgyNativeProfileBusyError('Native profile ownership changed during process observation');
      if (owner && !owner.preparation && !owner.preBind)
        retireOrphanCredentials(owner.runHome ?? home, home, owner.runId);
      const activeWinJob = process.platform === 'win32' ? currentWindowsApiJob() : null;
      const next: ProfileTurnOwner = {
        identity,
        dataRoot: resolveCatCafeDataRoot(),
        ...(invocationId ? { invocationId } : {}),
        ...(scope.runHome ? { runHome: scope.runHome } : {}),
        ...(scope.runId ? { runId: scope.runId } : {}),
        ...(scope.preparation ? { preparation: true } : {}),
        ...(scope.conversationId && !scope.runHome ? { preBind: true } : {}),
        ...(activeWinJob
          ? {
              windowsJob: {
                jobName: activeWinJob.record.jobName,
                sessionId: activeWinJob.record.sessionId,
              },
            }
          : {}),
      };
      db.prepare(`INSERT INTO ${table} (${key}, token, owner) VALUES (?, ?, ?)
        ON CONFLICT(${key}) DO UPDATE SET token = excluded.token, owner = excluded.owner`).run(
        value,
        token,
        JSON.stringify(next),
      );
    }).immediate();
  } catch (error) {
    db.close();
    if (sqliteBusy(error)) throw new AgyNativeProfileBusyError('Native profile database is busy');
    throw error;
  }
  let releasing: Promise<void> | undefined;
  const release: AsyncProfileTurnLease = () => {
    releasing ??= (async () => {
      const deadline = Date.now() + 5000;
      try {
        for (;;) {
          try {
            db.prepare(`DELETE FROM ${table} WHERE ${key} = ? AND token = ?`).run(value, token);
            return;
          } catch (error) {
            if (!sqliteBusy(error) || Date.now() >= deadline) throw error;
            await delay(25);
          }
        }
      } finally {
        db.close();
      }
    })();
    return releasing;
  };
  release.bindRun = async (runHome: string, runId: string, bindSignal?: AbortSignal) => {
    const effectiveSignal = bindSignal ?? signal;
    effectiveSignal?.throwIfAborted();
    if (releasing) {
      throw new AgyNativeProfileBusyError('Native conversation lease was released before binding run');
    }
    const activeWinJob = process.platform === 'win32' ? currentWindowsApiJob() : null;
    const updated: ProfileTurnOwner = {
      identity,
      dataRoot: resolveCatCafeDataRoot(),
      ...(invocationId ? { invocationId } : {}),
      runHome,
      runId,
      ...(scope.preparation ? { preparation: true } : {}),
      ...(activeWinJob
        ? {
            windowsJob: {
              jobName: activeWinJob.record.jobName,
              sessionId: activeWinJob.record.sessionId,
            },
          }
        : {}),
    };
    const payload = JSON.stringify(updated);
    const deadline = Date.now() + 5000;
    for (;;) {
      effectiveSignal?.throwIfAborted();
      if (releasing) {
        throw new AgyNativeProfileBusyError('Native conversation lease was released before binding run');
      }
      try {
        const result = db
          .prepare(`UPDATE ${table} SET owner = ? WHERE ${key} = ? AND token = ?`)
          .run(payload, value, token);
        if (result.changes !== 1) {
          throw new AgyNativeProfileBusyError('Native conversation lease token is no longer active during run bind');
        }
        return;
      } catch (error) {
        if (!sqliteBusy(error)) throw error;
        if (Date.now() >= deadline) throw new AgyNativeProfileBusyError('Native profile database is busy');
        await delay(25, undefined, effectiveSignal ? { signal: effectiveSignal } : undefined);
      }
    }
  };
  return release;
}
