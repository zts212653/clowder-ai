import assert from "node:assert/strict";
import test from "node:test";
import type { Topic } from "../src/lib/api.ts";
import {
  applyArchivedTopicDeleted,
  applyArchivedTopicUpdated,
  computeTopicStatusCounts,
} from "../src/lib/topicFilter.ts";

function makeTopic(overrides: Partial<Topic>): Topic {
  return {
    id: overrides.id ?? "t-default",
    title: overrides.title ?? "测试话题",
    status: overrides.status ?? "idle",
    statusNote: overrides.statusNote ?? "",
    lastReadSeq: overrides.lastReadSeq ?? 0,
    unreadCount: overrides.unreadCount ?? 0,
    leadAgentId: overrides.leadAgentId ?? "",
    projects: overrides.projects ?? [],
    preferredAgentIds: overrides.preferredAgentIds ?? [],
    pinned: overrides.pinned ?? false,
    archived: overrides.archived ?? false,
    createdAt: overrides.createdAt ?? "2026-12-22T00:00:00Z",
    updatedAt: overrides.updatedAt ?? "2026-12-22T00:00:00Z",
  };
}

test("computeTopicStatusCounts honors archivedCountOverride before archived list is loaded", () => {
  const active = [makeTopic({ id: "a1", status: "working", unreadCount: 2, pinned: true })];
  const counts = computeTopicStatusCounts(active, [], 14);
  assert.deepEqual(counts, {
    working: 1,
    unread: 1,
    needsReply: 0,
    pinned: 1,
    archived: 14,
  });
});

test("archived cache transitions keep counts accurate both before and after lazy load", () => {
  const activeT = makeTopic({ id: "t1", title: "活跃话题", archived: false });
  const archivedT = makeTopic({ id: "t1", title: "活跃话题", archived: true });
  const renamedArchivedT = makeTopic({ id: "t1", title: "改名后的归档", archived: true });
  const existingArchived = makeTopic({ id: "t2", title: "旧归档", archived: true });

  // Unloaded state: archiving increments count without seeding partial archivedTopics list.
  let state = { archivedTopics: [] as Topic[], archivedCount: 5, archivedLoaded: false };
  state = applyArchivedTopicUpdated(state, activeT, archivedT);
  assert.equal(state.archivedTopics.length, 0);
  assert.equal(state.archivedCount, 6);

  // Unloaded state: metadata update on an already archived topic does not double-count.
  state = applyArchivedTopicUpdated(state, archivedT, renamedArchivedT);
  assert.equal(state.archivedCount, 6);

  // Unloaded state: unarchiving a known archived topic decrements count cleanly.
  state = applyArchivedTopicUpdated(state, renamedArchivedT, activeT);
  assert.equal(state.archivedCount, 5);

  // Unloaded state: deleting a known archived topic decrements count (clamped at 0).
  state = applyArchivedTopicDeleted(state, existingArchived, existingArchived.id);
  assert.equal(state.archivedCount, 4);
  state = applyArchivedTopicDeleted({ archivedTopics: [], archivedCount: 0, archivedLoaded: false }, existingArchived, existingArchived.id);
  assert.equal(state.archivedCount, 0);

  // Loaded state: archiving, renaming, unarchiving, and deleting sync both list and count.
  let loaded = { archivedTopics: [existingArchived], archivedCount: 1, archivedLoaded: true };
  loaded = applyArchivedTopicUpdated(loaded, activeT, archivedT);
  assert.deepEqual(loaded.archivedTopics.map((t) => t.id), ["t1", "t2"]);
  assert.equal(loaded.archivedCount, 2);

  loaded = applyArchivedTopicUpdated(loaded, archivedT, renamedArchivedT);
  assert.equal(loaded.archivedTopics[0].title, "改名后的归档");
  assert.equal(loaded.archivedCount, 2);

  loaded = applyArchivedTopicUpdated(loaded, renamedArchivedT, activeT);
  assert.deepEqual(loaded.archivedTopics.map((t) => t.id), ["t2"]);
  assert.equal(loaded.archivedCount, 1);

  loaded = applyArchivedTopicDeleted(loaded, existingArchived, existingArchived.id);
  assert.deepEqual(loaded.archivedTopics, []);
  assert.equal(loaded.archivedCount, 0);
});
