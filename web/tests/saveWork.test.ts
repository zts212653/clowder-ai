import assert from "node:assert/strict";
import test from "node:test";
import { canSaveSource, previewFileName, publishError } from "../src/lib/saveWork.ts";

test("save action accepts local previews and excludes works and remote images", () => {
  const origin = "http://localhost:3030";
  for (const src of ["/api/v1/topics/t/file", "data:image/png;base64,AA==", "blob:" + origin + "/id"])
    assert.ok(canSaveSource(src, origin));
  for (const src of ["https://example.org/test.jpg", "//remote/img", "/api/v1/works/id/versions/1/raw"])
    assert.equal(canSaveSource(src, origin), false);
});

test("preview names keep extensions or infer them from the content type", () => {
  assert.equal(previewFileName("dir/test.JPG", "image/jpeg"), "test.JPG");
  assert.equal(previewFileName("图", "image/svg+xml"), "图.svg");
  assert.equal(previewFileName("设计", "text/html"), "设计.html");
  assert.equal(previewFileName("file.docx", "application/octet-stream"), "file.docx");
});

test("publication failures keep HTTP status and useful server details", () => {
  assert.equal(publishError(413, "too large"), "HTTP 413 too large");
  assert.equal(publishError(502, "<html>bad gateway</html>"), "HTTP 502");
  assert.equal(publishError(400, JSON.stringify({error:"invalid file"})), "HTTP 400 invalid file");
});
