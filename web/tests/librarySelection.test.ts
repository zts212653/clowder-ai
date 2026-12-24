import test from "node:test";
import assert from "node:assert/strict";
import { editLibraryScope, librarySelection } from "../src/lib/librarySelection.ts";

const groups = [{ ids: ["agy", "antigravity"] }, { ids: ["pi"] }];

test("fixed full selection opts in to future targets and can be cleared", () => {
  const fixed = librarySelection(groups, ["agy", "pi"], false);
  assert.equal(fixed.count, 2);
  assert.equal(fixed.all, false);
  assert.deepEqual(fixed.toggleAll(), { agents: [], allAgents: true });
  const following = librarySelection(groups, [], true);
  assert.deepEqual(following.toggleAll(), { agents: [], allAgents: false });
  assert.deepEqual(following.toggleGroup(groups[0]), { agents: ["pi"], allAgents: false });
  assert.deepEqual(librarySelection(groups, ["pi"], false).toggleGroup(groups[0]),
    { agents: ["pi", "agy", "antigravity"], allAgents: false });
});

test("a single CLI allows following, projects select only current IDs", () => {
  const one = [groups[1]];
  const empty = librarySelection(one, [], false);
  assert.equal(empty.showAll, true);
  assert.equal(empty.count, 0);
  assert.deepEqual(empty.toggleAll(), { agents: [], allAgents: true });
  assert.deepEqual(librarySelection(one, []).toggleAll().agents, ["pi"]);
});

test("editing preserves automatic, fixed, empty and paused assignments", () => {
  for (const scope of [{ agents: [], allAgents: true }, { agents: ["pi"], allAgents: false }, { agents: [], allAgents: false }]) {
    assert.deepEqual(editLibraryScope(scope), scope);
  }
  assert.deepEqual(editLibraryScope({ agents: [], disabled: true, pausedAgents: ["pi"] }),
    { agents: ["pi"], allAgents: false });
});
