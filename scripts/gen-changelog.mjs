#!/usr/bin/env node
/**
 * Renders and validates Clowder AI release notes from changelog.json (same schema as HeiNote).
 *
 * Modes:
 *   node scripts/gen-changelog.mjs --check                         Validate changelog.json schema
 *   node scripts/gen-changelog.mjs --release-notes TAG [--repo URL] [--strict]
 *                                                                  Print Markdown release notes for TAG
 *                                                                  (with desktop download table + Chinese sections).
 *                                                                  With --strict, exits non-zero if TAG is missing
 *                                                                  from changelog.json or has no items.
 */
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SOURCE_PATH = join(ROOT, "changelog.json");
const DEFAULT_REPO_URL = "https://github.com/zts212653/clowder-ai";
const VALID_CATEGORIES = new Set(["feature", "improvement", "fix"]);

export function normalizeVersion(raw) {
  return String(raw ?? "").trim().replace(/^v/i, "");
}

export function parseSemver(v) {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-(.+))?$/.exec(normalizeVersion(v));
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre: m[4] || "" };
}

function baseSemverKey(parsed) {
  return `${parsed.major}.${parsed.minor}.${parsed.patch}`;
}

export function findStalePrereleases(releases, targetStableTag = "") {
  const stableBases = new Set();
  for (const r of releases) {
    const p = parseSemver(r.version);
    if (p && !p.pre) stableBases.add(baseSemverKey(p));
  }
  if (targetStableTag) {
    const tp = parseSemver(targetStableTag);
    if (tp && !tp.pre) stableBases.add(baseSemverKey(tp));
  }
  const stale = [];
  for (const r of releases) {
    const p = parseSemver(r.version);
    if (p && p.pre && stableBases.has(baseSemverKey(p))) {
      stale.push({ base: baseSemverKey(p), version: normalizeVersion(r.version) });
    }
  }
  return stale;
}

function comparePrereleaseAsc(a, b) {
  if (a === b) return 0;
  const pa = a.split(".");
  const pb = b.split(".");
  const n = Math.min(pa.length, pb.length);
  for (let i = 0; i < n; i++) {
    if (pa[i] === pb[i]) continue;
    const aNum = /^\d+$/.test(pa[i]);
    const bNum = /^\d+$/.test(pb[i]);
    if (aNum && bNum) return Number(pa[i]) - Number(pb[i]);
    if (aNum && !bNum) return -1;
    if (!aNum && bNum) return 1;
    return pa[i].localeCompare(pb[i]);
  }
  return pa.length - pb.length;
}

function compareVersionsDesc(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return b.localeCompare(a);
  if (pa.major !== pb.major) return pb.major - pa.major;
  if (pa.minor !== pb.minor) return pb.minor - pa.minor;
  if (pa.patch !== pb.patch) return pb.patch - pa.patch;
  if (pa.pre === pb.pre) return 0;
  if (!pa.pre) return -1;
  if (!pb.pre) return 1;
  return comparePrereleaseAsc(pb.pre, pa.pre);
}

function cleanRepoUrl(raw) {
  const s = String(raw ?? "").trim();
  if (!s) return "";
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(s)) {
    return `https://github.com/${s}`;
  }
  return s
    .replace(/^git\+/, "")
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "")
    .replace(/\/+$/, "");
}

export function loadReleases(sourcePath = SOURCE_PATH) {
  const raw = JSON.parse(readFileSync(sourcePath, "utf8"));
  if (!Array.isArray(raw)) {
    throw new Error("changelog.json must be a JSON array");
  }
  const byVersion = new Map();
  for (const entry of raw) {
    const version = normalizeVersion(entry?.version);
    if (!parseSemver(version)) {
      throw new Error(`Invalid version in changelog.json: ${JSON.stringify(entry?.version)}`);
    }
    if (byVersion.has(version)) {
      throw new Error(`Duplicate version in changelog.json: ${version}`);
    }
    const items = [];
    for (const item of Array.isArray(entry?.items) ? entry.items : []) {
      const category = String(item?.category ?? "").trim();
      const text = String(item?.text ?? "").trim();
      if (!VALID_CATEGORIES.has(category) || !text) {
        throw new Error(`Invalid changelog item in ${version}: ${JSON.stringify(item)}`);
      }
      if (/full\s+changelog/i.test(text)) {
        throw new Error(`changelog.json entry ${version} must not contain 'Full Changelog'`);
      }
      items.push({ category, text });
    }
    if (items.length === 0) {
      throw new Error(`Version ${version} in changelog.json must have at least one item`);
    }
    byVersion.set(version, {
      version,
      date: typeof entry?.date === "string" ? entry.date.trim() : "",
      items,
    });
  }
  return Array.from(byVersion.values()).sort((a, b) => compareVersionsDesc(a.version, b.version));
}

function formatDesktopDownloadSection(version, repoUrl) {
  const norm = normalizeVersion(version);
  const tag = `v${norm}`;
  const base = `${repoUrl}/releases/download/${tag}`;
  const isPre = Boolean(parseSemver(norm)?.pre);
  const lines = [];
  if (isPre) {
    lines.push(
      "> **Beta 预发布版**：面向团队日常协作与提前体验；如需自动接收 Beta 更新，可在客户端「设置 → 通用 → 更新频道」切换为 **Beta 版**。",
      "",
    );
  }
  lines.push(
    "### 客户端下载",
    "",
    "| 平台 | 安装包 | 说明 |",
    "| --- | --- | --- |",
    `| **Windows**（推荐） | [Clowder-AI_${tag}_windows_amd64-installer.exe](${base}/Clowder-AI_${tag}_windows_amd64-installer.exe) | 安装器（桌面端 + 内置 CLI） |`,
    `| **Windows 便携版** | [Clowder-AI_${tag}_windows_amd64.zip](${base}/Clowder-AI_${tag}_windows_amd64.zip) | 解压即用，无需管理员权限 |`,
    `| **macOS（Apple Silicon）** | [Clowder-AI_${tag}_darwin_arm64.dmg](${base}/Clowder-AI_${tag}_darwin_arm64.dmg) | M1 / M2 / M3 / M4 芯片 |`,
    `| **Android** | [Clowder-AI_${tag}_android.apk](${base}/Clowder-AI_${tag}_android.apk) | 安卓客户端（Android 8.0+，直连局域网 / E2EE 中继） |`,
    "",
    `> Linux（\`amd64\` / \`arm64\`）及其他命令行用户请下载下方 \`clowder_${tag}_*\` 独立 CLI 二进制（或使用 \`scripts/install.sh\`）；\`checksums.txt\` 与 \`.sha256\` 为应用内自动更新校验使用，普通用户无需手动下载。`,
  );
  return lines.join("\n");
}

function formatReleaseMarkdown(release) {
  const labels = { feature: "新功能", improvement: "改进", fix: "修复" };
  const groups = { feature: [], improvement: [], fix: [] };
  for (const item of release.items) {
    groups[item.category]?.push(item.text);
  }
  const lines = [];
  for (const key of ["feature", "improvement", "fix"]) {
    if (groups[key].length === 0) continue;
    lines.push(`### ${labels[key]}`, "");
    for (const text of groups[key]) {
      lines.push(`- ${text}`);
    }
    lines.push("");
  }
  return lines.join("\n").trim();
}

export function formatStalePrereleaseError(stale) {
  const groups = new Map();
  for (const item of stale) {
    if (!groups.has(item.base)) groups.set(item.base, []);
    groups.get(item.base).push(item.version);
  }
  const details = Array.from(groups.entries())
    .map(([base, vers]) => `${base} <- [${vers.join(", ")}]`)
    .join("; ");
  return `changelog.json still contains unmerged prerelease entries for stable version(s): ${details}. Merge them into the stable entry and remove the beta entries before releasing.`;
}

function main() {
  const args = process.argv.slice(2);
  const sourceIdx = args.indexOf("--file");
  const sourcePath =
    sourceIdx !== -1 && args[sourceIdx + 1] && !args[sourceIdx + 1].startsWith("--")
      ? resolve(args[sourceIdx + 1])
      : SOURCE_PATH;
  const releases = loadReleases(sourcePath);

  if (args.includes("--check")) {
    const stale = findStalePrereleases(releases);
    if (stale.length > 0) {
      console.error(formatStalePrereleaseError(stale));
      process.exit(1);
    }
    console.log(`changelog.json valid (${releases.length} releases, latest v${releases[0]?.version ?? "none"})`);
    process.exit(0);
  }

  const notesIdx = args.indexOf("--release-notes");
  if (notesIdx !== -1) {
    const strict = args.includes("--strict");
    const repoIdx = args.indexOf("--repo");
    const repoOverride =
      repoIdx !== -1 && args[repoIdx + 1] && !args[repoIdx + 1].startsWith("--") ? args[repoIdx + 1] : "";
    const rawTagArg =
      args[notesIdx + 1] && !args[notesIdx + 1].startsWith("--") ? args[notesIdx + 1] : "";
    const requested = normalizeVersion(rawTagArg);
    const parsedReq = parseSemver(requested);
    if (!parsedReq) {
      console.error(`Invalid release tag: ${JSON.stringify(rawTagArg)}`);
      process.exit(1);
    }
    if (strict && !parsedReq.pre) {
      const stale = findStalePrereleases(releases, requested);
      if (stale.length > 0) {
        console.error(formatStalePrereleaseError(stale));
        process.exit(1);
      }
    }
    const match = releases.find((r) => r.version === requested);
    if (!match) {
      if (strict) {
        console.error(
          `Version ${requested} is missing from changelog.json. Add a structured Chinese entry to changelog.json before releasing.`,
        );
        process.exit(1);
      }
      process.stdout.write(`${formatDesktopDownloadSection(requested, cleanRepoUrl(repoOverride) || DEFAULT_REPO_URL)}\n`);
      process.exit(0);
    }
    const repoUrl = cleanRepoUrl(repoOverride) || DEFAULT_REPO_URL;
    const body = [formatDesktopDownloadSection(requested, repoUrl), formatReleaseMarkdown(match)].join("\n\n");
    process.stdout.write(`${body}\n`);
    process.exit(0);
  }

  console.error("Usage: node scripts/gen-changelog.mjs --check | --release-notes <TAG> [--repo <URL|owner/repo>] [--strict] [--file <path>]");
  process.exit(1);
}

const isMain = process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1]);
if (isMain) {
  main();
}
