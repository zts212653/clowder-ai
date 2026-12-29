import assert from "node:assert/strict";
import test from "node:test";
import type { CatCafePreset } from "../src/lib/api.ts";
import {
  appendAdoptedAnalysis,
  buildAnalysisInstruction,
  buildAnalysisTopicTitle,
  buildFeedbackIssue,
  FEEDBACK_DRAFT_STORAGE_KEY,
  findLatestCompleteAgentReply,
  loadFeedbackDraft,
  partitionFeedbackRecords,
  resolveFeedbackChannel,
  saveFeedbackDraft,
} from "../src/lib/feedback.ts";
import { installGlobals, makeAgent, makeMemoryStorage } from "./_helpers.ts";

const AGENTS = [
  makeAgent({ id: "codex", name: "codex", displayName: "砚砚", adapter: "codex", model: "gpt-5.4", aliases: ["other-cat"] }),
];

const PRESETS: CatCafePreset[] = [
  { adapter: "codex", nickname: "小砚", breed: "", minimalName: "Codex", avatar: "", accentColor: "#0f7b6c" },
];

test("public feedback markdown redacts secrets and local paths without leaking browser UA or touching public URLs", () => {
  const raw = [
    "Bearer abcdef1234567890",
    "Authorization: Bearer auth-secret-123456",
    "ghp_FAKESECRETCLI123456789012345678901234567890",
    "github_pat_11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz",
    "sk-proj-SECRET1234567890ABCDE",
    `{"apiKey":"secret-key-value","token":"plain-token","password":"p@ss"}`,
    "token=plain-token-value",
    `api_key="fake-value-12345"`,
    `token='my private value'`,
    `api_key: "colon-secret-value"`,
    `token := "assign secret value"`,
    "-----BEGIN PRIVATE KEY-----\nPUBLICPRIVATEKEYBODY\n-----END PRIVATE KEY-----",
    String.raw`C:\Users\张三\我的 项目\secret.txt`,
    String.raw`D:\demo\workspace\sample\app.db`,
    "/Users/alice/private/file.txt",
    String.raw`路径 C:\Users\alice\app.log then normal prose 仍保留`,
    "参考 https://github.com/zts212653/clowder-ai/issues/19",
    "联系 user@example.com",
  ].join("\n");

  const { markdown: redacted } = buildFeedbackIssue({
    type: "bug",
    title: String.raw`崩溃 Bearer title-secret-123456789 C:\Users\张三\title.txt`,
    description: raw,
    includeVersion: true,
    includeOS: true,
    version: "v2.0.20",
    os: "windows",
  });
  for (const secret of [
    "abcdef1234567890",
    "auth-secret-123456",
    "FAKESECRETCLI",
    "github_pat_",
    "sk-proj-SECRET",
    "secret-key-value",
    "plain-token",
    "p@ss",
    "fake-value-12345",
    "my private value",
    "colon-secret-value",
    "assign secret value",
    "PUBLICPRIVATEKEYBODY",
    "title-secret-123456789",
    String.raw`C:\Users\张三`,
    "我的 项目",
    "D:\\demo",
    "/Users/alice/private",
  ]) {
    assert.equal(redacted.includes(secret), false, `leaked ${secret}`);
  }
  assert.ok(redacted.includes("[REDACTED]"));
  assert.ok(redacted.includes("[本地路径]"));
  assert.ok(redacted.includes("then normal prose 仍保留"));
  assert.ok(redacted.includes("https://github.com/zts212653/clowder-ai/issues/19"));
  assert.ok(redacted.includes("user@example.com"));
  assert.equal(/User-Agent|Mozilla\/|Chrome\//i.test(redacted), false);

  // Privacy opt-out omits OS and/or version independently even when values are supplied.
  const versionOnly = buildFeedbackIssue({
    type: "bug",
    title: "标题",
    description: "描述",
    includeVersion: true,
    includeOS: false,
    version: "v2.0.20",
    os: "windows",
  }).markdown;
  assert.ok(versionOnly.includes("v2.0.20"));
  assert.equal(versionOnly.includes("Windows") || versionOnly.includes("操作系统"), false);

  const optedOut = buildFeedbackIssue({
    type: "bug",
    title: "标题",
    description: "描述",
    includeVersion: false,
    includeOS: false,
    version: "v2.0.20",
    os: "windows",
  }).markdown;
  assert.equal(optedOut.includes("### 环境") || optedOut.includes("v2.0.20") || optedOut.includes("Windows"), false);
});

test("prefilled GitHub URL redacts secrets, encodes safely, and drops body past 4096-char limit", () => {
  const short = buildFeedbackIssue({
    type: "ux",
    title: String.raw`崩溃 & 复现? Bearer url-title-secret-123456 C:\Users\alice\title.txt`,
    description: "步骤 1 #hash & ghp_URLBODYSECRET12345678901234567890 /Users/alice/private/x",
    includeVersion: false,
    includeOS: false,
  });
  assert.equal(short.bodyIncluded, true);
  assert.ok(short.url.length <= 4096);
  const parsed = new URL(short.url);
  assert.equal(parsed.searchParams.get("body"), short.markdown);
  for (const leaked of ["url-title-secret-123456", "C:\\Users\\alice", "URLBODYSECRET", "/Users/alice/private"]) {
    assert.equal(short.url.includes(leaked), false, `URL leaked ${leaked}`);
  }

  const long = buildFeedbackIssue({
    type: "bug",
    title: "长文反馈标题",
    description: "这是一段很长的复现描述，包含很多步骤。".repeat(220),
    includeVersion: true,
    includeOS: false,
    version: "v2.0.20",
  });
  assert.equal(long.bodyIncluded, false);
  assert.ok(long.url.length <= 4096);
  const fallbackURL = new URL(long.url);
  assert.equal(fallbackURL.searchParams.get("title"), "长文反馈标题");
  assert.equal(fallbackURL.searchParams.has("body"), false);

  // Custom non-GitHub feedback provider routes to its own newIssueUrl.
  const customCh = resolveFeedbackChannel({
    provider: "GitForge",
    repo: "org/clowder-ai",
    repoUrl: "https://git.example.com/org/clowder-ai",
    issuesUrl: "https://git.example.com/org/clowder-ai/issues",
    newIssueUrl: "https://git.example.com/org/clowder-ai/issues/new",
    cliName: "forge-cli",
    cliLoginCmd: "forge-cli auth login",
    cliInstalled: true,
    cliLoggedIn: true,
    ghInstalled: true,
    ghLoggedIn: true,
  });
  const customIssue = buildFeedbackIssue({
    type: "bug",
    title: "测试反馈",
    description: "内网复现步骤",
    includeVersion: false,
    includeOS: false,
    newIssueUrl: customCh.newIssueUrl,
  });
  assert.ok(customIssue.url.startsWith("https://git.example.com/org/clowder-ai/issues/new?title="));
});

test("local analysis keeps user paths/emails/ordinary @, redacts secrets, and neutralizes real mentions", () => {
  const description = [
    String.raw`参考 C:\Users\张三\我的 项目\notes.txt 与 ~/notes/app.log`,
    '联系 user@example.com 与 @independent 配置 {"owner":"ops@example.com"}',
    "```ts\nconst mention = '@all';\n```",
    "参考 https://example.com/@all 并 @all 全员看看",
    "@砚砚 @other-cat @小砚 @全体",
    "Bearer desc-secret-123456",
    "-----BEGIN PRIVATE KEY-----\nLOCALPRIVATEKEYBODY\n-----END PRIVATE KEY-----",
  ].join("\n");
  const prompt = buildAnalysisInstruction({
    type: "feature",
    title: String.raw`希望 @other-cat 支持快捷键 C:\Users\张三\title.txt ghp_TITLESECRET12345678901234567890`,
    description,
    includeVersion: true,
    includeOS: true,
    version: "v2.0.20",
    os: "linux",
    logSummary: "2026-12-18 11:31:00.000 WRN [http] @other-cat token=ghp_LOGSECRET12345678901234567890 path=/Users/alice/private/x",
    agents: AGENTS,
    presets: PRESETS,
  });
  for (const keep of [
    "[本地路径]",
    "[REDACTED]",
    String.raw`C:\Users\张三\我的 项目\notes.txt`,
    "~/notes/app.log",
    "user@example.com",
    "@independent",
    "const mention = '@all';",
    "https://example.com/@all",
    "＠all 全员看看",
    "＠砚砚",
    "＠other-cat",
    "＠小砚",
    "＠全体",
  ]) {
    assert.ok(prompt.includes(keep), `missing ${keep}`);
  }
  for (const forbidden of [
    "TITLESECRET",
    "desc-secret",
    "LOGSECRET",
    "/Users/alice",
    "LOCALPRIVATEKEYBODY",
    "@砚砚",
    "@other-cat",
    "@小砚",
    "@全体",
  ]) {
    assert.equal(prompt.includes(forbidden), false, `unexpected ${forbidden}`);
  }

  const mentionTitle = buildAnalysisTopicTitle("@other-cat @全体 @小砚 @ordinary Bearer topic-secret-123456", AGENTS, PRESETS);
  assert.ok(mentionTitle.includes("＠other-cat") && mentionTitle.includes("＠全体") && mentionTitle.includes("@ordinary"));
  assert.equal(mentionTitle.includes("topic-secret-123456"), false);
});

test("feedback draft persists paths/emails across save and restore while redacting secrets", (t) => {
  const localStorage = makeMemoryStorage();
  t.after(installGlobals({ window: { localStorage } }));

  saveFeedbackDraft({
    type: "feature",
    title: String.raw`保留 C:\Users\alice\title.txt Bearer draft-title-secret-123456`,
    description: [
      String.raw`描述 C:\Users\alice\private\我的 项目\notes.txt 与 ~/notes/app.log`,
      "联系 user@example.com",
      "token=ghp_DRAFTSECRET123456789012345678901234567890",
      "Authorization: Bearer draft-bearer-secret-123456",
    ].join("\n"),
    includeVersion: false,
    includeOS: true,
    analysisTopicId: "topic-1",
    analysisTopicTitle: String.raw`分析 C:\Users\alice\topic.txt ghp_TOPICSECRET12345678901234567890`,
    adoptedMessageId: "msg-9",
  });
  const savedRaw = localStorage.getItem(FEEDBACK_DRAFT_STORAGE_KEY) ?? "";
  const saved = JSON.parse(savedRaw);
  assert.deepEqual(loadFeedbackDraft(), saved);
  const persisted = [saved.title, saved.description, saved.analysisTopicTitle].join("\n");
  assert.ok(persisted.includes("[REDACTED]") && persisted.includes("~/notes/app.log") && persisted.includes("user@example.com"));
  for (const leaked of ["[本地路径]", "draft-title-secret", "draft-bearer-secret", "DRAFTSECRET", "TOPICSECRET"]) {
    assert.equal(savedRaw.includes(leaked), false, `draft leaked ${leaked}`);
  }
});

test("analysis reply selection picks latest completed public agent reply and adoption redacts without duplicating", () => {
  const messages = [
    { id: "m1", seq: 1, senderType: "agent", status: "complete", channel: "public", content: "旧回复" },
    { id: "m2", seq: 2, senderType: "agent", status: "streaming", channel: "public", content: "未完成" },
    { id: "m3", seq: 3, senderType: "user", status: "complete", channel: "public", content: "用户" },
    { id: "m4", seq: 4, senderType: "agent", status: "error", channel: "public", content: "错误" },
    { id: "m5", seq: 5, senderType: "agent", status: "complete", channel: "public", content: "结论 ghp_REPLYSECRET12345678901234567890 C:\\Users\\alice\\reply.txt" },
    { id: "m6", seq: 6, senderType: "agent", status: "complete", channel: "dm", content: "私聊" },
  ];
  const latest = findLatestCompleteAgentReply(messages);
  assert.equal(latest?.id, "m5");
  const draft = String.raw`原始描述 C:\Users\alice\draft\notes.txt`;
  const adopted = appendAdoptedAnalysis(draft, latest!.content);
  assert.ok(adopted.includes(draft) && adopted.includes("[REDACTED]") && adopted.includes("[本地路径]"));
  assert.equal(adopted.includes("REPLYSECRET") || adopted.includes("reply.txt"), false);
  assert.equal(appendAdoptedAnalysis(adopted, latest!.content), adopted);
});

test("partitionFeedbackRecords separates active/unknown records from closed archived records", () => {
  const { active, closed } = partitionFeedbackRecords([
    { number: 3, url: "https://github.com/zts212653/clowder-ai/issues/3", title: "open", type: "bug", createdAt: "2026-12-29T00:00:00Z", state: "open" },
    { number: 2, url: "https://github.com/zts212653/clowder-ai/issues/2", title: "closed", type: "feature", createdAt: "2026-12-28T00:00:00Z", state: "closed" },
    { number: 1, url: "https://github.com/zts212653/clowder-ai/issues/1", title: "legacy", type: "ux", createdAt: "2026-12-27T00:00:00Z" },
  ]);
  assert.deepEqual(active.map((r) => r.number), [3, 1]);
  assert.deepEqual(closed.map((r) => r.number), [2]);
});
