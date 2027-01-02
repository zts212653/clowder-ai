import assert from "node:assert/strict";
import test from "node:test";
import type { Message } from "../src/lib/api.ts";
import {
  buildMessageTimeline,
  formatStepDuration,
  partitionAgentProcessBlocks,
  splitLeadingProcessBlocks,
} from "../src/lib/messageTimeline.ts";

function makeMsg(overrides: Partial<Message>): Message {
  return {
    id: overrides.id ?? "m1",
    topicId: overrides.topicId ?? "t1",
    seq: overrides.seq ?? 1,
    senderType: overrides.senderType ?? "agent",
    agentId: overrides.agentId ?? "antigravity",
    content: overrides.content ?? "",
    thinking: overrides.thinking,
    toolEvents: overrides.toolEvents,
    status: overrides.status ?? "complete",
    createdAt: overrides.createdAt ?? "2026-12-15T14:40:00Z",
  };
}

test("legacy messages without textOffset render as [steps, text]", () => {
  const blocks = buildMessageTimeline(
    makeMsg({
      thinking: "旧版思考",
      toolEvents: [
        { id: "t1", type: "tool_use", toolName: "Read", input: "a.go", status: "pending", timestamp: "" },
        { id: "t1", type: "tool_result", toolName: "Read", output: "ok", status: "ok", timestamp: "" },
      ],
      content: "最终回答",
    }),
  );

  assert.equal(blocks.length, 2);
  assert.equal(blocks[0].kind, "steps");
  assert.equal(blocks[0].includeLegacyThinking, true);
  assert.equal(blocks[0].hasTrailingContent, true);
  assert.equal(blocks[0].isLastSteps, true);
  assert.equal(blocks[1].kind, "text");
  if (blocks[1].kind === "text") {
    assert.equal(blocks[1].text, "最终回答");
    assert.equal(blocks[1].isLastText, true);
  }
});

test("interleaves prose segments, tool groups, and steer dividers using UTF-16 offsets", () => {
  // Include surrogate pair emoji ("🚀" has UTF-16 length 2) to verify offset parity with Go utf16CodeUnitLen.
  const seg1 = "🚀 已推送分支。";
  const sep1 = "\n\n";
  const seg2 = "发现 CI 失败，准备修复。";
  const sep2 = "\n\n";
  const seg3 = "已顺便更新 README 并重跑流水线。";
  const content = seg1 + sep1 + seg2 + sep2 + seg3;

  const offsetAfterSeg1 = seg1.length;
  const offsetAfterSeg2 = (seg1 + sep1 + seg2).length;

  const blocks = buildMessageTimeline(
    makeMsg({
      content,
      toolEvents: [
        { id: "t1", type: "tool_use", toolName: "Bash", input: "git push", status: "pending", textOffset: offsetAfterSeg1, timestamp: "" },
        { id: "t1", type: "tool_result", toolName: "Bash", output: "ok", status: "ok", textOffset: offsetAfterSeg1, timestamp: "" },
        { id: "steer-u2", type: "steer", toolName: "Steer", input: "刘政东", output: "顺便更新 README", refMessageId: "u2", textOffset: offsetAfterSeg2, timestamp: "" },
        { id: "t2", type: "tool_use", toolName: "Edit", input: "README.md", status: "pending", textOffset: offsetAfterSeg2, timestamp: "" },
        { id: "t2", type: "tool_result", toolName: "Edit", output: "ok", status: "ok", textOffset: offsetAfterSeg2, timestamp: "" },
      ],
    }),
  );

  assert.deepEqual(
    blocks.map((b) => b.kind),
    ["text", "steps", "text", "steer", "steps", "text"],
  );
  assert.equal(blocks[0].kind === "text" && blocks[0].text, "🚀 已推送分支。");
  assert.equal(blocks[0].kind === "text" && blocks[0].isLastText, false);
  assert.equal(blocks[1].kind === "steps" && blocks[1].events.length, 2);
  assert.equal(blocks[1].kind === "steps" && blocks[1].isLastSteps, false);
  assert.equal(blocks[1].kind === "steps" && blocks[1].hasTrailingContent, true);
  assert.equal(blocks[2].kind === "text" && blocks[2].text, "发现 CI 失败，准备修复。");
  assert.equal(blocks[3].kind === "steer" && blocks[3].refMessageId, "u2");
  assert.equal(blocks[3].kind === "steer" && blocks[3].senderName, "刘政东");
  assert.equal(blocks[3].kind === "steer" && blocks[3].preview, "顺便更新 README");
  assert.equal(blocks[4].kind === "steps" && blocks[4].events.length, 2);
  assert.equal(blocks[4].kind === "steps" && blocks[4].isLastSteps, true);
  assert.equal(blocks[4].kind === "steps" && blocks[4].hasTrailingContent, true);
  assert.equal(blocks[5].kind === "text" && blocks[5].text, "已顺便更新 README 并重跑流水线。");
  assert.equal(blocks[5].kind === "text" && blocks[5].isLastText, true);
});

test("merges consecutive tool groups separated only by whitespace and pairs async tool_result back to owner", () => {
  const content = "  \n\n中间流式文字\n\n最终完成";
  const blocks = buildMessageTimeline(
    makeMsg({
      content,
      toolEvents: [
        { id: "t1", type: "tool_use", toolName: "Read", input: "a.go", status: "pending", textOffset: 0, timestamp: "" },
        { id: "t2", type: "tool_use", toolName: "Read", input: "b.go", status: "pending", textOffset: 4, timestamp: "" },
        { id: "t2", type: "tool_result", toolName: "Read", output: "ok-b", status: "ok", textOffset: 4, timestamp: "" },
        { id: "t3", type: "tool_use", toolName: "Bash", input: "go test", status: "pending", textOffset: 10, timestamp: "" },
        // t1 result arrives later after "中间流式文字" was emitted -> still pairs with first steps group!
        { id: "t1", type: "tool_result", toolName: "Read", output: "ok-a", status: "ok", textOffset: 10, timestamp: "" },
        { id: "t3", type: "tool_result", toolName: "Bash", output: "pass", status: "ok", textOffset: 10, timestamp: "" },
      ],
    }),
  );

  assert.deepEqual(
    blocks.map((b) => b.kind),
    ["steps", "text", "steps", "text"],
  );
  if (blocks[0].kind === "steps") {
    assert.deepEqual(
      blocks[0].events.map((e) => `${e.type}:${e.id}`),
      ["tool_use:t1", "tool_use:t2", "tool_result:t2", "tool_result:t1"],
    );
  }
  if (blocks[1].kind === "text") {
    assert.equal(blocks[1].text, "中间流式文字");
  }
  if (blocks[2].kind === "steps") {
    assert.deepEqual(
      blocks[2].events.map((e) => `${e.type}:${e.id}`),
      ["tool_use:t3", "tool_result:t3"],
    );
  }
  if (blocks[3].kind === "text") {
    assert.equal(blocks[3].text, "最终完成");
  }
});

test("computes wall-clock elapsedMs for steps including model wait and without double-counting parallel tools", () => {
  const blocks = buildMessageTimeline(
    makeMsg({
      createdAt: "2026-12-16T01:00:00.000Z",
      content: "完成",
      toolEvents: [
        // 12s TTFT before first thinking, 3s thinking, then 15s model wait before 2 parallel tools
        { id: "think-1", type: "thinking", toolName: "Thinking", output: "分析", status: "ok", durationMs: 3000, textOffset: 0, timestamp: "2026-12-16T01:00:12.000Z" },
        { id: "t1", type: "tool_use", toolName: "Read", input: "a.go", status: "pending", textOffset: 0, timestamp: "2026-12-16T01:00:30.000Z" },
        { id: "t2", type: "tool_use", toolName: "Read", input: "b.go", status: "pending", textOffset: 0, timestamp: "2026-12-16T01:00:30.000Z" },
        { id: "t1", type: "tool_result", toolName: "Read", output: "ok", status: "ok", durationMs: 4000, textOffset: 0, timestamp: "2026-12-16T01:00:34.000Z" },
        { id: "t2", type: "tool_result", toolName: "Read", output: "ok", status: "ok", durationMs: 5000, textOffset: 0, timestamp: "2026-12-16T01:00:35.000Z" },
      ],
    }),
  );

  assert.equal(blocks[0].kind, "steps");
  if (blocks[0].kind === "steps") {
    // Wall clock is 01:00:00 -> 01:00:35 = 35s (NOT sum(3+4+5)=12s)
    assert.equal(blocks[0].elapsedMs, 35000);
  }
});

test("chains multi-segment steps wall-clock elapsedMs across prose and steer boundaries", () => {
  const seg1 = "第一阶段完成。";
  const seg2 = "收到插话继续。";
  const blocks = buildMessageTimeline(
    makeMsg({
      createdAt: "2026-12-16T01:00:00.000Z",
      content: `${seg1}\n\n${seg2}\n\n最终完成`,
      toolEvents: [
        // steps-0: 01:00:00 -> 01:01:00 (60s)
        { id: "t1", type: "tool_use", toolName: "Bash", input: "go test", status: "pending", textOffset: 0, timestamp: "2026-12-16T01:00:20.000Z" },
        { id: "t1", type: "tool_result", toolName: "Bash", output: "ok", status: "ok", durationMs: 2000, textOffset: 0, timestamp: "2026-12-16T01:01:00.000Z" },
        // steps-1 after seg1: model waited 25s (01:01:00 -> 01:01:25) before a 50ms tool -> 25.05s
        { id: "t2", type: "tool_use", toolName: "Read", input: "x.ts", status: "pending", textOffset: seg1.length, timestamp: "2026-12-16T01:01:25.000Z" },
        { id: "t2", type: "tool_result", toolName: "Read", output: "ok", status: "ok", durationMs: 50, textOffset: seg1.length, timestamp: "2026-12-16T01:01:25.050Z" },
        // steer at 01:02:00 resets anchor for steps-2
        { id: "s1", type: "steer", toolName: "Steer", input: "人类", output: "改一下", textOffset: seg1.length + 2 + seg2.length, timestamp: "2026-12-16T01:02:00.000Z" },
        { id: "t3", type: "tool_use", toolName: "Edit", input: "x.ts", status: "pending", textOffset: seg1.length + 2 + seg2.length, timestamp: "2026-12-16T01:02:10.000Z" },
        { id: "t3", type: "tool_result", toolName: "Edit", output: "ok", status: "ok", durationMs: 100, textOffset: seg1.length + 2 + seg2.length, timestamp: "2026-12-16T01:02:10.100Z" },
      ],
    }),
  );

  const stepBlocks = blocks.filter((b) => b.kind === "steps");
  assert.equal(stepBlocks.length, 3);
  assert.equal(stepBlocks[0].elapsedMs, 60000);
  assert.equal(stepBlocks[1].elapsedMs, 25050);
  assert.equal(stepBlocks[2].elapsedMs, 10100);
  assert.equal(stepBlocks[0].startMs, Date.parse("2026-12-16T01:00:00.000Z"));
  assert.equal(stepBlocks[1].startMs, Date.parse("2026-12-16T01:01:00.000Z"));
  assert.equal(stepBlocks[2].startMs, Date.parse("2026-12-16T01:02:00.000Z"));

  // Streaming tool without event timestamp still inherits the message createdAt anchor as startMs
  const pendingBlocks = buildMessageTimeline(
    makeMsg({
      createdAt: "2026-12-16T01:05:00.000Z",
      toolEvents: [
        { id: "p1", type: "tool_use", toolName: "Bash", input: "go test", status: "pending", timestamp: "" },
      ],
    }),
  );
  assert.equal(pendingBlocks[0].kind, "steps");
  if (pendingBlocks[0].kind === "steps") {
    assert.equal(pendingBlocks[0].startMs, Date.parse("2026-12-16T01:05:00.000Z"));
  }
});

test("handles overlapping async tool_result without negative elapsedMs and leaves legacy empty timestamps undefined", () => {
  const seg1 = "中间状态";
  const blocks = buildMessageTimeline(
    makeMsg({
      createdAt: "2026-12-16T01:00:00.000Z",
      content: `${seg1}\n\n完成`,
      toolEvents: [
        { id: "t1", type: "tool_use", toolName: "Bash", input: "long", status: "pending", textOffset: 0, timestamp: "2026-12-16T01:00:10.000Z" },
        { id: "t2", type: "tool_use", toolName: "Read", input: "fast", status: "pending", textOffset: seg1.length, timestamp: "2026-12-16T01:00:20.000Z" },
        { id: "t2", type: "tool_result", toolName: "Read", output: "ok", status: "ok", durationMs: 500, textOffset: seg1.length, timestamp: "2026-12-16T01:00:20.500Z" },
        // t1 finishes AFTER t2 -> owned by steps-0, steps-1 must fall back to its own span (500ms) instead of negative
        { id: "t1", type: "tool_result", toolName: "Bash", output: "done", status: "ok", durationMs: 25000, textOffset: seg1.length, timestamp: "2026-12-16T01:00:35.000Z" },
      ],
    }),
  );

  const stepBlocks = blocks.filter((b) => b.kind === "steps");
  assert.equal(stepBlocks.length, 2);
  assert.equal(stepBlocks[0].elapsedMs, 35000);
  assert.equal(stepBlocks[1].elapsedMs, 500);

  const legacy = buildMessageTimeline(
    makeMsg({
      content: "旧消息",
      toolEvents: [
        { id: "old1", type: "tool_use", toolName: "Read", input: "a.go", status: "pending", timestamp: "" },
        { id: "old1", type: "tool_result", toolName: "Read", output: "ok", status: "ok", durationMs: 42, timestamp: "" },
      ],
    }),
  );
  assert.equal(legacy[0].kind, "steps");
  if (legacy[0].kind === "steps") {
    assert.equal(legacy[0].elapsedMs, undefined);
  }
});

test("formatStepDuration formats ms, seconds, minutes, and hours without 60s rounding glitches", () => {
  assert.equal(formatStepDuration(undefined), "");
  assert.equal(formatStepDuration(0), "");
  assert.equal(formatStepDuration(-5), "");
  assert.equal(formatStepDuration(49), "49ms");
  assert.equal(formatStepDuration(999), "999ms");
  assert.equal(formatStepDuration(1000), "1.0s");
  assert.equal(formatStepDuration(1330), "1.3s");
  assert.equal(formatStepDuration(59949), "59.9s");
  assert.equal(formatStepDuration(59950), "1m0s");
  assert.equal(formatStepDuration(119600), "2m0s");
  assert.equal(formatStepDuration(350450), "5m50s");
  assert.equal(formatStepDuration(3599500), "1h");
  assert.equal(formatStepDuration(3900000), "1h5m");
});

test("preserves tool_result images in their exact chronological step groups across text segments", () => {
  const seg1 = "先看改前截图。";
  const seg2 = "再看改后截图。";
  const blocks = buildMessageTimeline(
    makeMsg({
      content: `${seg1}${seg2}`,
      toolEvents: [
        { id: "r1", type: "tool_use", toolName: "read_file", input: `{"path":"before.png"}`, textOffset: 0, timestamp: "" },
        {
          id: "r1",
          type: "tool_result",
          toolName: "read_file",
          status: "ok",
          textOffset: 0,
          images: [{ url: "/api/v1/topics/t1/attachments/timg_aaa", name: "before.png", path: "before.png", mimeType: "image/png" }],
          timestamp: "",
        },
        { id: "s1", type: "tool_use", toolName: "browser_screenshot", input: "{}", textOffset: seg1.length, timestamp: "" },
        {
          id: "s1",
          type: "tool_result",
          toolName: "browser_screenshot",
          status: "ok",
          textOffset: seg1.length,
          images: [{ url: "/api/v1/topics/t1/attachments/timg_bbb", name: "screenshot.png", mimeType: "image/png" }],
          timestamp: "",
        },
      ],
    }),
  );

  assert.deepEqual(
    blocks.map((b) => b.kind),
    ["steps", "text", "steps", "text"],
  );
  if (blocks[0].kind === "steps") {
    const imgs = blocks[0].events.flatMap((e) => e.images ?? []);
    assert.equal(imgs.length, 1);
    assert.equal(imgs[0].name, "before.png");
  }
  if (blocks[2].kind === "steps") {
    const imgs = blocks[2].events.flatMap((e) => e.images ?? []);
    assert.equal(imgs.length, 1);
    assert.equal(imgs[0].name, "screenshot.png");
  }
});

test("keeps non-trailing steps block marked hasPendingTools while async subagents run after prose", () => {
  const prose = "已派发 2 个并行子代理，等待汇合。";
  const runningBlocks = buildMessageTimeline(
    makeMsg({
      status: "streaming",
      content: prose,
      toolEvents: [
        { id: "sub-1", type: "tool_use", toolName: "Run invoke_subagent", input: '{"Role":"Slice 1"}', status: "pending", textOffset: 0, timestamp: "" },
        { id: "sub-2", type: "tool_use", toolName: "Run invoke_subagent", input: '{"Role":"Slice 2"}', status: "pending", textOffset: 0, timestamp: "" },
        { id: "sub-1", type: "tool_result", toolName: "Run invoke_subagent", output: "done 1", status: "ok", textOffset: prose.length, timestamp: "" },
      ],
    }),
  );

  assert.deepEqual(runningBlocks.map((b) => b.kind), ["steps", "text"]);
  if (runningBlocks[0].kind === "steps") {
    assert.equal(runningBlocks[0].hasTrailingContent, true);
    assert.equal(runningBlocks[0].hasPendingTools, true);
  }

  const finishedBlocks = buildMessageTimeline(
    makeMsg({
      status: "streaming",
      content: prose,
      toolEvents: [
        { id: "sub-1", type: "tool_use", toolName: "Run invoke_subagent", input: '{"Role":"Slice 1"}', status: "pending", textOffset: 0, timestamp: "" },
        { id: "sub-2", type: "tool_use", toolName: "Run invoke_subagent", input: '{"Role":"Slice 2"}', status: "pending", textOffset: 0, timestamp: "" },
        { id: "sub-1", type: "tool_result", toolName: "Run invoke_subagent", output: "done 1", status: "ok", textOffset: prose.length, timestamp: "" },
        { id: "sub-2", type: "tool_result", toolName: "Run invoke_subagent", output: "done 2", status: "ok", textOffset: prose.length, timestamp: "" },
      ],
    }),
  );
  if (finishedBlocks[0].kind === "steps") {
    assert.equal(finishedBlocks[0].hasPendingTools, false);
  }

  // Also handles unnamed tool_result fallback consistently with buildProcessTimeline.
  const fallbackBlocks = buildMessageTimeline(
    makeMsg({
      status: "streaming",
      content: prose,
      toolEvents: [
        { id: "sub-a", type: "tool_use", toolName: "Run invoke_subagent", input: '{"Role":"A"}', status: "pending", textOffset: 0, timestamp: "" },
        { id: "", type: "tool_result", toolName: "Run invoke_subagent", output: "done", status: "ok", textOffset: 0, timestamp: "" },
      ],
    }),
  );
  assert.equal(fallbackBlocks[0].kind === "steps" && fallbackBlocks[0].hasPendingTools, false);
});

test("splitLeadingProcessBlocks keeps pre-prose steps outside and groups interleaved prose/tools under one body", () => {
  assert.deepEqual(splitLeadingProcessBlocks([]), { leading: [], body: [] });

  const stepsOnly = buildMessageTimeline(
    makeMsg({
      content: "",
      toolEvents: [
        { id: "t1", type: "tool_use", toolName: "Read", input: "a.go", status: "pending", timestamp: "" },
        { id: "t1", type: "tool_result", toolName: "Read", output: "ok", status: "ok", timestamp: "" },
      ],
    }),
  );
  assert.deepEqual(
    splitLeadingProcessBlocks(stepsOnly).leading.map((b) => b.kind),
    ["steps"],
  );
  assert.equal(splitLeadingProcessBlocks(stepsOnly).body.length, 0);

  const seg1 = "先看方案。";
  const interleaved = buildMessageTimeline(
    makeMsg({
      content: `${seg1}\n\n再看补充细节。`,
      toolEvents: [
        { id: "t1", type: "tool_use", toolName: "Read", input: "a.go", status: "pending", textOffset: 0, timestamp: "" },
        { id: "t1", type: "tool_result", toolName: "Read", output: "ok", status: "ok", textOffset: 0, timestamp: "" },
        { id: "t2", type: "tool_use", toolName: "Run ask_question", input: "{}", status: "pending", textOffset: seg1.length, timestamp: "" },
      ],
    }),
  );
  const splitInterleaved = splitLeadingProcessBlocks(interleaved);
  assert.deepEqual(splitInterleaved.leading.map((b) => b.kind), ["steps"]);
  assert.deepEqual(splitInterleaved.body.map((b) => b.kind), ["text", "steps", "text"]);

  const proseFirst = buildMessageTimeline(
    makeMsg({
      content: `${seg1}\n\n继续。`,
      toolEvents: [
        { id: "s1", type: "steer", toolName: "Steer", input: "用户", output: "改一下", textOffset: seg1.length, timestamp: "" },
        { id: "t3", type: "tool_use", toolName: "Edit", input: "a.go", status: "pending", textOffset: seg1.length, timestamp: "" },
      ],
    }),
  );
  const splitProseFirst = splitLeadingProcessBlocks(proseFirst);
  assert.equal(splitProseFirst.leading.length, 0);
  assert.deepEqual(splitProseFirst.body.map((b) => b.kind), ["text", "steer", "steps", "text"]);
});

/**
 * Builds a synthetic message matching real sample 45b635c3 structure:
 * 48 interleaved tool groups, 49 prose segments, 152 tool calls total.
 * First 12 groups match exact call counts (2/4/2/6/2/2/2/4/2/17/6/2).
 */
function buildSample45b635c3Message(): Message {
  const prefixCalls = [2, 4, 2, 6, 2, 2, 2, 4, 2, 17, 6, 2]; // sum = 51
  const groupCalls = [...prefixCalls];
  let sum = 51;
  for (let i = 13; i <= 48; i++) {
    const left = 48 - i + 1;
    const c = i === 48 ? 152 - sum : Math.max(1, Math.min(i % 4 === 0 ? 4 : i % 3 === 0 ? 3 : 2, 152 - sum - (left - 1)));
    groupCalls.push(c);
    sum += c;
  }

  let content = "";
  const toolEvents: NonNullable<Message["toolEvents"]> = [];
  const baseMs = Date.parse("2026-12-23T04:57:00.000Z");
  let callSeq = 0;

  for (let g = 0; g < 48; g++) {
    const prose = g === 37 ? "找到 P1 候选：usePointerReorder 未释放 capture。" : `过程旁白 #${g + 1}`;
    content += (content ? "\n\n" : "") + prose;
    const offset = content.length;
    const nCalls = groupCalls[g];
    for (let k = 0; k < nCalls; k++) {
      callSeq++;
      const id = `c-${callSeq}`;
      const tsStart = new Date(baseMs + callSeq * 1000).toISOString();
      const tsEnd = new Date(baseMs + callSeq * 1000 + 400).toISOString();
      toolEvents.push({ id, type: "tool_use", toolName: "Bash", input: "git show", status: "pending", textOffset: offset, timestamp: tsStart });
      toolEvents.push({ id, type: "tool_result", toolName: "Bash", output: "ok", status: "ok", durationMs: 400, textOffset: offset, timestamp: tsEnd });
    }
  }
  content += "\n\n丰哥，红队二路全部审完，已交接给 PM 宪宪。";

  return makeMsg({ id: "45b635c3", content, toolEvents });
}

test("partitionAgentProcessBlocks folds sample 45b635c3 (48 steps / 49 prose / 152 calls) keeping exact order and final answer", () => {
  const blocks = buildMessageTimeline(buildSample45b635c3Message());
  assert.equal(blocks.length, 97);
  assert.equal(blocks.filter((b) => b.kind === "steps").length, 48);
  assert.equal(blocks.filter((b) => b.kind === "text").length, 49);

  const segs = partitionAgentProcessBlocks(blocks);
  assert.equal(segs.length, 2);
  assert.equal(segs[0].kind, "fold");
  assert.equal(segs[1].kind, "block");
  if (segs[0].kind === "fold") {
    assert.equal(segs[0].stepCount, 48);
    assert.equal(segs[0].toolCallCount, 152);
    assert.equal(segs[0].blocks.length, 96);
    assert.equal(segs[0].earlierStreaming, false);
    // Preserves substantive mid-process discovery (#38 / index 74) without regex filtering.
    assert.ok(segs[0].blocks.some((b) => b.kind === "text" && b.text.includes("P1 候选")));
  }
  if (segs[1].kind === "block" && segs[1].block.kind === "text") {
    assert.equal(segs[1].block.text, "丰哥，红队二路全部审完，已交接给 PM 宪宪。");
  }
});

test("partitionAgentProcessBlocks keeps latest prose and pending tool visible while streaming", () => {
  const segs = [];
  for (let i = 1; i <= 12; i++) {
    segs.push(`旁白 ${i}`);
  }
  const content = segs.join("\n\n");
  const events: NonNullable<Message["toolEvents"]> = [];
  let cursor = 0;
  for (let i = 0; i < 12; i++) {
    cursor += segs[i].length + (i > 0 ? 2 : 0);
    const id = `t-${i + 1}`;
    events.push({ id, type: "tool_use", toolName: "Read", input: `f${i}.ts`, status: "pending", textOffset: cursor, timestamp: "" });
    if (i < 11) {
      events.push({ id, type: "tool_result", toolName: "Read", output: "ok", status: "ok", textOffset: cursor, timestamp: "" });
    }
  }
  const blocks = buildMessageTimeline(makeMsg({ status: "streaming", content, toolEvents: events }));
  const partitioned = partitionAgentProcessBlocks(blocks, { streaming: true });

  assert.equal(partitioned.length, 3);
  assert.equal(partitioned[0].kind, "fold");
  if (partitioned[0].kind === "fold") {
    assert.equal(partitioned[0].stepCount, 11);
    assert.equal(partitioned[0].toolCallCount, 11);
    assert.equal(partitioned[0].earlierStreaming, true);
  }
  assert.equal(partitioned[1].kind === "block" && partitioned[1].block.kind === "text" && partitioned[1].block.text, "旁白 12");
  assert.equal(partitioned[2].kind === "block" && partitioned[2].block.kind === "steps" && partitioned[2].block.hasPendingTools, true);
});

test("partitionAgentProcessBlocks preserves steer dividers, no-final-text narration, and error/interrupted last step", () => {
  const segsText = ["p1", "p2", "p3", "after-steer"];
  const content = segsText.join("\n\n");
  const o1 = segsText[0].length;
  const o2 = o1 + 2 + segsText[1].length;
  const o3 = o2 + 2 + segsText[2].length;
  const o4 = content.length;

  const steerBlocks = buildMessageTimeline(
    makeMsg({
      content,
      toolEvents: [
        { id: "a", type: "tool_use", toolName: "Bash", input: "1", status: "pending", textOffset: o1, timestamp: "" },
        { id: "a", type: "tool_result", toolName: "Bash", output: "ok", status: "ok", textOffset: o1, timestamp: "" },
        { id: "b", type: "tool_use", toolName: "Bash", input: "2", status: "pending", textOffset: o2, timestamp: "" },
        { id: "b", type: "tool_result", toolName: "Bash", output: "ok", status: "ok", textOffset: o2, timestamp: "" },
        { id: "s1", type: "steer", toolName: "Steer", input: "丰哥", output: "先查 #288", textOffset: o3, timestamp: "" },
        { id: "c", type: "tool_use", toolName: "Read", input: "x", status: "pending", textOffset: o4, timestamp: "" },
        { id: "c", type: "tool_result", toolName: "Read", output: "ok", status: "ok", textOffset: o4, timestamp: "" },
      ],
    }),
  );
  const steerPart = partitionAgentProcessBlocks(steerBlocks, { hasError: true });
  assert.equal(steerPart[0].kind === "fold" && steerPart[0].stepCount, 2);
  assert.equal(steerPart[1].kind === "block" && steerPart[1].block.kind, "steer");
  assert.equal(steerPart[2].kind === "block" && steerPart[2].block.kind, "text");
  assert.equal(steerPart[3].kind === "block" && steerPart[3].block.kind, "steps");

  // No trailing prose -> keeps latest narration + trailing step outside the fold.
  const noTailBlocks = buildMessageTimeline(
    makeMsg({
      content: "s1\n\ns2\n\ns3",
      toolEvents: [
        { id: "n1", type: "tool_use", toolName: "Read", input: "1", status: "pending", textOffset: 2, timestamp: "" },
        { id: "n1", type: "tool_result", toolName: "Read", output: "ok", status: "ok", textOffset: 2, timestamp: "" },
        { id: "n2", type: "tool_use", toolName: "Read", input: "2", status: "pending", textOffset: 6, timestamp: "" },
        { id: "n2", type: "tool_result", toolName: "Read", output: "ok", status: "ok", textOffset: 6, timestamp: "" },
        { id: "n3", type: "tool_use", toolName: "Read", input: "3", status: "pending", textOffset: 10, timestamp: "" },
        { id: "n3", type: "tool_result", toolName: "Read", output: "ok", status: "ok", textOffset: 10, timestamp: "" },
      ],
    }),
  );
  const noTailPart = partitionAgentProcessBlocks(noTailBlocks);
  assert.equal(noTailPart.length, 3);
  assert.equal(noTailPart[0].kind === "fold" && noTailPart[0].stepCount, 2);
  assert.equal(noTailPart[1].kind === "block" && noTailPart[1].block.kind === "text" && noTailPart[1].block.text, "s3");
  assert.equal(noTailPart[2].kind === "block" && noTailPart[2].block.kind, "steps");

  // Interrupted with trailing text still keeps the last step visible.
  const interruptedPart = partitionAgentProcessBlocks(
    buildMessageTimeline(
      makeMsg({
        status: "interrupted",
        content: "s1\n\ns2\n\ns3\n\ntail",
        toolEvents: [
          { id: "i1", type: "tool_use", toolName: "Read", input: "1", status: "pending", textOffset: 2, timestamp: "" },
          { id: "i1", type: "tool_result", toolName: "Read", output: "ok", status: "ok", textOffset: 2, timestamp: "" },
          { id: "i2", type: "tool_use", toolName: "Read", input: "2", status: "pending", textOffset: 6, timestamp: "" },
          { id: "i2", type: "tool_result", toolName: "Read", output: "ok", status: "ok", textOffset: 6, timestamp: "" },
          { id: "i3", type: "tool_use", toolName: "Read", input: "3", status: "pending", textOffset: 10, timestamp: "" },
          { id: "i3", type: "tool_result", toolName: "Read", output: "ok", status: "ok", textOffset: 10, timestamp: "" },
        ],
      }),
    ),
    { interrupted: true },
  );
  assert.equal(interruptedPart[0].kind === "fold" && interruptedPart[0].stepCount, 2);
  assert.ok(interruptedPart.slice(1).some((s) => s.kind === "block" && s.block.kind === "steps"));
});

test("partitionAgentProcessBlocks leaves single-group, legacy, and prose-only messages untouched", () => {
  const legacy = buildMessageTimeline(
    makeMsg({
      thinking: "旧版思考",
      toolEvents: [
        { id: "t1", type: "tool_use", toolName: "Read", input: "a.go", status: "pending", timestamp: "" },
        { id: "t1", type: "tool_result", toolName: "Read", output: "ok", status: "ok", timestamp: "" },
      ],
      content: "最终回答",
    }),
  );
  assert.equal(partitionAgentProcessBlocks(legacy).every((s) => s.kind === "block"), true);

  const proseOnly = buildMessageTimeline(makeMsg({ content: "普通消息" }));
  assert.equal(partitionAgentProcessBlocks(proseOnly).every((s) => s.kind === "block"), true);

  const singleInterleaved = buildMessageTimeline(
    makeMsg({
      content: "先看\n\n完成",
      toolEvents: [
        { id: "t1", type: "tool_use", toolName: "Read", input: "a.go", status: "pending", textOffset: 2, timestamp: "" },
        { id: "t1", type: "tool_result", toolName: "Read", output: "ok", status: "ok", textOffset: 2, timestamp: "" },
      ],
    }),
  );
  assert.equal(partitionAgentProcessBlocks(singleInterleaved).every((s) => s.kind === "block"), true);
});

test("partitionAgentProcessBlocks preserves latest prose before a trailing steer across all states", () => {
  const segsText = ["p1", "p2", "p3"];
  const content = segsText.join("\n\n");
  const o1 = segsText[0].length;
  const o2 = o1 + 2 + segsText[1].length;
  const o3 = content.length;

  const trailingSteerBlocks = buildMessageTimeline(
    makeMsg({
      content,
      toolEvents: [
        { id: "a", type: "tool_use", toolName: "Bash", input: "1", status: "pending", textOffset: o1, timestamp: "" },
        { id: "a", type: "tool_result", toolName: "Bash", output: "ok", status: "ok", textOffset: o1, timestamp: "" },
        { id: "b", type: "tool_use", toolName: "Bash", input: "2", status: "pending", textOffset: o2, timestamp: "" },
        { id: "b", type: "tool_result", toolName: "Bash", output: "ok", status: "ok", textOffset: o2, timestamp: "" },
        { id: "s1", type: "steer", toolName: "Steer", input: "丰哥", output: "先查 #288", textOffset: o3, timestamp: "" },
      ],
    }),
  );

  const states = [
    { name: "complete", opts: {} },
    { name: "streaming", opts: { streaming: true } },
    { name: "error", opts: { hasError: true } },
    { name: "interrupted", opts: { interrupted: true } },
  ];
  for (const st of states) {
    const part = partitionAgentProcessBlocks(trailingSteerBlocks, st.opts);
    assert.equal(part.length, 3, st.name);
    assert.equal(part[0].kind === "fold" && part[0].stepCount, 2, st.name);
    assert.equal(part[1].kind === "block" && part[1].block.kind === "text" && part[1].block.text, "p3", st.name);
    assert.equal(part[2].kind === "block" && part[2].block.kind, "steer", st.name);
  }
});

test("partitionAgentProcessBlocks counts aggregated slimmed tool_result events accurately without marking pending", () => {
  const content = "步骤一\n\n步骤二\n\n最终结论";
  const o1 = "步骤一".length;
  const o2 = o1 + 2 + "步骤二".length;
  const slimBlocks = buildMessageTimeline(
    makeMsg({
      content,
      createdAt: "2026-12-27T10:00:00Z",
      toolEventsSlimmed: true,
      toolEvents: [
        { id: "", type: "tool_result", toolName: "shell", status: "ok", count: 5, textOffset: o1, durationMs: 2400, timestamp: "2026-12-27T10:00:03Z" },
        { id: "", type: "tool_result", toolName: "read_file", status: "ok", count: 3, timestamp: "" },
        { id: "", type: "tool_result", toolName: "edit_file", status: "ok", count: 2, textOffset: o2, durationMs: 1100, timestamp: "2026-12-27T10:00:05Z" },
      ],
    }),
  );
  assert.equal(slimBlocks.filter((b) => b.kind === "steps").length, 2);
  assert.equal(slimBlocks.every((b) => b.kind !== "steps" || !b.hasPendingTools), true);
  const part = partitionAgentProcessBlocks(slimBlocks);
  assert.equal(part[0].kind, "fold");
  if (part[0].kind === "fold") {
    assert.equal(part[0].stepCount, 2);
    assert.equal(part[0].toolCallCount, 10);
  }
});
