// A selected recording can outlive a page reload. Keep the key in this tab only.
// Cache API entries are local objects; their synthetic URLs are never fetched.
import type { DraftAttachment } from "./draftStore.ts";

export const VIDEO_DRAFT_CACHE = "clowder-pending-video-v1";
const keyPrefix = "clowder-video-key:";
const lifetime = 60 * 60 * 1000;

function address(id: string) {
  return new URL("/.clowder-video/" + encodeURIComponent(id), location.origin).href;
}

// Use one atomic Cache entry. Pull one authenticated slice at a time so normal
// uploads never require two extra recording-sized ArrayBuffers for recovery.
const chunkBytes = 256 * 1024;
const tagBytes = 16;

async function transform(a: DraftAttachment, source: Blob, token: string, expires: number, op: "encrypt" | "decrypt") {
  const raw = Uint8Array.from(JSON.parse(token));
  const key = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, [op]);
  const stride = op === "encrypt" ? chunkBytes : chunkBytes + tagBytes;
  const additionalData = new TextEncoder().encode(JSON.stringify([
    a.relayVideo?.hostId, a.relayVideo?.topicId, a.localId, a.size, expires,
  ]));
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (sessionStorage.getItem(keyPrefix + a.localId) !== token || Date.now() >= expires) {
        throw new Error("Recording draft expired or removed");
      }
      // Each save generates a fresh key. A unique IV per position also binds chunk order.
      const iv = new Uint8Array(12);
      new DataView(iv.buffer).setUint32(8, offset / stride);
      const part = await source.slice(offset, offset + stride).arrayBuffer();
      const result = await crypto.subtle[op]({ name: "AES-GCM", iv, additionalData }, key, part);
      // Release consumed input now when supported, without detaching the original File.
      if ("transfer" in part && typeof part.transfer === "function") part.transfer(0);
      controller.enqueue(new Uint8Array(result));
      offset += stride;
      if (offset >= source.size) controller.close();
    },
  });
}

export async function pruneVideoDrafts() {
  try {
    if (!await caches.has(VIDEO_DRAFT_CACHE)) return;
    const cache = await caches.open(VIDEO_DRAFT_CACHE);
    for (const req of await cache.keys()) {
      const until = Number((await cache.match(req))?.headers.get("X-Expires"));
      if (until > Date.now()) continue;
      await cache.delete(req);
      sessionStorage.removeItem(keyPrefix + new URL(req.url).pathname.split("/").pop());
    }
  } catch { /* Private browsing may disallow storage. */ }
}

export async function saveVideoDraft(a: DraftAttachment, file: File) {
  const id = keyPrefix + a.localId;
  try {
    const token = JSON.stringify([...crypto.getRandomValues(new Uint8Array(32))]);
    const expires = Date.now() + lifetime;
    sessionStorage.setItem(id, token);
    const cache = await caches.open(VIDEO_DRAFT_CACHE);
    if (sessionStorage.getItem(id) !== token) return;
    const body = await transform(a, file, token, expires, "encrypt");
    await cache.put(address(a.localId), new Response(body, { headers: { "X-Expires": String(expires) } }));
    if (sessionStorage.getItem(id) !== token) await cache.delete(address(a.localId));
  } catch { forgetVideoDraft(a); }
}

export function forgetVideoDraft(a: DraftAttachment) {
  try {
    const key = keyPrefix + a.localId;
    sessionStorage.removeItem(key);
    void caches.has(VIDEO_DRAFT_CACHE).then(async exists => {
      if (exists) await (await caches.open(VIDEO_DRAFT_CACHE)).delete(address(a.localId));
    }).catch(() => {});
  } catch { /* Best effort if the browser revoked storage. */ }
}

export async function recoverVideoDraft(a: DraftAttachment): Promise<File | undefined> {
  try {
    const token = sessionStorage.getItem(keyPrefix + a.localId);
    if (!token) return;
    const cached = await caches.match(address(a.localId), { cacheName: VIDEO_DRAFT_CACHE });
    const expires = Number(cached?.headers.get("X-Expires"));
    if (!cached || !(expires > Date.now())) {
      forgetVideoDraft(a);
      return;
    }
    const encrypted = await cached.blob();
    if (encrypted.size !== a.size + Math.ceil(a.size / chunkBytes) * tagBytes) return;
    const body = await transform(a, encrypted, token, expires, "decrypt");
    const data = await new Response(body).blob();
    if (data.size === a.size) return new File([data], a.name, { type: a.mimeType });
  } catch { /* Missing key, evicted record, or mismatched draft. */ }
}
