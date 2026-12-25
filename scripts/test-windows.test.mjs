import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const repoRoot = path.resolve(import.meta.dirname, "..");
const scriptSrc = path.join(repoRoot, "scripts", "test-windows.sh");

function runGit(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function writeFile(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, "utf8");
}

function initTempRepo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clowder-test-windows-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  runGit(dir, ["init", "-b", "main"]);
  runGit(dir, ["config", "user.name", "Test"]);
  runGit(dir, ["config", "user.email", "test@example.com"]);

  writeFile(dir, "go.mod", "module example.com/demo\n\ngo 1.24\n");
  writeFile(dir, "go.sum", "");
  writeFile(dir, "changelog_embed.go", "package demo\n");
  writeFile(dir, "cmd/clowder/main.go", "package main\nfunc main() {}\n");
  writeFile(dir, "cmd/clowder-desktop/main.go", "package main\nfunc main() {}\n");
  writeFile(dir, "internal/a/keep.go", "package a\n");
  writeFile(dir, "internal/a/moved.go", "package a\nfunc Moved() int { return 1 }\n");
  writeFile(dir, "internal/b/keep.go", "package b\n");
  writeFile(dir, "scripts/health/scan.go", "package main\nfunc main() {}\n");
  writeFile(dir, "scripts/test-windows.sh", fs.readFileSync(scriptSrc, "utf8"));
  fs.chmodSync(path.join(dir, "scripts", "test-windows.sh"), 0o755);

  runGit(dir, ["add", "-A"]);
  runGit(dir, ["commit", "-m", "init"]);
  runGit(dir, ["checkout", "-b", "feat"]);
  return dir;
}

function runDryChanged(cwd, extraArgs = []) {
  return spawnSync("bash", ["scripts/test-windows.sh", "--changed", "--dry-run", ...extraArgs], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, WIN_TEST_HOST: "dummy-win", WIN_TEST_JUMP: "" },
  });
}

function listArchivedFiles(cwd) {
  const out = runGit(cwd, [
    "ls-files",
    "-co",
    "--exclude-standard",
    "--",
    "go.mod",
    "go.sum",
    ":(top,glob)*.go",
    "changelog.json",
    "cmd",
    "internal",
    "scripts",
    "web/public",
    "build/desktop/windows",
  ]);
  return new Set(out.split(/\r?\n/).filter(Boolean));
}

test("test-windows.sh --changed selects both source and destination packages on R100 rename", (t) => {
  const dir = initTempRepo(t);
  runGit(dir, ["mv", "internal/a/moved.go", "internal/b/moved.go"]);
  runGit(dir, ["commit", "-m", "move file across packages"]);

  const res = runDryChanged(dir);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /go test -trimpath -count=1 \.\/internal\/a \.\/internal\/b\b/);
});

test("test-windows.sh --changed preserves explicit cmd/clowder-desktop when go.mod also changes", (t) => {
  const dir = initTempRepo(t);
  writeFile(dir, "go.mod", "module example.com/demo\n\ngo 1.24\n// touched\n");
  writeFile(dir, "cmd/clowder-desktop/main.go", "package main\n// touched\nfunc main() {}\n");

  const res = runDryChanged(dir);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /go test -trimpath -count=1 \.\/cmd\/clowder \.\/cmd\/clowder-desktop \.\/internal\/\.\.\./);
});

test("test-windows.sh --changed covers scripts/*.go and new root *.go consistently with archive scope", (t) => {
  const dir = initTempRepo(t);
  writeFile(dir, "scripts/health/scan.go", "package main\n// updated\nfunc main() {}\n");
  writeFile(dir, "extra_root.go", "package demo\n");

  const res = runDryChanged(dir);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /go test -trimpath -count=1 \. \.\/scripts\/health\b/);

  const archived = listArchivedFiles(dir);
  assert.ok(archived.has("extra_root.go"), "archive must include new root .go files");
  assert.ok(archived.has("scripts/health/scan.go"), "archive must include scripts/health/scan.go");
});

test("test-windows.sh respects explicit -trimpath and -count flags without duplicating them", (t) => {
  const dir = initTempRepo(t);
  writeFile(dir, "internal/a/keep.go", "package a\n// touched\n");

  const res = runDryChanged(dir, ["-trimpath=false", "-count=2"]);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /go test -trimpath=false -count=2 \.\/internal\/a\b/);
  assert.equal((res.stdout.match(/-trimpath/g) || []).length, 1);
  assert.equal((res.stdout.match(/-count/g) || []).length, 1);
});

test("test-windows.sh --changed selects Windows web tests on web edits, skips non-code edits, and rejects invalid --base", (t) => {
  const dir = initTempRepo(t);
  writeFile(dir, "web/tests/sample.test.ts", "export const x = 1;\n");

  const webRes = runDryChanged(dir);
  assert.equal(webRes.status, 0, webRes.stderr);
  assert.match(webRes.stdout, /Selected native Windows web tests \(1 web file\(s\) changed/);
  assert.match(webRes.stdout, /run_vet=0 run_build=0 run_web=1 \(go test skipped\)/);

  const webSkipRes = runDryChanged(dir, ["--no-web"]);
  assert.equal(webSkipRes.status, 0, webSkipRes.stderr);
  assert.match(webSkipRes.stdout, /No Go packages or web files changed/);

  const badBase = runDryChanged(dir, ["--base", "nonexistent-ref-xyz"]);
  assert.equal(badBase.status, 2);
  assert.match(badBase.stderr, /does not resolve to a valid git commit/);
});

test("test-windows.sh full default mode aligns with CI (vet + desktop pkg + build + web)", (t) => {
  const dir = initTempRepo(t);
  const res = spawnSync("bash", ["scripts/test-windows.sh", "--dry-run"], {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, WIN_TEST_HOST: "dummy-win", WIN_TEST_JUMP: "" },
  });
  assert.equal(res.status, 0, res.stderr);
  assert.match(
    res.stdout,
    /run_vet=1 run_build=1 run_web=1 go test -trimpath -count=1 \.\/cmd\/clowder \.\/cmd\/clowder-desktop \.\/internal\/\.\.\./
  );
});
