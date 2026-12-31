import assert from "node:assert/strict";
import test from "node:test";
import {
  classifyFileVisualKind,
  extractStandaloneLocalFileRefs,
  formatComposerSubmitContent,
  formatFileExtLabel,
  normalizeLocalPathInput,
} from "../src/lib/localFileBlocks.ts";
import {
  getTopicDraft,
  mergeRestoredDraft,
  resetDraftStoreForTest,
  updateTopicDraft,
  type DraftAttachment,
} from "../src/lib/draftStore.ts";

test("classifyFileVisualKind and formatFileExtLabel cover common file categories and folders", () => {
  assert.equal(classifyFileVisualKind("架构方案.pdf"), "pdf");
  assert.equal(classifyFileVisualKind("metrics.csv"), "sheet");
  assert.equal(classifyFileVisualKind("composerDrag.ts"), "code");
  assert.equal(classifyFileVisualKind("stickers.zip"), "zip");
  assert.equal(classifyFileVisualKind("notes.md"), "doc");
  assert.equal(classifyFileVisualKind("冰美式.png"), "img");
  assert.equal(classifyFileVisualKind("friends", true), "dir");
  assert.equal(classifyFileVisualKind("README"), "file");

  assert.equal(formatFileExtLabel("架构方案.pdf"), "PDF");
  assert.equal(formatFileExtLabel("friends/", true), "文件夹");
  assert.equal(formatFileExtLabel("Makefile"), "文件");
});

test("formatComposerSubmitContent and extractStandaloneLocalFileRefs round-trip cleanly without breaking inline refs", () => {
  const localItems = [
    normalizeLocalPathInput({ path: "/Users/demo/Downloads/架构方案.pdf", size: 1024 })!,
    normalizeLocalPathInput({ path: "C:\\Users\\demo\\冰美式.png" })!,
    normalizeLocalPathInput({ path: "/Users/demo/repo/internal/friends", isDir: true })!,
  ];
  assert.equal(localItems[1].isImage, true);
  assert.equal(localItems[2].isDir, true);
  assert.equal(localItems[2].path, "/Users/demo/repo/internal/friends/");

  // Pure file message -> empty remainingContent, all 3 files extracted.
  const pureWire = formatComposerSubmitContent("", localItems);
  const pureParsed = extractStandaloneLocalFileRefs(pureWire);
  assert.equal(pureParsed.remainingContent, "");
  assert.deepEqual(
    pureParsed.localFiles.map((f) => [f.name, f.isDir, f.isImage]),
    [
      ["架构方案.pdf", false, false],
      ["冰美式.png", false, true],
      ["friends/", true, false],
    ],
  );

  // Text with inline code ref + trailing pasted files -> prose & inline ref stay intact.
  const prose = "帮我看下 `groups.go:486` 的上传分支，对照下面几个文件：";
  const mixedWire = formatComposerSubmitContent(prose, localItems.slice(0, 2));
  const mixedParsed = extractStandaloneLocalFileRefs(mixedWire);
  assert.equal(mixedParsed.remainingContent, prose);
  assert.equal(mixedParsed.localFiles.length, 2);
});

test("extractStandaloneLocalFileRefs ignores inline prose paths, line refs, relative names, and fenced code blocks", () => {
  const cases = [
    "把 `/Users/demo/Downloads/架构方案.pdf` 发给我",
    "`/Users/demo/repo/server.go:42`",
    "`DESIGN.md`",
    "```\n`/Users/demo/Downloads/架构方案.pdf`\n```",
    "看看这个：\n```sh\n`/Users/demo/Downloads/架构方案.pdf`\n",
  ];
  for (const input of cases) {
    const out = extractStandaloneLocalFileRefs(input);
    assert.equal(out.localFiles.length, 0, `should not extract from: ${input}`);
    assert.equal(out.remainingContent, input);
  }
});

test("draftStore persists and deduplicates zero-copy localPath attachments", () => {
  resetDraftStoreForTest();
  const localAtt: DraftAttachment = {
    localId: "loc-1",
    name: "架构方案.pdf",
    size: 2048,
    mimeType: "application/octet-stream",
    isImage: false,
    isText: false,
    status: "ready",
    localPath: { path: "/Users/demo/Downloads/架构方案.pdf" },
  };
  updateTopicDraft("t-local-blocks", { text: "", attachments: [localAtt] });
  assert.equal(getTopicDraft("t-local-blocks").attachments[0]?.localPath?.path, localAtt.localPath?.path);

  const merged = mergeRestoredDraft(
    { text: "", attachments: [localAtt] },
    { text: "补充说明", attachments: [{ ...localAtt, localId: "loc-2" }] },
  );
  assert.equal(merged.attachments.length, 1);
  assert.equal(merged.text, "补充说明");
  resetDraftStoreForTest();
});
