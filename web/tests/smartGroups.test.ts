import { topicsApi } from "../src/lib/api/topics.ts";
import test from "node:test";
import assert from "node:assert/strict";
import {
  suggestMember, lightMember, heavyMember, elapsedClock,
  autoGroupToast, needsAutoDowngrade,
  previewNames,
  targetRange,
  previewChanges,
} from "../src/lib/smartGroups.ts";

test("heavy selection needs a downgrade even without a light alternative", () => {
  const team = ["medium", "high", "max"].map(reasoningEffort => ({ reasoningEffort })) as import("../src/lib/api").Agent[];
  assert.equal(team.find(lightMember), undefined);
  assert.ok(team.every(needsAutoDowngrade));
});

test("target follows the candidate count and detail selection", () => {
  assert.deepEqual(targetRange(54, "auto"), [5, 8]);
  assert.deepEqual(targetRange(54, "compact"), [3, 4]);
  assert.deepEqual(targetRange(54, "detailed"), [6, 8]);
  assert.deepEqual(targetRange(10, "detailed"), [4, 4]);
});
test("apply skips unchecked, unchanged and empty groups and preserves expected membership", () => {
  const rows = [
    {
      topicId: "a",
      groupName: "Other",
      expectedGroupName: "A",
      selected: true,
    },
    {
      topicId: "b",
      groupName: "Empty",
      expectedGroupName: "",
      selected: false,
    },
    { topicId: "c", groupName: "A", expectedGroupName: "A", selected: true },
  ];
  assert.deepEqual(
    previewChanges(rows, new Map([["Other", " 其他 "]]), ["A"]),
    {
      addGroups: ["其他"],
      assignments: [
        { topicId: "a", groupName: "其他", expectedGroupName: "A" },
      ],
    },
  );
  assert.deepEqual(previewChanges(rows, new Map([["Other", "A"]]), ["A"]), {
    addGroups: [],
    assignments: [],
  });
});

test("preview rejects trimmed empty and duplicate labels without duplicate options", () => {
  for (const value of [" ", " B ", " Old "]) {
    const view = previewNames(
      ["A", "B"],
      ["Old"],
      new Map([["A", value]]),
      "Other",
    );
    assert.equal(view.invalid, true);
    assert.deepEqual(
      view.choices.map((o) => o.label),
      ["Old", "B", "Other"],
    );
  }
  assert.equal(
    previewNames(["A"], ["Old"], new Map([["A", "Fresh"]])).invalid,
    false,
  );
});

test("ready saved member wins, otherwise prefer light effort including off", () => {
  const ready = ["high","off","low"].map(id => ({id, reasoningEffort:id})) as import("../src/lib/api").Agent[];
  assert.ok(heavyMember(ready[0]));
  assert.ok(lightMember(ready[1]));
  assert.equal(suggestMember(ready,"high").id,"high");
  assert.equal(suggestMember(ready,"missing").id,"off");
  assert.equal(suggestMember([],null),undefined);
  assert.equal(elapsedClock(65000),"01:05");
});

test("only automatic moves offer undo and preserve collapsed groups", () => {
  const previous = { assignments: [{ topicId: "t", groupName: "", expectedGroupName: "Docs" }] };
  const result = {
    project: { id: "p", name: "Project", path: "", createdAt: "" },
    updatedTopics: [{ topicId: "t", groupName: "Docs" }],
    previous,
  };
  const en = (_: string, text: string) => text;
  let undone = false;
  const undo = (changes: unknown, options: { skipExpand: boolean }) => {
    assert.deepEqual(changes, previous);
    assert.equal(options.skipExpand, true);
    undone = true;
  };
  assert.equal(autoGroupToast(result, en, undo), undefined);
  assert.equal(autoGroupToast({ ...result, source: "auto", updatedTopics: [] }, en, undo), undefined);
  const toast = autoGroupToast({ ...result, source: "auto" }, en, undo);
  assert.ok(toast?.text.includes("Docs"));
  toast.undo();
  assert.ok(undone);
});

test("project auto-group settings only change on explicit save and retain the saved member on failure", async (t) => {
  let saved = { enabled: true, agentId: "RD" };
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, "/api/v1/projects/p/topic-groups/auto");
    if (init.method === "PUT") {
      const next = JSON.parse(String(init.body));
      if (!next.enabled) return Response.json({ error: "offline" }, { status: 500 });
      saved = next;
    }
    return Response.json(saved);
  });
  const config = await topicsApi.autoGroups("p");
  const manual = suggestMember([{ id: "SE" } as Parameters<typeof suggestMember>[0][number]], "SE");
  assert.equal(config.agentId, "RD");
  assert.equal((await topicsApi.autoGroups("p", { enabled: true, agentId: manual?.id })).agentId, "SE");
  await assert.rejects(topicsApi.autoGroups("p", { enabled: false }));
  assert.deepEqual(await topicsApi.autoGroups("p"), { enabled: true, agentId: "SE" });
});
