import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const SITE_HEALTH_FILES = [
  "index.html", "health.css", "shared.js", "chart.js", "perf.js", "evo.js", "topology.js", "app.js",
];
export const HEALTH_COLLECT_SCRIPTS = [
  "collect.mjs", "check.mjs", "review_warn.mjs", "rsi_probe.mjs", "churn.mjs", "analyzer.mjs", "ts_scan.mjs", "scan.go",
];
export const HEALTH_CHECK_SCRIPTS = ["check.mjs", "review_warn.mjs", "churn.mjs", "analyzer.mjs", "ts_scan.mjs", "scan.go"];
export const HEALTH_PROBE_SCRIPTS = [...HEALTH_CHECK_SCRIPTS, "collect.mjs", "rsi_probe.mjs"];

export function makeTempRepo(t, fileMap = {}, opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), opts.prefix || "clowder-health-test-"));
  const cleanup = () => fs.rmSync(dir, { recursive: true, force: true });
  if (t?.after) t.after(cleanup);

  const files = [];
  const write = (rel, content) => {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
    if (!files.includes(rel)) files.push(rel);
    return abs;
  };
  for (const [rel, content] of Object.entries(fileMap)) write(rel, content);

  const git = (...args) =>
    execFileSync(
      "git",
      ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgSign=false", ...args],
      { cwd: dir, encoding: "utf8", windowsHide: true, stdio: "pipe" },
    );
  const commit = (msg) => { git("add", "-A"); git("commit", "-qm", msg); };
  const installScripts = (list = HEALTH_COLLECT_SCRIPTS) => {
    const scriptsDir = path.join(dir, "scripts/health");
    fs.mkdirSync(scriptsDir, { recursive: true });
    for (const f of list) fs.copyFileSync(new URL(f, import.meta.url), path.join(scriptsDir, f));
    if (list.includes("collect.mjs")) {
      const siteDir = path.join(dir, "site/health");
      fs.mkdirSync(siteDir, { recursive: true });
      for (const f of SITE_HEALTH_FILES) fs.copyFileSync(new URL(`../../site/health/${f}`, import.meta.url), path.join(siteDir, f));
    }
    return scriptsDir;
  };
  const runNode = (script, args = [], extra = {}) =>
    spawnSync(process.execPath, [script, ...args], { cwd: dir, encoding: "utf8", windowsHide: true, ...extra });

  if (opts.initGit) {
    git("init", "-q", ...(opts.branch ? ["-b", opts.branch] : []));
    if (opts.quotePath) git("config", "core.quotePath", "true");
    if (opts.commitMsg) commit(opts.commitMsg);
  }

  return { dir, files, write, git, commit, installScripts, runNode, cleanup };
}

export function goFile(pkg, funcs, imports = []) {
  const imp = imports.length
    ? `import (\n${imports.map((i) => `\t"github.com/meow-club/clowder-ai-air/${i}"`).join("\n")}\n)\n`
    : "";
  const body = funcs.map(({ name, lines, branches = 0 }) => {
    const b = Array.from({ length: branches }, () => "\tif x > 0 { x++ }");
    while (b.length < Math.max(0, lines - 2)) b.push("\tx++");
    return `func ${name}(x int) int {\n${b.join("\n")}\n\treturn x\n}`;
  }).join("\n\n");
  return `package ${pkg}\n\n${imp}\n${body}\n`;
}

export function tsxComponent(states, effects = 0, extraLines = 0) {
  return [
    'import { useState, useEffect } from "react";',
    "export function Comp() {",
    ...Array.from({ length: states }, (_, i) => `  const [s${i}, setS${i}] = useState(0);`),
    ...Array.from({ length: effects }, () => "  useEffect(() => {}, []);"),
    ...Array.from({ length: extraLines }, (_, i) => `  const v${i} = ${i};`),
    "  return null;",
    "}",
    "",
  ].join("\n");
}
