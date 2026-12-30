import { tr } from "../i18n.ts";
import { relayClient } from "../relayClient.ts";
import { req } from "./client.ts";
import type { Attachment } from "./topicsTypes.ts";

export interface LocalSticker {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  sha256: string;
  ext: string;
  url: string;
  createdAt: string;
}

const MAX_STICKER_UPLOAD_BYTES = 5 * 1024 * 1024;

let cachedStickers: LocalSticker[] = [];
let loadedOnce = false;
let loadedHostId = "";
let inFlightList: { promise: Promise<LocalSticker[]>; saved: Map<string, LocalSticker> } | null = null;
const listeners = new Set<(next: LocalSticker[]) => void>();

function ensureStickersHostScope(): void {
  const curHost = relayClient.getActiveHostId();
  if (curHost !== loadedHostId) {
    loadedHostId = curHost;
    cachedStickers = [];
    loadedOnce = false;
    inFlightList = null;
  }
}

function setStickersCache(next: LocalSticker[], scopeHostId: string, complete = true): LocalSticker[] {
  if (scopeHostId !== relayClient.getActiveHostId()) return next;
  loadedHostId = scopeHostId;
  cachedStickers = next;
  loadedOnce = complete;
  for (const fn of Array.from(listeners)) {
    try {
      fn(next);
    } catch {
      // isolate subscriber errors
    }
  }
  return next;
}

export function getCachedStickers(): LocalSticker[] {
  ensureStickersHostScope();
  return cachedStickers;
}

export function hasLoadedStickers(): boolean {
  ensureStickersHostScope();
  return loadedOnce;
}

export function subscribeStickers(fn: (next: LocalSticker[]) => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

async function parseErrorMessage(res: {
  status: number;
  statusText: string;
  json: () => Promise<unknown>;
}): Promise<string> {
  let msg = `${res.status} ${res.statusText}`;
  try {
    const data = (await res.json()) as { error?: string };
    if (data.error) msg = data.error;
  } catch {
    // ignore non-JSON
  }
  return msg;
}

function cacheSavedSticker(sticker: LocalSticker, scopeHost: string): void {
  if (scopeHost !== relayClient.getActiveHostId()) return;
  ensureStickersHostScope();
  // A pending list may still reflect the snapshot before this save.
  inFlightList?.saved.set(sticker.id, sticker);
  // Another window may have saved this sticker since our last list request.
  if (cachedStickers.some((item) => item.id === sticker.id)) return;
  // Publish even after a failed list, but keep the next full load enabled.
  setStickersCache([sticker, ...cachedStickers], scopeHost, loadedOnce);
}

export const stickersApi = {
  listStickers: async (force = false): Promise<LocalSticker[]> => {
    ensureStickersHostScope();
    const scopeHost = relayClient.getActiveHostId();
    if (!force && loadedOnce) return cachedStickers;
    if (inFlightList) return inFlightList.promise;
    const saved = new Map<string, LocalSticker>();
    const run = req<{ stickers?: LocalSticker[] }>("/api/v1/stickers", undefined, scopeHost)
      .then((res) => {
        const items = res.stickers ?? [];
        if (inFlightList?.promise !== run) return items;
        for (const item of items) saved.delete(item.id);
        return setStickersCache([...Array.from(saved.values()).reverse(), ...items], scopeHost);
      })
      .finally(() => {
        if (inFlightList?.promise === run) inFlightList = null;
      });
    inFlightList = { promise: run, saved };
    return run;
  },

  uploadSticker: async (file: File, name?: string): Promise<{ sticker: LocalSticker; duplicate: boolean }> => {
    if (file.size > MAX_STICKER_UPLOAD_BYTES) {
      throw new Error(tr("表情包不能超过 5 MB", "Sticker cannot exceed 5 MB"));
    }
    const scopeHost = relayClient.getActiveHostId();
    const form = new FormData();
    form.append("file", file, file.name);
    if (name?.trim()) form.append("name", name.trim());
    const res = scopeHost !== ""
      ? await relayClient.request("/api/v1/stickers", { method: "POST", body: form }, scopeHost)
      : await fetch("/api/v1/stickers", { method: "POST", body: form });
    if (!res.ok) {
      throw new Error(await parseErrorMessage(res));
    }
    const data = (await res.json()) as { sticker: LocalSticker; duplicate?: boolean };
    cacheSavedSticker(data.sticker, scopeHost);
    return { sticker: data.sticker, duplicate: Boolean(data.duplicate) };
  },

  saveStickerFromAttachment: async (
    url: string,
    name?: string,
  ): Promise<{ sticker: LocalSticker; duplicate: boolean }> => {
    const scopeHost = relayClient.getActiveHostId();
    const data = await req<{ sticker: LocalSticker; duplicate?: boolean }>(
      "/api/v1/stickers/from-attachment",
      {
        method: "POST",
        body: JSON.stringify({ url, ...(name?.trim() ? { name: name.trim() } : {}) }),
      },
      scopeHost,
    );
    cacheSavedSticker(data.sticker, scopeHost);
    return { sticker: data.sticker, duplicate: Boolean(data.duplicate) };
  },

  attachSticker: (id: string, topicId?: string): Promise<Attachment> => {
    const scopeHost = relayClient.getActiveHostId();
    return req<Attachment>(
      `/api/v1/stickers/${encodeURIComponent(id)}/attach`,
      {
        method: "POST",
        body: JSON.stringify(topicId ? { topicId } : {}),
      },
      scopeHost,
    );
  },

  pinSticker: async (id: string): Promise<LocalSticker[]> => {
    const scopeHost = relayClient.getActiveHostId();
    const data = await req<{ stickers?: LocalSticker[] }>(
      `/api/v1/stickers/${encodeURIComponent(id)}/pin`,
      { method: "POST" },
      scopeHost,
    );
    if (scopeHost !== relayClient.getActiveHostId()) return data.stickers ?? [];
    ensureStickersHostScope();
    return setStickersCache(data.stickers ?? cachedStickers, scopeHost);
  },

  deleteSticker: async (id: string): Promise<LocalSticker[]> => {
    const scopeHost = relayClient.getActiveHostId();
    const data = await req<{ stickers?: LocalSticker[] }>(
      `/api/v1/stickers/${encodeURIComponent(id)}`,
      { method: "DELETE" },
      scopeHost,
    );
    if (scopeHost !== relayClient.getActiveHostId()) return data.stickers ?? [];
    ensureStickersHostScope();
    return setStickersCache(data.stickers ?? cachedStickers.filter((s) => s.id !== id), scopeHost);
  },
};
