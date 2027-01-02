import assert from "node:assert/strict";
import test from "node:test";
import type { Message } from "../src/lib/api.ts";
import {
  appendImageWidthParam,
  collectTopicImages,
  snapshotTitle,
  isToolSnapshot,
  extractMarkdownImages,
  resolveLightboxGallery,
  resolveMarkdownImageSrc,
} from "../src/lib/topicImages.ts";
import { hydrateSlimTopics } from "../src/lib/api/topics.ts";
import { hydrateSlimGroupsSnapshot } from "../src/lib/api/groups.ts";

function makeMessage(partial: Partial<Message>): Message {
  return {
    id: partial.id ?? "m1",
    topicId: partial.topicId ?? "t1",
    seq: partial.seq ?? 1,
    senderType: partial.senderType ?? "user",
    senderId: partial.senderId ?? "human",
    senderName: partial.senderName ?? "用户",
    content: partial.content ?? "",
    status: partial.status ?? "done",
    createdAt: partial.createdAt ?? "2026-12-19T11:00:00Z",
    ...partial,
  };
}

test("resolveMarkdownImageSrc handles remote, api, data, blob, and relative local paths", () => {
  assert.equal(resolveMarkdownImageSrc("", "t1"), null);
  assert.equal(resolveMarkdownImageSrc("   ", "t1"), null);
  assert.deepEqual(resolveMarkdownImageSrc("https://example.com/a.png", "t1"), {
    url: "https://example.com/a.png",
  });
  assert.deepEqual(resolveMarkdownImageSrc("/api/topics/t1/attachments/a.png", "t1"), {
    url: "/api/topics/t1/attachments/a.png",
  });
  const rel = resolveMarkdownImageSrc("docs/shot.png", "t1");
  assert.ok(rel);
  assert.equal(rel.localFileRef, "docs/shot.png");
  assert.equal(rel.url, "/api/v1/topics/t1/file?path=docs%2Fshot.png&raw=1");
});

test("extractMarkdownImages ignores fenced code blocks and parses titles and angle brackets", () => {
  const md = [
    "看这两张图：",
    '![首屏截图](docs/home.png "首页")',
    "```markdown",
    "![假图片](docs/should-ignore.png)",
    "```",
    "~~~",
    "![也应忽略](https://example.com/ignored.png)",
    "~~~",
    '![带空格](<docs/my shot.png> "空格图")',
    "![](https://example.com/remote.webp)",
  ].join("\n");

  const items = extractMarkdownImages(md, "t1");
  assert.equal(items.length, 3);
  assert.equal(items[0].alt, "首屏截图");
  assert.equal(items[0].fileRef, "docs/home.png");
  assert.equal(items[1].alt, "带空格");
  assert.equal(items[1].fileRef, "docs/my shot.png");
  assert.equal(items[2].src, "https://example.com/remote.webp");
});

test("collectTopicImages merges attachments, tool images, and markdown images in chronological order while skipping DMs and duplicates", () => {
  const messages: Message[] = [
    makeMessage({
      id: "m1",
      seq: 1,
      senderType: "user",
      attachments: [
        {
          id: "a1",
          name: "shot1.png",
          size: 1000,
          mimeType: "image/png",
          isImage: true,
          url: "/api/topics/t1/attachments/a1",
          path: "/tmp/shot1.png",
        },
        {
          id: "a2",
          name: "notes.txt",
          size: 120,
          mimeType: "text/plain",
          isImage: false,
          url: "/api/topics/t1/attachments/a2",
        },
      ],
    }),
    makeMessage({
      id: "m2-dm",
      seq: 2,
      channel: "dm",
      senderType: "agent",
      content: "![私聊图](https://example.com/dm-only.png)",
    }),
    makeMessage({
      id: "m3",
      seq: 3,
      senderType: "agent",
      toolEvents: [
        {
          type: "tool_result",
          tool: "read_file",
          images: [
            { url: "/api/topics/t1/attachments/a1", path: "/tmp/shot1.png", name: "重复图" },
            { url: "/api/topics/t1/file-raw?path=out%2Fchart.png", path: "out/chart.png" },
          ],
        },
      ],
      content: "结果如下：\n![最终对比](https://example.com/final.png)",
    }),
  ];

  const items = collectTopicImages(messages, "t1");
  assert.equal(items.length, 3);
  assert.equal(items[0].src, "/api/topics/t1/attachments/a1");
  assert.equal(items[0].alt, "shot1.png");
  assert.equal(items[1].src, "/api/topics/t1/file-raw?path=out%2Fchart.png");
  assert.equal(items[1].alt, "chart.png");
  assert.equal(items[2].src, "https://example.com/final.png");
  assert.equal(items[2].alt, "最终对比");
});

test("resolveLightboxGallery matches topic pool, respects explicit items, and falls back to single item", () => {
  const pool = [
    { src: "/img/1.png", alt: "1", fileRef: "a/1.png" },
    { src: "/img/2.png", alt: "2", fileRef: "a/2.png" },
    { src: "/img/3.png", alt: "3", fileRef: "a/3.png" },
  ];

  // Match by src
  const m1 = resolveLightboxGallery({ src: "/img/2.png", alt: "2" }, pool);
  assert.equal(m1.items.length, 3);
  assert.equal(m1.initialIndex, 1);

  // Match by fileRef fallback
  const m2 = resolveLightboxGallery({ src: "/img/2.png?v=fresh", fileRef: "a/2.png" }, pool);
  assert.equal(m2.items.length, 3);
  assert.equal(m2.initialIndex, 1);

  // Explicit items override (e.g. composer draft attachments)
  const draftItems = [
    { src: "blob:draft-1", alt: "d1" },
    { src: "blob:draft-2", alt: "d2" },
  ];
  const m3 = resolveLightboxGallery(
    { src: "blob:draft-2", alt: "d2", items: draftItems, initialIndex: 1 },
    pool,
  );
  assert.deepEqual(m3.items, draftItems);
  assert.equal(m3.initialIndex, 1);

  // Unmatched external image falls back cleanly to single item
  const m4 = resolveLightboxGallery({ src: "https://example.com/orphan.png", alt: "孤图" }, pool);
  assert.equal(m4.items.length, 1);
  assert.equal(m4.initialIndex, 0);
  assert.equal(m4.items[0].src, "https://example.com/orphan.png");
});

test("tool snapshots use their readable filename and ordinary images retain theirs", () => {
  const id = "timg_e2c2f87fc6f8461c27893612";
  assert.ok(isToolSnapshot("/api/v1/topics/t1/attachments/" + id));
  assert.equal(snapshotTitle(id + "__design-preview-light.png"), "design-preview-light.png");
  assert.equal(snapshotTitle("project__image.png"), "project__image.png");
});

test("resolveMarkdownImageSrc and collectTopicImages block local/api media when allowLocal is false", () => {
  assert.deepEqual(
    resolveMarkdownImageSrc("https://example.com/ok.png", "t1", undefined, { allowLocal: false }),
    { url: "https://example.com/ok.png" },
  );
  assert.deepEqual(
    resolveMarkdownImageSrc("data:image/png;base64,AAAA", "t1", undefined, { allowLocal: false }),
    { url: "data:image/png;base64,AAAA" },
  );
  assert.equal(
    resolveMarkdownImageSrc("data:image/svg+xml;base64,AAAA", "t1", undefined, { allowLocal: false }),
    null,
  );
  assert.equal(
    resolveMarkdownImageSrc("/api/v1/topics/t1/file?path=secret.png&raw=1", "t1", undefined, {
      allowLocal: false,
    }),
    null,
  );
  assert.equal(
    resolveMarkdownImageSrc("docs/local.png", "t1", undefined, { allowLocal: false }),
    null,
  );
  assert.equal(
    resolveMarkdownImageSrc("blob:https://example.com/123", "t1", undefined, { allowLocal: false }),
    null,
  );

  const items = collectTopicImages(
    [
      makeMessage({
        id: "ext-1",
        seq: 1,
        senderType: "event",
        eventMeta: { sourceId: "friend:dev1", eventType: "friend_message", local: false },
        content: "![本地偷窥](docs/secret.png) ![公网图](https://example.com/friend.png)",
      }),
      makeMessage({
        id: "loc-1",
        seq: 2,
        senderType: "event",
        eventMeta: { sourceId: "cli", eventType: "build", local: true },
        content: "![本机截图](docs/local-ok.png)",
      }),
    ],
    "t1",
  );
  assert.deepEqual(
    items.map((it) => it.src),
    [
      "https://example.com/friend.png",
      "/api/v1/topics/t1/file?path=docs%2Flocal-ok.png&raw=1",
    ],
  );
});

test("appendImageWidthParam appends w only to resizable local image endpoints", () => {
  const cases: [string, number, string][] = [
    ["/api/v1/topics/t1/attachments/a1", 1280, "/api/v1/topics/t1/attachments/a1?w=1280"],
    ["/api/v1/attachments/a1", 640, "/api/v1/attachments/a1?w=640"],
    ["/api/v1/topics/t1/file?path=docs%2Fshot.png&raw=1", 1280, "/api/v1/topics/t1/file?path=docs%2Fshot.png&raw=1&w=1280"],
    ["/api/v1/topics/t1/attachments/a1?w=320", 1280, "/api/v1/topics/t1/attachments/a1?w=320"],
    ["/api/v1/topics/t1/attachments/a1?download=1", 1280, "/api/v1/topics/t1/attachments/a1?download=1"],
    ["/api/v1/topics/t1/file?path=diagram.svg&raw=1", 1280, "/api/v1/topics/t1/file?path=diagram.svg&raw=1"],
    ["/api/v1/topics/t1/file?path=anim.gif&raw=1", 1280, "/api/v1/topics/t1/file?path=anim.gif&raw=1"],
    ["https://example.com/a.png", 1280, "https://example.com/a.png"],
    ["data:image/png;base64,AAA", 1280, "data:image/png;base64,AAA"],
  ];
  for (const [input, w, expected] of cases) {
    assert.equal(appendImageWidthParam(input, w), expected);
  }
});

test("hydrateSlimTopics and hydrateSlimGroupsSnapshot restore omitted defaults and avatar refs", () => {
  const topics = hydrateSlimTopics(
    [{ id: "t1", title: "Slim", status: "idle", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", projectIds: ["p1"] }],
    [{ id: "p1", name: "Proj", path: "/tmp/p1", createdAt: "2026-01-01T00:00:00Z" }],
  );
  assert.equal(topics[0].statusNote, "");
  assert.equal(topics[0].lastReadSeq, 0);
  assert.equal(topics[0].unreadCount, 0);
  assert.equal(topics[0].pinned, false);
  assert.equal(topics[0].archived, false);
  assert.deepEqual(topics[0].preferredAgentIds, []);
  assert.equal(topics[0].projects[0]?.id, "p1");

  const snap = hydrateSlimGroupsSnapshot({
    myDeviceId: "me",
    avatars: { av0: "data:image/png;base64,AAA" },
    groups: [
      {
        id: "g1", topicId: "t1", hubUrl: "", name: "G", epoch: 1, lastSyncedSeq: 0,
        myCatIds: [], wakePolicy: "all", createdAt: "", updatedAt: "",
        members: [{ groupId: "g1", deviceId: "me", displayName: "Me", avatar: "@av0", online: true, joinedAt: "", cats: [{ id: "c1", name: "C", avatar: "@av0" }] }],
      },
    ],
  });
  assert.equal("avatars" in snap, false);
  assert.equal(snap.groups[0].members[0].avatar, "data:image/png;base64,AAA");
  assert.equal(snap.groups[0].members[0].cats[0].avatar, "data:image/png;base64,AAA");
});
