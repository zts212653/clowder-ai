import assert from "node:assert/strict";
import test from "node:test";
import {
  workDocPreview,
  isOfficeDocument,
  resolveWorkFileKind as kind,
  resolveWorkVersionKind,
} from "../src/lib/workFileKind.ts";

const OFFICE = "application/vnd.openxmlformats-officedocument.";
const cases: Array<[string, string, string]> = [
  ["周报.docx", `${OFFICE}wordprocessingml.document`, "unsupported"], ["汇报.pptx", `${OFFICE}presentationml.presentation`, "unsupported"],
  ["明细.xlsx", `${OFFICE}spreadsheetml.sheet`, "unsupported"], ["资料.zip", "application/zip", "unsupported"],
  ["旧稿.doc", "application/msword", "unsupported"], ["report.docx", "text/plain", "unsupported"], ["unknown", "", "unsupported"],
  ["报告.pdf", "", "pdf"], ["file.txt", "application/pdf", "pdf"], ["legacy", "application/pdf; name=x.pdf", "pdf"],
];
test("binary, office, archive and PDF files never fall back to text", () => {
  for (const [name, mime, want] of cases) assert.equal(kind(name, mime, false), want, name);
});
test("a matched content provider wins before pdf and text", () => {
  assert.equal(kind("周报.docx", `${OFFICE}wordprocessingml.document`, true), "content_provider");
  assert.equal(kind("说明.md", "text/markdown", true), "content_provider");
  assert.equal(kind("报告.pdf", "application/pdf", true), "content_provider");
});

test("plain text, markdown and MIME text/* stay readable without a provider", () => {
  for (const name of ["notes.txt", "table.csv", "app.ts", "config.json", "page.html", "icon.svg", "main.go", "run.sh", "app.log"])
    assert.equal(kind(name, "", false), "text", name);
  for (const name of ["notes.md", "notes.markdown"]) assert.equal(kind(name, "", false), "markdown", name);
  assert.equal(kind("notes.txt", "text/markdown; charset=utf-8", false), "markdown");
  assert.equal(kind("notes.txt", "text/plain", false), "text");
  assert.equal(kind("README", "text/plain; charset=utf-8", false), "text");
  assert.equal(kind("README", "", false), "unsupported");
});
test("paths, casing and conflicting metadata stay consistent", () => {
  for (const [name, mime, want] of [
    ["docs/README.MD", "", "markdown"], ["C:\\work\\report.JSON", "", "text"], ["icon.SVG", "image/svg+xml", "text"],
    ["图标.png", "image/png", "unsupported"], ["", "", "unsupported"], [undefined, undefined, "unsupported"],
  ] as const) assert.equal(kind(name, mime, false), want, name);
});

test("Office fallback offers plugin settings for current and legacy formats only", () => {
  for (const ext of ["doc", "DOCX", "xls", "XLSX", "ppt", "PPTX"]) {
    assert.ok(isOfficeDocument("材料." + ext));
  }
  for (const name of ["文档.pdf", "归档.zip", "docx", "file.docx.exe", "目录.ppt/photo.jpg"]) {
    assert.equal(isOfficeDocument(name), false);
  }
});

test("document cards preserve old paragraphs and separate multiline excerpts", () => {
  assert.deepEqual(workDocPreview("a.md", "", " 标题\n\n正文\n结尾 "), { lead: "标题", body: "正文\n结尾", kind: "markdown" });
  assert.deepEqual(workDocPreview("a.md", "", "旧摘要"), { lead: "", body: "旧摘要", kind: "markdown" });
  for (const name of ["a.log", "a.txt", "a.json"]) {
    const body = "17:03 [info]\n**原文**";
    assert.deepEqual(workDocPreview(name, "", body), { lead: "", body, kind: "text" });
  }
  assert.equal(workDocPreview("a.zip", "text/plain", "binary").body, "");
  assert.equal(workDocPreview("a.md", "", "  ").body, "");
  assert.deepEqual(workDocPreview("a.pdf", "", "binary"), { lead: "", body: "", kind: "pdf" });
});

test("resolveWorkVersionKind uses version file metadata instead of mutable work.kind", () => {
  for (const [name, mime] of [
    ["evil.xhtml", "application/xhtml+xml"],
    ["evil.xhtml", "text/html"],
    ["feed.xml", "text/xml"],
    ["style.xsl", "application/xslt+xml"],
    ["page.shtml", "text/html"],
    ["vector.svgz", "image/svg+xml"],
    ["board.html", "application/xhtml+xml"],
    ["notes.md", "text/markdown"],
    ["blob.bin", "application/octet-stream"],
  ] as const) {
    assert.equal(resolveWorkVersionKind(name, mime, "html"), "doc", `${name} (${mime})`);
  }
  assert.equal(resolveWorkVersionKind("evil.svg", "image/svg+xml", "html"), "image");
  assert.equal(resolveWorkVersionKind("shot.png", "image/png", "html"), "image");
  assert.equal(resolveWorkVersionKind("demo.mp4", "video/mp4", "html"), "media");
  assert.equal(resolveWorkVersionKind("board.html", "text/html; charset=utf-8", "doc"), "html");
  assert.equal(resolveWorkVersionKind("board.htm", "", "image"), "html");
  assert.equal(resolveWorkVersionKind("dashboard", "text/html; charset=utf-8", "doc"), "html");
  assert.equal(resolveWorkVersionKind("", "", "html"), "html");
});
