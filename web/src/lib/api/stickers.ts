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
let inFlightList: Promise<LocalSticker[]> | null = null;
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

function setStickersCache(next: LocalSticker[], scopeHostId = relayClient.getActiveHostId()): LocalSticker[] {
  if (scopeHostId !== relayClient.getActiveHostId()) return next;
  loadedHostId = scopeHostId;
  cachedStickers = next;
  loadedOnce = true;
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

export const stickersApi = {
  listStickers: async (force = false): Promise<LocalSticker[]> => {
    ensureStickersHostScope();
    const scopeHost = relayClient.getActiveHostId();
    if (!force && loadedOnce) return cachedStickers;
    if (inFlightList) return inFlightList;
    inFlightList = req<{ stickers?: LocalSticker[] }>("/api/v1/stickers")
      .then((res) => setStickersCache(res.stickers ?? [], scopeHost))
      .finally(() => {
        inFlightList = null;
      });
    return inFlightList;
  },

  uploadSticker: async (file: File, name?: string): Promise<{ sticker: LocalSticker; duplicate: boolean }> => {
    if (file.size > MAX_STICKER_UPLOAD_BYTES) {
      throw new Error(tr("表情包不能超过 5 MB", "Sticker cannot exceed 5 MB"));
    }
    const form = new FormData();
    form.append("file", file, file.name);
    if (name?.trim()) form.append("name", name.trim());
    const res = relayClient.isRemoteMode()
      ? await relayClient.request("/api/v1/stickers", { method: "POST", body: form })
      : await fetch("/api/v1/stickers", { method: "POST", body: form });
    if (!res.ok) {
      throw new Error(await parseErrorMessage(res));
    }
    const data = (await res.json()) as { sticker: LocalSticker; duplicate?: boolean };
    if (!data.duplicate) {
      setStickersCache([data.sticker, ...cachedStickers.filter((s) => s.id !== data.sticker.id)]);
    }
    return { sticker: data.sticker, duplicate: Boolean(data.duplicate) };
  },

  saveStickerFromAttachment: async (
    url: string,
    name?: string,
  ): Promise<{ sticker: LocalSticker; duplicate: boolean }> => {
    const data = await req<{ sticker: LocalSticker; duplicate?: boolean }>(
      "/api/v1/stickers/from-attachment",
      {
        method: "POST",
        body: JSON.stringify({ url, ...(name?.trim() ? { name: name.trim() } : {}) }),
      },
    );
    if (!data.duplicate) {
      setStickersCache([data.sticker, ...cachedStickers.filter((s) => s.id !== data.sticker.id)]);
    }
    return { sticker: data.sticker, duplicate: Boolean(data.duplicate) };
  },

  attachSticker: (id: string, topicId?: string): Promise<Attachment> =>
    req<Attachment>(`/api/v1/stickers/${encodeURIComponent(id)}/attach`, {
      method: "POST",
      body: JSON.stringify(topicId ? { topicId } : {}),
    }),

  pinSticker: async (id: string): Promise<LocalSticker[]> => {
    const data = await req<{ stickers?: LocalSticker[] }>(
      `/api/v1/stickers/${encodeURIComponent(id)}/pin`,
      { method: "POST" },
    );
    return setStickersCache(data.stickers ?? cachedStickers);
  },

  deleteSticker: async (id: string): Promise<LocalSticker[]> => {
    const data = await req<{ stickers?: LocalSticker[] }>(
      `/api/v1/stickers/${encodeURIComponent(id)}`,
      { method: "DELETE" },
    );
    return setStickersCache(data.stickers ?? cachedStickers.filter((s) => s.id !== id));
  },
};
