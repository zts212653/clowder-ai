import {
  api,
  reconnectGlobalEvents,
  subscribeApiNetworkErrors,
  subscribeGlobalEvents,
} from "./api.ts";
import { isDesktopApp, recoverDesktopBackend } from "./desktopBridge.ts";
import { tr } from "./i18n.ts";

export type BackendConnStatus = "connected" | "reconnecting" | "disconnected";

export interface BackendConnectionState {
  status: BackendConnStatus;
  checking: boolean;
  lastError: string;
  handoverInProgress: boolean;
  /** Monotonic counter incremented every time connection recovers after being disconnected. */
  recoveredSeq: number;
}

const DISCONNECT_DEBOUNCE_MS = 1500;
const HANDOVER_GRACE_MS = 6000;
const DISCONNECTED_POLL_MS = 4000;

let state: BackendConnectionState = {
  status: "connected",
  checking: false,
  lastError: "",
  handoverInProgress: false,
  recoveredSeq: 0,
};

const listeners = new Set<() => void>();
let monitorRefs = 0;
let unsubGlobal: (() => void) | null = null;
let unsubApiErr: (() => void) | null = null;
let disconnectTimer: ReturnType<typeof setTimeout> | null = null;
let handoverTimer: ReturnType<typeof setTimeout> | null = null;
let pollTimer: ReturnType<typeof setInterval> | null = null;
let inFlightRetry: Promise<boolean> | null = null;
let autoDesktopRecoverTried = false;

function emit(): void {
  for (const fn of Array.from(listeners)) {
    try {
      fn();
    } catch {
      // isolate subscriber errors
    }
  }
}

function setState(patch: Partial<BackendConnectionState>): void {
  const next: BackendConnectionState = { ...state, ...patch };
  if (
    next.status === state.status &&
    next.checking === state.checking &&
    next.lastError === state.lastError &&
    next.handoverInProgress === state.handoverInProgress &&
    next.recoveredSeq === state.recoveredSeq
  ) {
    return;
  }
  state = next;
  emit();
}

function clearTimers(): void {
  if (disconnectTimer !== null) {
    clearTimeout(disconnectTimer);
    disconnectTimer = null;
  }
  if (handoverTimer !== null) {
    clearTimeout(handoverTimer);
    handoverTimer = null;
  }
  if (pollTimer !== null) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

function stopDisconnectedPoll(): void {
  if (pollTimer !== null) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

function markConnected(): void {
  if (disconnectTimer !== null) {
    clearTimeout(disconnectTimer);
    disconnectTimer = null;
  }
  if (handoverTimer !== null) {
    clearTimeout(handoverTimer);
    handoverTimer = null;
  }
  stopDisconnectedPoll();
  autoDesktopRecoverTried = false;
  const wasUnhealthy = state.status !== "connected";
  setState({
    status: "connected",
    checking: false,
    lastError: "",
    handoverInProgress: false,
    recoveredSeq: wasUnhealthy ? state.recoveredSeq + 1 : state.recoveredSeq,
  });
}

function startDisconnectedPoll(): void {
  if (pollTimer !== null || monitorRefs === 0) return;
  pollTimer = setInterval(() => {
    if (state.status === "connected" || state.checking || inFlightRetry) return;
    void probeHealthSilent();
  }, DISCONNECTED_POLL_MS);
}

async function probeHealthSilent(): Promise<boolean> {
  try {
    await api.getHealth({ timeoutMs: 2500 });
    markConnected();
    reconnectGlobalEvents();
    return true;
  } catch {
    return false;
  }
}

function markDisconnected(reason: string): void {
  if (disconnectTimer !== null) {
    clearTimeout(disconnectTimer);
    disconnectTimer = null;
  }
  if (handoverTimer !== null) {
    clearTimeout(handoverTimer);
    handoverTimer = null;
  }
  setState({
    status: "disconnected",
    checking: false,
    handoverInProgress: false,
    lastError: reason || tr("与本地服务失去连接", "Lost connection to local service"),
  });
  startDisconnectedPoll();

  if (isDesktopApp() && !autoDesktopRecoverTried) {
    autoDesktopRecoverTried = true;
    void recoverDesktopBackend().then((res) => {
      if (res && (res.status === "healthy" || res.status === "recovered") && !res.navigated) {
        void probeHealthSilent();
      }
    });
  }
}

export function getBackendConnectionState(): BackendConnectionState {
  return state;
}

export function notifyRestartInProgress(graceMs = 15_000): void {
  if (disconnectTimer !== null) {
    clearTimeout(disconnectTimer);
    disconnectTimer = null;
  }
  if (handoverTimer !== null) {
    clearTimeout(handoverTimer);
  }
  setState({
    status: "reconnecting",
    handoverInProgress: true,
    lastError: "",
  });
  handoverTimer = setTimeout(() => {
    handoverTimer = null;
    if (state.status !== "connected") {
      markDisconnected(tr("服务重启超时，正在等待重连", "Service restart timed out; waiting to reconnect"));
    }
  }, graceMs);
}

export function subscribeBackendConnection(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

export function startBackendConnectionMonitor(): () => void {
  monitorRefs += 1;
  if (monitorRefs === 1) {
    unsubGlobal = subscribeGlobalEvents({
      onReady: () => {
        markConnected();
      },
      onReconnect: () => {
        markConnected();
      },
      onServerHandover: () => {
        if (disconnectTimer !== null) {
          clearTimeout(disconnectTimer);
          disconnectTimer = null;
        }
        if (handoverTimer !== null) {
          clearTimeout(handoverTimer);
        }
        setState({
          status: "reconnecting",
          handoverInProgress: true,
          lastError: "",
        });
        handoverTimer = setTimeout(() => {
          handoverTimer = null;
          if (state.status !== "connected") {
            markDisconnected(tr("服务热切换超时，正在等待重连", "Service hot-reload timed out; waiting to reconnect"));
          }
        }, HANDOVER_GRACE_MS);
      },
      onDisconnect: () => {
        if (state.handoverInProgress || state.status === "disconnected") return;
        if (disconnectTimer !== null) return;
        disconnectTimer = setTimeout(() => {
          disconnectTimer = null;
          if (state.status === "connected" && !state.handoverInProgress) {
            void probeHealthSilent().then((ok) => {
              if (!ok && state.status === "connected" && !state.handoverInProgress) {
                markDisconnected(tr("与本地服务失去连接", "Lost connection to local service"));
              }
            });
          }
        }, DISCONNECT_DEBOUNCE_MS);
      },
    });

    unsubApiErr = subscribeApiNetworkErrors((err) => {
      if (state.handoverInProgress) return;
      markDisconnected(err.message || tr("无法连接到本地服务", "Cannot connect to local service"));
    });
  }

  return () => {
    monitorRefs = Math.max(0, monitorRefs - 1);
    if (monitorRefs === 0) {
      clearTimers();
      unsubGlobal?.();
      unsubGlobal = null;
      unsubApiErr?.();
      unsubApiErr = null;
    }
  };
}

export function retryBackendConnection(): Promise<boolean> {
  if (inFlightRetry) return inFlightRetry;
  const run = (async () => {
    setState({
      status: "reconnecting",
      checking: true,
    });
    if (isDesktopApp()) {
      const recovered = await recoverDesktopBackend();
      if (recovered?.navigated) {
        return true;
      }
    }
    try {
      await api.getHealth({ timeoutMs: 4000 });
      markConnected();
      reconnectGlobalEvents();
      return true;
    } catch (err) {
      const msg =
        err instanceof Error && err.message
          ? err.message
          : tr("仍无法连接到本地服务", "Still unable to connect to local service");
      markDisconnected(msg);
      return false;
    }
  })();

  inFlightRetry = run.finally(() => {
    inFlightRetry = null;
  });
  return inFlightRetry;
}

/** Test-only reset for clean unit test isolation. */
export function resetBackendConnectionForTest(): void {
  clearTimers();
  unsubGlobal?.();
  unsubGlobal = null;
  unsubApiErr?.();
  unsubApiErr = null;
  monitorRefs = 0;
  inFlightRetry = null;
  autoDesktopRecoverTried = false;
  listeners.clear();
  state = {
    status: "connected",
    checking: false,
    lastError: "",
    handoverInProgress: false,
    recoveredSeq: 0,
  };
}
