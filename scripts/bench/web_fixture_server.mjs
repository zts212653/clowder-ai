#!/usr/bin/env node
/**
 * Deterministic local HTTP + SSE fixture server for frontend rendering benchmarks.
 * Serves the real built `web/dist` bundle alongside realistic heavy datasets
 * (300 sidebar topics, two heavy rich-Markdown topics with tool events, and a
 * controllable 4-way concurrent streaming SSE burst) with zero third-party deps.
 */
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".json": "application/json; charset=utf-8",
  ".ico": "image/x-icon",
};

function makeAgents() {
  return [
    { id: "fb14f044", name: "斑斑·丰", displayName: "斑斑·丰", avatar: "cat-1", color: "#2563eb", adapter: "antigravity", model: "gemini-4-neon", available: true, aliases: ["丰"] },
    { id: "antigravity", name: "斑斑", displayName: "斑斑", avatar: "cat-2", color: "#0f766e", adapter: "antigravity", model: "gemini-4-neon", available: true, aliases: [] },
    { id: "codex", name: "砚砚", displayName: "砚砚", avatar: "cat-3", color: "#7c3aed", adapter: "codex", model: "gpt-6.3-astra", available: true, aliases: [] },
    { id: "claude", name: "宪宪", displayName: "宪宪", avatar: "cat-4", color: "#d97706", adapter: "claude", model: "claude-opus-5-5", available: true, aliases: [] },
  ];
}

function makeProjects() {
  return [
    { id: "proj-1", name: "clowder-ai-air", path: "/Users/bench/repos/clowder-ai-air", createdAt: "2026-12-01T00:00:00Z" },
    { id: "proj-2", name: "live-mind", path: "/Users/bench/repos/live-mind", createdAt: "2026-12-02T00:00:00Z" },
    { id: "proj-3", name: "heinote", path: "/Users/bench/repos/heinote", createdAt: "2026-12-03T00:00:00Z" },
  ];
}

function makeRichMarkdown(idx, tag) {
  return [
    `### ${tag} 阶段排查记录 #${idx}`,
    "",
    `本轮定位了 \`internal/server/messages.go:${80 + (idx % 90)}\` 与 \`web/src/components/ChatPane.tsx:${120 + (idx % 60)}\` 的热路径分配：`,
    "",
    "| 指标 | 基线 | 目标 | 变化 |",
    "|---|---:|---:|---:|",
    `| 单次耗时 | ${(12 + (idx % 9) * 1.4).toFixed(1)} ms | ${(3.1 + (idx % 4) * 0.4).toFixed(1)} ms | -72% |`,
    `| 堆分配 | ${(18 + (idx % 6) * 2.2).toFixed(1)} MB | ${(2.4 + (idx % 3) * 0.5).toFixed(1)} MB | -85% |`,
    "",
    "```go",
    `func handleBenchSlice${idx}(items []int) int {`,
    "    total := 0",
    "    for _, v := range items {",
    "        if v > 0 { total += v * 2 }",
    "    }",
    "    return total",
    "}",
    "```",
    "",
    "> 要点：保持单次渲染只重排增量节点，避免整棵时间轴树重建。",
  ].join("\n");
}

function makeToolEvents(seed) {
  const out = `cmd output line ${seed}: PASS internal/store (0.42s)\n`.repeat(24);
  const ts = "2026-12-21T08:00:00Z";
  return [
    { id: `think-${seed}`, type: "thinking", toolName: "Thinking", output: "Tracing render hotpath and verifying layout stability across topic switches. ".repeat(8), status: "ok", durationMs: 620, textOffset: 0, timestamp: ts },
    { id: `call-${seed}-1`, type: "tool_use", toolName: "run_command", input: `{"command":"go test ./internal/store"}`, status: "ok", textOffset: 0, timestamp: ts },
    { id: `call-${seed}-1`, type: "tool_result", toolName: "run_command", output: out, status: "ok", durationMs: 420, textOffset: 0, timestamp: ts },
    { id: `call-${seed}-2`, type: "tool_use", toolName: "read_file", input: `{"path":"internal/server/topics.go"}`, status: "ok", textOffset: 0, timestamp: ts },
    { id: `call-${seed}-2`, type: "tool_result", toolName: "read_file", output: out, status: "ok", durationMs: 85, textOffset: 0, timestamp: ts },
  ];
}

function makeHeavyMessages(topicId, tag, count, agents) {
  const msgs = [];
  const baseMs = Date.parse("2026-12-21T01:00:00Z");
  for (let i = 1; i <= count; i += 1) {
    const isUser = i % 5 === 1;
    const ag = agents[i % agents.length];
    const ts = new Date(baseMs + i * 15_000).toISOString();
    msgs.push({
      id: `${topicId}-m-${String(i).padStart(3, "0")}`,
      topicId,
      seq: i,
      channel: "public",
      senderType: isUser ? "user" : "agent",
      senderName: isUser ? "用户" : ag.name,
      agentId: isUser ? "" : ag.id,
      content: isUser ? `请复核 ${tag} 第 ${i} 步的性能与边界条件。` : makeRichMarkdown(i, tag),
      thinking: isUser ? "" : "Checking allocations and layout thrashing.",
      toolEvents: isUser ? [] : makeToolEvents(i),
      attachments: [],
      status: "complete",
      streamRev: 0,
      createdAt: ts,
      updatedAt: ts,
    });
  }
  return msgs;
}

function makeTopics(projects, agents) {
  const topics = [];
  const baseMs = Date.parse("2026-12-21T08:00:00Z");
  const add = (id, title, idx) => {
    const ts = new Date(baseMs - idx * 60_000).toISOString();
    topics.push({
      id,
      title,
      titleSource: "manual",
      status: idx < 2 ? "idle" : idx % 40 === 0 ? "needs_reply" : "idle",
      archived: false,
      pinned: idx < 2,
      leadAgentId: agents[0].id,
      projects: [projects[idx % projects.length]],
      participantAgentIds: agents.map((a) => a.id),
      preferredAgentIds: [],
      activeAgentIds: [],
      unreadCount: idx % 17 === 0 ? 2 : 0,
      lastMessageAt: ts,
      createdAt: ts,
      updatedAt: ts,
    });
  };
  add("tp-heavy-a", "重话题 A · 流式与长文本基准", 0);
  add("tp-heavy-b", "重话题 B · 架构复盘与表格压测", 1);
  for (let i = 2; i < 300; i += 1) {
    add(`tp-list-${String(i).padStart(3, "0")}`, `日常协作话题 ${String(i).padStart(3, "0")}`, i);
  }
  return topics;
}

function sendJSON(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

function writeSSE(res, eventName, payload) {
  if (res.writableEnded || res.destroyed) return;
  res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
}

export async function startWebFixtureServer(distDir) {
  const agents = makeAgents();
  const projects = makeProjects();
  const topics = makeTopics(projects, agents);
  const messagesByTopic = new Map([
    ["tp-heavy-a", makeHeavyMessages("tp-heavy-a", "重话题A", 80, agents)],
    ["tp-heavy-b", makeHeavyMessages("tp-heavy-b", "重话题B", 80, agents)],
  ]);
  const topicStreams = new Map();
  let activeStreams = [];

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const pathname = url.pathname;

    if (pathname === "/api/v1/events") {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
      writeSSE(res, "ready", { ok: true });
      activeStreams.push(res);
      req.on("close", () => {
        activeStreams = activeStreams.filter((r) => r !== res);
      });
      return;
    }

    const evMatch = pathname.match(/^\/api\/v1\/topics\/([^/]+)\/events$/);
    if (evMatch) {
      const tid = decodeURIComponent(evMatch[1]);
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
      writeSSE(res, "ready", { topicId: tid });
      if (!topicStreams.has(tid)) topicStreams.set(tid, new Set());
      topicStreams.get(tid).add(res);
      req.on("close", () => topicStreams.get(tid)?.delete(res));
      return;
    }

    const msgMatch = pathname.match(/^\/api\/v1\/topics\/([^/]+)\/messages$/);
    if (msgMatch && req.method === "GET") {
      const tid = decodeURIComponent(msgMatch[1]);
      const all = messagesByTopic.get(tid) || [];
      const limit = Number(url.searchParams.get("limit")) || 0;
      const beforeSeq = Number(url.searchParams.get("beforeSeq")) || 0;
      let filtered = beforeSeq > 0 ? all.filter((m) => m.seq < beforeSeq) : all;
      let hasMore = false;
      if (limit > 0 && filtered.length > limit) {
        hasMore = true;
        filtered = filtered.slice(filtered.length - limit);
      }
      sendJSON(res, 200, {
        messages: filtered,
        activeAgents: [],
        activeAgentStates: {},
        hasMore,
        oldestSeq: filtered.length > 0 ? filtered[0].seq : 0,
      });
      return;
    }

    if (pathname.startsWith("/api/v1/")) {
      handleFixtureAPI(pathname, url, req.method, res, { agents, projects, topics });
      return;
    }

    serveStatic(distDir, pathname, res);
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  function publishTopic(topicId, eventName, data) {
    const subs = topicStreams.get(topicId);
    if (!subs) return;
    for (const r of subs) writeSSE(r, eventName, data);
  }

  async function runFourWayStreamBurst(topicId, { waves = 180, intervalMs = 25 } = {}) {
    const existing = messagesByTopic.get(topicId) || [];
    let nextSeq = existing.length > 0 ? existing[existing.length - 1].seq + 1 : 1;
    const createdMsgs = agents.map((ag, idx) => {
      const now = new Date().toISOString();
      const msg = {
        id: `burst-${topicId}-${idx}-${Date.now()}`,
        topicId,
        seq: nextSeq++,
        channel: "public",
        senderType: "agent",
        senderName: ag.name,
        agentId: ag.id,
        content: "",
        thinking: "",
        toolEvents: [],
        attachments: [],
        status: "streaming",
        streamRev: 0,
        createdAt: now,
        updatedAt: now,
      };
      publishTopic(topicId, "message_created", msg);
      publishTopic(topicId, "agent_status", { agentId: ag.id, status: "working", messageId: msg.id, startedAt: now, lastEventAt: now });
      return msg;
    });

    const revByMsg = createdMsgs.map(() => 0);
    const contentByMsg = createdMsgs.map(() => "");
    let firstDeltaSentAt = 0;

    for (let w = 0; w < waves; w += 1) {
      const ts = new Date().toISOString();
      for (let a = 0; a < createdMsgs.length; a += 1) {
        const msg = createdMsgs[a];
        const ag = agents[a];
        revByMsg[a] += 1;
        let chunk = "";
        if (w === 0) chunk = `### ${ag.name} 并发流式压测\n\nFIRST_TOKEN_MARK_${a} 开始输出实时诊断：\n`;
        else if (w % 18 === 0) chunk = `\n\`\`\`ts\nexport const step${w} = { agent: "${ag.id}", wave: ${w}, costMs: ${(w * 0.3).toFixed(1)} };\n\`\`\`\n`;
        else if (w % 9 === 0) chunk = `\n- 阶段 **#${w}**：检查 \`layout\` / \`recalcStyle\` 与长列表渲染节流（正常）\n`;
        else chunk = `片段[${w}] 校验流式合批与 Markdown 分段记忆化渲染稳定性。`;

        if (w === waves - 1) chunk += " LAST_TOKEN_MARK_" + a;
        contentByMsg[a] += chunk;
        if (w === 0 && a === 0) firstDeltaSentAt = performance.now();
        publishTopic(topicId, "delta", {
          messageId: msg.id,
          agentId: ag.id,
          kind: "text",
          text: chunk,
          rev: revByMsg[a],
          timestamp: ts,
        });
      }
      await new Promise((r) => setTimeout(r, intervalMs));
    }

    for (let a = 0; a < createdMsgs.length; a += 1) {
      const msg = { ...createdMsgs[a], content: contentByMsg[a], status: "complete", streamRev: revByMsg[a], updatedAt: new Date().toISOString() };
      existing.push(msg);
      publishTopic(topicId, "message_done", msg);
      publishTopic(topicId, "agent_status", { agentId: agents[a].id, status: "idle" });
    }
    return {
      firstDeltaSentAt,
      totalDeltas: waves * createdMsgs.length,
      messageIds: createdMsgs.map((m) => m.id),
    };
  }

  return {
    port,
    baseURL: `http://127.0.0.1:${port}`,
    runFourWayStreamBurst,
    hasTopicSubscriber: (tid) => (topicStreams.get(tid)?.size ?? 0) > 0,
    close: () =>
      new Promise((resolve) => {
        for (const r of activeStreams) r.end();
        for (const set of topicStreams.values()) {
          for (const r of set) r.end();
        }
        server.close(() => resolve());
      }),
  };
}

function handleFixtureAPI(pathname, url, method, res, fx) {
  if (method !== "GET") {
    sendJSON(res, 200, { ok: true });
    return;
  }
  if (/^\/api\/v1\/works\/bench-\d+\/versions\/1\/raw$/.test(pathname)) {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    return res.end("<!doctype html><h1>Benchmark preview</h1>");
  }
  switch (pathname) {
    case "/api/v1/health":
      return sendJSON(res, 200, { ok: true, version: "bench" });
    case "/api/v1/agents":
      return sendJSON(res, 200, { agents: fx.agents });
    case "/api/v1/projects":
      return sendJSON(res, 200, { projects: fx.projects });
    case "/api/v1/topics":
      if (url.searchParams.get("archived") === "only") return sendJSON(res, 200, { topics: [] });
      return sendJSON(res, 200, { topics: fx.topics });
    case "/api/v1/inbox":
      return sendJSON(res, 200, {
        pendingApprovals: [],
        handledApprovals: [],
        attentionTopics: fx.topics.filter((t) => t.status === "needs_reply"),
      });
    case "/api/v1/ui-style":
      return sendJSON(res, 200, { style: "classic", locale: "zh-CN" });
    case "/api/v1/works":
      return sendJSON(res, 200, { works: Array.from({ length: 80 }, (_, i) => {
        const id = "bench-" + i, createdAt = new Date().toISOString();
        return { id, slug: id, title: id, kind: "html", createdAt, updatedAt: createdAt, versionCount: 1,
          latest: { id: id + "-1", workId: id, version: 1, fileName: "index.html",
            mimeType: "text/html", sizeBytes: 41, createdAt } };
      }) });
    case "/api/v1/schedules":
      return sendJSON(res, 200, { schedules: [] });
    case "/api/v1/approvals":
      return sendJSON(res, 200, { approvals: [] });
    case "/api/v1/plugins":
      return sendJSON(res, 200, { plugins: [], presets: [] });
    case "/api/v1/harnesses":
      return sendJSON(res, 200, { harnesses: [] });
    case "/api/v1/companion":
      return sendJSON(res, 200, {
        config: { enabled: false, agentId: "", topicId: "" },
        organizing: false,
        memories: [],
        loops: [],
      });
    case "/api/v1/friends":
      return sendJSON(res, 200, { enabled: false, friends: [] });
    case "/api/v1/commons/overview":
      return sendJSON(res, 200, { tables: [] });
    case "/api/v1/update/status":
      return sendJSON(res, 200, { currentVersion: "2.0.38", status: "idle", channel: "stable" });
    case "/api/v1/cli-updates":
      return sendJSON(res, 200, { items: [], autoCheck: false });
    default:
      if (pathname.endsWith("/worktrees")) return sendJSON(res, 200, { repos: [] });
      if (pathname.endsWith("/relations")) return sendJSON(res, 200, { relations: [] });
      if (pathname.endsWith("/queue")) return sendJSON(res, 200, { entries: [] });
      return sendJSON(res, 200, {});
  }
}

function serveStatic(distDir, pathname, res) {
  let rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  let full = path.join(distDir, ...rel.split("/"));
  if (!fs.existsSync(full) || fs.statSync(full).isDirectory()) {
    full = path.join(distDir, "index.html");
  }
  const ext = path.extname(full);
  const body = fs.readFileSync(full);
  res.writeHead(200, {
    "Content-Type": MIME[ext] || "application/octet-stream",
    "Content-Length": body.length,
  });
  res.end(body);
}
