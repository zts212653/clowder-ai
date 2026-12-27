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
type StoreListener = () => void;
const listeners = new Set<StoreListener>();
const sessionsByTopic = new Map<string, ElevateSessionInfo>();
const revokingTopics = new Set<string>();
let cachedSupported: boolean | null = null;
let loadedOnce = false;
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

function refreshAllSessions() {
  if (relayClient.isRemoteMode() || cachedSupported === false) return;
  void api
    .getElevateSession()
    .then((res) => {
      cachedSupported = res.supported;
      loadedOnce = true;
      sessionsByTopic.clear();
      if (res.supported && Array.isArray(res.sessions)) {
        const now = Date.now();
        for (const s of res.sessions) {
          if (computeRemainingSec(s.expiresAt, now) > 0) {
            sessionsByTopic.set(s.topicId, s);
          }
        }
      }
      syncTickTimer();
      emitStore();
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
        cachedSupported = true;
        if (ev.active && ev.session && computeRemainingSec(ev.session.expiresAt) > 0) {
          sessionsByTopic.set(ev.topicId, ev.session);
        } else {
          sessionsByTopic.delete(ev.topicId);
        }
        syncTickTimer();
        emitStore();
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
    revokingTopics.add(topicId);
    emitStore();
    try {
      await api.revokeElevateSession(topicId);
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
