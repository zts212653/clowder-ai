import assert from "node:assert/strict";
import test from "node:test";
import type { Topic } from "../src/lib/api.ts";
import { resolveEffectiveNewTopicProjectId } from "../src/lib/newTopicPrefs.ts";
import { setPrimaryProject } from "../src/lib/topicProjects.ts";

const project = (id: string) => ({ id, name: id, path: `/repos/${id}`, createdAt: "" });

test("link and promote on the target topic, retaining existing references only once", async (t) => {
  const writes: string[][] = [];
  const updated: Topic[] = [];
  t.mock.method(globalThis, "fetch", async (path: string, init: RequestInit) => {
    assert.equal(path, "/api/v1/topics/other%2Ftopic/projects");
    assert.equal(init.method, "PUT");
    const body = JSON.parse(String(init.body));
    assert.deepEqual(Object.keys(body), ["projectIds"]);
    writes.push(body.projectIds);
    return Response.json({ id: "other/topic", projects: body.projectIds.map(project), groupName: "" });
  });
  const id = "other/topic";
  const save = (topic: Topic) => updated.push(topic);
  const current = () => updated.at(-1);
  await setPrimaryProject({ id, projects: [] }, "a", save, current);
  await setPrimaryProject({ id, projects: ["a", "b", "c"].map(project) }, "c", save, current);
  await setPrimaryProject(updated[1], "c", save, current);
  await setPrimaryProject(updated[1], "", save, current);
  await setPrimaryProject(updated[1], "d", save, current);
  assert.deepEqual(writes, [["a"], ["c", "a", "b"], ["d", "c", "a", "b"]]);
  assert.deepEqual(updated.map((topic) => topic.projects[0].id), ["a", "c", "d"]);
});

test("rejected saves and missing targets never replace the sidebar topic", async (t) => {
  let mode: "reject" | "missing" = "reject";
  const topic = { id: "other", projects: [project("old")] };
  t.mock.method(globalThis, "fetch", async () =>
    mode === "reject" ? Response.json({ error: "rejected" }, { status: 409 }) : Response.json(topic),
  );
  const update = t.mock.fn();
  await assert.rejects(setPrimaryProject({ id: "t", projects: [] }, "a", update, () => undefined), /rejected/);
  mode = "missing";
  assert.equal(await setPrimaryProject(topic, "deleted", update, () => undefined), undefined);
  assert.equal(update.mock.callCount(), 0);
});

test("a late PUT cannot undo an archive, deletion, or newer SSE change, while unrelated reorder succeeds", async (t) => {
  const original = { id: "t", projects: [project("old")], sortOrder: 1, updatedAt: "2026-01-01T10:00:00Z" } as Topic;
  const saved = { ...original, projects: [project("new"), ...original.projects], updatedAt: "2026-01-01T10:00:01Z" };
  t.mock.method(globalThis, "fetch", async () => Response.json(saved));
  const update = t.mock.fn();

  for (const next of [
    undefined,
    { ...original, archived: true },
    { ...original, projects: [project("newer")] },
    { ...original, projects: [...original.projects, project("new reference")] },
    { ...original, groupName: "new group" },
    { ...original, updatedAt: "2026-01-01T10:00:02Z" },
    saved,
  ]) {
    let current: Topic | undefined = original;
    const pending = setPrimaryProject(original, "new", update, () => current);
    current = next;
    assert.equal((await pending)?.id, next === saved ? "new" : undefined);
  }
  assert.equal(update.mock.callCount(), 0);

  // Unrelated reorder before PUT response preserves sortOrder/unreadCount and applies project change.
  let live = original;
  const pending = setPrimaryProject(original, "new", (tp) => { live = tp; }, () => live);
  live = { ...original, sortOrder: 2, unreadCount: 4 };
  assert.equal((await pending)?.id, "new");
  assert.equal(live.sortOrder, 2);
  assert.equal(live.unreadCount, 4);
  assert.equal(live.projects[0].id, "new");

  // New-topic submit drops stale/deleted project IDs instead of submitting dangling refs.
  const projects = [project("p1"), project("p2")];
  assert.equal(resolveEffectiveNewTopicProjectId("p2", projects), "p2");
  assert.equal(resolveEffectiveNewTopicProjectId("deleted-proj", projects), null);
  assert.equal(resolveEffectiveNewTopicProjectId(null, projects), null);
});
