import { VIDEO_DRAFT_CACHE } from "./videoDraftCache.ts";
import type { Locale } from "./api";

export const bridgeStorageKey = "clowder-desktop-bridge-v1";

export function canConfirmReset(value: string) {
  return value === "RESET";
}

export function clearResetStorage(local: Storage, session: Storage, db: IDBFactory) {
  local.clear();
  try { void caches.delete(VIDEO_DRAFT_CACHE).catch(() => {}); } catch { /* Cache API unavailable. */ }
  for (let i = session.length - 1; i >= 0; i--) {
    const key = session.key(i);
    if (key !== null && key !== bridgeStorageKey) session.removeItem(key);
  }
  return new Promise<void>(resolve => {
    const timer = setTimeout(() => finish("timeout"), 2000);
    function finish(error?: unknown) {
      clearTimeout(timer);
      if (error) console.warn("Relay vault cleanup incomplete", error);
      resolve();
    }
    try {
      const req = db.deleteDatabase("clowder-relay-vault-v1");
      req.onsuccess = () => finish();
      req.onerror = () => finish(req.error ?? "error");
      req.onblocked = () => finish("blocked");
    } catch (error) {
      finish(error);
    }
  });
}

export let showResetProgress: (pid: number, dir: string, locale: Locale) => void;

export function onResetAccepted(callback: (pid: number, dir: string, locale: Locale) => void) {
  showResetProgress = callback;
}
