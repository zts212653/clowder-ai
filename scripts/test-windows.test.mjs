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

function listArchivedFiles(cwd, extraArgs = []) {
  const res = spawnSync("bash", ["scripts/test-windows.sh", "--list-archive", ...extraArgs], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, WIN_TEST_HOST: "", WIN_TEST_JUMP: "" },
  });
  assert.equal(res.status, 0, res.stderr);
  return new Set(res.stdout.split(/\r?\n/).filter(Boolean));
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

  const archived = listArchivedFiles(dir, ["./internal/a"]);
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

test("test-windows.sh archive uses exclusion list so new root dirs sync automatically while skipping heavy non-build dirs", (t) => {
  const dir = initTempRepo(t);
  writeFile(dir, ".agents/skills/demo/SKILL.md", "# skill\n");
  writeFile(dir, "custom-assets/data.txt", "hello\n");
  writeFile(dir, "cmd/clowder/docs/zh.md", "# nested docs\n");
  writeFile(dir, "cmd/clowder-desktop/assets/icon.png", "png\n");
  writeFile(dir, "web/public/logo.svg", "<svg/>\n");
  writeFile(dir, "web/src/app.ts", "export const ok = true;\n");
  writeFile(dir, "internal/relay/telemetry_dashboard.html", "<html></html>");
  writeFile(dir, "scripts/example.mjs", "export const ok = true;\n");
  writeFile(dir, "site/video.mp4", "heavy\n");
  writeFile(dir, "docs/guide.md", "# guide\n");
  writeFile(dir, "assets/hero.png", "png\n");

  const goOnly = listArchivedFiles(dir, ["./internal/a"]);
  assert.ok(goOnly.has(".agents/skills/demo/SKILL.md"));
  assert.ok(goOnly.has("custom-assets/data.txt"));
  assert.ok(goOnly.has("cmd/clowder/docs/zh.md"), "nested docs/ under cmd/ must not be excluded");
  assert.ok(goOnly.has("cmd/clowder-desktop/assets/icon.png"), "nested assets/ under cmd/ must not be excluded");
  assert.ok(goOnly.has("web/public/logo.svg"), "web/public must remain available in Go-only mode");
  assert.ok(!goOnly.has("web/src/app.ts"), "non-public web files should be skipped in Go-only mode");
  assert.ok(!goOnly.has("site/video.mp4"));
  assert.ok(!goOnly.has("docs/guide.md"));
  assert.ok(!goOnly.has("assets/hero.png"));

  const full = listArchivedFiles(dir);
  assert.ok(full.has("web/src/app.ts"), "full mode must include all web sources");
  assert.ok(full.has(".agents/skills/demo/SKILL.md"));
  assert.ok(!full.has("site/video.mp4"));
  assert.ok(!full.has("docs/guide.md"));
  assert.ok(!full.has("assets/hero.png"));

  const webOnly = listArchivedFiles(dir, ["--no-go", "--web"]);
  assert.ok(webOnly.has("web/public/logo.svg"));
  assert.ok(webOnly.has("web/src/app.ts"));
  assert.ok(webOnly.has("internal/relay/telemetry_dashboard.html"));
  assert.ok(webOnly.has("scripts/example.mjs"));
  assert.ok(!webOnly.has("go.mod"));
});

test("test-windows.sh archive covers every non-ignored Windows //go:embed file and cross-dir test asset in repo", () => {
  const archived = listArchivedFiles(repoRoot, ["./internal/server"]);
  const repoFiles = new Set(
    runGit(repoRoot, ["ls-files", "-co", "--exclude-standard"])
      .split(/\r?\n/)
      .filter(Boolean)
  );

  const rawPkgs = execFileSync(
    "go",
    [
      "list",
      "-json=ImportPath,Dir,EmbedFiles,TestEmbedFiles,XTestEmbedFiles,EmbedPatterns,TestEmbedPatterns,XTestEmbedPatterns",
      "./...",
    ],
    {
      cwd: repoRoot,
      encoding: "utf8",
      env: { ...process.env, GOOS: "windows", GOARCH: "amd64", CGO_ENABLED: "0" },
    }
  ).trim();
  const pkgs = rawPkgs ? JSON.parse(`[${rawPkgs.replace(/^\}\r?\n\{/gm, "},{")}]`) : [];

  const missingEmbeds = [];
  const emptyEmbedPkgs = [];
  for (const pkg of pkgs) {
    const relDir = path.relative(repoRoot, pkg.Dir).split(path.sep).join("/");
    const toRepoRel = (f) => (relDir ? `${relDir}/${f}` : f);
    const embedFiles = [
      ...(pkg.EmbedFiles || []),
      ...(pkg.TestEmbedFiles || []),
      ...(pkg.XTestEmbedFiles || []),
    ].map(toRepoRel);
    const hasEmbedPatterns =
      (pkg.EmbedPatterns?.length || 0) +
        (pkg.TestEmbedPatterns?.length || 0) +
        (pkg.XTestEmbedPatterns?.length || 0) >
      0;

    let archivedForPkg = 0;
    for (const rel of embedFiles) {
      if (archived.has(rel)) {
        archivedForPkg++;
      } else if (repoFiles.has(rel)) {
        missingEmbeds.push(rel);
      }
    }
    if (hasEmbedPatterns && archivedForPkg === 0) {
      emptyEmbedPkgs.push(pkg.ImportPath);
    }
  }

  assert.deepEqual(missingEmbeds, [], `Windows archive omits //go:embed file(s): ${missingEmbeds.join(", ")}`);
  assert.deepEqual(
    emptyEmbedPkgs,
    [],
    `Windows archive has zero archived files for //go:embed package(s): ${emptyEmbedPkgs.join(", ")}`
  );

  for (const requiredPrefix of ["build/desktop/windows/", "web/public/", ".agents/"]) {
    const expected = [...repoFiles].filter((f) => f.startsWith(requiredPrefix));
    assert.ok(expected.length > 0, `repo should contain files under ${requiredPrefix}`);
    const missing = expected.filter((f) => !archived.has(f));
    assert.deepEqual(missing, [], `Windows archive omits ${requiredPrefix} asset(s): ${missing.join(", ")}`);
  }

  for (const excludedPrefix of ["site/", "docs/", "assets/"]) {
    const leaked = [...archived].filter((f) => f.startsWith(excludedPrefix));
    assert.deepEqual(leaked, [], `Windows archive should exclude ${excludedPrefix}`);
  }
});

test("test-windows.sh streams PowerShell payload over stdin so SSH command line stays under cmd.exe 8191-char limit", (t) => {
  const dir = initTempRepo(t);
  const fakeBin = path.join(dir, ".fake-bin");
  fs.mkdirSync(fakeBin, { recursive: true });
  const captureArgs = path.join(dir, ".ssh-args.txt");
  const captureStdin = path.join(dir, ".ssh-stdin.txt");

  writeFile(fakeBin, "scp", "#!/usr/bin/env bash\nexit 0\n");
  writeFile(
    fakeBin,
    "ssh",
    `#!/usr/bin/env bash
printf '%s\\n' "$@" > "${captureArgs}"
cat > "${captureStdin}"
exit 0
`
  );
  fs.chmodSync(path.join(fakeBin, "scp"), 0o755);
  fs.chmodSync(path.join(fakeBin, "ssh"), 0o755);

  const res = spawnSync("bash", ["scripts/test-windows.sh", "--host", "dummy-win", "./internal/a"], {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH}`, WIN_TEST_JUMP: "" },
  });
  assert.equal(res.status, 0, res.stderr);

  const sshArgs = fs.readFileSync(captureArgs, "utf8").trim().split("\n");
  const remoteCmd = sshArgs[sshArgs.length - 1];
  assert.ok(remoteCmd.length < 1000, `remote SSH command too long for cmd.exe: ${remoteCmd.length} chars`);
  assert.match(remoteCmd, /^powershell -NoProfile -OutputFormat Text -EncodedCommand [A-Za-z0-9+/=]+$/);

  const encodedPayload = fs.readFileSync(captureStdin, "utf8").trim();
  const decodedScript = Buffer.from(encodedPayload, "base64").toString("utf16le");
  assert.match(decodedScript, /go test @effectiveTestArgs/);
});
