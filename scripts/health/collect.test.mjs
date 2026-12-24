import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildCIWorkflowRunsPath, filterMainlineCIRuns } from "./collect.mjs";

const HEALTH_SCRIPTS = [
  "collect.mjs",
  "churn.mjs",
  "analyzer.mjs",
  "ts_scan.mjs",
  "template.html",
  "health.css",
  "health.js",
  "scan.go",
];

function makeTempRepo(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clowder-health-collect-"));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
  const git = (...args) =>
    execFileSync(
      "git",
      [
        "-c", "user.name=Fixture",
        "-c", "user.email=fixture@example.invalid",
        "-c", "commit.gpgSign=false",
        ...args,
      ],
      { cwd: dir, encoding: "utf8", stdio: "pipe" },
    );
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("commit", "-qm", "feat(init): initial files");
  return {
    dir,
    git,
    files: Object.keys(files),
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

function installHealthScripts(repoDir) {
  const scripts = path.join(repoDir, "scripts/health");
  fs.mkdirSync(scripts, { recursive: true });
  for (const f of HEALTH_SCRIPTS) {
    fs.copyFileSync(new URL(f, import.meta.url), path.join(scripts, f));
  }
}

function runCollect(repoDir, args) {
  return spawnSync(process.execPath, ["scripts/health/collect.mjs", ...args], {
    cwd: repoDir,
    encoding: "utf8",
  });
}

test("buildCIWorkflowRunsPath pins branch=main and event=push with capped per_page", () => {
  const p = buildCIWorkflowRunsPath("zts212653/clowder-ai", 100);
  assert.match(p, /^repos\/zts212653\/clowder-ai\/actions\/workflows\/ci\.yml\/runs\?/);
  assert.match(p, /branch=main/);
  assert.match(p, /event=push/);
  assert.match(p, /status=completed/);
  assert.match(p, /per_page=100$/);
  assert.match(buildCIWorkflowRunsPath("a/b", 500), /per_page=100$/);
  assert.match(buildCIWorkflowRunsPath("a/b", 25), /per_page=25$/);
});

test("filterMainlineCIRuns drops pre-migration v1 commits and fork PR runs", () => {
  const valid = new Set(["v2_a", "v2_b"]);
  const runs = [
    { id: 1, head_sha: "v2_a", event: "push" },
    { id: 2, head_sha: "v1_old", event: "push" },
    { id: 3, head_sha: "fork_pr", event: "pull_request" },
    { id: 4, head_sha: "v2_b", event: "push" },
    { id: 5, event: "push" },
    null,
  ];
  assert.deepEqual(filterMainlineCIRuns(runs, valid).map((r) => r.id), [1, 4]);
  assert.deepEqual(filterMainlineCIRuns(runs, ["v2_b"]).map((r) => r.id), [4]);
  assert.deepEqual(filterMainlineCIRuns(null, valid), []);
});

test("collect.mjs --since-commit seeds state from <sha>^ and matches full-history HEAD metrics", (t) => {
  const longBody = Array.from({ length: 205 }, (_, i) => `  _ = ${i}`);
  const dupBody = [
    'import React from "react";',
    "export function PanelA() {",
    "  const value = 1;",
    ...Array.from({ length: 15 }, (_, i) => `  const item${i} = value + ${i};`),
    "  return <section>{value}</section>;",
    "}",
    "",
  ].join("\n");
  const repo = makeTempRepo({
    "AGENTS.md": "# rules\n",
    "internal/store/schema.go": [
      "package store",
      "const schemaSQL = `",
      "CREATE TABLE IF NOT EXISTS topics (id TEXT PRIMARY KEY);",
      "CREATE TABLE IF NOT EXISTS messages (id TEXT PRIMARY KEY, topic_id TEXT);",
      "`",
      "",
    ].join("\n"),
    "internal/store/store.go": "package store\n// TODO: fixture debt marker\nfunc Open() {}\n",
    "internal/server/routes.go": [
      "package server",
      "func register() {",
      '  _ = "GET /api/v1/health"',
      '  _ = "POST /api/v1/topics"',
      "}",
      "",
    ].join("\n"),
    "internal/server/routes_test.go": [
      "package server",
      "import \"testing\"",
      "func TestRoutesFixture(t *testing.T) {",
      "  t.Skip(\"fixture skip\")",
      "}",
      "",
    ].join("\n"),
    "internal/legacy/big.go": ["package legacy", "func Big() {", ...longBody, "}", ""].join("\n"),
    "internal/legacy/old.go": "package legacy\nfunc Old() {}\n",
    "web/src/PanelA.tsx": dupBody,
    "web/src/PanelB.tsx": dupBody.replace("PanelA", "PanelB"),
  });
  t.after(repo.cleanup);
  const git = repo.git;

  fs.writeFileSync(path.join(repo.dir, "internal/store/store.go"), "package store\n// TODO: fixture debt marker\nfunc Open() {}\nfunc Close() {}\n");
  fs.mkdirSync(path.join(repo.dir, "cmd/clowder"), { recursive: true });
  fs.writeFileSync(path.join(repo.dir, "cmd/clowder/main.go"), "package main\nfunc main() {}\n");
  git("add", ".");
  git("commit", "-qm", "feat: add second commit");
  const sinceSha = git("rev-parse", "HEAD").trim();

  fs.writeFileSync(path.join(repo.dir, "cmd/clowder/main.go"), "package main\nfunc main() { print(1) }\n");
  fs.mkdirSync(path.join(repo.dir, "internal/store"), { recursive: true });
  fs.writeFileSync(path.join(repo.dir, "internal/store/more.go"), "package store\nfunc More() {}\n");
  git("add", ".");
  git("commit", "-qm", "perf: third commit");

  fs.writeFileSync(path.join(repo.dir, "cmd/clowder/main.go"), "package main\nfunc main() { print(2) }\n");
  git("add", ".");
  git("commit", "-qm", "feat: fourth commit");

  installHealthScripts(repo.dir);
  const fullOut = path.join(repo.dir, "dist/full");
  const sinceOut = path.join(repo.dir, "dist/since");
  const rootOut = path.join(repo.dir, "dist/since-root");
  const fullRun = runCollect(repo.dir, ["--skip-ci", "--out", fullOut]);
  assert.equal(fullRun.status, 0, `${fullRun.stdout}\n${fullRun.stderr}`);
  const sinceRun = runCollect(repo.dir, ["--skip-ci", "--since-commit", sinceSha, "--out", sinceOut]);
  assert.equal(sinceRun.status, 0, `${sinceRun.stdout}\n${sinceRun.stderr}`);
  const rootSha = git("rev-list", "--max-parents=0", "HEAD").trim();
  const rootRun = runCollect(repo.dir, ["--skip-ci", "--since-commit", rootSha, "--out", rootOut]);
  assert.equal(rootRun.status, 0, `${rootRun.stdout}\n${rootRun.stderr}`);

  const full = JSON.parse(fs.readFileSync(path.join(fullOut, "metrics.json"), "utf8"));
  const since = JSON.parse(fs.readFileSync(path.join(sinceOut, "metrics.json"), "utf8"));
  assert.equal(full.commits.length, 4);
  assert.equal(since.commits.length, 3);
  assert.equal(since.commits[0].hash, sinceSha);
  assert.equal(since.commits.at(-1).hash, git("rev-parse", "HEAD").trim());
  assert.equal(since.commits[0].i, 1);

  // Structural HEAD metrics rely on base-tree initialization and MUST equal the full replay.
  const headFields = [
    "total", "goBiz", "webBiz", "goTest", "webTest", "complexity", "wFileLoc",
    "longFuncs", "goLongFuncs", "webLongFuncs", "coupling", "goCoupling", "webCoupling",
    "totalCoupling", "webTotalCoupling", "maxChainDepth", "webCycleNodes",
    "tables", "routes", "surface", "debt", "codeDebt", "testSkips", "tests",
    "bigFiles", "maxLoc", "maxFile", "dupRate", "dupLines", "bootKB",
    "deps", "goDeps", "webDeps", "testRatio",
  ];
  const fullHead = full.commits.at(-1);
  const sinceHead = since.commits.at(-1);
  for (const field of headFields) {
    assert.deepEqual(sinceHead[field], fullHead[field], `HEAD field ${field} must match full replay`);
  }
  assert.ok(fullHead.tables >= 2, "fixture must exercise table initialization");
  assert.ok(fullHead.routes >= 2, "fixture must exercise route initialization");
  assert.ok(fullHead.longFuncs >= 1, "fixture must exercise long-function initialization");
  assert.ok(fullHead.debt >= 1, "fixture must exercise debt initialization");
  assert.deepEqual(since.subsystemLocs, full.subsystemLocs);
  assert.deepEqual(since.topDuplicates, full.topDuplicates);

  // Root commit has no parent tree: replay the full first-parent chain from root to HEAD.
  const rootSince = JSON.parse(fs.readFileSync(path.join(rootOut, "metrics.json"), "utf8"));
  assert.equal(rootSince.commits.length, full.commits.length);
  assert.equal(rootSince.commits[0].hash, rootSha);
  assert.deepEqual(rootSince.commits.at(-1), full.commits.at(-1));
});

test("collect.mjs --since-commit rejects refs outside first-parent HEAD history", (t) => {
  const repo = makeTempRepo({ "AGENTS.md": "# rules\n" });
  t.after(repo.cleanup);
  installHealthScripts(repo.dir);
  const bad = runCollect(repo.dir, ["--skip-ci", "--since-commit", "deadbeefdeadbeef", "--out", path.join(repo.dir, "dist/bad")]);
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /--since-commit .* not a valid commit/);

  repo.git("checkout", "-qb", "side");
  fs.writeFileSync(path.join(repo.dir, "side.txt"), "side\n");
  repo.git("add", "side.txt");
  repo.git("commit", "-qm", "side commit");
  const sideSha = repo.git("rev-parse", "HEAD").trim();
  repo.git("checkout", "-q", "main");
  const offChain = runCollect(repo.dir, ["--skip-ci", "--since-commit", sideSha, "--out", path.join(repo.dir, "dist/off-chain")]);
  assert.notEqual(offChain.status, 0);
  assert.match(offChain.stderr, /not on the first-parent history of HEAD/);
});
