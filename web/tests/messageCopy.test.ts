import assert from "node:assert/strict";
import test from "node:test";
import type { Attachment } from "../src/lib/api.ts";
import {
  clearCopiedUserMessageHistory,
  copyUserMessageToClipboard,
  fetchAttachmentsAsFiles,
  formatUserMessageCopyText,
  getAttachmentCopyText,
  getUserPrimaryCopyMode,
  rememberCopiedUserMessage,
  resolvePastedUserMessage,
} from "../src/lib/messageCopy.ts";

const IMG_1: Attachment = {
  id: "d7eea4da-efd5-4eaf-8199-14d28ffcb3e9",
  name: "screenshot-211548.png",
  mimeType: "image/png",
  size: 24576,
  path: "/Users/me/.clowder-l/clowder.db.attachments/f9a476f8-3f5c-43d1-9699-058d07010a51/d7eea4da-efd5-4eaf-8199-14d28ffcb3e9__screenshot-211548.png",
  isImage: true,
  url: "/api/v1/topics/f9a476f8-3f5c-43d1-9699-058d07010a51/attachments/d7eea4da-efd5-4eaf-8199-14d28ffcb3e9",
};

const IMG_2: Attachment = {
  id: "9c03e50e-dae4-47f9-9f67-d66366bc54c2",
  name: "screenshot-211609.png",
  mimeType: "image/png",
  size: 18432,
  path: "/Users/me/.clowder-l/clowder.db.attachments/f9a476f8-3f5c-43d1-9699-058d07010a51/9c03e50e-dae4-47f9-9f67-d66366bc54c2__screenshot-211609.png",
  isImage: true,
  url: "/api/v1/topics/f9a476f8-3f5c-43d1-9699-058d07010a51/attachments/9c03e50e-dae4-47f9-9f67-d66366bc54c2",
};

const FILE_1: Attachment = {
  id: "att-file-0001",
  name: "metrics.json",
  mimeType: "application/json",
  size: 9200,
  lines: 428,
  path: "/tmp/metrics.json",
  isText: true,
  url: "/api/v1/attachments/att-file-0001",
};

test("getUserPrimaryCopyMode classifies empty, plain text, single image, and composite messages", () => {
  assert.equal(getUserPrimaryCopyMode("", []), "none");
  assert.equal(getUserPrimaryCopyMode("   \n  ", undefined), "none");
  assert.equal(getUserPrimaryCopyMode("@砚砚 解释一下实验", []), "text");
  assert.equal(getUserPrimaryCopyMode("", [IMG_1]), "single-image");
  assert.equal(getUserPrimaryCopyMode("   ", [IMG_1]), "single-image");
  assert.equal(getUserPrimaryCopyMode("", [{ ...IMG_1, url: undefined }]), "composite");
  assert.equal(getUserPrimaryCopyMode("", [IMG_1, IMG_2]), "composite");
  assert.equal(getUserPrimaryCopyMode("", [FILE_1]), "composite");
  assert.equal(getUserPrimaryCopyMode("对比曲线", [IMG_1, FILE_1]), "composite");
});

test("getAttachmentCopyText prefers trimmed path and falls back to name", () => {
  assert.equal(getAttachmentCopyText(FILE_1), "/tmp/metrics.json");
  assert.equal(getAttachmentCopyText({ ...FILE_1, path: "  /a/b.txt  " }), "/a/b.txt");
  assert.equal(getAttachmentCopyText({ ...FILE_1, path: "" }), "metrics.json");
  assert.equal(getAttachmentCopyText({ ...FILE_1, path: undefined }), "metrics.json");
});

test("formatUserMessageCopyText handles plain text, single file, multi-attachment, and composite messages", () => {
  assert.equal(formatUserMessageCopyText("@砚砚 你好", []), "@砚砚 你好");
  assert.equal(formatUserMessageCopyText("", [FILE_1]), "/tmp/metrics.json");
  assert.equal(formatUserMessageCopyText("", [{ ...FILE_1, path: undefined }]), "metrics.json");

  const multiAttOnly = formatUserMessageCopyText("", [IMG_1, FILE_1]);
  assert.equal(
    multiAttOnly,
    `- [图片] screenshot-211548.png -> \`${IMG_1.path}\`\n- [文件] metrics.json (428 行) -> \`/tmp/metrics.json\``,
  );

  const composite = formatUserMessageCopyText("看下这两份材料", [
    IMG_1,
    { ...FILE_1, lines: undefined, size: 2048, path: undefined },
  ]);
  assert.equal(
    composite,
    `看下这两份材料\n\n- [图片] screenshot-211548.png -> \`${IMG_1.path}\`\n- [文件] metrics.json (2.0 KB)`,
  );
});

test("rememberCopiedUserMessage + resolvePastedUserMessage restores exact body and attachments", () => {
  clearCopiedUserMessageHistory();

  const body = "哎呀，我觉得现在这种基于标签的分法貌似会让这个 UI 变得很复杂。";
  const plain = formatUserMessageCopyText(body, [IMG_1, IMG_2]);
  rememberCopiedUserMessage(plain, body, [IMG_1, IMG_2]);

  // Exact match (including CRLF normalization from Windows clipboards)
  const resolved = resolvePastedUserMessage(plain.replace(/\n/g, "\r\n"));
  assert.ok(resolved);
  assert.equal(resolved.content, body);
  assert.equal(resolved.attachments.length, 2);
  assert.equal(resolved.attachments[0].id, IMG_1.id);
  assert.equal(resolved.attachments[0].url, IMG_1.url);
  assert.equal(resolved.attachments[1].name, IMG_2.name);

  // Single file copy recorded as a message snapshot restores as attachment without text
  const singleFilePlain = formatUserMessageCopyText("", [FILE_1]);
  rememberCopiedUserMessage(singleFilePlain, "", [FILE_1]);
  const resolvedSingleFile = resolvePastedUserMessage(singleFilePlain);
  assert.ok(resolvedSingleFile);
  assert.equal(resolvedSingleFile.content, "");
  assert.equal(resolvedSingleFile.attachments.length, 1);
  assert.equal(resolvedSingleFile.attachments[0].id, FILE_1.id);

  // Unrelated clipboard text never matches
  assert.equal(resolvePastedUserMessage("普通的一段文字"), null);

  clearCopiedUserMessageHistory();
});

test("resolvePastedUserMessage keeps recent 16 snapshots in LRU order", () => {
  clearCopiedUserMessageHistory();

  for (let i = 0; i < 20; i += 1) {
    const content = `消息 #${i}`;
    const att: Attachment = { ...FILE_1, id: `att-lru-${String(i).padStart(4, "0")}`, path: undefined };
    const plain = formatUserMessageCopyText(content, [att]);
    rememberCopiedUserMessage(plain, content, [att]);
  }

  // Oldest evicted (index 0..3), newest 16 retained (index 4..19)
  assert.equal(
    resolvePastedUserMessage(formatUserMessageCopyText("消息 #0", [{ ...FILE_1, path: undefined }])),
    null,
  );
  const kept = resolvePastedUserMessage(
    formatUserMessageCopyText("消息 #19", [{ ...FILE_1, path: undefined }]),
  );
  assert.ok(kept);
  assert.equal(kept.content, "消息 #19");
  assert.equal(kept.attachments[0].id, "att-lru-0019");

  clearCopiedUserMessageHistory();
});

test("resolvePastedUserMessage falls back to parsing Clowder formatted attachment blocks across sessions/browsers", () => {
  clearCopiedUserMessageHistory();

  // Simulates pasting formatted text when localStorage cache is empty (e.g. different browser or copied from an earlier message)
  const rawCopied = [
    "哎呀，我觉得现在这种基于标签的分法貌似会让这个 UI 变得很复杂。",
    "",
    `- [图片] screenshot-211548.png -> \`${IMG_1.path}\``,
    `- [图片] screenshot-211609.png -> \`${IMG_2.path}\``,
  ].join("\n");

  const resolved = resolvePastedUserMessage(rawCopied);
  assert.ok(resolved);
  assert.equal(resolved.content, "哎呀，我觉得现在这种基于标签的分法貌似会让这个 UI 变得很复杂。");
  assert.equal(resolved.attachments.length, 2);
  assert.equal(resolved.attachments[0].url, IMG_1.url);
  assert.equal(resolved.attachments[0].name, "screenshot-211548.png");
  assert.equal(resolved.attachments[0].isImage, true);
  assert.equal(resolved.attachments[1].url, IMG_2.url);

  // Supports English labels, file metadata suffix, spaces/CJK in filename, Windows backslashes, and staging dir
  const winAndStaging = [
    "- [Image] 截图 (1).png -> `C:\\Users\\alice\\.clowder-l\\clowder.db.attachments\\topic_12345678\\att_87654321__截图 (1).png`",
    "- [File] report final.pdf (2.4 MB) -> `/home/alice/.clowder-l/clowder.db.attachments/staging/stg_12345678__report final.pdf`",
  ].join("\n");

  const resolvedWin = resolvePastedUserMessage(winAndStaging);
  assert.ok(resolvedWin);
  assert.equal(resolvedWin.content, "");
  assert.equal(resolvedWin.attachments.length, 2);
  assert.equal(resolvedWin.attachments[0].name, "截图 (1).png");
  assert.equal(resolvedWin.attachments[0].isImage, true);
  assert.equal(
    resolvedWin.attachments[0].url,
    "/api/v1/topics/topic_12345678/attachments/att_87654321",
  );
  assert.equal(resolvedWin.attachments[1].name, "report final.pdf");
  assert.equal(resolvedWin.attachments[1].isImage, false);
  assert.equal(resolvedWin.attachments[1].url, "/api/v1/attachments/stg_12345678");
});

test("resolvePastedUserMessage does not misclassify normal markdown lists, bare paths, or unsafe IDs", () => {
  clearCopiedUserMessageHistory();

  // Normal markdown bullet pointing to an arbitrary non-Clowder local file
  assert.equal(
    resolvePastedUserMessage("看看这张图\n\n- [图片] demo.png -> `/Users/me/Desktop/demo.png`"),
    null,
  );

  // Bare local attachment path copied via "Copy file path" without message snapshot
  assert.equal(resolvePastedUserMessage(IMG_1.path!), null);

  // Path traversal attempt inside attachment ID
  assert.equal(
    resolvePastedUserMessage(
      "- [图片] evil.png -> `/Users/me/.clowder-l/clowder.db.attachments/../etc/att_12345678__evil.png`",
    ),
    null,
  );
});

test("copyUserMessageToClipboard records snapshot when writing composite text", async () => {
  clearCopiedUserMessageHistory();

  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  let writtenText = "";
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      clipboard: {
        writeText: async (text: string) => {
          writtenText = text;
        },
      },
    },
  });

  try {
    const ok = await copyUserMessageToClipboard("帮我看图", [IMG_1, FILE_1]);
    assert.equal(ok, true);
    assert.ok(writtenText.includes("帮我看图"));
    assert.ok(writtenText.includes(IMG_1.name));

    const resolved = resolvePastedUserMessage(writtenText);
    assert.ok(resolved);
    assert.equal(resolved.content, "帮我看图");
    assert.deepEqual(
      resolved.attachments.map((a) => a.id),
      [IMG_1.id, FILE_1.id],
    );
  } finally {
    if (originalNavigator) {
      Object.defineProperty(globalThis, "navigator", originalNavigator);
    } else {
      delete (globalThis as { navigator?: unknown }).navigator;
    }
    clearCopiedUserMessageHistory();
  }
});

test("fetchAttachmentsAsFiles downloads reachable attachments with custom fetcher and falls back to local path", async () => {
  const customFetcher = async (url: string) => {
    if (url === IMG_1.url) {
      return new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { "Content-Type": "image/png" },
      });
    }
    return new Response(null, { status: 404 });
  };

  const res = await fetchAttachmentsAsFiles(
    [
      IMG_1,
      FILE_1,
      { ...IMG_2, url: undefined, path: "  /tmp/only-path.png  " },
      { ...IMG_2, url: undefined, path: undefined },
    ],
    customFetcher,
  );
  assert.equal(res.files.length, 1);
  assert.equal(res.files[0].name, "screenshot-211548.png");
  assert.equal(res.files[0].type, "image/png");
  assert.deepEqual(res.fallbackPaths, ["/tmp/metrics.json", "/tmp/only-path.png"]);
});
