#!/usr/bin/env node
/**
 * Zero-dependency cross-platform launcher for CatScoop (pinned release binary).
 * Resolves CATSCOOP_BIN, or auto-downloads & SHA256-verifies the pinned GitHub Release
 * binary into the local user cache (never mutates global PATH).
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const VERSION = "v0.4.1";
const REPO = "liu-zhengdong/catscoop";
const RELEASE_BASE = (process.env.CATSCOOP_RELEASE_BASE || `https://github.com/${REPO}/releases/download/${VERSION}`).replace(/\/+$/, "");

function resolvePlatformAsset() {
  const osMap = { darwin: "darwin", linux: "linux", win32: "windows" };
  const archMap = { arm64: "arm64", x64: "amd64" };
  const goos = osMap[process.platform];
  const goarch = archMap[process.arch];
  if (!goos || !goarch) {
    throw new Error(`Unsupported platform for CatScoop: ${process.platform}/${process.arch}`);
  }
  const ext = goos === "windows" ? ".exe" : "";
  return {
    assetName: `catscoop-${goos}-${goarch}${ext}`,
    binName: `catscoop${ext}`,
  };
}

function cacheDir() {
  if (process.env.CATSCOOP_CACHE_DIR) return process.env.CATSCOOP_CACHE_DIR;
  if (process.platform === "win32") {
    return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "catscoop", VERSION);
  }
  const base = process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache");
  return path.join(base, "catscoop", VERSION);
}

async function fetchBuffer(url) {
  const headers = { "User-Agent": `clowder-catscoop-launcher/${VERSION}` };
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (token && url.startsWith("https://github.com/")) {
    headers.Authorization = `Bearer ${token}`;
  }
  const res = await fetch(url, { headers, redirect: "follow" });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} fetching ${url}`);
  }
  return Buffer.from(await res.arrayBuffer());
}

function parseExpectedSha256(checksumsText, assetName) {
  for (const rawLine of checksumsText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split(/\s+/);
    if (parts.length >= 2 && parts[1].replace(/^\*/, "") === assetName) {
      return parts[0].toLowerCase();
    }
  }
  throw new Error(`Asset ${assetName} not found in checksums.txt`);
}

async function ensureBinary() {
  const override = (process.env.CATSCOOP_BIN || "").trim();
  if (override) return override;

  const { assetName, binName } = resolvePlatformAsset();
  const dir = cacheDir();
  const target = path.join(dir, binName);
  if (fs.existsSync(target)) return target;

  fs.mkdirSync(dir, { recursive: true });
  console.error(`[catscoop] Downloading ${assetName} (${VERSION})...`);
  const [checksumsBuf, binBuf] = await Promise.all([
    fetchBuffer(`${RELEASE_BASE}/checksums.txt`),
    fetchBuffer(`${RELEASE_BASE}/${assetName}`),
  ]);
  const expected = parseExpectedSha256(checksumsBuf.toString("utf8"), assetName);
  const actual = crypto.createHash("sha256").update(binBuf).digest("hex").toLowerCase();
  if (actual !== expected) {
    throw new Error(`SHA256 mismatch for ${assetName}: expected ${expected}, got ${actual}`);
  }

  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, binBuf, { mode: 0o755 });
  try {
    if (process.platform !== "win32") fs.chmodSync(tmp, 0o755);
    fs.renameSync(tmp, target);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    if (!fs.existsSync(target)) throw err;
  }
  return target;
}

const bin = await ensureBinary();
const res = spawnSync(bin, process.argv.slice(2), { stdio: "inherit", windowsHide: true });
if (res.error) {
  console.error(`[catscoop] Failed to launch ${bin}: ${res.error.message}`);
  process.exit(1);
}
process.exit(res.status ?? 1);
