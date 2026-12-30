import assert from "node:assert/strict";
import test from "node:test";
import {
  buildProcessTimeline,
  formatInputPayload,
  summarizeProcessTimeline,
  summarizeToolTarget,
} from "../src/lib/processStepsModel.ts";
import { applyTopicStreamEvent } from "../src/lib/topicStream.ts";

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

test("buildProcessTimeline backfills late input from tool_result and refined title for ACP placeholder tool_use", () => {
  const items = buildProcessTimeline(
    {
      status: "complete",
      toolEvents: [
        // Live SSE / new message: tool_result carries explicit late input
        { id: "c1", type: "tool_use", toolName: "Terminal", input: "", status: "pending", timestamp: "" },
        { id: "c1", type: "tool_result", toolName: "echo hello", input: "echo hello", output: "hello", status: "ok", timestamp: "" },
        // Historical message persisted before backend backfill: refined title lives on tool_result.toolName
        { id: "c2", type: "tool_use", toolName: "Terminal", input: "", status: "pending", timestamp: "" },
        { id: "c2", type: "tool_result", toolName: "ls -la", output: "README.md", status: "ok", timestamp: "" },
        // Tool with existing structured input must keep it even if tool_result.toolName differs
        { id: "c3", type: "tool_use", toolName: "Terminal", input: JSON.stringify({ command: "git status" }), status: "pending", timestamp: "" },
        { id: "c3", type: "tool_result", toolName: "git status (done)", output: "clean", status: "ok", timestamp: "" },
      ],
    },
    "zh",
  );
  assert.equal(items.length, 3);
  if (items[0].kind === "tool" && items[1].kind === "tool" && items[2].kind === "tool") {
    assert.equal(items[0].category, "shell");
    assert.equal(items[0].rawInput, "echo hello");
    assert.equal(items[0].target, "echo hello");
    assert.equal(formatInputPayload(items[0].category, items[0].rawInput, "zh").text, "echo hello");

    assert.equal(items[1].category, "shell");
    assert.equal(items[1].rawInput, "ls -la");
    assert.equal(items[1].target, "ls -la");

    assert.equal(items[2].rawInput, JSON.stringify({ command: "git status" }));
    assert.equal(items[2].target, "git status");
  }
});

test("applyTopicStreamEvent updates paired tool_use input on tool_progress", () => {
  const next = applyTopicStreamEvent(
    [
      {
        id: "m1",
        topicId: "t1",
        seq: 1,
        channel: "public",
        senderType: "agent",
        senderName: "Agent",
        content: "",
        status: "streaming",
        streamRev: 1,
        createdAt: "",
        toolEvents: [{ id: "tc-1", type: "tool_use", toolName: "Terminal", input: "", status: "pending", timestamp: "" }],
      },
    ],
    {
      type: "tool_progress",
      data: { messageId: "m1", agentId: "a1", toolUseId: "tc-1", input: '{"command":"go test"}', output: "running...", rev: 2 },
    },
  );
  assert.equal(next[0].toolEvents?.[0].input, '{"command":"go test"}');
  assert.equal(next[0].toolEvents?.[0].output, "running...");
});

test("summarizeProcessTimeline stays live without frozen duration while streaming between completed tools and settles once prose starts or completes", () => {
  const items = buildProcessTimeline(
    {
      status: "streaming",
      toolEvents: [
        { id: "c1", type: "tool_use", toolName: "Bash", input: "go test", status: "ok", timestamp: "2026-12-30T10:00:00.000Z" },
        { id: "c1", type: "tool_result", toolName: "Bash", output: "ok", status: "ok", durationMs: 4200, timestamp: "2026-12-30T10:00:04.200Z" },
      ],
    },
    "zh",
  );
  const betweenTools = summarizeProcessTimeline(items, true, false, 4200, "zh");
  assert.equal(betweenTools.live, true);
  assert.equal(betweenTools.meta, "");
  assert.equal(betweenTools.text, "运行了 1 个命令");

  const withProse = summarizeProcessTimeline(items, true, true, 4200, "zh");
  assert.equal(withProse.live, false);
  assert.equal(withProse.meta, "4.2s");

  const finished = summarizeProcessTimeline(items, false, false, 4200, "zh");
  assert.equal(finished.live, false);
  assert.equal(finished.meta, "4.2s");
});
