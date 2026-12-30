import {
  api,
  type SystemOpenResult,
  type SystemOpenTarget,
  type SystemRestartMode,
  type SystemRestartResult,
} from "./api.ts";
import {
  desktopBridgeFetch,
  fetchDesktopWindowState,
  subscribeDesktopWindowState,
  supportsDesktopSystemControls,
  type DesktopSystemState,
  type DesktopWindowState,
} from "./desktopBridge.ts";
import { relayClient } from "./relayClient.ts";

export type { DesktopSystemState };

function shouldUseLocalDesktopSystem(): boolean {
  return supportsDesktopSystemControls() && !relayClient.isRemoteMode();
}

async function parseErrorMessage(res: Response, fallback: string): Promise<string> {
  try {
    const data = (await res.json()) as { error?: unknown };
    if (typeof data?.error === "string" && data.error.trim()) {
      return data.error.trim();
    }
  } catch {
    // ignore non-json error bodies
  }
  return fallback;
}

export async function fetchDesktopSystemState(): Promise<DesktopSystemState | null> {
  if (!shouldUseLocalDesktopSystem()) return null;
  const res = await desktopBridgeFetch("/system/state", { method: "GET" });
  if (!res || !res.ok) return null;
  try {
    return (await res.json()) as DesktopSystemState;
  } catch {
    return null;
  }
}

export async function setDesktopAutostart(enabled: boolean): Promise<DesktopSystemState> {
  const res = await desktopBridgeFetch("/system/autostart", {
    method: "POST",
    body: { enabled },
  });
  if (!res) {
    throw new Error("desktop bridge unavailable");
  }
  if (!res.ok) {
    throw new Error(await parseErrorMessage(res, `HTTP ${res.status}`));
  }
  return (await res.json()) as DesktopSystemState;
}

export async function reloadAppInterface(): Promise<void> {
  if (supportsDesktopSystemControls()) {
    const res = await desktopBridgeFetch("/system/reload-ui", { method: "POST", body: {} });
    if (res && res.ok) return;
  }
  if (typeof window !== "undefined") {
    window.location.reload();
  }
}

export async function requestSystemRestart(
  mode: SystemRestartMode = "auto",
  reason = "settings restart",
): Promise<SystemRestartResult> {
  if (shouldUseLocalDesktopSystem()) {
    const res = await desktopBridgeFetch("/system/restart", {
      method: "POST",
      body: { mode, reason },
    });
    if (!res) {
      throw new Error("desktop bridge unavailable");
    }
    if (!res.ok) {
      throw new Error(await parseErrorMessage(res, `HTTP ${res.status}`));
    }
    return (await res.json()) as SystemRestartResult;
  }
  return api.restartSystem(mode, reason);
}

export async function openLocalSystemPath(target: SystemOpenTarget): Promise<SystemOpenResult> {
  if (shouldUseLocalDesktopSystem()) {
    const res = await desktopBridgeFetch("/system/open", {
      method: "POST",
      body: { target },
    });
    if (!res) {
      throw new Error("desktop bridge unavailable");
    }
    if (!res.ok) {
      throw new Error(await parseErrorMessage(res, `HTTP ${res.status}`));
    }
    return (await res.json()) as SystemOpenResult;
  }
  return api.openSystemPath(target);
}

export async function waitForRestartRecovery(
  prevPid: number,
  opts?: { timeoutMs?: number; intervalMs?: number },
): Promise<boolean> {
  const timeoutMs = opts?.timeoutMs ?? 20_000;
  const intervalMs = opts?.intervalMs ?? 700;
  const deadline = Date.now() + timeoutMs;
  let sawDisconnect = false;

  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
    try {
      const info = await api.getSystemRuntime({ timeoutMs: 2500 });
      if ((prevPid > 0 && info.pid > 0 && info.pid !== prevPid) || sawDisconnect) {
        return true;
      }
    } catch {
      sawDisconnect = true;
    }
  }
  return false;
}

export type ResetTopic = { id: string; title: string; status: string };

export async function requestFactoryReset(confirmPhrase: string, expectedDataDir: string): Promise<ResetTopic[] | null> {
  const res = await desktopBridgeFetch("/system/reset", {
    method: "POST", body: { confirmPhrase, expectedDataDir },
  });
  if (!res) throw new Error("Desktop bridge unavailable");
  if (res.status === 202) return null;
  const data = await res.json().catch(() => ({}));
  if (res.status === 409 && data.workingTopics?.length) return data.workingTopics;
  throw new Error(data.error || "HTTP " + res.status);
}

/**
 * Generic "initial/refresh GET + live SSE" synchronizer with a monotonic
 * generation fence so a slow GET snapshot can never overwrite a fresher
 * live SSE push or a later refresh.
 */
export function subscribeSyncedResource<T>(opts: {
  fetch: () => Promise<T | null>;
  subscribe: (onEvent: (value: T) => void) => () => void;
  onData: (value: T, source: "fetch" | "stream") => void;
}): { refresh: () => void; unsubscribe: () => void } {
  let active = true;
  let gen = 0;
  const unsub = opts.subscribe((value) => {
    if (!active) return;
    gen += 1;
    opts.onData(value, "stream");
  });
  const refresh = () => {
    const reqGen = ++gen;
    void opts.fetch().then((value) => {
      if (!active || value === null || reqGen !== gen) return;
      opts.onData(value, "fetch");
    });
  };
  refresh();
  return {
    refresh,
    unsubscribe: () => {
      active = false;
      unsub();
    },
  };
}

export function subscribeSyncedDesktopWindowState(
  onWindowState: (st: DesktopWindowState) => void,
  deps?: {
    fetchState?: () => Promise<DesktopWindowState | null>;
    subscribeState?: (cb: (st: DesktopWindowState) => void) => () => void;
  },
): { refresh: () => void; unsubscribe: () => void } {
  return subscribeSyncedResource({
    fetch: deps?.fetchState ?? fetchDesktopWindowState,
    subscribe: deps?.subscribeState ?? subscribeDesktopWindowState,
    onData: (st) => onWindowState(st),
  });
}
