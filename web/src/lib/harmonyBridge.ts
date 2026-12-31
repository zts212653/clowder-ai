import { useSyncExternalStore } from "react";
import { tr } from "./i18n.ts";
import { dispatchMobileBack } from "./mobileBack.ts";
import { toast } from "./toast.ts";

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

export function useHarmonyActions() {
  return useSyncExternalStore(subscribe, hasHarmonyActions, hasHarmonyActions);
}

function setActionsReady(ready: boolean) {
  if (actionsReady === ready) return;
  actionsReady = ready;
  listeners.forEach(listener => listener());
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

export function openHarmonyLink(raw: string): boolean {
  if (!port || !actionsReady || raw.length > 4096 || /\p{Cc}/u.test(raw)) return false;
  try {
    const url = new URL(raw);
    // Match Phone.ets: decode just the ASCII and C1 bytes relevant to these checks.
    // Pass the original query to the browser, including literal % and legacy encodings.
    const decoded = /^https?:$/.test(url.protocol)
      ? url.href.replace(/%(?:[0-7][0-9a-f]|c2%[89][0-9a-f])/gi, s => decodeURIComponent(s))
      : decodeURIComponent(url.href);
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
    setActionsReady(false);
    next.onmessage = ({ data }) => {
      if (port !== next) return;
      if (data === "actions-v1") {
        next.postMessage("actions-v1");
        setActionsReady(true);
      } else if (data === "open-error") {
        toast.error(tr("无法打开链接，请检查是否安装了对应应用", "Could not open link. Check the associated app."));
      } else if (data === "back") {
        next.postMessage(dispatchMobileBack() ? "handled" : "root");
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
