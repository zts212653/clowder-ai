import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const repoRoot = path.resolve(import.meta.dirname, "..");
const scriptPath = path.join(repoRoot, "scripts", "release-local.sh");

function mkFakeBin(t, scripts) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clowder-release-local-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [name, body] of Object.entries(scripts)) {
    const fp = path.join(dir, name);
    fs.writeFileSync(fp, body, "utf8");
    fs.chmodSync(fp, 0o755);
  }
  return dir;
}

function runVerifyCI(t, fixture, headSha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", headTree = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb") {
  const binDir = mkFakeBin(t, {
    gh: `#!/usr/bin/env python3
import json, os, sys
fx = json.loads(os.environ["GH_FIXTURE"])
args = sys.argv[1:]
if args[:2] == ["run", "list"]:
    event = args[args.index("--event") + 1]
    commit = args[args.index("--commit") + 1]
    key = f"runs:{event}:{commit}"
    entry = fx.get(key, fx.get(f"runs:{event}", []))
    if isinstance(entry, dict) and entry.get("fail"):
        sys.stderr.write(entry.get("stderr", "gh run list error\\n"))
        sys.exit(1)
    print(entry if isinstance(entry, str) else json.dumps(entry))
elif args[:1] == ["api"]:
    endpoint = args[1] if len(args) > 1 else ""
    key = "jobs" if "/actions/runs/" in endpoint else "pulls"
    entry = fx.get(key, [] if key == "pulls" else {"jobs": []})
    if isinstance(entry, dict) and entry.get("fail"):
        sys.stderr.write(entry.get("stderr", "gh api error\\n"))
        sys.exit(1)
    print(entry if isinstance(entry, str) else json.dumps(entry))
else:
    sys.stderr.write(f"unexpected gh call: {args}\\n")
    sys.exit(2)
`,
  });
  return spawnSync(
    "bash",
    ["-c", 'set -euo pipefail; source "$1"; verify_skip_tests_ci "owner/repo" "$2" "$3"', "_", scriptPath, headSha, headTree],
    {
      cwd: repoRoot,
      encoding: "utf8",
      env: { ...process.env, PATH: `${binDir}:${process.env.PATH}`, GH_FIXTURE: JSON.stringify(fixture) },
    },
  );
}

test("release-local.sh passes bash -n, --help, arg validation, and --render-notes-only", () => {
  const syntax = spawnSync("bash", ["-n", scriptPath], { cwd: repoRoot, encoding: "utf8" });
  assert.equal(syntax.status, 0, syntax.stderr);

  const help = spawnSync("bash", [scriptPath, "--help"], { cwd: repoRoot, encoding: "utf8" });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /--deploy-relay <host>/);
  assert.match(help.stdout, /--skip-tests/);

  const missingRelay = spawnSync("bash", [scriptPath, "v9.9.9", "--deploy-relay"], { cwd: repoRoot, encoding: "utf8" });
  assert.notEqual(missingRelay.status, 0);
  assert.match(missingRelay.stderr, /--deploy-relay requires SSH host/);

  const badRelay = spawnSync("bash", [scriptPath, "v9.9.9", "--deploy-relay", "--dry-run"], { cwd: repoRoot, encoding: "utf8" });
  assert.notEqual(badRelay.status, 0);
  assert.match(badRelay.stderr, /Invalid --deploy-relay host/);

  const rendered = spawnSync(
    "bash",
    [scriptPath, "v9.9.9-beta.1", "--render-notes-only", "--notes", "### 改进\n- 缩短发版流程耗时"],
    { cwd: repoRoot, encoding: "utf8" },
  );
  assert.equal(rendered.status, 0, rendered.stderr);
  assert.match(rendered.stdout, /### 客户端下载/);
  assert.match(rendered.stdout, /Clowder-AI_v9\.9\.9-beta\.1_darwin_arm64\.dmg/);
  assert.match(rendered.stdout, /缩短发版流程耗时/);

  const entries = JSON.parse(fs.readFileSync(path.join(repoRoot, "changelog.json"), "utf8"));
  const latestVer = Array.isArray(entries) ? entries[0]?.version : undefined;
  assert.ok(latestVer, "changelog.json root array should have at least one version entry");
  const fromChangelog = spawnSync("bash", [scriptPath, `v${latestVer}`, "--render-notes-only"], { cwd: repoRoot, encoding: "utf8" });
  assert.equal(fromChangelog.status, 0, fromChangelog.stderr);
  assert.match(fromChangelog.stdout, /### 客户端下载/);
});

test("verify_skip_tests_ci accepts main push CI and tree-matched merged PR CI while rejecting unsafe states", (t) => {
  const head = "1111111111111111111111111111111111111111";
  const prHead = "2222222222222222222222222222222222222222";
  const headTree = "046254b9b2af54e36db3e32e885c37bd77452905";
  const staleTree = "0f5dbad600000000000000000000000000000000";
  const mergedPR = [{ number: 3100, base: { ref: "main" }, merged_at: "2027-01-01T03:06:01Z", merge_commit_sha: head, head: { sha: prHead } }];
  const passRun = [{ databaseId: 53079767132, status: "completed", conclusion: "success" }];
  const failRun = [{ databaseId: 53079767133, status: "completed", conclusion: "failure" }];
  const pendingRun = [{ databaseId: 53079767134, status: "in_progress", conclusion: "" }];
  const jobsWithTree = (tree) => ({
    jobs: [{
      name: "arch-guard",
      status: "completed",
      conclusion: "success",
      steps: tree ? [{ name: `ci-tested-tree=${tree}`, status: "completed", conclusion: "success" }] : [],
    }],
  });

  const cases = [
    { name: "main push CI succeeded", fx: { "runs:push": passRun }, ok: true, match: /Verified via main push CI/ },
    { name: "main push CI failed overrides green PR CI", fx: { "runs:push": failRun, pulls: mergedPR, "runs:pull_request": passRun, jobs: jobsWithTree(headTree) }, ok: false, match: /concluded 'failure'/ },
    { name: "main push CI pending + tree-matched merged PR CI succeeded", fx: { "runs:push": pendingRun, pulls: mergedPR, [`runs:pull_request:${prHead}`]: passRun, jobs: jobsWithTree(headTree) }, ok: true, match: /Verified via merged PR #3100 pull_request CI \(2222222 -> 1111111, tree 046254b9\)/ },
    { name: "no push CI yet + tree-matched rebase-merged PR CI succeeded", fx: { "runs:push": [], pulls: mergedPR, [`runs:pull_request:${prHead}`]: passRun, jobs: jobsWithTree(headTree) }, ok: true, match: /Verified via merged PR #3100 pull_request CI/ },
    { name: "merged PR CI tested stale tree before main advanced rejected", fx: { "runs:push": pendingRun, pulls: mergedPR, [`runs:pull_request:${prHead}`]: passRun, jobs: jobsWithTree(staleTree) }, ok: false, match: /tested tree 0f5dbad6, which differs from HEAD tree 046254b9/ },
    { name: "merged PR CI missing ci-tested-tree marker rejected", fx: { "runs:push": pendingRun, pulls: mergedPR, [`runs:pull_request:${prHead}`]: passRun, jobs: jobsWithTree("") }, ok: false, match: /no ci-tested-tree marker/ },
    { name: "intermediate commit of rebase-merged PR rejected", fx: { "runs:push": [], pulls: [{ ...mergedPR[0], merge_commit_sha: "3333333333333333333333333333333333333333" }], "runs:pull_request": passRun, jobs: jobsWithTree(headTree) }, ok: false, match: /not a merged PR commit/ },
    { name: "closed unmerged PR rejected", fx: { "runs:push": [], pulls: [{ ...mergedPR[0], merged_at: null }], "runs:pull_request": passRun, jobs: jobsWithTree(headTree) }, ok: false, match: /not a merged PR commit/ },
    { name: "PR merged to non-main branch rejected", fx: { "runs:push": [], pulls: [{ ...mergedPR[0], base: { ref: "dev" } }], "runs:pull_request": passRun, jobs: jobsWithTree(headTree) }, ok: false, match: /not a merged PR commit/ },
    { name: "merged PR with failing latest pull_request CI rejected", fx: { "runs:push": pendingRun, pulls: mergedPR, "runs:pull_request": [...failRun, ...passRun], jobs: jobsWithTree(headTree) }, ok: false, match: /not_pass:completed:failure/ },
    { name: "merged PR with in_progress pull_request CI rejected", fx: { "runs:push": [], pulls: mergedPR, "runs:pull_request": pendingRun, jobs: jobsWithTree(headTree) }, ok: false, match: /not_pass:in_progress:none/ },
    { name: "merged PR with missing pull_request CI rejected", fx: { "runs:push": [], pulls: mergedPR, "runs:pull_request": [] }, ok: false, match: /missing/ },
    { name: "direct push without PR or push CI rejected", fx: { "runs:push": [], pulls: { fail: true, stderr: "HTTP 422\n" } }, ok: false, match: /failed to query merged PR/ },
  ];

  for (const tc of cases) {
    const res = runVerifyCI(t, tc.fx, head, headTree);
    assert.equal(res.status === 0, tc.ok, `${tc.name}: stdout=${res.stdout} stderr=${res.stderr}`);
    assert.match(tc.ok ? res.stdout : res.stderr, tc.match, tc.name);
  }
});

test("run_upload_and_relay runs GitHub upload and prebuilt relay deploy in parallel and propagates failures", (t) => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "clowder-upload-relay-"));
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));
  const assetA = path.join(work, "a.tar.gz");
  const assetB = path.join(work, "b.dmg");
  const relayBin = path.join(work, "clowder-linux");
  fs.writeFileSync(assetA, "a");
  fs.writeFileSync(assetB, "b");
  fs.writeFileSync(relayBin, "bin");
  const eventsLog = path.join(work, "events.log");

  const binDir = mkFakeBin(t, {
    gh: `#!/usr/bin/env bash
echo "upload:$*" >> "${eventsLog}"
if [ "\${FAIL_UPLOAD:-0}" = "1" ]; then exit 1; fi
exit 0
`,
    make: `#!/usr/bin/env bash
echo "make:$*" >> "${eventsLog}"
if [ "\${FAIL_RELAY:-0}" = "1" ]; then
  echo "relay health failed" >&2
  exit 1
fi
echo '{"ok":true}'
exit 0
`,
  });

  const runHelper = (relayHost, extraEnv = {}) =>
    spawnSync(
      "bash",
      [
        "-c",
        'set -euo pipefail; source "$1"; run_upload_and_relay "v9.9.9-beta.1" "owner/repo" 2 "$2" "$3" "$4" "$5"',
        "_",
        scriptPath,
        relayHost,
        relayBin,
        assetA,
        assetB,
      ],
      {
        cwd: repoRoot,
        encoding: "utf8",
        env: { ...process.env, PATH: `${binDir}:${process.env.PATH}`, CLOWDER_UPLOAD_MAX_ATTEMPTS: "1", ...extraEnv },
      },
    );

  // Success with parallel relay deploy
  const okRes = runHelper("relay-host");
  assert.equal(okRes.status, 0, okRes.stderr);
  assert.match(okRes.stdout, /uploaded a\.tar\.gz/);
  assert.match(okRes.stdout, /uploaded b\.dmg/);
  assert.match(okRes.stdout, /deployed relay relay-host/);
  assert.match(okRes.stdout, /\{"ok":true\}/);
  const logText = fs.readFileSync(eventsLog, "utf8");
  assert.match(logText, new RegExp(`make:deploy-relay RELAY_HOST=relay-host PREBUILT_BIN=${relayBin.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));

  // Relay failure fails the command and prints manual recovery hint
  const relayFail = runHelper("relay-host", { FAIL_RELAY: "1" });
  assert.notEqual(relayFail.status, 0);
  assert.match(relayFail.stderr, /failed to deploy relay relay-host/);
  assert.match(relayFail.stderr, /relay health failed/);
  assert.match(relayFail.stderr, /make deploy-relay RELAY_HOST=relay-host PREBUILT_BIN=/);

  // Upload failure still waits for relay deploy cleanly and fails overall
  const uploadFail = runHelper("relay-host", { FAIL_UPLOAD: "1" });
  assert.notEqual(uploadFail.status, 0);
  assert.match(uploadFail.stderr, /failed to upload/);
  assert.match(uploadFail.stdout, /deployed relay relay-host/);
});
