import assert from "node:assert/strict";
import test from "node:test";
import {
  queuePreview,
  buildHandoffPreview,
  formatTooltipExcerpt,
  hasHandoffGoal,
  hasHandoffDetail,
  isHandoffNotDispatched,
  formatHandoffCopyText,
  resolveVisibleThenNotify,
} from "../src/lib/handoffDisplay.ts";

test("empty goals are static and even short instructions can expand", () => {
  for (const goal of [undefined, "", " \n "]) assert.equal(hasHandoffGoal(goal), false);
  assert.equal(hasHandoffGoal("请复核"), true);
});

test("queue previews flatten long Markdown without losing file names", () => {
  const prefix = "## 请仅做**只读**调研\n> - __核对__ `src/a_b.ts`\n1. *查看* [方案](https://example.org)\n";
  const goal = prefix.padEnd(5083, "文");
  assert.equal(buildHandoffPreview(goal), "请仅做只读调研 核对 src/a_b.ts 查看 方案 " + "文".repeat(5083 - prefix.length));
  assert.equal(formatTooltipExcerpt(goal), buildHandoffPreview(goal).slice(0, 159) + "…");
});

test("tooltip includes ellipsis within budget and preserves Unicode", () => {
  const full = "猫".repeat(158) + "🐈好";
  assert.equal(formatTooltipExcerpt(full), full);
  assert.equal(formatTooltipExcerpt(full + "!"), "猫".repeat(158) + "🐈…");
});

test("only member return routes are visible", () => {
  for (const id of [undefined, " ", "human", " HUMAN "]) assert.equal(resolveVisibleThenNotify(id), undefined);
  assert.equal(resolveVisibleThenNotify(" antigravity "), "antigravity");
});

test("queue summary keeps short user text and attachment labels, cleans handoffs and multiline messages", () => {
  const preview = (content: string, sourceType: "handoff" | "user") =>
    queuePreview({ content, sourceType }, "(Attachment)");
  assert.deepEqual(preview("**review**", "user"), { text: "**review**", title: "**review**" });
  assert.equal(preview("", "user").text, "(Attachment)");
  assert.equal(preview("**review**", "handoff").text, "review");
  for (const source of ["user", "handoff"] as const) {
    const result = preview("## **Review**\n- `a.ts` " + "x".repeat(200), source);
    assert.equal(result.text, "Review a.ts " + "x".repeat(200));
    assert.equal(result.title, result.text.slice(0, 159) + "…");
  }
});

test("multi-dispatch actions expose expandable details and formatted copy text", () => {
  const action = {
    goal: "",
    dispatches: [
      { target: "codex", goal: "实现后端接口", effort: "high" },
      { target: "gemini", goal: "补齐前端页面" },
      { target: "beta", goal: "" },
    ],
  };
  assert.equal(hasHandoffDetail({ goal: "" }), false);
  assert.equal(hasHandoffDetail({ goal: "", dispatches: [{ target: "codex", goal: "" }] }), false);
  assert.equal(hasHandoffDetail({ goal: "", dispatches: [{ target: "codex", effort: "high" }] }), true);
  assert.equal(hasHandoffDetail(action), true);

  const names: Record<string, string> = { codex: "砚砚", gemini: "米米" };
  assert.equal(
    formatHandoffCopyText(action, (id) => names[id] ?? id),
    "- @砚砚 [high]: 实现后端接口\n- @米米: 补齐前端页面\n- @beta",
  );
  assert.equal(formatHandoffCopyText({ goal: "共享目标" }, (id) => id), "共享目标");
});

test("non-complete message statuses mark handoffs as not dispatched", () => {
  assert.equal(isHandoffNotDispatched("error"), true);
  assert.equal(isHandoffNotDispatched("interrupted"), true);
  assert.equal(isHandoffNotDispatched("complete"), false);
  assert.equal(isHandoffNotDispatched("streaming"), false);
  assert.equal(isHandoffNotDispatched(undefined), false);
});
