import { useCallback, useEffect, useState } from "react";
import { api, subscribeGlobalEvents, type ElevateSessionInfo } from "./api.ts";
import { relayClient } from "./relayClient.ts";

export function formatElevateRemaining(sec: number): string {
  const clamped = Math.max(0, Math.floor(sec));
  const m = Math.floor(clamped / 60);
  const s = clamped % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

export function computeRemainingSec(expiresAt?: string, nowMs = Date.now()): number {
  if (!expiresAt) return 0;
  const expMs = Date.parse(expiresAt);
  if (!Number.isFinite(expMs)) return 0;
  return Math.max(0, Math.ceil((expMs - nowMs) / 1000));
}

// Shared module-level store so the topbar tag and all historical approval cards
// share ONE initial fetch, ONE SSE subscription, and ONE 1-second tick timer.
// Monotonic `storeVersion` prevents a late GET snapshot from overwriting newer
// SSE notifications or local revoke actions.
type StoreListener = () => void;
const listeners = new Set<StoreListener>();
const sessionsByTopic = new Map<string, ElevateSessionInfo>();
const revokingTopics = new Set<string>();
let cachedSupported: boolean | null = null;
let loadedOnce = false;
let storeVersion = 0;
let unsubSSE: (() => void) | null = null;
let tickTimer: ReturnType<typeof setInterval> | null = null;

function emitStore() {
  for (const fn of Array.from(listeners)) {
    try {
      fn();
    } catch {
      // isolate subscriber errors
    }
  }
}

function syncTickTimer() {
  if (sessionsByTopic.size > 0 && listeners.size > 0) {
    if (tickTimer !== null) return;
    tickTimer = setInterval(() => {
      let changed = false;
      const now = Date.now();
      for (const [tid, s] of Array.from(sessionsByTopic.entries())) {
        if (computeRemainingSec(s.expiresAt, now) <= 0) {
          sessionsByTopic.delete(tid);
          changed = true;
        }
      }
      if (sessionsByTopic.size === 0 && tickTimer !== null) {
        clearInterval(tickTimer);
        tickTimer = null;
      }
      if (changed || sessionsByTopic.size > 0) {
        emitStore();
      }
    }, 1000);
  } else if (tickTimer !== null) {
    clearInterval(tickTimer);
    tickTimer = null;
  }
}

export function applyElevateSessionSnapshot(
  reqVersion: number,
  supported: boolean,
  sessions?: ElevateSessionInfo[],
): boolean {
  if (reqVersion !== storeVersion) {
    return false;
  }
  cachedSupported = supported;
  loadedOnce = true;
  sessionsByTopic.clear();
  if (supported && Array.isArray(sessions)) {
    const now = Date.now();
    for (const s of sessions) {
      if (computeRemainingSec(s.expiresAt, now) > 0) {
        sessionsByTopic.set(s.topicId, s);
      }
    }
  }
  syncTickTimer();
  emitStore();
  return true;
}

export function applyElevateSessionEvent(
  topicId: string,
  active: boolean,
  session?: ElevateSessionInfo,
): void {
  storeVersion += 1;
  cachedSupported = true;
  if (active && session && computeRemainingSec(session.expiresAt) > 0) {
    sessionsByTopic.set(topicId, session);
  } else {
    sessionsByTopic.delete(topicId);
  }
  syncTickTimer();
  emitStore();
}

export function getElevateStoreStateForTest(topicId: string): {
  version: number;
  active: boolean;
} {
  const s = sessionsByTopic.get(topicId);
  return {
    version: storeVersion,
    active: Boolean(s && computeRemainingSec(s.expiresAt) > 0),
  };
}

export function resetElevateStoreForTest(): void {
  if (tickTimer !== null) {
    clearInterval(tickTimer);
    tickTimer = null;
  }
  if (unsubSSE) {
    unsubSSE();
    unsubSSE = null;
  }
  listeners.clear();
  sessionsByTopic.clear();
  revokingTopics.clear();
  cachedSupported = null;
  loadedOnce = false;
  storeVersion = 0;
}

function refreshAllSessions() {
  if (relayClient.isRemoteMode() || cachedSupported === false) return;
  const reqVersion = storeVersion;
  void api
    .getElevateSession()
    .then((res) => {
      applyElevateSessionSnapshot(reqVersion, res.supported, res.sessions);
    })
    .catch(() => {
      // Non-critical status poll; keep quiet on transient errors.
    });
}

function ensureStoreActive() {
  if (relayClient.isRemoteMode() || cachedSupported === false) return;
  if (!unsubSSE) {
    unsubSSE = subscribeGlobalEvents({
      onElevateSessionUpdated: (ev) => {
        applyElevateSessionEvent(ev.topicId, ev.active, ev.session);
      },
      onReconnect: refreshAllSessions,
    });
  }
  if (!loadedOnce) {
    loadedOnce = true;
    refreshAllSessions();
  }
  syncTickTimer();
}

function teardownStoreIfUnused() {
  if (listeners.size > 0) return;
  if (tickTimer !== null) {
    clearInterval(tickTimer);
    tickTimer = null;
  }
  if (unsubSSE) {
    unsubSSE();
    unsubSSE = null;
  }
  loadedOnce = false;
}

export function useElevateTopicSession(topicId: string, enabled = true) {
  const isLocal = enabled && Boolean(topicId) && !relayClient.isRemoteMode();
  const [, setTick] = useState(0);

  useEffect(() => {
    if (!isLocal) return;
    const listener = () => setTick((v) => v + 1);
    listeners.add(listener);
    ensureStoreActive();
    return () => {
      listeners.delete(listener);
      teardownStoreIfUnused();
    };
  }, [isLocal]);

  const session = isLocal ? (sessionsByTopic.get(topicId) ?? null) : null;
  const remainingSec = session ? computeRemainingSec(session.expiresAt) : 0;
  const revoking = isLocal && revokingTopics.has(topicId);

  const revoke = useCallback(async () => {
    if (!isLocal || revokingTopics.has(topicId)) return;
    storeVersion += 1;
    revokingTopics.add(topicId);
    emitStore();
    try {
      await api.revokeElevateSession(topicId);
      storeVersion += 1;
      sessionsByTopic.delete(topicId);
      syncTickTimer();
    } finally {
      revokingTopics.delete(topicId);
      emitStore();
    }
  }, [isLocal, topicId]);

  return {
    active: Boolean(session && remainingSec > 0),
    session,
    remainingSec,
    revoking,
    revoke,
  };
}
