import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  isNonTestSource,
  scanSemanticReviewDelta,
  evaluateSemanticReviewWarning,
  scanOversizedNativeFiles,
  formatOversizedNativeFindings,
  SENSITIVE_BOUNDARY_SUBSYSTEMS,
} from "./review_warn.mjs";
import { measureEntryBundle, evaluateBundleBudget } from "./bundle_budget.mjs";

function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
}

function initTempGitRepo(t, initialFiles) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clowder-health-scripts-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync("git", args, {
      cwd: dir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
    });
  git("init", "-b", "main");
  writeFiles(dir, initialFiles);
  git("add", ".");
  git("commit", "-m", "base");
  return { dir, git };
}

test("isNonTestSource classifies Go/Web/Android/HarmonyOS main sources symmetrically against tests", () => {
  const cases = [
    ["internal/relay/daemon.go", true],
    ["web/src/App.tsx", true],
    ["scripts/health/review_warn.mjs", true],
    ["android/app/src/main/java/ai/clowder/app/MainActivity.kt", true],
    ["android/app/src/main/res/xml/network_security_config.xml", true],
    ["android/app/src/main/AndroidManifest.xml", true],
    ["harmonyos/entry/src/main/ets/Phone.ets", true],
    ["harmonyos/entry/src/main/ets/pages/Index.ets", true],
    ["harmonyos/entry/src/main/cpp/bridge.cpp", true],
    ["harmonyos/entry/src/main/resources/rawfile/work-frame.html", true],
    ["harmonyos/entry/src/main/module.json5", true],
    ["harmonyos/entry/src/main/resources/rawfile/web/index.html", false],
    ["harmonyos/entry/src/main/resources/rawfile/icon.png", false],
    ["harmonyos/AppScope/app.json5", false],
    ["internal/relay/daemon_test.go", false],
    ["web/tests/app.test.ts", false],
    ["android/app/src/test/java/ai/clowder/app/ShellBoundaryTest.kt", false],
    ["harmonyos/routes.test.mjs", false],
    ["harmonyos/tests/work_frame.py", false],
    ["harmonyos/entry/src/test/ets/Phone.test.ets", false],
    ["harmonyos/entry/src/ohosTest/ets/Ability.ets", false],
    ["harmonyos/oh_modules/pkg/index.ets", false],
    ["harmonyos/.hvigor/cache/gen.ets", false],
    ["docs/ADR.md", false],
  ];
  for (const [rel, want] of cases) {
    assert.equal(isNonTestSource(rel), want, rel);
  }
});

test("evaluateSemanticReviewWarning distinguishes soft advisories from hardBlocks", () => {
  const baseDelta = {
    baseRef: "main", baseCommit: "abc", changedFileCount: 1,
    addedBizLoc: 20, deletedBizLoc: 0, netBizLoc: 20, testAdd: 10, testNetLoc: 10,
    addedRoutes: [], addedTables: [], adrDocs: [], topSubsystems: [], sensitiveSubsystems: [],
    topTestFiles: [], recentNearCap: [],
  };
  assert.equal(evaluateSemanticReviewWarning(baseDelta), null);

  const sens = evaluateSemanticReviewWarning({
    ...baseDelta, netBizLoc: 160, sensitiveSubsystems: [{ name: "internal/relay", net: 160 }],
  });
  assert.ok(sens);
  assert.deepEqual(sens.details.hardBlocks, []);
  assert.match(sens.message, /internal\/relay \+160/);

  const bloat = evaluateSemanticReviewWarning({
    ...baseDelta, netBizLoc: 50, testAdd: 300, testNetLoc: 260,
    topTestFiles: [{ file: "internal/server/foo_test.go", net: 260 }],
  });
  assert.ok(bloat);
  assert.deepEqual(bloat.details.hardBlocks, ["test-bloat"]);

  const nearCap = evaluateSemanticReviewWarning({
    ...baseDelta, netBizLoc: 650, topSubsystems: [{ name: "internal/relay", net: 650 }],
    recentNearCap: [{ hash: "1111111", netBizLoc: 640, topSubsystem: "internal/relay" }],
  });
  assert.ok(nearCap);
  assert.deepEqual(nearCap.details.hardBlocks, ["near-cap-split"]);
});

test("scanSemanticReviewDelta detects routes, SQLite tables, Android/HarmonyOS main/test, sensitive boundaries, and near-cap split", (t) => {
  const { dir, git } = initTempGitRepo(t, {
    "internal/server/routes.go": 'package server\nfunc r() { _ = "GET /api/v1/health" }\n',
    "internal/store/schema.go": "package store\nconst s = `CREATE TABLE topics (id TEXT);`\n",
    "android/app/src/main/java/A.kt": "class A\n",
    "harmonyos/entry/src/main/ets/Phone.ets": "export class Phone {}\n",
  });
  // Seed one near-cap commit on main so a same-subsystem near-cap branch triggers near-cap-split.
  writeFiles(dir, { "internal/relay/base.go": "package relay\n" + "// line\n".repeat(610) });
  git("add", ".");
  git("commit", "-m", "feat(relay): near-cap base");

  git("checkout", "-b", "feat/test");
  writeFiles(dir, {
    "internal/server/routes.go": 'package server\nfunc r() { _ = "GET /api/v1/health"; _ = "POST /api/v1/a"; _ = "DELETE /api/v1/b" }\n',
    "internal/store/schema.go": "package store\nconst s = `-- CREATE TABLE fake_comment (id TEXT);\nCREATE TABLE topics (id TEXT);\nCREATE TABLE IF NOT EXISTS items (id TEXT);`\n",
    "internal/relay/ext.go": "package relay\n" + "// line\n".repeat(440),
    "android/app/src/main/java/A.kt": "class A {\n" + "  val x = 1\n".repeat(160) + "}\n",
    "cmd/clowder-desktop/tray_popover_darwin.m": "// m\n".repeat(160),
    "android/app/src/test/java/ATest.kt": "class ATest {\n" + "  fun t() {}\n".repeat(30) + "}\n",
    "docs/ADR.md": "# ADR\n",
  });

  const delta = scanSemanticReviewDelta(dir, { baseRef: "main" });
  assert.ok(delta);
  assert.deepEqual(delta.addedRoutes, ["DELETE /api/v1/b", "POST /api/v1/a"]);
  assert.deepEqual(delta.addedTables, ["items"]);
  assert.deepEqual(delta.adrDocs, ["docs/ADR.md"]);
  assert.equal(delta.testNetLoc, 32);
  assert.ok(delta.sensitiveSubsystems.some((s) => s.name === "internal/relay" && s.net >= 440));
  assert.ok(delta.sensitiveSubsystems.some((s) => s.name === "android" && s.net >= 160));
  assert.ok(delta.sensitiveSubsystems.some((s) => s.name === "cmd/clowder-desktop" && s.net >= 160));
  assert.ok(SENSITIVE_BOUNDARY_SUBSYSTEMS.has("harmonyos"));
  assert.ok(SENSITIVE_BOUNDARY_SUBSYSTEMS.has("cmd/clowder-desktop"));
  const warn = evaluateSemanticReviewWarning(delta);
  assert.ok(warn);
  assert.ok(warn.details.hardBlocks.includes("near-cap-split"));

  // HarmonyOS PR (~193 biz LOC + ~275 test LOC) counts biz LOC accurately and does not trip test-bloat.
  git("reset", "--hard", "main");
  git("clean", "-fd");
  writeFiles(dir, {
    "harmonyos/entry/src/main/ets/Phone.ets": "export class Phone {\n" + "  x = 1;\n".repeat(176) + "}\n",
    "harmonyos/entry/src/main/resources/rawfile/work-frame.html": "<!doctype html>\n".repeat(16),
    "harmonyos/routes.test.mjs": "// t\n".repeat(75),
    "harmonyos/tests/work_frame.py": "# t\n".repeat(200),
  });
  const harmonyDelta = scanSemanticReviewDelta(dir, { baseRef: "main" });
  assert.equal(harmonyDelta.netBizLoc, 193);
  assert.equal(harmonyDelta.testNetLoc, 275);
  assert.ok(harmonyDelta.sensitiveSubsystems.some((s) => s.name === "harmonyos" && s.net === 193));
  const harmonyWarn = evaluateSemanticReviewWarning(harmonyDelta);
  assert.ok(harmonyWarn);
  assert.deepEqual(harmonyWarn.details.hardBlocks, []);
  assert.match(harmonyWarn.message, /harmonyos \+193/);

  // Sensitive desktop shell change alone stays a soft advisory (no hardBlocks).
  const desktopOnly = evaluateSemanticReviewWarning({
    baseRef: "main", baseCommit: "abc", changedFileCount: 1,
    addedBizLoc: 160, deletedBizLoc: 0, netBizLoc: 160, testAdd: 0, testNetLoc: 0,
    addedRoutes: [], addedTables: [], adrDocs: [],
    topSubsystems: [{ name: "cmd/clowder-desktop", net: 160 }],
    sensitiveSubsystems: [{ name: "cmd/clowder-desktop", net: 160 }],
    topTestFiles: [], recentNearCap: [], oversizedNativeFiles: [],
  });
  assert.ok(desktopOnly);
  assert.deepEqual(desktopOnly.details.hardBlocks, []);
  assert.match(desktopOnly.message, /cmd\/clowder-desktop \+160/);
});

test("bundle_budget measures entry assets and enforces JS/CSS gzip limits", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clowder-bundle-budget-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  writeFiles(dir, {
    "index.html": '<!doctype html><script type="module" src="/assets/index.js"></script><link rel="stylesheet" href="./assets/index.css">',
    "assets/index.js": "console.log('hello');\n".repeat(100),
    "assets/index.css": "body { color: #111; }\n".repeat(100),
  });
  const m = measureEntryBundle(dir);
  assert.equal(m.entryFiles.length, 2);
  assert.equal(evaluateBundleBudget(m, { maxEntryJsGzipKB: 50, maxEntryCssGzipKB: 50 }).passed, true);
  const over = evaluateBundleBudget(m, { maxEntryJsGzipKB: 0.01, maxEntryCssGzipKB: 0.01 });
  assert.equal(over.passed, false);
  assert.equal(over.violations.length, 2);
  assert.equal(evaluateBundleBudget({ entryFiles: [], entryJsGzipKB: 0, entryCssGzipKB: 0 }, {}).passed, false);
});

test("scanOversizedNativeFiles enforces 800 LOC and 32 KB limits across all repo native production sources", (t) => {
  const { dir, git } = initTempGitRepo(t, {
    ".catscoop.ratchet.json": JSON.stringify({ limits: { newFileMaxLoc: 800, newFileMaxKB: 32 } }),
    "android/app/src/main/java/ai/clowder/app/Ok.kt": "class Ok\n".repeat(800),
    "harmonyos/entry/src/main/ets/Ok.ets": "// ok\n".repeat(800),
    "cmd/clowder-desktop/ok_darwin.m": "// ok\n".repeat(800),
    "android/app/src/test/java/ai/clowder/app/BigTest.kt": "// test\n".repeat(950),
    "android/app/src/androidTest/java/ai/clowder/app/UiTest.kt": "// androidTest\n".repeat(950),
    "harmonyos/entry/src/ohosTest/ets/UiTest.ets": "// ohosTest\n".repeat(950),
    "harmonyos/oh_modules/pkg/Gen.ets": "// oh_modules\n".repeat(950),
    "harmonyos/.hvigor/cache/Gen.ets": "// hvigor\n".repeat(950),
    "cmd/clowder-desktop/tray_popover_darwin_test.m": "// native test\n".repeat(950),
    "android/app/build/generated/Gen.kt": "// gen\n".repeat(950),
    "vendor/lib/big.c": "// vendor\n".repeat(950),
    "ios/DerivedData/Gen.swift": "// derived\n".repeat(950),
  });
  assert.deepEqual(scanOversizedNativeFiles(dir), []);

  // Exceeding 800 LOC or 32 KB in any production native language (.kt/.java/.ets/.m/.mm/.c/.cc/.cpp/.h/.hpp/.swift) is flagged.
  writeFiles(dir, {
    "android/app/src/main/java/ai/clowder/app/TooLong.kt": "// line\n".repeat(801),
    "android/app/src/main/java/ai/clowder/app/TooLong.java": "// line\n".repeat(801),
    "harmonyos/entry/src/main/ets/TooLong.ets": "// line\n".repeat(801),
    "cmd/clowder-desktop/tray_popover_darwin.m": "// line\n".repeat(801),
    "cmd/clowder-desktop/helper_darwin.h": `static const char *S = "${"a".repeat(33 * 1024)}";\n`,
    "native/bridge.mm": "// line\n".repeat(801),
    "native/core.cpp": "// line\n".repeat(801),
    "ios/App/Tray.swift": "// line\n".repeat(801),
  });
  const wsViolations = scanOversizedNativeFiles(dir);
  assert.deepEqual(wsViolations.map((v) => v.file), [
    "android/app/src/main/java/ai/clowder/app/TooLong.java",
    "android/app/src/main/java/ai/clowder/app/TooLong.kt",
    "cmd/clowder-desktop/helper_darwin.h",
    "cmd/clowder-desktop/tray_popover_darwin.m",
    "harmonyos/entry/src/main/ets/TooLong.ets",
    "ios/App/Tray.swift",
    "native/bridge.mm",
    "native/core.cpp",
  ]);
  assert.match(formatOversizedNativeFindings(wsViolations), /tray_popover_darwin\.m \(801\/800 LOC/);
  assert.match(formatOversizedNativeFindings(wsViolations), /helper_darwin\.h .*33\.0\/32 KB/);

  // Historical commit scan catches committed monoliths and surfaces in semantic review warnings.
  git("checkout", "-b", "feat/monolith");
  git("add", ".");
  git("commit", "-m", "add oversized native sources");
  const headSha = git("rev-parse", "HEAD").trim();
  assert.equal(scanOversizedNativeFiles(dir, { commit: headSha }).length, 8);
  const delta = scanSemanticReviewDelta(dir, { baseRef: "main", headRef: headSha });
  assert.equal(delta.oversizedNativeFiles.length, 8);
  const warn = evaluateSemanticReviewWarning(delta);
  assert.ok(warn);
  assert.match(warn.message, /tray_popover_darwin\.m/);
});
