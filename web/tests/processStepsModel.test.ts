import assert from "node:assert/strict";
import test from "node:test";
import {
  buildLivePreviewText,
  buildProcessTimeline,
  classifyTool,
  formatInputPayload,
  summarizeProcessTimeline,
  summarizeToolTarget,
} from "../src/lib/processStepsModel.ts";

test("classifies subagent tools across Antigravity, Claude, and Codex", () => {
  for (const name of [
    "Run invoke_subagent",
    "invoke_subagent",
    "Agent",
    "Task",
    "subagent:spawnAgent",
    "subagent:wait",
    "subagent:activity",
    "spawn_agent",
  ]) {
    const res = classifyTool(name);
    assert.equal(res.category, "subagent", `expected ${name} to be subagent`);
    assert.equal(res.verb, "Subagent");
  }
});

test("extracts human-readable subagent targets and structured input payloads", () => {
  const agyInput = JSON.stringify({
    Role: "i18n Slice 1 Chat Core",
    TypeName: "self",
    Model: "inherit",
    Prompt: "Translate ChatPane.tsx cleanly",
  });
  assert.equal(summarizeToolTarget("Run invoke_subagent", agyInput), "i18n Slice 1 Chat Core");
  const formatted = formatInputPayload("subagent", agyInput);
  assert.equal(formatted.label, "子代理任务");
  assert.match(formatted.text, /角色: i18n Slice 1 Chat Core/);
  assert.match(formatted.text, /类型: self/);
  assert.match(formatted.text, /Translate ChatPane\.tsx cleanly/);

  const claudeInput = JSON.stringify({
    description: "Explore ACP parser",
    subagent_type: "Explore",
    prompt: "Find tool_call handling",
  });
  assert.equal(summarizeToolTarget("Agent", claudeInput), "Explore ACP parser (Explore)");

  const codexInput = JSON.stringify({
    tool: "spawnAgent",
    prompt: "Inspect server routes",
  });
  assert.equal(summarizeToolTarget("subagent:spawnAgent", codexInput), "Inspect server routes");
});

test("summarizes parallel running subagents and builds multi-line live preview board", () => {
  const items = buildProcessTimeline({
    status: "streaming",
    toolEvents: [
      {
        id: "s1",
        type: "tool_use",
        toolName: "Run invoke_subagent",
        input: JSON.stringify({ Role: "Slice 1 Chat Core" }),
        output: "[1] 读取 ChatPane.tsx\n[2] 编辑 ChatPane.tsx",
        status: "pending",
        timestamp: "",
      },
      {
        id: "s2",
        type: "tool_use",
        toolName: "Run invoke_subagent",
        input: JSON.stringify({ Role: "Slice 2 Settings" }),
        output: "[1] 运行 tsc --noEmit",
        status: "pending",
        timestamp: "",
      },
      {
        id: "s3",
        type: "tool_use",
        toolName: "Run invoke_subagent",
        input: JSON.stringify({ Role: "Slice 3 Mobile" }),
        output: "",
        status: "pending",
        timestamp: "",
      },
      {
        id: "s3",
        type: "tool_result",
        toolName: "Run invoke_subagent",
        output: "已完成 Slice 3",
        status: "ok",
        durationMs: 42000,
        timestamp: "",
      },
    ],
  });

  const summary = summarizeProcessTimeline(items, true, true);
  assert.equal(summary.live, true);
  assert.equal(summary.text, "2 个子代理执行中（已完成 1/3）");

  const preview = buildLivePreviewText(items, summary.live, false);
  assert.equal(
    preview,
    "Slice 1 Chat Core · [2] 编辑 ChatPane.tsx\nSlice 2 Settings · [1] 运行 tsc --noEmit",
  );
  assert.equal(buildLivePreviewText(items, summary.live, true), "");

  // When all subagents complete, summary transitions to completed count.
  const doneItems = buildProcessTimeline({
    status: "complete",
    toolEvents: [
      { id: "s1", type: "tool_use", toolName: "Run invoke_subagent", input: '{"Role":"Slice 1"}', status: "pending", timestamp: "" },
      { id: "s1", type: "tool_result", toolName: "Run invoke_subagent", output: "ok", status: "ok", durationMs: 12000, timestamp: "" },
      { id: "s2", type: "tool_use", toolName: "Run invoke_subagent", input: '{"Role":"Slice 2"}', status: "pending", timestamp: "" },
      { id: "s2", type: "tool_result", toolName: "Run invoke_subagent", output: "ok", status: "ok", durationMs: 15000, timestamp: "" },
    ],
  });
  const doneSummary = summarizeProcessTimeline(doneItems, false, true, 18000);
  assert.equal(doneSummary.live, false);
  assert.equal(doneSummary.text, "委派了 2 个子代理");
  assert.equal(doneSummary.meta, "18.0s");
});

test("aligns single running subagent preview and honors explicit locale override", () => {
  const items = buildProcessTimeline(
    {
      status: "streaming",
      toolEvents: [
        {
          id: "sub-1",
          type: "tool_use",
          toolName: "Run invoke_subagent",
          input: JSON.stringify({ Role: "Backend Reviewer" }),
          output: "[1] 读取 acp.go\n[2] 编辑 acp.go",
          status: "pending",
          timestamp: "",
        },
        {
          id: "sh-1",
          type: "tool_use",
          toolName: "Bash",
          input: JSON.stringify({ command: "go test" }),
          output: "running unrelated shell",
          status: "pending",
          timestamp: "",
        },
      ],
    },
    "en",
  );

  const enSummary = summarizeProcessTimeline(items, true, false, undefined, "en");
  assert.equal(enSummary.live, true);
  assert.equal(enSummary.text, "Subagent running · Backend Reviewer");

  // Preview must prioritize the single running subagent's output to match the summary.
  const preview = buildLivePreviewText(items, enSummary.live, false, "en");
  assert.match(preview, /编辑 acp\.go/);
  assert.doesNotMatch(preview, /unrelated shell/);

  const enInput = formatInputPayload("subagent", JSON.stringify({ Role: "Backend Reviewer", Prompt: "Check" }), "en");
  assert.equal(enInput.label, "Subagent task");
  assert.match(enInput.text, /Role: Backend Reviewer/);
});

test("skipTargetSummary omits JSON input parsing while preserving summary categories and images", () => {
  const items = buildProcessTimeline(
    {
      status: "complete",
      toolEvents: [
        {
          id: "cmd-1",
          type: "tool_use",
          toolName: "run_command",
          input: JSON.stringify({ CommandLine: "echo should-not-be-parsed" }),
          status: "ok",
          timestamp: "",
        },
        {
          id: "cmd-1",
          type: "tool_result",
          toolName: "run_command",
          output: "",
          status: "ok",
          durationMs: 900,
          images: [{ url: "/api/v1/topics/t1/attachments/img1", name: "preview.png" }],
          timestamp: "",
        },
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
  const summary = summarizeProcessTimeline(items, false, true, undefined, "zh");
  assert.equal(summary.text, "运行了 1 个命令");
});

test("summarizeToolTarget extracts primary payload fields and formats structured objects without raw JSON fallback", () => {
  const cases: Array<{ name: string; tool: string; input: string; want: string }> = [
    {
      name: "memory_save with metadata keys before text (Issue #2556)",
      tool: "clowder-memory:memory_save",
      input: JSON.stringify({
        key: "demo-case-2275",
        kind: "fact",
        scope: "global",
        text: "示例项目：已提交，进展 2 已通过验收",
      }),
      want: "示例项目：已提交，进展 2 已通过验收",
    },
    {
      name: "memory_save with text first produces identical summary regardless of key order",
      tool: "clowder-memory:memory_save",
      input: JSON.stringify({
        text: "示例项目：已提交",
        key: "demo-case-2275",
        kind: "fact",
        scope: "global",
      }),
      want: "示例项目：已提交",
    },
    {
      name: "path keeps priority over content for file write tools",
      tool: "write_file",
      input: JSON.stringify({ FilePath: "src/app.ts", content: "console.log(1)", StartLine: 10, EndLine: 20 }),
      want: "src/app.ts (L10-L20)",
    },
    {
      name: "title takes priority over body for structured document tools",
      tool: "create_issue",
      input: JSON.stringify({ repo: "clowder-ai", body: "long details", title: "Fix collapsed summary" }),
      want: "Fix collapsed summary",
    },
    {
      name: "message and sql payload fields normalize whitespace",
      tool: "db_query",
      input: JSON.stringify({ SQL: "SELECT *\n  FROM items\n  LIMIT 5" }),
      want: "SELECT * FROM items LIMIT 5",
    },
    {
      name: "unknown structured object formats compact key=value pairs instead of raw JSON",
      tool: "browser_click",
      input: JSON.stringify({ ref: "e12", double: true, count: 0, empty: "", tags: ["a", "b"] }),
      want: "ref=e12, double=true, count=0, tags=[a, b]",
    },
    {
      name: "nested object in fallback formats cleanly without [object Object]",
      tool: "list_issues",
      input: JSON.stringify({ filter: { state: "open" }, limit: 10 }),
      want: "filter={state=open}, limit=10",
    },
    {
      name: "empty JSON object falls back to tool name instead of raw braces",
      tool: "browser_snapshot",
      input: "{}",
      want: "browser_snapshot",
    },
    {
      name: "non-JSON and partial JSON inputs keep plain fallback",
      tool: "Bash",
      input: '{"text":"truncated',
      want: '{"text":"truncated',
    },
  ];
  for (const tc of cases) {
    assert.equal(summarizeToolTarget(tc.tool, tc.input), tc.want, tc.name);
  }

  // Consecutive memory_save steps in one tool group remain distinguishable when collapsed.
  const timeline = buildProcessTimeline({
    status: "complete",
    toolEvents: [
      {
        id: "m1",
        type: "tool_use",
        toolName: "clowder-memory:memory_save",
        input: JSON.stringify({ key: "demo-case-2275", kind: "fact", scope: "global", text: "示例项目：已提交" }),
        status: "ok",
        timestamp: "",
      },
      {
        id: "m2",
        type: "tool_use",
        toolName: "clowder-memory:memory_save",
        input: JSON.stringify({
          key: "demo-case-2275",
          kind: "fact",
          scope: "global",
          text: "示例项目：已提交，进展 2 已通过验收",
        }),
        status: "ok",
        timestamp: "",
      },
    ],
  });
  assert.equal(timeline.length, 2);
  assert.equal(timeline[0].kind === "tool" && timeline[0].target, "示例项目：已提交");
  assert.equal(timeline[1].kind === "tool" && timeline[1].target, "示例项目：已提交，进展 2 已通过验收");
});
