import assert from "node:assert/strict";
import test from "node:test";
import type { Agent, CatCafePreset, Work } from "../src/lib/api.ts";
import {
  appendInlineTokensToDraftText,
  buildMentionAliasTable,
  composerUrlRanges,
  findInlineTokensInText,
  stripNonMentionSegments,
  formatInlineTokensInsertText,
  formatLocalPathInsertText,
  tokenizeComposerHighlights,
} from "../src/lib/composerHighlight.ts";
import { formatWorkToken, parseWorkTokenRef, pickRsiBoard, workQuote } from "../src/lib/works.ts";

test("URL ranges preserve UTF-16 offsets, balanced parentheses and code boundaries", () => {
  const text = "🐱看（HTTPS://a.test/Foo_(bar)）。http://b:8080/p?q=%20#f, \n" +
    "`https://code` [link](https://c.test) ```\nhttps://hidden\n``` http://";
  const urls = (s: string) => composerUrlRanges(s).map(r => s.slice(r.start, r.end));
  assert.deepEqual(urls(text), ["HTTPS://a.test/Foo_(bar)", "http://b:8080/p?q=%20#f", "https://c.test"]);
  for (const prefix of ["`", "```ts\n"]) assert.deepEqual(urls(prefix + "https://hidden"), []);
});

const AGENTS: Agent[] = [
  {
    id: "claude",
    name: "claude",
    displayName: "宪宪",
    avatar: "",
    color: "#2383e2",
    adapter: "claude",
    model: "claude-opus-4-6",
    aliases: ["opus"],
    available: true,
    createdAt: "",
    updatedAt: "",
  },
  {
    id: "codex",
    name: "codex",
    displayName: "砚砚",
    avatar: "",
    color: "#0f7b6c",
    adapter: "codex",
    model: "gpt-5.4",
    aliases: [],
    available: true,
    createdAt: "",
    updatedAt: "",
  },
  {
    id: "fe926b6a",
    name: "砚砚2",
    displayName: "砚砚2",
    avatar: "",
    color: "#c47f17",
    adapter: "codex",
    model: "gpt-5.4",
    aliases: [],
    available: true,
    createdAt: "",
    updatedAt: "",
  },
  {
    id: "gemini-off",
    name: "gemini",
    displayName: "离线猫",
    avatar: "",
    color: "#999999",
    adapter: "gemini",
    model: "gemini-2.5-pro",
    aliases: [],
    available: false,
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

test("URL masks cover non-ASCII paths while standalone mentions remain active", () => {
  const text = "HTTPS://a.test/中文/@claude?q=@all#ideate @claude";
  const segments = tokenizeComposerHighlights(text, AGENTS, PRESETS);
  assert.equal(segments.map(s => s.text).join(""), text);
  assert.deepEqual(segments.filter(s => s.isChip).map(s => s.text), ["@claude"]);
  const hits = findInlineTokensInText(text, buildMentionAliasTable(AGENTS, PRESETS));
  assert.deepEqual(hits.map(h => h.start), [text.lastIndexOf("@")]);
  assert.equal(stripNonMentionSegments(text).trim(), "@claude");
});

test("tokenizeComposerHighlights: highlights valid @mentions, @groups, #modes, and file refs", () => {
  const input = "请 @宪宪 和 @砚砚2 看下 `web/src/components/Composer.tsx:10` @全体 #ideate";
  const segs = tokenizeComposerHighlights(input, AGENTS, PRESETS);

  assert.equal(segs.map((s) => s.text).join(""), input);
  assert.deepEqual(
    segs
      .filter((s) => s.kind !== "plain")
      .map((s) => ({ text: s.text, kind: s.kind, id: s.agent?.id })),
    [
      { text: "@宪宪", kind: "mention", id: "claude" },
      { text: "@砚砚2", kind: "mention", id: "fe926b6a" },
      { text: "`web/src/components/Composer.tsx:10`", kind: "file", id: undefined },
      { text: "@全体", kind: "group", id: undefined },
      { text: "#ideate", kind: "mode", id: undefined },
    ],
  );
});

test("tokenizeComposerHighlights: ignores emails, URLs, code blocks, CJK-attached @, and unavailable agents", () => {
  const input = [
    "联系 foo@claude.ai 或 https://example.com/@claude",
    "代码里的 `@claude` 和普通 `const x = 1`",
    "```\n@宪宪 #execute\n```",
    "请问@宪宪 以及 @离线猫 和 @不存在 #123 #critique-extra",
    "🐱 @opus 正常触发",
  ].join("\n");

  const segs = tokenizeComposerHighlights(input, AGENTS, PRESETS);
  assert.equal(segs.map((s) => s.text).join(""), input);

  const nonPlain = segs.filter((s) => s.kind !== "plain");
  assert.deepEqual(
    nonPlain.map((s) => ({ text: s.text, kind: s.kind, id: s.agent?.id })),
    [{ text: "@opus", kind: "mention", id: "claude" }],
  );
});

test("findInlineTokensInText: supports Chinese nicknames, preset aliases, and unavailable history agents", () => {
  const table = buildMentionAliasTable(AGENTS, PRESETS, { includeUnavailable: true });
  const text = "刚才 @宪宪 和 @离线猫 在 #execute 讨论，邮箱 a@codex.com 不算";
  const hits = findInlineTokensInText(text, table);

  assert.deepEqual(
    hits.map((h) => ({
      raw: text.slice(h.start, h.end),
      kind: h.kind,
      id: h.agent?.id,
    })),
    [
      { raw: "@宪宪", kind: "mention", id: "claude" },
      { raw: "@离线猫", kind: "mention", id: "gemini-off" },
      { raw: "#execute", kind: "mode", id: undefined },
    ],
  );
});

test("tokenizeComposerHighlights: keeps active token editable while caret is inside/at boundary, folds when caret moves away", () => {
  const text = "请 @砚砚 ";
  // Caret at end of "@砚砚" (index 5) before space -> stays plain so user can still type "@砚砚2"
  const typing = tokenizeComposerHighlights("请 @砚砚", AGENTS, PRESETS, 5);
  assert.equal(typing.some((s) => s.isChip), false);

  // Caret moves after trailing space (index 6) -> folds into chip immediately
  const folded = tokenizeComposerHighlights(text, AGENTS, PRESETS, 6);
  const chip = folded.find((s) => s.isChip);
  assert.equal(chip?.kind, "mention");
  assert.equal(chip?.text, "@砚砚");
  assert.equal(chip?.agent?.id, "codex");

  // File chip exposes concise filename + line label
  const fileLine = "看下 `web/src/components/Composer.tsx:42` ";
  const fileSegs = tokenizeComposerHighlights(
    fileLine,
    AGENTS,
    PRESETS,
    fileLine.length,
  );
  const fileChip = fileSegs.find((s) => s.kind === "file");
  assert.equal(fileChip?.isChip, true);
  assert.equal(fileChip?.fileLabel, "Composer.tsx:42");
});

test("formatLocalPathInsertText and tokenizeComposerHighlights support spaces, folders, and ML extensions", () => {
  const inserted = formatLocalPathInsertText(
    [
      { path: "/Users/alice/Downloads/Screen Recording 2026.mov", isDir: false },
      { path: "/Users/alice/Obsidian笔记/AI 记忆", isDir: true },
      { path: "C:\\Users\\Alice\\My Data\\train.parquet", isDir: false },
    ],
    "请帮我看下",
    "里面的内容",
  );
  assert.equal(
    inserted,
    " `/Users/alice/Downloads/Screen Recording 2026.mov` `/Users/alice/Obsidian笔记/AI 记忆/` `C:\\Users\\Alice\\My Data\\train.parquet` ",
  );

  const full = `请帮我看下${inserted}里面的内容`;
  const segs = tokenizeComposerHighlights(full, AGENTS, PRESETS, full.length);
  const fileSegs = segs.filter((s) => s.kind === "file");
  assert.equal(fileSegs.length, 3);
  assert.equal(fileSegs[0].fileLabel, "Screen Recording 2026.mov");
  assert.equal(fileSegs[1].fileLabel, "AI 记忆/");
  assert.equal(fileSegs[1].fileRef?.isDir, true);
  assert.equal(fileSegs[2].fileLabel, "train.parquet");

  // Windows folder appends backslash separator cleanly.
  assert.equal(
    formatLocalPathInsertText([{ path: "D:\\Datasets\\Run 01", isDir: true }], "", ""),
    "`D:\\Datasets\\Run 01\\` ",
  );
});

test("tokenizeComposerHighlights: keeps multi-segment API/route inline code plain while folding real POSIX paths", () => {
  const input =
    "检查 `/api/v1/health`、`/v1/chat/completions`、`/users/:id`、`/api/v1/topics/{id}` 和 `/auth/callback`，以及 `/etc/hosts` 和 `/tmp/out.log` ";
  const segs = tokenizeComposerHighlights(input, AGENTS, PRESETS, input.length);
  assert.equal(segs.map((s) => s.text).join(""), input);

  const fileSegs = segs.filter((s) => s.kind === "file");
  assert.deepEqual(
    fileSegs.map((s) => ({ text: s.text, label: s.fileLabel })),
    [
      { text: "`/etc/hosts`", label: "hosts" },
      { text: "`/tmp/out.log`", label: "out.log" },
    ],
  );
});

test("work token formatting, parsing, and composer work pill tokenization", () => {
  const sampleWork: Work = {
    id: "work-1",
    slug: "image-lightbox-prototypes",
    title: "图片预览灯箱 · 3 方案对比原型",
    kind: "html",
    topicId: "topic-1",
    topicTitle: "图片预览灯箱交互优化",
    projectName: "clowder-ai-air",
    agentId: "antigravity",
    agentName: "斑斑",
    latestVersion: 2,
    createdAt: "2026-12-19T00:00:00Z",
    updatedAt: "2026-12-19T01:00:00Z",
  };

  assert.equal(workQuote(sampleWork, 1), "`work:image-lightbox-prototypes@v1`");
  assert.equal(formatWorkToken("arch-diagram"), "`work:arch-diagram`");
  assert.equal(formatWorkToken("   "), "");

  assert.deepEqual(parseWorkTokenRef("work:image-lightbox-prototypes@v1"), {
    raw: "work:image-lightbox-prototypes@v1",
    slug: "image-lightbox-prototypes",
    version: 1,
  });
  assert.deepEqual(parseWorkTokenRef("work:arch_2.0"), {
    raw: "work:arch_2.0",
    slug: "arch_2.0",
    version: undefined,
  });
  // Reject invalid versions, whitespace, paths, or empty slugs
  assert.equal(parseWorkTokenRef("work:bad@v0"), null);
  assert.equal(parseWorkTokenRef("work:has space@v1"), null);
  assert.equal(parseWorkTokenRef("work:dir/file.ts"), null);
  assert.equal(parseWorkTokenRef("web/src/works.ts"), null);

  const input = "请 @宪宪 看看 `work:image-lightbox-prototypes@v1` 和 `work:unknown-slug@v3` 以及 `web/src/App.tsx` ";
  const segs = tokenizeComposerHighlights(input, AGENTS, PRESETS, input.length, [sampleWork]);
  assert.equal(segs.map((s) => s.text).join(""), input);

  const workSegs = segs.filter((s) => s.kind === "work");
  assert.equal(workSegs.length, 2);
  assert.equal(workSegs[0].work?.id, "work-1");
  assert.equal(workSegs[0].workLabel, "图片预览灯箱 · 3 方案对比原型");
  assert.equal(workSegs[0].workRef?.version, 1);
  assert.equal(workSegs[1].work, undefined);
  assert.equal(workSegs[1].workLabel, "unknown-slug");
  assert.equal(workSegs[1].workRef?.version, 3);

  // Caret inside work token keeps it editable plain text; moving caret past trailing space folds it.
  const tokenStr = "`work:image-lightbox-prototypes@v1`";
  const editing = tokenizeComposerHighlights(tokenStr, AGENTS, PRESETS, 5, [sampleWork]);
  assert.equal(editing.some((s) => s.isChip), false);
});

test("formatInlineTokensInsertText and appendInlineTokensToDraftText maintain clean boundary spacing", () => {
  assert.equal(formatInlineTokensInsertText(["`work:demo@v1`"], "", ""), "`work:demo@v1` ");
  assert.equal(
    formatInlineTokensInsertText(["`work:demo@v1`"], "帮我改下", "的配色"),
    " `work:demo@v1` ",
  );
  assert.equal(
    formatInlineTokensInsertText(["`work:demo@v1`"], "帮我改下（", "）里的按钮"),
    "`work:demo@v1`",
  );
  assert.equal(
    appendInlineTokensToDraftText("先看下", ["`work:demo@v1`"]),
    "先看下 `work:demo@v1` ",
  );
  assert.equal(
    appendInlineTokensToDraftText("先看下\n", ["`work:demo@v1`"]),
    "先看下\n`work:demo@v1` ",
  );
});

test("findInlineTokensInText: resolves friend direct-send tokens alongside local mentions", () => {
  const table = buildMentionAliasTable(AGENTS, PRESETS, { includeUnavailable: true });
  const friendTargets = [
    {
      id: "xiaoju",
      friendDeviceId: "dev-azhe",
      friendName: "阿哲",
      catName: "小橘",
      handle: "阿哲·小橘",
      displayLabel: "阿哲 · 小橘",
      color: "#d97724",
      avatar: "",
      adapter: "claude",
    },
  ];
  const text = "@阿哲·小橘 帮我看下日志，同时同步 @宪宪（忽略 a@阿哲·小橘.com）";
  const hits = findInlineTokensInText(text, table, { friendTargets });
  assert.deepEqual(
    hits.map((h) => ({
      raw: text.slice(h.start, h.end),
      kind: h.kind,
      label: h.friendTarget?.displayLabel ?? h.agent?.displayName,
    })),
    [
      { raw: "@阿哲·小橘", kind: "friend", label: "阿哲 · 小橘" },
      { raw: "@宪宪", kind: "mention", label: "宪宪" },
    ],
  );
});

test("tokenizeComposerHighlights: folds known cat emotes immediately while ignoring code, URLs, and unknown brackets", () => {
  const text = "表情包也[撒花] `[捂脸]` https://a.test/[猫笑] [不存在] @宪宪[比心]";
  // Caret immediately after [撒花] (index 8) still folds [撒花] right away.
  const segs = tokenizeComposerHighlights(text, AGENTS, PRESETS, 8);
  assert.equal(segs.map((s) => s.text).join(""), text);
  const emotes = segs.filter((s) => s.kind === "emote");
  assert.deepEqual(
    emotes.map((s) => ({ code: s.text, id: s.emote?.id })),
    [
      { code: "[撒花]", id: "confetti" },
      { code: "[比心]", id: "heart" },
    ],
  );
  // Caret inside `[撒|花]` (index 6) keeps it editable plain text.
  const editingInside = tokenizeComposerHighlights("表情包也[撒花]", AGENTS, PRESETS, 6);
  assert.equal(editingInside.some((s) => s.kind === "emote"), false);
});

test("pickRsiBoard prefers newest rsi-radar HTML, falls back to newest HTML, else null", () => {
  const w = (id: string, slug: string, kind: Work["kind"], updatedAt: string): Work =>
    ({ id, slug, title: id, kind, latestVersion: 1, versions: [], createdAt: updatedAt, updatedAt });
  assert.equal(pickRsiBoard([w("doc", "rsi-radar-doc", "doc", "2026-12-04T00:00:00Z")]), null);
  const olderRadar = w("r1", "rsi-radar-main", "html", "2026-12-01T00:00:00Z");
  const newerRadar = w("r2", "rsi-radar-v2", "html", "2026-12-02T00:00:00Z");
  const newestHtml = w("h1", "other-board", "html", "2026-12-03T00:00:00Z");
  assert.equal(pickRsiBoard([newestHtml, olderRadar, newerRadar])?.id, "r2");
  assert.equal(pickRsiBoard([newestHtml, w("d1", "notes", "doc", "2026-12-04T00:00:00Z")])?.id, "h1");
});
