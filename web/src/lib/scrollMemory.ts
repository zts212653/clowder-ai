export interface TopicScrollSnapshot {
  atBottom: boolean;
  scrollTop: number;
  anchorId?: string;
  anchorOffset?: number;
  updatedAt: number;
}

export interface TopicSelection {
  activeTopicId: string | null;
  creatingNewTopic: boolean;
}

const SCROLL_STORAGE_KEY = "clowder-topic-scroll-v1";
const ACTIVE_TOPIC_STORAGE_KEY = "clowder-active-topic-v1";
const NEW_TOPIC_SENTINEL = "__new__";
const MAX_SAVED_TOPICS = 60;

let cache: Map<string, TopicScrollSnapshot> | null = null;

function getStorage(kind: "local" | "session"): Storage | null {
  if (typeof window === "undefined") return null;
  try {
    return kind === "local" ? window.localStorage : window.sessionStorage;
  } catch {
    return null;
  }
}

function parseScrollEntries(
  raw: string | null,
  out: Map<string, TopicScrollSnapshot>,
): void {
  if (!raw) return;
  try {
    const parsed = JSON.parse(raw) as Record<string, Partial<TopicScrollSnapshot>>;
    if (!parsed || typeof parsed !== "object") return;
    for (const [topicId, entry] of Object.entries(parsed)) {
      if (!topicId || !entry || typeof entry !== "object") continue;
      const atBottom = Boolean(entry.atBottom);
      const scrollTop =
        typeof entry.scrollTop === "number" && Number.isFinite(entry.scrollTop)
          ? Math.max(0, entry.scrollTop)
          : 0;
      const anchorId =
        typeof entry.anchorId === "string" && entry.anchorId ? entry.anchorId : undefined;
      const anchorOffset =
        typeof entry.anchorOffset === "number" && Number.isFinite(entry.anchorOffset)
          ? entry.anchorOffset
          : undefined;
      const updatedAt =
        typeof entry.updatedAt === "number" && Number.isFinite(entry.updatedAt)
          ? entry.updatedAt
          : 0;
      const prev = out.get(topicId);
      if (!prev || updatedAt >= prev.updatedAt) {
        out.set(topicId, { atBottom, scrollTop, anchorId, anchorOffset, updatedAt });
      }
    }
  } catch {
    // ignore corrupt storage
  }
}

function ensureCache(): Map<string, TopicScrollSnapshot> {
  if (cache) return cache;
  cache = new Map();
  const local = getStorage("local");
  const session = getStorage("session");
  const localRaw = local?.getItem(SCROLL_STORAGE_KEY) ?? null;
  const sessionRaw = session?.getItem(SCROLL_STORAGE_KEY) ?? null;
  parseScrollEntries(sessionRaw, cache);
  parseScrollEntries(localRaw, cache);
  if (sessionRaw) {
    if (!localRaw && cache.size > 0) {
      flushCacheToStorage();
    }
    try {
      session?.removeItem(SCROLL_STORAGE_KEY);
    } catch {
      // ignore storage cleanup errors
    }
  }
  return cache;
}

function flushCacheToStorage(): void {
  if (!cache) return;
  const local = getStorage("local");
  const target = local ?? getStorage("session");
  if (!target) return;
  try {
    if (cache.size > MAX_SAVED_TOPICS) {
      const entries = Array.from(cache.entries()).sort((a, b) => b[1].updatedAt - a[1].updatedAt);
      cache = new Map(entries.slice(0, MAX_SAVED_TOPICS));
    }
    const obj: Record<string, TopicScrollSnapshot> = {};
    for (const [k, v] of cache.entries()) {
      obj[k] = v;
    }
    target.setItem(SCROLL_STORAGE_KEY, JSON.stringify(obj));
  } catch {
    // ignore storage quota errors
  }
}

export function getTopicScrollSnapshot(topicId: string): TopicScrollSnapshot | null {
  if (!topicId) return null;
  return ensureCache().get(topicId) ?? null;
}

export function setTopicScrollSnapshot(
  topicId: string,
  snapshot: Omit<TopicScrollSnapshot, "updatedAt">,
  persist = true,
): void {
  if (!topicId) return;
  const map = ensureCache();
  map.set(topicId, { ...snapshot, updatedAt: Date.now() });
  if (persist) {
    flushCacheToStorage();
  }
}

export function flushTopicScrollSnapshots(): void {
  flushCacheToStorage();
}

export function deleteTopicScrollSnapshot(topicId: string): void {
  if (!topicId) return;
  const map = ensureCache();
  if (map.delete(topicId)) {
    flushCacheToStorage();
  }
}

function decodeStoredSelection(raw: string | null | undefined): TopicSelection | null {
  const saved = raw?.trim();
  if (!saved) return null;
  if (saved === NEW_TOPIC_SENTINEL) {
    return { activeTopicId: null, creatingNewTopic: true };
  }
  return { activeTopicId: saved, creatingNewTopic: false };
}

function activeTopicStorageKey(hostScope?: string): string {
  const clean = hostScope?.trim();
  return clean ? `${ACTIVE_TOPIC_STORAGE_KEY}:${clean}` : ACTIVE_TOPIC_STORAGE_KEY;
}

export function readInitialTopicSelection(hostScope?: string): TopicSelection {
  if (typeof window === "undefined") {
    return { activeTopicId: null, creatingNewTopic: false };
  }
  const key = activeTopicStorageKey(hostScope);
  if (!hostScope?.trim()) {
    try {
      const params = new URLSearchParams(window.location.search);
      const fromUrl = params.get("topic")?.trim();
      if (fromUrl) {
        return { activeTopicId: fromUrl, creatingNewTopic: false };
      }
    } catch {
      // ignore URL parse errors
    }
  }
  try {
    const fromSession = decodeStoredSelection(getStorage("session")?.getItem(key));
    if (fromSession) return fromSession;
  } catch {
    // ignore storage errors
  }
  try {
    const fromLocal = decodeStoredSelection(getStorage("local")?.getItem(key));
    if (fromLocal) return fromLocal;
  } catch {
    // ignore storage errors
  }
  return { activeTopicId: null, creatingNewTopic: false };
}

export function readInitialActiveTopicId(hostScope?: string): string | null {
  return readInitialTopicSelection(hostScope).activeTopicId;
}

export function persistTopicSelection(selection: TopicSelection, hostScope?: string): void {
  if (typeof window === "undefined") return;
  const key = activeTopicStorageKey(hostScope);
  const encoded = selection.creatingNewTopic
    ? NEW_TOPIC_SENTINEL
    : selection.activeTopicId?.trim() || "";

  for (const kind of ["session", "local"] as const) {
    try {
      const storage = getStorage(kind);
      if (!storage) continue;
      if (encoded) {
        storage.setItem(key, encoded);
      } else {
        storage.removeItem(key);
      }
    } catch {
      // ignore storage errors
    }
  }

  if (hostScope?.trim()) return;
  try {
    const url = new URL(window.location.href);
    const current = url.searchParams.get("topic");
    const urlTopicId = selection.creatingNewTopic ? null : selection.activeTopicId?.trim() || null;
    if (urlTopicId) {
      if (current === urlTopicId) return;
      url.searchParams.set("topic", urlTopicId);
    } else {
      if (current === null) return;
      url.searchParams.delete("topic");
    }
    window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
  } catch {
    // ignore history errors
  }
}

export function persistActiveTopicId(topicId: string | null): void {
  persistTopicSelection({ activeTopicId: topicId, creatingNewTopic: false });
}

export function resetScrollMemoryForTest(): void {
  cache = null;
}
