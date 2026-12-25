import assert from "node:assert/strict";
import test from "node:test";
import { buildProcessTimeline, summarizeToolTarget } from "../src/lib/processStepsModel.ts";

test("skipTargetSummary omits JSON input parsing while preserving summary categories and images", () => {
  const items = buildProcessTimeline(
    {
      status: "complete",
      toolEvents: [
        { id: "cmd-1", type: "tool_use", toolName: "run_command", input: JSON.stringify({ CommandLine: "echo skip" }), status: "ok", timestamp: "" },
        { id: "cmd-1", type: "tool_result", toolName: "run_command", output: "", status: "ok", durationMs: 900, images: [{ url: "/api/v1/topics/t1/attachments/img1", name: "preview.png" }], timestamp: "" },
      ],
    },
    "zh",
    { skipTargetSummary: true },
  );
  assert.equal(items.length, 1);
  assert.equal(items[0].kind, "tool");
  if (items[0].kind === "tool") {
    assert.equal(items[0].target, "");
    assert.equal(items[0].category, "shell");
    assert.equal(items[0].images?.length, 1);
  }
});

test("summarizeToolTarget extracts primary payload fields independent of key order without raw JSON fallback (Issue #2556)", () => {
  const cases: Array<[string, string, string]> = [
    ["clowder-memory:memory_save", JSON.stringify({ key: "k", kind: "fact", scope: "global", text: "进展 2 已通过验收" }), "进展 2 已通过验收"],
    ["clowder-memory:memory_save", JSON.stringify({ text: "进展 2 已通过验收", key: "k", kind: "fact" }), "进展 2 已通过验收"],
    ["write_file", JSON.stringify({ FilePath: "src/app.ts", content: "x", StartLine: 10, EndLine: 20 }), "src/app.ts (L10-L20)"],
    ["create_issue", JSON.stringify({ repo: "clowder-ai", body: "details", title: "Fix collapsed summary" }), "Fix collapsed summary"],
    ["db_query", JSON.stringify({ SQL: "SELECT *\n  FROM items\n  LIMIT 5" }), "SELECT * FROM items LIMIT 5"],
    ["browser_click", JSON.stringify({ ref: "e12", double: true, count: 0, empty: "", tags: ["a", "b"] }), "ref=e12, double=true, count=0, tags=[a, b]"],
    ["list_issues", JSON.stringify({ filter: { state: "open" }, limit: 10 }), "filter={state=open}, limit=10"],
    ["browser_snapshot", "{}", "browser_snapshot"],
    ["Bash", '{"text":"truncated', '{"text":"truncated'],
  ];
  for (const [tool, input, want] of cases) {
    assert.equal(summarizeToolTarget(tool, input), want, tool);
  }
});
