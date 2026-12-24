import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { findStalePrereleases, formatStalePrereleaseError } from "./gen-changelog.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT_PATH = path.join(__dirname, "gen-changelog.mjs");

function withTempChangelog(entries, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clowder-changelog-test-"));
  const fp = path.join(dir, "changelog.json");
  fs.writeFileSync(fp, JSON.stringify(entries, null, 2), "utf8");
  try {
    return fn(fp);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("findStalePrereleases flags unmerged beta entries for a promoted stable version", () => {
  const releases = [
    { version: "2.0.51", date: "2026-12-24", items: [{ category: "fix", text: "汇总修复" }] },
    { version: "2.0.51-beta.2", date: "2026-12-23", items: [{ category: "fix", text: "二修" }] },
    { version: "2.0.51-beta.1", date: "2026-12-22", items: [{ category: "feature", text: "尝鲜" }] },
    { version: "2.0.50", date: "2026-12-21", items: [{ category: "fix", text: "旧版" }] },
  ];
  const stale = findStalePrereleases(releases);
  assert.deepEqual(stale, [
    { base: "2.0.51", version: "2.0.51-beta.2" },
    { base: "2.0.51", version: "2.0.51-beta.1" },
  ]);
  assert.match(formatStalePrereleaseError(stale), /2\.0\.51 <- \[2\.0\.51-beta\.2, 2\.0\.51-beta\.1\]/);
});

test("findStalePrereleases allows active beta entries before stable release exists", () => {
  const releases = [
    { version: "2.0.51-beta.2", date: "2026-12-23", items: [{ category: "fix", text: "二修" }] },
    { version: "2.0.51-beta.1", date: "2026-12-22", items: [{ category: "feature", text: "尝鲜" }] },
    { version: "2.0.50", date: "2026-12-21", items: [{ category: "fix", text: "旧版" }] },
  ];
  assert.deepEqual(findStalePrereleases(releases), []);
  // When targeting stable v2.0.51 directly, stale betas for 2.0.51 are detected.
  assert.equal(findStalePrereleases(releases, "v2.0.51").length, 2);
});

test("gen-changelog CLI rejects stale beta entries on --check and --strict stable release", () => {
  withTempChangelog(
    [
      { version: "2.0.51", date: "2026-12-24", items: [{ category: "fix", text: "正式版汇总" }] },
      { version: "2.0.51-beta.1", date: "2026-12-22", items: [{ category: "fix", text: "内测版" }] },
    ],
    (fp) => {
      assert.throws(
        () => execFileSync(process.execPath, [SCRIPT_PATH, "--check", "--file", fp], { stdio: "pipe" }),
        /unmerged prerelease entries/i,
      );
      assert.throws(
        () =>
          execFileSync(
            process.execPath,
            [SCRIPT_PATH, "--release-notes", "v2.0.51", "--strict", "--file", fp],
            { stdio: "pipe" },
          ),
        /unmerged prerelease entries/i,
      );
    },
  );
});

test("gen-changelog CLI allows active beta series and clean promoted stable release", () => {
  withTempChangelog(
    [
      { version: "2.0.51-beta.2", date: "2026-12-23", items: [{ category: "fix", text: "修复内测问题" }] },
      { version: "2.0.51-beta.1", date: "2026-12-22", items: [{ category: "feature", text: "新增体验" }] },
      { version: "2.0.50", date: "2026-12-21", items: [{ category: "fix", text: "旧版" }] },
    ],
    (fp) => {
      const checkOut = execFileSync(process.execPath, [SCRIPT_PATH, "--check", "--file", fp], {
        encoding: "utf8",
      });
      assert.match(checkOut, /changelog\.json valid/);
      const notesOut = execFileSync(
        process.execPath,
        [SCRIPT_PATH, "--release-notes", "v2.0.51-beta.2", "--strict", "--file", fp],
        { encoding: "utf8" },
      );
      assert.match(notesOut, /Beta 预发布版/);
      assert.match(notesOut, /修复内测问题/);
    },
  );
});
