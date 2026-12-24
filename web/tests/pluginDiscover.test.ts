import assert from "node:assert/strict";
import test from "node:test";
import type { DiscoveredPlugin, PluginDiscoverResponse, PluginInfo } from "../src/lib/api.ts";
import {
  clearDiscoverCache,
  isDiscoveredPluginInstalled,
  mergeDiscoverRefresh,
  readDiscoverCache,
  resolveDiscoverViewState,
  writeDiscoverCache,
} from "../src/lib/pluginDiscoverCache.ts";

function makeMemoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
    removeItem: (k: string) => {
      map.delete(k);
    },
    raw: map,
  };
}

const samplePlugin: DiscoveredPlugin = {
  id: "demo",
  name: "Demo",
  version: "1.0.0",
  kind: "cli-harness",
  repo: "alice/demo",
  repoUrl: "https://github.com/alice/demo",
  source: "https://github.com/alice/demo.git",
  stars: 12,
};

const sampleResp: PluginDiscoverResponse = {
  topic: "clowder-plugin",
  source: "catalog",
  updatedAt: "2026-12-22T00:00:00Z",
  plugins: [samplePlugin],
};

test("discover cache persists across reloads, tolerates corruption, and refuses empty error overwrite", () => {
  const storage = makeMemoryStorage();
  clearDiscoverCache(storage);
  assert.equal(readDiscoverCache(storage), null);

  writeDiscoverCache(sampleResp, storage);
  assert.equal(readDiscoverCache(storage)?.plugins[0]?.id, "demo");

  // Simulate full page reload by clearing only memory cache while preserving storage.
  clearDiscoverCache(null);
  const restored = readDiscoverCache(storage);
  assert.equal(restored?.plugins.length, 1);
  assert.equal(restored?.plugins[0]?.id, "demo");

  // Total failure payload must not overwrite valid cached catalog.
  writeDiscoverCache({ topic: "clowder-plugin", source: "github", error: "timeout", plugins: [] }, storage);
  clearDiscoverCache(null);
  assert.equal(readDiscoverCache(storage)?.plugins[0]?.id, "demo");

  // Corrupted storage payload degrades safely to null.
  clearDiscoverCache(null);
  storage.setItem("clowder:plugins:discover-cache:v1", "{bad-json");
  assert.equal(readDiscoverCache(storage), null);
  clearDiscoverCache(storage);
});

test("mergeDiscoverRefresh preserves cached plugins when refresh fails completely", () => {
  const failed: PluginDiscoverResponse = {
    topic: "clowder-plugin",
    source: "github",
    error: "network timeout",
    plugins: [],
  };
  const merged = mergeDiscoverRefresh(sampleResp, failed);
  assert.equal(merged.plugins.length, 1);
  assert.equal(merged.stale, true);
  assert.equal(merged.error, "network timeout");

  const updated: PluginDiscoverResponse = {
    ...sampleResp,
    plugins: [{ ...samplePlugin, version: "2.0.0" }],
  };
  assert.equal(mergeDiscoverRefresh(sampleResp, updated).plugins[0]?.version, "2.0.0");
});

test("isDiscoveredPluginInstalled trusts live installed list once loaded", () => {
  const installedMap = new Map<string, PluginInfo>();
  const cachedInstalled = { ...samplePlugin, installed: true };
  // Before installed list loads, cached installed flag is used as hint.
  assert.equal(isDiscoveredPluginInstalled(cachedInstalled, installedMap, false), true);
  // Once installed list has loaded and plugin was removed, live map wins.
  assert.equal(isDiscoveredPluginInstalled(cachedInstalled, installedMap, true), false);
});

test("resolveDiscoverViewState distinguishes initial loading, cold error, cached background refresh, and partial errors", () => {
  // Cold start loading shows dedicated loading state, not empty state.
  assert.deepEqual(
    resolveDiscoverViewState({ data: null, loading: true, refreshing: true, error: null, filteredCount: 0 }),
    { kind: "loading", bannerError: null, isRefreshing: true },
  );

  // Cold start failure shows retryable error state, not "No plugins discovered".
  assert.deepEqual(
    resolveDiscoverViewState({ data: null, loading: false, refreshing: false, error: "HTTP 504", filteredCount: 0 }),
    { kind: "error", bannerError: "HTTP 504", isRefreshing: false },
  );

  // Cached catalog stays visible during background refresh.
  assert.deepEqual(
    resolveDiscoverViewState({ data: sampleResp, loading: false, refreshing: true, error: null, filteredCount: 1 }),
    { kind: "list", bannerError: null, isRefreshing: true },
  );

  // Cached catalog with refresh error shows list + retryable error banner.
  assert.deepEqual(
    resolveDiscoverViewState({ data: sampleResp, loading: false, refreshing: false, error: "offline", filteredCount: 1 }),
    { kind: "list", bannerError: "offline", isRefreshing: false },
  );

  // Server total-failure response with empty plugin list shows error state with retry CTA.
  assert.deepEqual(
    resolveDiscoverViewState({
      data: { topic: "clowder-plugin", source: "github", error: "upstream down", plugins: [] },
      loading: false,
      refreshing: false,
      error: null,
      filteredCount: 0,
    }),
    { kind: "error", bannerError: "upstream down", isRefreshing: false },
  );
});
