'use client';

import { useEffect, useRef, useState } from 'react';
import { getThreadIdFromPathname } from '@/components/ThreadSidebar/thread-navigation';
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

type ResumeRead = Omit<RestartResumeState, 'ready'>;

const MAX_VERSION = 64;
const MAX_STATUS = 64;
const MAX_MESSAGE = 500;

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
  const [state, setState] = useState<RestartResumeState>({
    ready: !resumesAcrossRestart,
    snapshot: null,
    notice: null,
    upgradeResult: null,
  });
  const read = useRef<Promise<ResumeRead> | null>(null);

  useEffect(() => {
    if (!resumesAcrossRestart) return;
    const desktop = window.desktopBridge as DesktopBridge | undefined;
    read.current ??= Promise.all([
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
      const upgradeResult = readUpgradeResult(rawUpgrade);
      const restored = snapshot && restoreDesktopRestartSnapshot(snapshot);
      const resumed =
        snapshot && getThreadIdFromPathname(window.location.pathname) === snapshot.threadId ? snapshot : null;
      const notice = [upgradeNotice(upgradeResult, Boolean(resumed)), resumed && restored?.queueNotice]
        .filter(Boolean)
        .join(' · ');
      return { snapshot: resumed, notice: notice || null, upgradeResult };
    });
    let active = true;
    let noticeTimer: ReturnType<typeof setTimeout> | undefined;
    void read.current.then(
      (result) => {
        if (!active) return;
        setState({ ready: true, ...result });
        if (result.notice) {
          noticeTimer = setTimeout(() => {
            if (active) setState((previous) => ({ ...previous, notice: null }));
          }, noticeMs);
        }
      },
      () => {
        if (active) setState((previous) => ({ ...previous, ready: true }));
      },
    );
    return () => {
      active = false;
      if (noticeTimer) clearTimeout(noticeTimer);
    };
  }, [noticeMs, resumesAcrossRestart]);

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
