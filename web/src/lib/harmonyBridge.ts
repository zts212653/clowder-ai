import { useSyncExternalStore } from "react";

type Status = "absent" | "disabled" | "enabled";
let status: Status = "absent";
let port: MessagePort | undefined;
let scan: ((text: string | null) => void) | undefined;
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function isHarmonyApp(): boolean {
  return port !== undefined;
}

export function useHarmonyStatus() {
  return useSyncExternalStore(subscribe, () => status, () => "absent" as const);
}

export function harmonyAlert(preview = "") {
  if (status !== "enabled") return;
  const text = preview.replace(/\s+/g, " ").trim();
  // Never expose a pairing credential in the notification center.
  port?.postMessage("alert:" + (/pair=|pairSecret/i.test(text) ? "" : Array.from(text).slice(0, 64).join("")));
}

export function enableHarmonyNotifications() {
  port?.postMessage("enable");
}

export function scanHarmonyQr(onResult?: (text: string | null) => void, gallery = false) {
  if (!onResult || !port) {
    scan = undefined;
    return;
  }
  if (scan) return;
  scan = onResult;
  port.postMessage(gallery ? "album" : "scan");
}

if (typeof window !== "undefined" && window.top === window &&
    window.location?.origin === "https://clowder.localhost") {
  window.addEventListener("message", (event) => {
    if (event.source !== null || event.data !== "clowder:harmony" || !event.ports?.[0]) return;
    const next = event.ports[0];
    if (next === port) return;
    if (port) {
      port.onmessage = null;
      port.close();
      scan = undefined;
    }
    port = next;
    next.onmessage = ({ data }) => {
      if (port !== next) return;
      if (data === "enabled" || data === "disabled") {
        status = data;
        listeners.forEach((listener) => listener());
      } else if (scan && typeof data === "string" &&
          (data === "cancel" || data === "scan-error" || data.startsWith("qr:"))) {
        const done = scan;
        scan = undefined;
        done(data === "cancel" ? "" : data === "scan-error" ? null : data.slice(3));
      }
    };
    next.postMessage("status");
  });
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) port?.postMessage("status");
  });
}
