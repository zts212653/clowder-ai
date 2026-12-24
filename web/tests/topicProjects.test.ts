import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import type { Topic } from "../src/lib/api.ts";
import { setPrimaryProject } from "../src/lib/topicProjects.ts";

const project = (id: string) => ({ id, name: id, path: "/repos/" + id, createdAt: "" });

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

test("rejected saves never replace the sidebar topic", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json({ error: "rejected" }, { status: 409 }));
  const update = t.mock.fn();
  await assert.rejects(setPrimaryProject({ id: "t", projects: [] }, "a", update, () => undefined), /rejected/);
  assert.equal(update.mock.callCount(), 0);
});

test("a successful PUT with a missing target must not confirm or replace the topic", async (t) => {
  const topic = { id: "other", projects: [project("old")] };
  const update = t.mock.fn();
  t.mock.method(globalThis, "fetch", async () => Response.json(topic));
  assert.equal(await setPrimaryProject(topic, "deleted", update, () => undefined), undefined);
  assert.equal(update.mock.callCount(), 0);
});

test("a late PUT cannot undo an archive, deletion, or newer change delivered by SSE", async (t) => {
  const original = { id: "t", projects: [project("old")] } as Topic;
  const saved = { ...original, projects: [project("new"), ...original.projects] };
  t.mock.method(globalThis, "fetch", async () => Response.json(saved));
  const update = t.mock.fn();
  for (const next of [
    undefined, { ...original, archived: true }, { ...original, projects: [project("newer")] },
    { ...original, projects: [...original.projects, project("new reference")] },
    { ...original, groupName: "new group" }, { ...original, updatedAt: "2026-01-01T10:00:02Z" }, saved,
  ]) {
    let current: Topic | undefined = original;
    const pending = setPrimaryProject(original, "new", update, () => current);
    current = next;
    assert.equal((await pending)?.id, next === saved ? "new" : undefined);
  }
  assert.equal(update.mock.callCount(), 0);
});

async function loadComponents(t: TestContext) {
  const vite = await createServer({
    configFile: false, server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true }, esbuild: { jsx: "automatic" },
  });
  t.after(() => vite.close());
  return vite;
}

test("sidebar project dialog shows consequences, prevents busy saves and keeps a failed choice for retry", async (t) => {
  const vite = await loadComponents(t);
  const { TopicProjectForm } = await vite.ssrLoadModule("/src/components/sidebar/TopicProjectDialog.tsx");
  const projects = [project("old"), project("next")];
  const topic = { title: "Target", groupName: "Original group", projects };
  const render = (props: object) => renderToStaticMarkup(createElement(TopicProjectForm, {
    topic, projects, selected: "next", hasFamily: true, saving: false, ...props,
  }));
  const busy = render({ topic: { ...topic, status: "working" } });
  assert.match(busy, /role="status"/);
  assert.match(busy, /class="btn primary" disabled/);
  const retry = render({ failure: "Save conflict" });
  assert.match(retry, /role="alert"[^>]*>Save conflict/);
  assert.match(retry, /Original group/);
  assert.match(retry, /父子关系|Parent and child/);
  assert.match(retry, /参考项目|linked for reference/);
  assert.match(retry, /<code>\/repos\/next<\/code>/);
  assert.doesNotMatch(retry, /class="btn primary" disabled/);
  for (const available of [[], [projects[0]]]) {
    const empty = render({ projects: available, topic: { ...topic, projects: available } });
    assert.match(empty, /选择本地目录…|Choose local folder…/);
    assert.match(empty, /class="btn primary" disabled/);
  }
  const { relayClient } = await vite.ssrLoadModule("/src/lib/relayClient.ts");
  t.mock.method(relayClient, "isRemoteMode", () => true);
  assert.equal(render({ projects: [] }), "");
  assert.equal(render({ projects }), "");
});

test("project menu actions exclude archived, companion, friend and group topics and disable working topics", async (t) => {
  const vite = await loadComponents(t);
  const projects = [project("old")];
  const { TopicContextPrimaryActions } = await vite.ssrLoadModule("/src/ui/TopicContextMenu.tsx");
  const menu = (props: object) => renderToStaticMarkup(createElement(TopicContextPrimaryActions, {
    topic: { projects: [], ...props },
  }));
  assert.match(menu({}), /关联项目|Link project/);
  assert.match(menu({ projects }), /更换主项目|Change primary project/);
  assert.match(menu({ status: "working" }), /role="menuitem"[^>]*disabled[^>]*(请等话题空闲|Wait until)/);
  for (const externalKey of ["clowder:companion:daily", "clowder:friend:a", "friend:a", "clowder:group:g"]) {
    assert.doesNotMatch(menu({ externalKey }), /关联项目|Link project/);
    assert.doesNotMatch(menu({ externalKey, projects }), /更换主项目|Change primary project/);
  }
  assert.doesNotMatch(menu({ archived: true }), /关联项目|Link project/);
  const { relayClient } = await vite.ssrLoadModule("/src/lib/relayClient.ts");
  t.mock.method(relayClient, "isRemoteMode", () => true);
  assert.doesNotMatch(menu({}), /关联项目|Link project/);
  assert.doesNotMatch(menu({ projects }), /更换主项目|Change primary project/);
  assert.match(menu({ projects }), /移动到分组|Move to group/);
});

test("an unrelated reorder before the PUT response does not turn a successful change into an error", async (t) => {
  const original = { id: "t", projects: [project("old")], sortOrder: 1, updatedAt: "2026-01-01T10:00:00Z" } as Topic;
  const saved = { ...original, projects: [project("new"), ...original.projects], updatedAt: "2026-01-01T10:00:01Z" };
  t.mock.method(globalThis, "fetch", async () => Response.json(saved));
  let current = original;
  const pending = setPrimaryProject(original, "new", (topic) => { current = topic; }, () => current);
  current = { ...original, sortOrder: 2, unreadCount: 4 };
  assert.equal((await pending)?.id, "new");
  assert.equal(current.sortOrder, 2);
  assert.equal(current.unreadCount, 4);
  assert.equal(current.projects[0].id, "new");
});

test("an open menu tracks its own list and expires on removal, archive or restore", async (t) => {
  const vite = await loadComponents(t);
  const { resolveContextMenuTopic } = await vite.ssrLoadModule("/src/components/Sidebar.tsx");
  const topic = { id: "b", status: "idle", archived: false };
  const menu = { topic };
  const busy = { ...topic, status: "working" };
  const archived = { ...topic, archived: true };
  const topics = new Map([["b", busy]]);
  assert.equal(resolveContextMenuTopic(menu, topics, []), busy);
  assert.equal(resolveContextMenuTopic(menu, new Map(), []), undefined);
  assert.equal(resolveContextMenuTopic(menu, new Map(), [archived]), undefined);
  assert.equal(resolveContextMenuTopic(menu, new Map([["b", archived]]), []), undefined);
  assert.equal(resolveContextMenuTopic({ topic: archived }, new Map(), [archived]), archived);
  assert.equal(resolveContextMenuTopic({ topic: archived }, topics, []), undefined);
});

test("return focus to the original row, moved topic, selection, or new topic action after closing", async (t) => {
  const vite = await loadComponents(t);
  const { restoreTopicProjectFocus } = await vite.ssrLoadModule("/src/components/sidebar/TopicProjectDialog.tsx");
  const body = {};
  const doc = { body, activeElement: body };
  const element = (id: string) => ({
    isConnected: true, dataset: { topicId: id },
    focus() { doc.activeElement = this; },
  });
  const trigger = element("b"), moved = element("b"), selected = element("a"), create = element("create");
  const sidebar = {
    ownerDocument: doc,
    querySelectorAll: () => [selected, moved],
    querySelector: (selector: string) => selector.includes("is-selected") ? selected : create,
  };
  for (const expected of [trigger, moved, selected, create]) {
    doc.activeElement = body;
    restoreTopicProjectFocus(sidebar, "b", trigger);
    assert.equal(doc.activeElement, expected);
    expected.isConnected = false;
  }
  doc.activeElement = selected;
  trigger.isConnected = true;
  restoreTopicProjectFocus(sidebar, "b", trigger);
  assert.equal(doc.activeElement, selected, "never steal focus from a newer interaction");
});
