import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const HOST_FILES = [
  "src/ui/PluginViewFrame.tsx",
  "src/lib/activePlugins.ts",
];

const FORBIDDEN_FORMAT_PATTERNS: { name: string; re: RegExp }[] = [
  { name: "specific document extension literal", re: /["'`][^"'`]*\.(docx|doc|xlsx|xls|pptx|ppt|pdf)\b/i },
  { name: "Office/Word/PDF MIME literal", re: /(officedocument|msword|ms-excel|ms-powerpoint|application\/pdf)/i },
];

test("generic plugin host layer must not hardcode specific document extensions or MIME types", () => {
  for (const rel of HOST_FILES) {
    const abs = path.join(WEB_ROOT, rel);
    const src = fs.readFileSync(abs, "utf8");
    for (const { name, re } of FORBIDDEN_FORMAT_PATTERNS) {
      assert.equal(
        re.test(src),
        false,
        `${rel} must remain format-agnostic (found ${name}); declare capabilities in contentProviders manifest instead`,
      );
    }
  }
});
