import assert from "node:assert/strict";
import test from "node:test";
import {
  buildProcessTimeline,
  formatInputPayload,
  formatScheduleWaitSummary,
  hasPendingScheduleWait,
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

test("context_compaction steps classify cleanly and render distinct live and settled summaries in zh/en", () => {
  const liveItems = buildProcessTimeline(
    {
      status: "streaming",
      toolEvents: [{ id: "cmp-1", type: "tool_use", toolName: "context_compaction", input: "", status: "pending", timestamp: "" }],
    },
    "zh",
  );
  assert.equal(liveItems.length, 1);
  if (liveItems[0].kind === "tool") {
    assert.equal(liveItems[0].category, "compaction");
    assert.equal(liveItems[0].verb, "压缩上下文");
    assert.equal(liveItems[0].target, "");
  }
  assert.equal(summarizeProcessTimeline(liveItems, true, false, 0, "zh").text, "正在压缩上下文…");
  assert.equal(summarizeProcessTimeline(liveItems, true, false, 0, "zh").meta, "");
  assert.equal(summarizeProcessTimeline(liveItems, true, false, 0, "en").text, "Compacting context…");

  const failedItems = buildProcessTimeline(
    {
      status: "complete",
      toolEvents: [
        { id: "cmp-fail", type: "tool_use", toolName: "context_compaction", input: "", status: "pending", timestamp: "" },
        { id: "cmp-fail", type: "tool_result", toolName: "context_compaction", output: "too_few_groups", status: "error", durationMs: 500, timestamp: "" },
      ],
    },
    "zh",
  );
  assert.equal(summarizeProcessTimeline(failedItems, false, true, 500, "zh").text, "上下文压缩失败");
  assert.equal(summarizeProcessTimeline(failedItems, false, true, 500, "en").text, "Context compaction failed");

  const doneItems = buildProcessTimeline(
    {
      status: "complete",
      toolEvents: [
        { id: "cmp-1", type: "tool_use", toolName: "context_compaction", input: "自动压缩 · 150k → 32k tokens", status: "ok", timestamp: "" },
        { id: "cmp-1", type: "tool_result", toolName: "context_compaction", output: "压缩完成 · 150k → 32k tokens", status: "ok", durationMs: 3100, timestamp: "" },
      ],
    },
    "en",
  );
  assert.equal(summarizeProcessTimeline(doneItems, false, true, 3100, "zh").text, "压缩了 1 次上下文");
  assert.equal(summarizeProcessTimeline(doneItems, false, true, 3100, "en").text, "Compacted context");
});

test("summarizeProcessTimeline expands aggregated count on slimmed summary events", () => {
  const items = buildProcessTimeline(
    {
      status: "complete",
      toolEvents: [
        { id: "", type: "tool_result", toolName: "shell", status: "ok", count: 7, durationMs: 4200, timestamp: "" },
        { id: "", type: "tool_result", toolName: "read_file", status: "ok", count: 4, timestamp: "" },
        { id: "", type: "tool_result", toolName: "edit_file", status: "ok", timestamp: "" },
        { id: "", type: "tool_result", toolName: "context_compaction", status: "ok", count: 2, timestamp: "" },
        { id: "", type: "tool_result", toolName: "context_compaction", status: "error", timestamp: "" },
      ],
    },
    "zh",
    { skipTargetSummary: true },
  );
  assert.equal(items.length, 5);
  const zh = summarizeProcessTimeline(items, false, true, 4200, "zh");
  assert.equal(zh.text, "运行了 7 个命令、读取了 4 个文件、编辑了 1 个文件 并 压缩了 2 次上下文");
  assert.equal(zh.meta, "4.2s");
  assert.equal(zh.live, false);
});

test("schedule wait tool shows calm waiting label and suppresses silence hint until tool_result arrives", () => {
  const startIso = "2027-01-02T03:58:00.000Z";
  const events = [
    {
      id: "call-sched-1",
      type: "tool_use" as const,
      toolName: "Run schedule",
      input: JSON.stringify({ DurationSeconds: 420, Prompt: "巡检四炮进度" }),
      status: "pending" as const,
      timestamp: startIso,
    },
  ];
  assert.equal(hasPendingScheduleWait(events), true);

  const liveItems = buildProcessTimeline({ status: "streaming", toolEvents: events }, "zh");
  const expectedWake = new Date(Date.parse(startIso) + 420 * 1000);
  const hhmm = `${String(expectedWake.getHours()).padStart(2, "0")}:${String(expectedWake.getMinutes()).padStart(2, "0")}`;
  const zhSummary = summarizeProcessTimeline(liveItems, true, true, 0, "zh");
  assert.equal(zhSummary.live, true);
  assert.equal(zhSummary.text, `定时等待中 · 预计 ${hhmm} 唤醒`);
  assert.equal(summarizeProcessTimeline(liveItems, true, true, 0, "en").text, `Waiting for timer · ~${hhmm}`);

  assert.equal(formatScheduleWaitSummary(JSON.stringify({ CronExpression: "*/15 * * * *" }), undefined, "zh"), "定时等待中（*/15 * * * *）");
  assert.equal(formatScheduleWaitSummary(JSON.stringify({ DurationSeconds: 2100 }), undefined, "en"), "Waiting for timer · 35m");

  const closedEvents = [
    ...events,
    { id: "call-sched-1", type: "tool_result" as const, toolName: "Run schedule", status: "ok" as const, durationMs: 420000, timestamp: "" },
  ];
  assert.equal(hasPendingScheduleWait(closedEvents), false);
});
