import assert from "node:assert/strict";
import test from "node:test";
import {
  getVideoSaveWorkLimitKind,
  LAN_MAX_VIDEO_DOWNLOAD_BYTES,
  MAX_WORK_VIDEO_BYTES,
  REMOTE_TUNNEL_MAX_VIDEO_BYTES,
} from "../src/lib/fileRef.ts";
import { canSaveSource, parsePublishErrorCode, previewFileName, publishError } from "../src/lib/saveWork.ts";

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
  assert.equal(parsePublishErrorCode(JSON.stringify({ code: "not_found" })), "not_found");
  assert.match(publishError(507, JSON.stringify({ code: "insufficient_storage" })), /磁盘|space/i);
  assert.match(publishError(404, JSON.stringify({ code: "not_found" })), /不存在|not found/i);
  assert.match(publishError(403, JSON.stringify({ code: "permission_denied" })), /权限|permission/i);
  assert.match(publishError(413, JSON.stringify({ code: "file_too_large" })), /容量|limit/i);
});

test("video save limit disables LAN videos over 64 MiB while keeping local 1 GiB and remote 8 MiB rules", () => {
  assert.equal(getVideoSaveWorkLimitKind("video", LAN_MAX_VIDEO_DOWNLOAD_BYTES, false, false), null);
  assert.equal(getVideoSaveWorkLimitKind("video", LAN_MAX_VIDEO_DOWNLOAD_BYTES + 1, false, false), "lan_oversized");
  assert.equal(getVideoSaveWorkLimitKind("video", 102 * 1024 * 1024, false, true), null);
  assert.equal(getVideoSaveWorkLimitKind("video", MAX_WORK_VIDEO_BYTES + 1, false, true), "work_oversized");
  assert.equal(getVideoSaveWorkLimitKind("video", REMOTE_TUNNEL_MAX_VIDEO_BYTES + 1, true, false), "remote_oversized");
  assert.equal(getVideoSaveWorkLimitKind("image", MAX_WORK_VIDEO_BYTES + 1, false, false), null);
});
