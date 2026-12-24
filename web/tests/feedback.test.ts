import assert from "node:assert/strict";
import test from "node:test";
import type { Agent, CatCafePreset } from "../src/lib/api.ts";
import {
  appendAdoptedAnalysis,
  buildAnalysisInstruction,
  buildAnalysisTopicTitle,
  buildFeedbackIssue,
  FEEDBACK_DRAFT_STORAGE_KEY,
  feedbackOSLabel,
  findLatestCompleteAgentReply,
  loadFeedbackDraft,
  resolveFeedbackChannel,
  saveFeedbackDraft,
  validateFeedbackInput,
} from "../src/lib/feedback.ts";

const AGENTS: Agent[] = [
  {
    id: "codex",
    name: "codex",
    displayName: "砚砚",
    avatar: "",
    color: "#0f7b6c",
    adapter: "codex",
    model: "gpt-5.4",
    reasoningEffort: "",
    aliases: ["other-cat"],
    available: true,
    createdAt: "",
    updatedAt: "",
  },
];

const PRESETS: CatCafePreset[] = [
  {
    adapter: "codex",
    nickname: "小砚",
    breed: "",
    minimalName: "Codex",
    avatar: "",
    accentColor: "#0f7b6c",
  },
];

test("public feedback markdown redacts secrets and local paths without touching public URLs", () => {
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
    "打开 C:\\我的 项目\\app 后崩溃",
    "打开 C:\\Users\\张三\\我的 项目 后崩溃",
    String.raw`路径 C:\Users\alice\app.log then normal prose 仍保留`,
    String.raw`路径 C:\Users\alice\app 后点击崩溃仍保留`,
    "路径 C:\\Users\\alice\\app.log\n下一行描述保持完整",
    "参考 https://github.com/zts212653/clowder-ai/issues/19",
    "联系 user@example.com",
  ].join("\n");

  const { markdown: redacted } = buildFeedbackIssue({
    type: "bug",
    title: String.raw`崩溃 Bearer title-secret-123456789 C:\Users\张三\title.txt`,
    description: raw,
    includeVersion: false,
    includeOS: false,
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
    assert.equal(redacted.includes(secret), false, `leaked ${secret}:\n${redacted}`);
  }
  assert.ok(redacted.includes("[REDACTED]"));
  assert.ok(redacted.includes("[本地路径]"));
  assert.ok(redacted.includes("后崩溃"));
  assert.ok(redacted.includes("then normal prose 仍保留"));
  assert.ok(redacted.includes("后点击崩溃仍保留"));
  assert.ok(redacted.includes("下一行描述保持完整"));
  assert.ok(redacted.includes("https://github.com/zts212653/clowder-ai/issues/19"));
  assert.ok(redacted.includes("user@example.com"));
});

test("feedback markdown respects environment toggles and never includes browser UA", () => {
  const base = {
    type: "bug" as const,
    title: "打开 E:\\我的 项目\\app 失败 Bearer title-secret-123456",
    description: "使用 ghp_DESCSECRET123456789012345678901234567890 后崩溃",
    version: "v2.0.20",
    os: "windows",
  };
  const both = buildFeedbackIssue({ ...base, includeVersion: true, includeOS: true }).markdown;
  assert.ok(both.includes("### 标题"));
  assert.ok(both.includes("Bug"));
  assert.ok(both.includes("v2.0.20"));
  assert.ok(both.includes(feedbackOSLabel("windows")));
  assert.ok(both.includes("[REDACTED]"));
  assert.ok(both.includes("[本地路径]"));
  assert.equal(both.includes("title-secret"), false);
  assert.equal(both.includes("DESCSECRET"), false);
  assert.equal(/User-Agent|Mozilla\/|Chrome\//i.test(both), false);

  const versionOnly = buildFeedbackIssue({ ...base, includeVersion: true, includeOS: false }).markdown;
  assert.ok(versionOnly.includes("### 环境"));
  assert.ok(versionOnly.includes("v2.0.20"));
  assert.equal(versionOnly.includes("操作系统"), false);
  assert.equal(versionOnly.includes("Windows"), false);

  const none = buildFeedbackIssue({ ...base, includeVersion: false, includeOS: false }).markdown;
  assert.equal(none.includes("### 环境"), false);
  assert.equal(none.includes("v2.0.20"), false);
  assert.equal(none.includes("Windows"), false);
});

test("prefilled GitHub URL encodes safely and keeps title when body exceeds the 4096 link limit", () => {
  const short = buildFeedbackIssue({
    type: "ux",
    title: "崩溃 & 复现?",
    description: "步骤 1 #hash & Bearer url-secret-123456",
    includeVersion: true,
    includeOS: true,
    version: "v2.0.20",
    os: "darwin",
  });
  assert.equal(short.bodyIncluded, true);
  assert.ok(short.url.startsWith("https://github.com/zts212653/clowder-ai/issues/new?title="));
  assert.ok(short.url.length <= 4096);
  const parsed = new URL(short.url);
  assert.equal(parsed.searchParams.get("title"), "崩溃 & 复现?");
  const body = parsed.searchParams.get("body") ?? "";
  assert.equal(body, short.markdown);
  assert.ok(body.includes("体验问题"));
  assert.ok(body.includes("macOS"));
  assert.ok(body.includes("[REDACTED]"));
  assert.equal(body.includes("url-secret-123456"), false);

  const longDescription = "这是一段很长的复现描述，包含很多步骤。".repeat(220);
  const long = buildFeedbackIssue({
    type: "bug",
    title: "长文反馈标题",
    description: longDescription,
    includeVersion: true,
    includeOS: false,
    version: "v2.0.20",
    os: "windows",
  });
  assert.equal(long.bodyIncluded, false);
  assert.ok(long.url.length <= 4096);
  const fallbackURL = new URL(long.url);
  assert.equal(fallbackURL.searchParams.get("title"), "长文反馈标题");
  assert.equal(fallbackURL.searchParams.has("body"), false);
  assert.ok(long.markdown.includes(longDescription));

  const unsafe = buildFeedbackIssue({
    type: "bug",
    title: String.raw`标题 Bearer url-title-secret-123456 C:\Users\alice\title.txt`,
    description: "正文 ghp_URLBODYSECRET12345678901234567890 位于 /Users/alice/private/x",
    includeVersion: false,
    includeOS: false,
  });
  const unsafeParsed = new URL(unsafe.url);
  const unsafeTitle = unsafeParsed.searchParams.get("title") ?? "";
  const unsafeBody = unsafeParsed.searchParams.get("body") ?? "";
  assert.equal(unsafeTitle.includes("url-title-secret-123456"), false);
  assert.equal(unsafeTitle.includes("C:\\Users\\alice"), false);
  assert.equal(unsafeBody.includes("URLBODYSECRET"), false);
  assert.equal(unsafeBody.includes("/Users/alice/private"), false);
  assert.ok(unsafe.markdown.includes("[REDACTED]"));
  assert.ok(unsafe.markdown.includes("[本地路径]"));
});

test("local analysis keeps user paths/emails/ordinary @, redacts secrets, and neutralizes real mentions", () => {
  const description = [
    String.raw`参考 C:\Users\张三\我的 项目\notes.txt 与 ~/notes/app.log`,
    "联系 user@example.com 与 @independent 配置 {\"owner\":\"ops@example.com\"}",
    "```ts",
    "const mention = '@all';",
    "```",
    "参考 https://example.com/@all 并 @all 全员看看",
    "@砚砚 @other-cat @小砚 @全体",
    "Bearer desc-secret-123456",
    "-----BEGIN PRIVATE KEY-----",
    "LOCALPRIVATEKEYBODY",
    "-----END PRIVATE KEY-----",
  ].join("\n");
  const prompt = buildAnalysisInstruction({
    type: "feature",
    title: String.raw`希望 @other-cat 支持快捷键 C:\Users\张三\title.txt ghp_TITLESECRET12345678901234567890`,
    description,
    includeVersion: true,
    includeOS: true,
    version: "v2.0.20",
    os: "linux",
    logSummary:
      "2026-12-18 11:31:00.000 WRN [http] @other-cat token=ghp_LOGSECRET12345678901234567890 path=/Users/alice/private/x",
    agents: AGENTS,
    presets: PRESETS,
  });
  assert.ok(prompt.includes("不要自行创建或提交 GitHub Issue"));
  assert.ok(prompt.includes("功能建议"));
  assert.ok(prompt.includes("v2.0.20"));
  assert.ok(prompt.includes("Linux"));
  assert.ok(prompt.includes("[本地路径]"));
  assert.ok(prompt.includes("[REDACTED]"));
  assert.ok(prompt.includes("2026-12-18 11:31:00.000 WRN [http]"));
  assert.ok(prompt.includes(String.raw`C:\Users\张三\我的 项目\notes.txt`));
  assert.ok(prompt.includes("~/notes/app.log"));
  assert.ok(prompt.includes("user@example.com"));
  assert.ok(prompt.includes("@independent"));
  assert.ok(prompt.includes("ops@example.com"));
  assert.ok(prompt.includes("const mention = '@all';"));
  assert.ok(prompt.includes("https://example.com/@all"));
  assert.ok(prompt.includes("＠all 全员看看"));
  assert.ok(prompt.includes("＠砚砚"));
  assert.ok(prompt.includes("＠other-cat"));
  assert.ok(prompt.includes("＠小砚"));
  assert.ok(prompt.includes("＠全体"));
  assert.equal(prompt.includes("TITLESECRET"), false);
  assert.equal(prompt.includes("desc-secret"), false);
  assert.equal(prompt.includes("LOGSECRET"), false);
  assert.equal(prompt.includes("/Users/alice"), false);
  assert.equal(prompt.includes("LOCALPRIVATEKEYBODY"), false);
  assert.equal(prompt.includes("@砚砚"), false);
  assert.equal(prompt.includes("@other-cat"), false);
  assert.equal(prompt.includes("@小砚"), false);
  assert.equal(prompt.includes("@全体"), false);

  const noEnv = buildAnalysisInstruction({
    type: "bug",
    title: "标题",
    description: "描述",
    includeVersion: false,
    includeOS: false,
    version: "v2.0.20",
    os: "windows",
  });
  assert.equal(noEnv.includes("### 勾选的环境"), false);
  assert.equal(noEnv.includes("v2.0.20"), false);
  assert.equal(noEnv.includes("Windows"), false);

  const pathTitle = buildAnalysisTopicTitle(String.raw`崩溃 C:\tmp\a.txt 与 ~/notes/app.log`, AGENTS, PRESETS);
  assert.ok(pathTitle.startsWith("反馈分析："));
  assert.ok(pathTitle.includes(String.raw`C:\tmp\a.txt`));
  assert.ok(pathTitle.includes("~/notes/app.log"));
  assert.equal(pathTitle.includes("[本地路径]"), false);

  const emailTitle = buildAnalysisTopicTitle("联系 a@b.co 与 @ordinary Bearer topic-secret-123456", AGENTS, PRESETS);
  assert.ok(emailTitle.includes("a@b.co"));
  assert.ok(emailTitle.includes("@ordinary"));
  assert.equal(emailTitle.includes("topic-secret-123456"), false);

  const mentionTitle = buildAnalysisTopicTitle("@other-cat @全体 @小砚 @ordinary", AGENTS, PRESETS);
  assert.ok(mentionTitle.includes("＠other-cat"));
  assert.ok(mentionTitle.includes("＠全体"));
  assert.ok(mentionTitle.includes("＠小砚"));
  assert.ok(mentionTitle.includes("@ordinary"));
  assert.equal(mentionTitle.includes("@other-cat"), false);
});

test("feedback draft persists paths/emails/ordinary @ across save and restore while redacting secrets", () => {
  const store = new Map<string, string>();
  const fakeLocalStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
  };
  const previous = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = { localStorage: fakeLocalStorage };
  try {
    const description = [
      String.raw`描述 C:\Users\alice\private\我的 项目\notes.txt 与 ~/notes/app.log`,
      "联系 user@example.com 配置 {\"owner\":\"ops@example.com\"}",
      "```ts\nconst mention = '@all';\n```",
      "token=ghp_DRAFTSECRET123456789012345678901234567890",
      "Authorization: Bearer draft-bearer-secret-123456",
    ].join("\n");
    saveFeedbackDraft({
      type: "feature",
      title: String.raw`保留 C:\Users\alice\title.txt Bearer draft-title-secret-123456`,
      description,
      includeVersion: false,
      includeOS: true,
      analysisTopicId: "topic-1",
      analysisTopicTitle: String.raw`分析 C:\Users\alice\topic.txt ghp_TOPICSECRET12345678901234567890`,
      adoptedMessageId: "msg-9",
    });
    const savedRaw = store.get(FEEDBACK_DRAFT_STORAGE_KEY) ?? "";
    const saved = JSON.parse(savedRaw);
    assert.deepEqual(loadFeedbackDraft(), saved);
    assert.deepEqual(
      [saved.type, saved.includeVersion, saved.includeOS, saved.analysisTopicId, saved.adoptedMessageId],
      ["feature", false, true, "topic-1", "msg-9"],
    );
    const persisted = [saved.title, saved.description, saved.analysisTopicTitle].join("\n");
    for (const keep of [
      "[REDACTED]",
      String.raw`C:\Users\alice\title.txt`,
      String.raw`C:\Users\alice\private\我的 项目\notes.txt`,
      "~/notes/app.log",
      "user@example.com",
      "ops@example.com",
      "const mention = '@all';",
      String.raw`C:\Users\alice\topic.txt`,
    ]) {
      assert.ok(persisted.includes(keep), `draft lost ${keep}`);
    }
    for (const leaked of [
      "[本地路径]",
      "draft-title-secret",
      "draft-bearer-secret",
      "DRAFTSECRET",
      "TOPICSECRET",
    ]) {
      assert.equal(savedRaw.includes(leaked), false, `draft leaked ${leaked}`);
    }
  } finally {
    if (previous === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = previous;
    }
  }
});

test("feedback validation only checks blank title and description", () => {
  assert.equal(validateFeedbackInput({ title: "  ", description: "说明" }), "请填写问题标题");
  assert.equal(validateFeedbackInput({ title: "标题", description: "  " }), "请填写问题描述");
  assert.equal(validateFeedbackInput({ title: "标题", description: "说明" }), "");
  assert.equal(
    validateFeedbackInput({
      title: String.raw`C:\Users\alice\文件`,
      description: "token=abc @all",
    }),
    "",
  );
});

test("analysis reply selection picks the latest completed public agent reply and adoption avoids duplicates", () => {
  const messages = [
    { id: "m1", seq: 1, senderType: "agent", status: "complete", channel: "public", content: "旧回复" },
    { id: "m2", seq: 2, senderType: "agent", status: "streaming", channel: "public", content: "未完成" },
    { id: "m3", seq: 3, senderType: "user", status: "complete", channel: "public", content: "用户" },
    { id: "m4", seq: 4, senderType: "agent", status: "error", channel: "public", content: "错误" },
    {
      id: "m5",
      seq: 5,
      senderType: "agent",
      status: "complete",
      channel: "public",
      content: "最新结论 ghp_REPLYSECRET12345678901234567890 位于 C:\\Users\\alice\\reply.txt",
    },
    { id: "m6", seq: 6, senderType: "agent", status: "complete", channel: "dm", content: "私聊" },
  ];
  const latest = findLatestCompleteAgentReply(messages);
  assert.equal(latest?.id, "m5");
  const draftDescription = String.raw`原始描述 C:\Users\alice\draft\notes.txt 联系 user@example.com`;
  const adopted = appendAdoptedAnalysis(draftDescription, latest!.content);
  assert.ok(adopted.includes(draftDescription));
  assert.ok(adopted.includes("[REDACTED]"));
  assert.ok(adopted.includes("[本地路径]"));
  assert.equal(adopted.includes("REPLYSECRET"), false);
  assert.equal(adopted.includes("reply.txt"), false);
  assert.equal(adopted.includes("draft\\notes.txt"), true);
  assert.equal(appendAdoptedAnalysis(adopted, latest!.content), adopted);
  assert.equal(appendAdoptedAnalysis(draftDescription, "  "), draftDescription);
});

test("resolveFeedbackChannel and helpers adapt to custom non-GitHub feedback providers", () => {
  const ch = resolveFeedbackChannel({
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
  assert.equal(ch.provider, "GitForge");
  assert.equal(ch.isGitHub, false);
  assert.equal(ch.cliName, "forge-cli");
  assert.equal(ch.cliLoginCmd, "forge-cli auth login");

  const built = buildFeedbackIssue({
    type: "bug",
    title: "测试反馈",
    description: "内网复现步骤",
    includeVersion: true,
    includeOS: false,
    version: "v2.0.37",
    newIssueUrl: ch.newIssueUrl,
  });
  assert.ok(built.url.startsWith("https://git.example.com/org/clowder-ai/issues/new?title="));

  const prompt = buildAnalysisInstruction({
    type: "bug",
    title: "测试反馈",
    description: "内网复现步骤",
    includeVersion: false,
    includeOS: false,
    provider: ch.provider,
    cliName: ch.cliName,
  });
  assert.ok(prompt.includes("GitForge Issue"));
  assert.ok(prompt.includes("forge-cli"));
  assert.equal(prompt.includes("GitHub Issue"), false);
});

test("resolveFeedbackChannel preserves browser-auth and directReady flags independently of CLI state", () => {
  const readyViaBrowser = resolveFeedbackChannel({
    pluginId: "corp-ext",
    provider: "GitForge",
    repo: "org/app",
    cliName: "forge-cli",
    cliInstalled: false,
    cliLoggedIn: false,
    ghInstalled: false,
    ghLoggedIn: false,
    canBrowserAuth: true,
    authLabel: "登录 GitForge",
    authMethod: "browser",
    directReady: true,
  });
  assert.equal(readyViaBrowser.pluginId, "corp-ext");
  assert.equal(readyViaBrowser.canBrowserAuth, true);
  assert.equal(readyViaBrowser.authLabel, "登录 GitForge");
  assert.equal(readyViaBrowser.authMethod, "browser");
  assert.equal(readyViaBrowser.directReady, true);
  assert.equal(readyViaBrowser.cliInstalled, false);

  const expired = resolveFeedbackChannel({
    pluginId: "corp-ext",
    provider: "GitForge",
    cliInstalled: false,
    cliLoggedIn: false,
    ghInstalled: false,
    ghLoggedIn: false,
    canBrowserAuth: true,
    authExpired: true,
    authMessage: "登录已过期，请重新登录",
    directReady: false,
  });
  assert.equal(expired.directReady, false);
  assert.equal(expired.authExpired, true);
  assert.equal(expired.authMessage, "登录已过期，请重新登录");
  assert.equal(expired.authLabel, "登录 GitForge");
});
