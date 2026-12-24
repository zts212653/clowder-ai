import assert from "node:assert/strict";
import test from "node:test";
import { describeFilePreviewError } from "../src/lib/fileRef.ts";

test("describeFilePreviewError maps remote_video_too_large without leaking misleading size numbers", () => {
  const res = describeFilePreviewError({ code: "remote_video_too_large", message: "video too large" }, "zh");
  assert.match(res.title, /远程预览/);
  assert.match(res.subtitle, /远程连接/);
  assert.doesNotMatch(res.subtitle, /15\s*MB/i);
});

test("describeFilePreviewError maps request_too_large and HTTP 413 messages", () => {
  const byCode = describeFilePreviewError({ code: "request_too_large", message: "rejected" }, "zh");
  assert.match(byCode.title, /过大/);

  const byMsg = describeFilePreviewError({ message: "413 file too large" }, "en");
  assert.match(byMsg.title, /too large/i);
});
