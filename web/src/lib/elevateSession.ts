import { useCallback, useEffect, useState } from "react";
import { api, subscribeGlobalEvents, type ElevateSessionInfo } from "./api.ts";
import { relayClient } from "./relayClient.ts";

let cachedSupported: boolean | null = null;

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

export function useElevateTopicSession(topicId: string, enabled = true) {
  const [session, setSession] = useState<ElevateSessionInfo | null>(null);
  const [remainingSec, setRemainingSec] = useState(0);
  const [revoking, setRevoking] = useState(false);

  const isLocal = enabled && Boolean(topicId) && !relayClient.isRemoteMode();

  useEffect(() => {
    if (!isLocal || cachedSupported === false) {
      setSession(null);
      setRemainingSec(0);
      return;
    }
    let alive = true;
    const apply = (next: ElevateSessionInfo | null) => {
      if (!alive) return;
      if (!next) {
        setSession(null);
        setRemainingSec(0);
        return;
      }
      const rem = computeRemainingSec(next.expiresAt);
      if (rem <= 0) {
        setSession(null);
        setRemainingSec(0);
        return;
      }
      setSession(next);
      setRemainingSec(rem);
    };

    const load = () => {
      void api
        .getElevateSession(topicId)
        .then((res) => {
          cachedSupported = res.supported;
          if (!res.supported || !res.active || !res.session) {
            apply(null);
          } else {
            apply(res.session);
          }
        })
        .catch(() => {
          // Non-critical status poll; keep quiet on transient errors.
        });
    };

    load();
    const unsub = subscribeGlobalEvents({
      onElevateSessionUpdated: (ev) => {
        if (ev.topicId !== topicId) return;
        cachedSupported = true;
        apply(ev.active && ev.session ? ev.session : null);
      },
      onReconnect: load,
    });

    return () => {
      alive = false;
      unsub();
    };
  }, [isLocal, topicId]);

  useEffect(() => {
    if (!session) return;
    const tick = () => {
      const rem = computeRemainingSec(session.expiresAt);
      setRemainingSec(rem);
      if (rem <= 0) {
        setSession(null);
      }
    };
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [session]);

  const revoke = useCallback(async () => {
    if (!isLocal || revoking) return;
    setRevoking(true);
    try {
      await api.revokeElevateSession(topicId);
      setSession(null);
      setRemainingSec(0);
    } finally {
      setRevoking(false);
    }
  }, [isLocal, revoking, topicId]);

  return {
    active: Boolean(session && remainingSec > 0),
    session,
    remainingSec,
    revoking,
    revoke,
  };
}
