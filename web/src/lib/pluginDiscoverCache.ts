import type { DiscoveredPlugin, PluginDiscoverResponse, PluginInfo } from "./api";

const DISCOVER_CACHE_STORAGE_KEY = "clowder:plugins:discover-cache:v1";

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

interface StoredDiscoverEnvelope {
  version: 1;
  savedAt: number;
  response: PluginDiscoverResponse;
}

let memoryDiscoverCache: PluginDiscoverResponse | null = null;

function defaultStorage(): StorageLike | null {
  try {
    return typeof globalThis !== "undefined" && "localStorage" in globalThis ? globalThis.localStorage : null;
  } catch {
    return null;
  }
}

function isValidStoredDiscoverResponse(value: unknown): value is PluginDiscoverResponse {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<PluginDiscoverResponse>;
  return typeof candidate.topic === "string" && Array.isArray(candidate.plugins);
}

export function readDiscoverCache(storage: StorageLike | null = defaultStorage()): PluginDiscoverResponse | null {
  if (memoryDiscoverCache) return memoryDiscoverCache;
  if (!storage) return null;
  try {
    const raw = storage.getItem(DISCOVER_CACHE_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredDiscoverEnvelope> | null;
    if (!parsed || parsed.version !== 1 || !isValidStoredDiscoverResponse(parsed.response)) {
      return null;
    }
    memoryDiscoverCache = parsed.response;
    return parsed.response;
  } catch {
    return null;
  }
}

export function writeDiscoverCache(
  response: PluginDiscoverResponse,
  storage: StorageLike | null = defaultStorage(),
): void {
  // Never overwrite a valid cached catalog with an empty total-failure payload.
  if (response.error && response.plugins.length === 0) return;
  memoryDiscoverCache = response;
  if (!storage) return;
  try {
    const payload: StoredDiscoverEnvelope = {
      version: 1,
      savedAt: Date.now(),
      response,
    };
    storage.setItem(DISCOVER_CACHE_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Ignore quota / private-mode storage errors.
  }
}

export function clearDiscoverCache(storage: StorageLike | null = defaultStorage()): void {
  memoryDiscoverCache = null;
  if (!storage) return;
  try {
    storage.removeItem(DISCOVER_CACHE_STORAGE_KEY);
  } catch {
    // Ignore storage errors.
  }
}

export function mergeDiscoverRefresh(
  prev: PluginDiscoverResponse | null,
  next: PluginDiscoverResponse,
): PluginDiscoverResponse {
  // Keep displaying previous cached plugins alongside the error banner when a refresh fails completely.
  if (next.error && next.plugins.length === 0 && prev && prev.plugins.length > 0) {
    return {
      ...prev,
      stale: true,
      error: next.error,
      sources: next.sources?.length ? next.sources : prev.sources,
    };
  }
  return next;
}

export function isDiscoveredPluginInstalled(
  item: Pick<DiscoveredPlugin, "id" | "installed">,
  installedByID: ReadonlyMap<string, PluginInfo>,
  installedLoaded: boolean,
): boolean {
  if (installedLoaded) {
    return installedByID.has(item.id);
  }
  return installedByID.has(item.id) || Boolean(item.installed);
}

export interface DiscoverViewStateInput {
  data: PluginDiscoverResponse | null;
  loading: boolean;
  refreshing: boolean;
  error: string | null;
  filteredCount: number;
}

export interface DiscoverViewState {
  kind: "loading" | "error" | "empty" | "list";
  bannerError: string | null;
  isRefreshing: boolean;
}

export function resolveDiscoverViewState({
  data,
  loading,
  refreshing,
  error,
  filteredCount,
}: DiscoverViewStateInput): DiscoverViewState {
  const isRefreshing = loading || refreshing;
  const combinedError = error || data?.error || null;

  if (!data) {
    if (isRefreshing) {
      return { kind: "loading", bannerError: null, isRefreshing: true };
    }
    if (combinedError) {
      return { kind: "error", bannerError: combinedError, isRefreshing: false };
    }
    return { kind: "empty", bannerError: null, isRefreshing: false };
  }

  if (data.plugins.length === 0 && combinedError && !isRefreshing) {
    return { kind: "error", bannerError: combinedError, isRefreshing: false };
  }

  return {
    kind: filteredCount === 0 ? "empty" : "list",
    bannerError: combinedError,
    isRefreshing,
  };
}
