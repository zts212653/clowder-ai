'use client';

import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { getThreadIdFromPathname } from '@/components/ThreadSidebar/thread-navigation';
import { apiSessionIdentity } from '@/utils/api-session-identity';
import {
  type DesktopRestartSnapshot,
  readDesktopRestartSnapshot,
  restoreDesktopRestartSnapshot,
} from './desktopRestartResume';

export interface DesktopUpgradeResult {
  status: string;
  version: string;
  message?: string;
}

interface RestartResumeState {
  ready: boolean;
  snapshot: DesktopRestartSnapshot | null;
  notice: string | null;
  upgradeResult: DesktopUpgradeResult | null;
}

/** The one-shot host read, before the owner gate decides whether it may be applied. */
interface ResumeRead {
  snapshot: DesktopRestartSnapshot | null;
  upgradeResult: DesktopUpgradeResult | null;
}

const EMPTY_READ: ResumeRead = { snapshot: null, upgradeResult: null };

const MAX_VERSION = 64;
const MAX_STATUS = 64;
const MAX_MESSAGE = 500;

const subscribeOwner = (listener: () => void) => apiSessionIdentity.subscribe(listener);
const getOwnerUserId = () => apiSessionIdentity.getSnapshot().ownerUserId;
/** No session is observable during server rendering; the client snapshot takes over after hydration. */
const getServerOwnerUserId = () => null;

function readUpgradeResult(value: unknown): DesktopUpgradeResult | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  if (typeof record.status !== 'string' || !record.status.length || record.status.length > MAX_STATUS) return null;
  if (typeof record.version !== 'string' || !record.version.length || record.version.length > MAX_VERSION) return null;
  return {
    status: record.status,
    version: record.version,
    ...(typeof record.message === 'string' && record.message.length <= MAX_MESSAGE ? { message: record.message } : {}),
  };
}

/** The snapshot is only used for its message, and never for retrying a restart by itself. */
function upgradeNotice(result: DesktopUpgradeResult | null, restored: boolean): string {
  if (result && result.status === 'success') {
    return `已更新至 v${result.version}${restored ? '，会话已自动续接' : ''}`;
  }
  return restored ? '会话已自动续接' : '';
}

/**
 * Read the one-shot snapshot and the last upgrade result, then restore the conversation route,
 * reading anchor and a missing draft exactly once. This runs after the console may already be
 * mounted, which is deliberate: the console must start (and report itself ready) before the host
 * finishes its startup, so waiting for this read before mounting would deadlock a fast-runtime
 * trial. React StrictMode replays the effect, so the read is shared by every replay and the restore
 * lives inside it rather than in the effect cleanup.
 *
 * Draft storage is scoped by the observed session owner and re-hydrates when that owner first
 * appears. Restoring before then would write into a scope that is immediately discarded, which is
 * the "update lost my draft" bug. An owner-bound snapshot therefore waits for the identity and is
 * merged with `useSyncExternalStore` so a late identity re-runs the gate; it is dropped, never
 * re-scoped, when the observed owner is someone else. Snapshots written before owner scoping keep
 * their old immediate behaviour.
 */
export function useDesktopRestartResume({
  engineReady = false,
  threadId,
  noticeMs = 12_000,
}: {
  engineReady?: boolean;
  threadId?: string;
  noticeMs?: number;
} = {}) {
  const bridge = typeof window === 'undefined' ? undefined : (window.desktopBridge as DesktopBridge | undefined);
  const resumesAcrossRestart = !!bridge?.consumeRestartResume;
  const ownerUserId = useSyncExternalStore(subscribeOwner, getOwnerUserId, getServerOwnerUserId);
  const [read, setRead] = useState<ResumeRead | null>(resumesAcrossRestart ? null : EMPTY_READ);
  const [state, setState] = useState<RestartResumeState>({
    ready: !resumesAcrossRestart,
    snapshot: null,
    notice: null,
    upgradeResult: null,
  });
  const readOnce = useRef<Promise<ResumeRead> | null>(null);
  const restored = useRef(false);
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    if (!resumesAcrossRestart) return;
    const desktop = window.desktopBridge as DesktopBridge | undefined;
    readOnce.current ??= Promise.all([
      desktop?.consumeRestartResume
        ? Promise.resolve()
            .then(() => desktop.consumeRestartResume!())
            .catch(() => null)
        : Promise.resolve(null),
      desktop?.getLastUpgradeResult
        ? Promise.resolve()
            .then(() => desktop.getLastUpgradeResult!())
            .catch(() => null)
        : Promise.resolve(null),
    ]).then(([rawSnapshot, rawUpgrade]): ResumeRead => {
      const snapshot = rawSnapshot ? readDesktopRestartSnapshot(rawSnapshot) : null;
      return { snapshot, upgradeResult: readUpgradeResult(rawUpgrade) };
    });
    let active = true;
    void readOnce.current.then(
      (result) => {
        if (active) setRead(result);
      },
      () => {
        if (active) setRead(EMPTY_READ);
      },
    );
    return () => {
      active = false;
    };
  }, [resumesAcrossRestart]);

  useEffect(
    () => () => {
      if (noticeTimer.current) clearTimeout(noticeTimer.current);
    },
    [],
  );

  useEffect(() => {
    if (!resumesAcrossRestart || !read || restored.current) return;
    // Read the identity live at consumption: a render may have raced a session change.
    const owner = apiSessionIdentity.getSnapshot().ownerUserId;
    if (read.snapshot?.ownerUserId && !owner) return; // wait for the session owner to become known
    restored.current = true;

    const candidate = read.snapshot;
    const snapshot = candidate && (!candidate.ownerUserId || candidate.ownerUserId === owner) ? candidate : null;
    const result = snapshot ? restoreDesktopRestartSnapshot(snapshot, { ownerUserId: owner }) : null;
    const resumed =
      snapshot && getThreadIdFromPathname(window.location.pathname) === snapshot.threadId ? snapshot : null;
    const notice = [upgradeNotice(read.upgradeResult, Boolean(resumed)), resumed && result?.queueNotice]
      .filter(Boolean)
      .join(' · ');
    setState({ ready: true, snapshot: resumed, notice: notice || null, upgradeResult: read.upgradeResult });
    if (notice) {
      noticeTimer.current = setTimeout(() => {
        setState((previous) => ({ ...previous, notice: null }));
      }, noticeMs);
    }
  }, [noticeMs, ownerUserId, read, resumesAcrossRestart]);

  const applied = useRef(false);
  useEffect(() => {
    const snapshot = state.snapshot;
    if (!engineReady || applied.current || !snapshot || threadId !== snapshot.threadId) return;
    applied.current = true;
    window.clowderChat?.emit('workspace:resume', {
      workbench: snapshot.workbench,
      hash: snapshot.route?.hash,
    });
  }, [engineReady, state.snapshot, threadId]);

  return state;
}
