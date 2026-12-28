// A selected recording can outlive a page reload. Keep the key in this tab only.
// Cache API entries are local objects; their synthetic URLs are never fetched.
import type { DraftAttachment } from "./draftStore.ts";

export const VIDEO_DRAFT_CACHE = "clowder-pending-video-v1";
const keyPrefix = "clowder-video-key:";
const lifetime = 60 * 60 * 1000;

function address(id: string) {
  return new URL("/.clowder-video/" + encodeURIComponent(id), location.origin).href;
}

function binding(a: DraftAttachment) {
  return new TextEncoder().encode(JSON.stringify([a.relayVideo?.hostId, a.relayVideo?.topicId, a.localId, a.size]));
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
    const raw = crypto.getRandomValues(new Uint8Array(32));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const token = JSON.stringify([...raw, ...iv]);
    sessionStorage.setItem(id, token);
    const key = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt"]);
    const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: binding(a) }, key, await file.arrayBuffer());
    const cache = await caches.open(VIDEO_DRAFT_CACHE);
    if (sessionStorage.getItem(id) !== token) return;
    await cache.put(address(a.localId), new Response(data, { headers: { "X-Expires": String(Date.now() + lifetime) } }));
    if (sessionStorage.getItem(id) !== token) await cache.delete(address(a.localId));
  } catch { forgetVideoDraft(a); }
}

export function forgetVideoDraft(a: DraftAttachment) {
  try {
    const key = keyPrefix + a.localId;
    if (!sessionStorage.getItem(key)) return;
    sessionStorage.removeItem(key);
    void caches.open(VIDEO_DRAFT_CACHE).then(c => c.delete(address(a.localId))).catch(() => {});
  } catch { /* Best effort if the browser revoked storage. */ }
}

export async function recoverVideoDraft(a: DraftAttachment): Promise<File | undefined> {
  try {
    const token = sessionStorage.getItem(keyPrefix + a.localId);
    if (!token) return;
    const cached = await caches.match(address(a.localId), { cacheName: VIDEO_DRAFT_CACHE });
    if (!cached || !(Number(cached.headers.get("X-Expires")) > Date.now())) {
      forgetVideoDraft(a);
      return;
    }
    const bytes = Uint8Array.from(JSON.parse(token));
    const key = await crypto.subtle.importKey("raw", bytes.slice(0, 32), "AES-GCM", false, ["decrypt"]);
    const data = await crypto.subtle.decrypt({
      name: "AES-GCM", iv: bytes.slice(32), additionalData: binding(a),
    }, key, await cached.arrayBuffer());
    if (data.byteLength === a.size) return new File([data], a.name, { type: a.mimeType });
  } catch { /* Missing key, evicted record, or mismatched draft. */ }
}
