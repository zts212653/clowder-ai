import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  readUnixProcessSnapshot,
  resolveCatCafeDataRoot,
  sameUnixProcess,
  type UnixProcessIdentity,
} from '../../../../../utils/cli-process-ownership.js';
import { currentWindowsApiJob, type WindowsJobOwnerRecord } from '../../../../../utils/windows-job-owner.js';
import {
  isNativeTurnRetiredFromSnapshot,
  NativeProfileBusyError,
  type NativeProfileLeaseLayout,
  type NativeProfileTurnScope,
  nativeTurnEnvironmentMarkers,
  openNativeTurnStore,
  type ProfileTurnOwner,
  type ProfileTurnWindowsJob,
  parseNativeTurnOwner,
  retireOrphanCredentials,
} from './store.js';
import { isWin32NativeTurnRetired, readWin32ProcessIdentity } from './win32-process-identity.js';

let ownIdentity: UnixProcessIdentity | undefined;
let pendingIdentity: Promise<void> | undefined;

async function probeOwnIdentity(): Promise<void> {
  ownIdentity =
    process.platform === 'win32'
      ? ((await readWin32ProcessIdentity(process.pid)) ?? undefined)
      : (await readUnixProcessSnapshot({ pids: [process.pid] }))?.get(process.pid);
}

function ensureOwnIdentity(): Promise<void> {
  // Concurrent cold starts must not race to overwrite the same process identity.
  pendingIdentity ??= probeOwnIdentity().finally(() => {
    pendingIdentity = undefined;
  });
  return pendingIdentity;
}

function sqliteBusy(error: unknown): boolean {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
  return code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED';
}

async function isRetired(owner: ProfileTurnOwner, home: string, layout: NativeProfileLeaseLayout): Promise<boolean> {
  // A verified birth identity is stable for this API's entire lifetime.
  if (owner.identity.pid === process.pid && sameUnixProcess(owner.identity, ownIdentity)) return false;
  if (process.platform === 'win32') return isWin32NativeTurnRetired(owner, home, layout);
  const exact = await readUnixProcessSnapshot({ pids: [owner.identity.pid] });
  if (!exact || sameUnixProcess(owner.identity, exact.get(owner.identity.pid))) return false;
  const snapshot = await readUnixProcessSnapshot({
    includeEnvironment: true,
    environmentMarkers: nativeTurnEnvironmentMarkers(owner, home, layout),
  });
  return snapshot !== null && isNativeTurnRetiredFromSnapshot(owner, home, snapshot, layout);
}

type NativeTurnRelease = (() => Promise<void>) & {
  bindWindowsCarrierJob?: (job: WindowsJobOwnerRecord) => () => void;
};

/** Async proof happens outside the write transaction; exact token+owner CAS fences the subsequent claim. */
export async function acquireNativeProfileTurnAsync(
  home: string,
  layout: NativeProfileLeaseLayout,
  invocationId?: string,
  scope: NativeProfileTurnScope = {},
  signal?: AbortSignal,
): Promise<NativeTurnRelease> {
  signal?.throwIfAborted();
  if (!ownIdentity) await ensureOwnIdentity();
  if (!ownIdentity) throw new Error('Native profile ownership requires a verified process birth identity');
  const identity = ownIdentity;
  let store: ReturnType<typeof openNativeTurnStore>;
  try {
    store = openNativeTurnStore(home, scope, 0);
  } catch (error) {
    if (sqliteBusy(error)) throw new NativeProfileBusyError('Native profile database is busy');
    throw error;
  }
  const { db, table, key, value } = store;
  const token = randomUUID();
  const activeWinJob = process.platform === 'win32' ? currentWindowsApiJob() : null;
  const next: ProfileTurnOwner = {
    identity,
    dataRoot: resolveCatCafeDataRoot(),
    ...(invocationId ? { invocationId } : {}),
    ...(scope.runHome ? { runHome: scope.runHome } : {}),
    ...(scope.preparation ? { preparation: true } : {}),
    ...(scope.trackWindowsCarrierJobs ? { windowsCarrierJobs: [] } : {}),
    ...(activeWinJob
      ? {
          windowsJob: {
            jobName: activeWinJob.record.jobName,
            sessionId: activeWinJob.record.sessionId,
          },
        }
      : {}),
  };
  try {
    const previous = db.prepare(`SELECT token, owner FROM ${table} WHERE ${key} = ?`).get(value) as
      | { token: string; owner: string }
      | undefined;
    if (previous && scope.requireUnowned) throw new NativeProfileBusyError('Native profile already has an owner');
    const owner = previous ? parseNativeTurnOwner(previous.owner, home, layout) : undefined;
    if (owner && !(await isRetired(owner, home, layout)))
      throw new NativeProfileBusyError('Another native turn still owns this conversation or preparation');
    signal?.throwIfAborted();
    db.transaction(() => {
      const current = db.prepare(`SELECT token, owner FROM ${table} WHERE ${key} = ?`).get(value) as
        | { token: string; owner: string }
        | undefined;
      if (current?.token !== previous?.token || current?.owner !== previous?.owner)
        throw new NativeProfileBusyError('Native profile ownership changed during process observation');
      if (owner && !owner.preparation) retireOrphanCredentials(owner.runHome ?? home, home, layout);
      db.prepare(`INSERT INTO ${table} (${key}, token, owner) VALUES (?, ?, ?)
        ON CONFLICT(${key}) DO UPDATE SET token = excluded.token, owner = excluded.owner`).run(
        value,
        token,
        JSON.stringify(next),
      );
    }).immediate();
  } catch (error) {
    db.close();
    if (sqliteBusy(error)) throw new NativeProfileBusyError('Native profile database is busy');
    throw error;
  }
  let releasing: Promise<void> | undefined;
  const release: NativeTurnRelease = () => {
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
  if (scope.trackWindowsCarrierJobs) {
    let jobs: readonly ProfileTurnWindowsJob[] = [];
    const updateJobs = (windowsCarrierJobs: readonly ProfileTurnWindowsJob[]) => {
      const result = db
        .prepare(`UPDATE ${table} SET owner = ? WHERE ${key} = ? AND token = ?`)
        .run(JSON.stringify({ ...next, windowsCarrierJobs }), value, token);
      if (result.changes !== 1) throw new NativeProfileBusyError('Native profile ownership changed before Job update');
      jobs = windowsCarrierJobs;
    };
    release.bindWindowsCarrierJob = ({ jobName, sessionId, controller }) => {
      if (controller?.pid !== identity.pid || controller.createdAt !== identity.startedAt)
        throw new Error('Windows provider Job belongs to a different API process');
      updateJobs([...jobs, { jobName, sessionId }]);
      return () => {
        const remaining = jobs.filter((job) => job.jobName !== jobName);
        try {
          updateJobs(remaining);
        } catch (error) {
          if (!sqliteBusy(error)) throw error;
          // This Job is already confirmed absent. Keep its durable proof until the next write.
          jobs = remaining;
        }
      };
    };
  }
  return release;
}

/** Acquire an installed profile slot without discarding a live writer's proof. */
export async function waitForNativeProfileLease(
  home: string,
  input: NativeProfileTurnScope & {
    readonly invocationId?: string;
    readonly signal?: AbortSignal;
    readonly layout: NativeProfileLeaseLayout;
  },
) {
  const signal = input.signal
    ? AbortSignal.any([input.signal, AbortSignal.timeout(30_000)])
    : AbortSignal.timeout(30_000);
  for (;;) {
    signal.throwIfAborted();
    try {
      return await acquireNativeProfileTurnAsync(home, input.layout, input.invocationId, input, signal);
    } catch (error) {
      if (!(error instanceof NativeProfileBusyError)) throw error;
      await delay(250, undefined, { signal });
    }
  }
}

export async function acquireNativeProcessLease({
  home,
  runHome,
  accountHome,
  conversationId,
  invocationId,
  layout,
  signal,
}: {
  home: string;
  runHome: string;
  accountHome?: string;
  conversationId?: string;
  invocationId?: string;
  layout: NativeProfileLeaseLayout;
  signal: AbortSignal;
}) {
  const trackWindowsCarrierJobs = process.platform === 'win32';
  const scope = { layout, signal, invocationId, trackWindowsCarrierJobs };
  const startup: NativeTurnRelease[] = [];
  let conversation: NativeTurnRelease | undefined;
  let job: WindowsJobOwnerRecord | undefined;
  let bound = false;
  async function close() {
    await Promise.all([...startup.map((release) => release()), conversation?.()]);
  }
  try {
    if (conversationId) conversation = await waitForNativeProfileLease(home, { ...scope, conversationId, runHome });
    startup.push(await waitForNativeProfileLease(home, { ...scope, runHome }));
    if (accountHome && accountHome !== home) startup.push(await waitForNativeProfileLease(accountHome, scope));
  } catch (error) {
    await close();
    throw error;
  }
  return {
    bindWindowsJob(record: WindowsJobOwnerRecord) {
      job = record;
      for (const release of startup) release.bindWindowsCarrierJob?.(record);
      conversation?.bindWindowsCarrierJob?.(record);
    },
    async bindConversation(id: string) {
      signal.throwIfAborted();
      if (bound) return;
      if (!conversation) {
        conversation = await acquireNativeProfileTurnAsync(
          home,
          layout,
          invocationId,
          {
            conversationId: id,
            runHome,
            trackWindowsCarrierJobs,
            requireUnowned: true,
          },
          signal,
        );
        if (job) conversation.bindWindowsCarrierJob?.(job);
      }
      await Promise.all(startup.map((release) => release()));
      bound = true;
    },
    close,
  };
}
