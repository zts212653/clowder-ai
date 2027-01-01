import assert from "node:assert/strict";
import test from "node:test";
import { buildCompanionSidebarStatus, buildCompanionSidebarTooltip } from "../src/lib/companionDisplay.ts";
import { describeOrganizeRun, placeOrganizeRuns } from "../src/lib/companionOrganize.ts";
import type { TimelineItem } from "../src/lib/messagePresentation.ts";

const at = (hhmm: string) => `2027-01-01T${hhmm}:00Z`;
const message = (id: string, hhmm: string) =>
  ({ kind: "message", message: { id, createdAt: at(hhmm) } }) as TimelineItem;
const runs = ["08:00", "09:30", "10:30", "12:00", "13:00"].map((t) => ({ at: at(t) }));
const layout = (items: TimelineItem[], hasOlder: boolean) =>
  [...placeOrganizeRuns(items, runs, hasOlder)].map(([slot, batch]) => [slot, batch.map((r) => r.at.slice(11, 16))]);

test("organize runs fall between the messages they ran between, and trail the last one as one batch", () => {
  const items = [
    message("a", "09:00"),
    { kind: "dm_group", id: "dm", messages: [{ id: "b", createdAt: at("10:00") }] } as unknown as TimelineItem,
    message("c", "11:00"),
  ];
  assert.deepEqual(layout(items, false), [[-1, ["08:00"]], [0, ["09:30"]], [1, ["10:30"]], [2, ["12:00", "13:00"]]]);
  // Older messages are still on the server, so the first batch waits for them.
  assert.deepEqual(layout(items, true).map(([slot]) => slot), [0, 1, 2]);
  assert.deepEqual(layout([], false), [[-1, ["08:00", "09:30", "10:30", "12:00", "13:00"]]]);
});

test("organize run wording names what changed and never links a deleted memory", () => {
  const titles = new Map([["projects", "近期项目与看法"]]);
  const agents = new Map([["codex", "砚砚"]]);
  const run = { at: at("08:00"), memoryIds: ["projects", "gone"], profileIds: ["codex"], loopsAdded: 1, loopsClosed: 2 };
  assert.deepEqual(describeOrganizeRun(run, titles, agents, "zh-CN"), {
    names: [
      { key: "projects", label: "近期项目与看法", memoryId: "projects" },
      { key: "gone", label: "已删除的记忆" },
      { key: "profile:codex", label: "砚砚的画像" },
    ],
    extras: ["新增 1 条挂念", "了结 2 条挂念"],
  });
  assert.deepEqual(describeOrganizeRun(run, titles, agents, "en").extras, ["added 1 follow-up", "closed 2 follow-ups"]);
  assert.deepEqual(describeOrganizeRun({ at: at("08:00") }, titles, agents, "zh-CN"), { names: [], extras: [] });
});

test("the companion card stays quiet unless something is going on", () => {
  assert.equal(buildCompanionSidebarStatus({ isEn: false }), "");
  assert.equal(buildCompanionSidebarTooltip({ displayName: "斑斑", statusText: "", isEn: false }), "伙伴\n常驻主猫：斑斑");
  assert.equal(buildCompanionSidebarStatus({ organizing: true, working: true, isEn: false }), "正在整理记忆");
});
