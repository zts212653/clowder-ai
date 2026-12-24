import assert from "node:assert/strict";
import test from "node:test";
import type { Work } from "../src/lib/api/types.ts";
import { buildWorkSyncKey, resolveWorkLiveSyncState } from "../src/lib/workPreviewSync.ts";

function makeWork(overrides: Partial<Work>): Work {
  const latestVersion = overrides.latestVersion ?? 1;
  return {
    id: "w1",
    slug: "demo",
    title: "first",
    kind: "doc",
    latestVersion,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    versions: Array.from({ length: latestVersion }, (_, idx) => {
      const ver = latestVersion - idx;
      return {
        id: `v${ver}`,
        workId: "w1",
        version: ver,
        fileName: `doc-v${ver}.md`,
        mimeType: "text/markdown",
        sizeBytes: 128,
        createdAt: "2026-01-01T00:00:00Z",
      };
    }),
    ...overrides,
  };
}

test("resolveWorkLiveSyncState advances latest version and title on v1 -> v2 live refresh", () => {
  const v1 = makeWork({ latestVersion: 1, title: "first", updatedAt: "2026-01-01T00:00:00Z" });
  const v2 = makeWork({ latestVersion: 2, title: "second", updatedAt: "2026-01-01T00:01:00Z" });

  assert.notEqual(buildWorkSyncKey(v1), buildWorkSyncKey(v2));
  assert.deepEqual(
    resolveWorkLiveSyncState({
      isScopeChange: false,
      prevWork: v1,
      nextWork: v2,
      curSelectedVersion: 1,
      curTitleDraft: "first",
    }),
    { nextTitleDraft: "second", nextSelectedVersion: 2 },
  );
});

test("resolveWorkLiveSyncState preserves dirty title draft and user-selected historical version", () => {
  const v2 = makeWork({ latestVersion: 2, title: "second", updatedAt: "2026-01-01T00:01:00Z" });
  const v3 = makeWork({ latestVersion: 3, title: "third", updatedAt: "2026-01-01T00:02:00Z" });

  assert.deepEqual(
    resolveWorkLiveSyncState({
      isScopeChange: false,
      prevWork: v2,
      nextWork: v3,
      curSelectedVersion: 1,
      curTitleDraft: "editing title...",
    }),
    { nextTitleDraft: "editing title...", nextSelectedVersion: 1 },
  );

  // Switching to a new work scope always resets draft and selected version.
  assert.deepEqual(
    resolveWorkLiveSyncState({
      isScopeChange: true,
      prevWork: v2,
      nextWork: v3,
      curSelectedVersion: 1,
      curTitleDraft: "editing title...",
    }),
    { nextTitleDraft: "third", nextSelectedVersion: 3 },
  );
});
