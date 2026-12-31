import { useLayoutEffect, useRef, useSyncExternalStore } from "react";

type Status = "absent" | "disabled" | "enabled";
let status: Status = "absent";
let port: MessagePort | undefined;
let actionsReady = false;
let scan: ((text: string | null) => void) | undefined;
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function isHarmonyApp(): boolean {
  return port !== undefined;
}

// Older ArkWeb shells support pairing, but cannot save, handle links or serve work-frame.html.
export function hasHarmonyActions(): boolean {
  return actionsReady;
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

let notice: ((kind: string) => void) | undefined;
export function setHarmonyNotice(fn?: (kind: string) => void) {
  notice = fn;
}

const backStack: Array<() => boolean> = [];

export function registerHarmonyBack(handler: () => boolean, base = false) {
  if (base) backStack.unshift(handler);
  else backStack.push(handler);
  return () => {
    const at = backStack.lastIndexOf(handler);
    if (at >= 0) backStack.splice(at, 1);
  };
}

// An inline callback changing on re-render must not move a lower sheet to the top.
export function useHarmonyDismiss(open: boolean, close: () => void) {
  const latest = useRef(close);
  useLayoutEffect(() => { latest.current = close; }, [close]);
  useLayoutEffect(() => {
    if (open) return registerHarmonyBack(() => { latest.current(); return true; });
  }, [open]);
}

function back() {
  const dialog = document.querySelector<HTMLDialogElement>("dialog[open]");
  if (dialog) {
    if (dialog.dispatchEvent(new Event("cancel", { cancelable: true }))) dialog.close();
    return true;
  }
  return [...backStack].reverse().some(handler => handler());
}

export function openHarmonyLink(raw: string): boolean {
  if (!port || !actionsReady || raw.length > 4096 || /\p{Cc}/u.test(raw)) return false;
  try {
    const url = new URL(raw);
    const decoded = decodeURIComponent(url.href);
    if (url.href.length > 4096 || /[\p{Cc}\\]|pairSecret|[?#&]pair=/iu.test(decoded)) return false;
    let target = url.href;
    if (url.protocol === "tel:") {
      target = decoded.replace(/[ ()-]/g, "");
      if (!/^tel:\+?\d{1,24}$/.test(target)) return false;
    } else if (url.protocol === "mailto:") {
      if (!/^mailto:[^\s/?#@:,]+@[^\s/?#@:,]+(?:\?[^#]*)?$/.test(decoded)) return false;
    } else if (!/^https?:$/.test(url.protocol) || url.hostname.replace(/\.$/, "") === "clowder.localhost" ||
               url.username || url.password) return false;
    port.postMessage("open:" + target);
    return true;
  } catch { return false; }
}

type SaveResult = "saved" | "cancel-save" | "save-error" | "busy" | "too-large";
interface Save {
  blob: Blob;
  offset: number;
  finish: (result: SaveResult) => void;
  timer?: ReturnType<typeof setTimeout>;
}
let saving: Save | undefined;

function finishSave(result: SaveResult) {
  const save = saving;
  saving = undefined;
  if (save) {
    clearTimeout(save.timer);
    save.finish(result);
  }
}

export async function saveHarmonyBlob(blob: Blob, filename: string): Promise<SaveResult> {
  if (!port || !actionsReady) return "save-error";
  if (saving) return "busy";
  if (blob.size > 32 * 1024 * 1024) return "too-large";
  const name = filename.split(/[\\/]/).pop()?.replace(/[\p{Cc}\p{Cf}:*?"<>|]/gu, "_").trim() || "download";
  return new Promise(resolve => {
    saving = { blob, offset: 0, finish: resolve, timer: setTimeout(() => {
      finishSave("save-error");
      port?.postMessage("abort-save");
    }, 300_000) };
    try {
      port!.postMessage("save:" + blob.size + ":" + name);
    } catch { finishSave("save-error"); }
  });
}

// One outstanding slice at a time. Never pass a local path or authenticated URL to the OS.
async function sendChunk(channel: MessagePort) {
  const job = saving;
  if (!job || job.offset >= job.blob.size) return;
  try {
    const data = await job.blob.slice(job.offset, job.offset + 128 * 1024).arrayBuffer();
    if (channel !== port || saving !== job) return;
    job.offset += data.byteLength;
    channel.postMessage(data);
  } catch {
    if (channel === port && saving === job) {
      finishSave("save-error");
      channel.postMessage("abort-save");
    }
  }
}

if (typeof window !== "undefined" && window.top === window &&
    window.location?.origin === "https://clowder.localhost") {
  window.addEventListener("message", (event) => {
    if (event.source !== null || event.data !== "clowder:harmony" || !event.ports?.[0]) return;
    const next = event.ports[0];
    if (next === port) return;
    if (port) {
      finishSave("save-error");
      port.onmessage = null;
      port.close();
      scan = undefined;
    }
    port = next;
    actionsReady = false;
    next.onmessage = ({ data }) => {
      if (port !== next) return;
      if (data === "actions-v1") {
        next.postMessage("actions-v1");
        actionsReady = true;
      } else if (data === "open-error") {
        notice?.(data);
      } else if (data === "back") {
        next.postMessage(back() ? "handled" : "root");
      } else if (data === "pull") {
        void sendChunk(next);
      } else if (data === "saved" || data === "cancel-save" || data === "save-error" || data === "busy") {
        finishSave(data);
      } else if (data === "enabled" || data === "disabled") {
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
