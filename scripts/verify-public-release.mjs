#!/usr/bin/env node
/**
 * Anonymous post-release verification for Clowder AI public GitHub Releases (zero third-party deps).
 * Usage: node scripts/verify-public-release.mjs [--tag vX.Y.Z]   (omit --tag to verify latest)
 * Clears CLOWDER_* / GH_TOKEN / GITHUB_TOKEN, isolates HOME/APPDATA/TEMP/XDG dirs/CURL_HOME into one
 * temp root, downloads over HTTPS without credentials, installs/extracts inside the temp root, runs a
 * real loopback smoke (health, HTML/assets, write/read, graceful stop, restart persistence), then cleans up.
 */
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  REPO,
  canonicalizePath,
  downloadFile,
  isLoopbackHost,
  isSamePath,
  parseChecksumIndex,
  rawRequest,
  requireChecksum,
  resolveLatestTag,
  validateTag,
  verifyHealthResponse,
  verifyProjectPersisted,
  verifyProjectWriteRead,
  verifyPublicUpdateCheck,
  verifyServerSurface,
  verifyVersionOutput,
} from "./verify-public-release-checks.mjs";

export {
  REPO,
  canonicalizePath,
  downloadHttps,
  extractAssetRefs,
  isSamePath,
  parseChecksumIndex,
  parseTagFromReleaseLocation,
  requireChecksum,
  resolveLatestTag,
  validateDownloadUrl,
  validateTag,
  verifyAssetResponse,
  verifyChecksum,
  verifyHealthResponse,
  verifyProjectPersisted,
  verifyProjectPresence,
  verifyProjectWriteRead,
  verifyPublicUpdateCheck,
  verifyServerSurface,
  verifyUpdateCheckResponse,
  verifyVersionOutput,
} from "./verify-public-release-checks.mjs";

const BLOCKED_ENV = new Set(["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"]);
const ISOLATED_KEYS = new Set([
  "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TMPDIR", "TEMP", "TMP", "CURL_HOME", "CURLRC",
  "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "DO_NOT_TRACK",
]);
const WIN_HELPER_SRC = fileURLToPath(new URL("./verify-public-release-winhelper.cs", import.meta.url));
export function buildIsolatedEnv(tempRoot, baseEnv = process.env) {
  const root = path.resolve(tempRoot);
  const dirs = {
    HOME: path.join(root, "home"), USERPROFILE: path.join(root, "home"), APPDATA: path.join(root, "appdata"),
    LOCALAPPDATA: path.join(root, "localappdata"), XDG_CONFIG_HOME: path.join(root, "xdg-config"),
    XDG_CACHE_HOME: path.join(root, "xdg-cache"), XDG_DATA_HOME: path.join(root, "xdg-data"),
    XDG_STATE_HOME: path.join(root, "xdg-state"), TMPDIR: path.join(root, "tmp"), TEMP: path.join(root, "tmp"),
    TMP: path.join(root, "tmp"), CURL_HOME: path.join(root, "curl-home"),
  };
  for (const dir of new Set(Object.values(dirs))) fs.mkdirSync(dir, { recursive: true });
  const env = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (upper.startsWith("CLOWDER_") || BLOCKED_ENV.has(upper) || ISOLATED_KEYS.has(upper)) continue;
    env[key] = value;
  }
  return Object.assign(env, dirs, { DO_NOT_TRACK: "1" });
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// Resolves with the promise value or null on timeout, always clearing its timer (no lingering 20s tail).
function withTimeout(promise, ms, fallback = null) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms);
    promise.then((value) => { clearTimeout(timer); resolve(value); }, () => { clearTimeout(timer); resolve(fallback); });
  });
}
async function removeTempRoot(root) {
  for (let i = 0; i < 20; i++) {
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch {}
    if (!fs.existsSync(root)) return true;
    await sleep(150);
  }
  throw new Error(`Failed to remove temp directory: ${root}`);
}
export async function withTempRoot(fn, onCleanup) {
  const root = canonicalizePath(fs.mkdtempSync(path.join(os.tmpdir(), "clowder-public-verify-")));
  try { return await fn(root); } finally {
    await removeTempRoot(root);
    if (typeof onCleanup === "function") onCleanup(root);
  }
}
let logSeq = 0;
function isPidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (err) { return err.code === "EPERM"; }
}
async function spawnWaitHidden(cmd, args, { env = process.env, cwd, timeoutMs = 10000 } = {}) {
  return new Promise((resolve) => {
    let child, killTimer = null, settled = false;
    const done = (code) => {
      if (settled) return; settled = true; clearTimeout(timer); if (killTimer) clearTimeout(killTimer);
      resolve(code);
    };
    try { child = spawn(cmd, args, { env, cwd, windowsHide: true, stdio: "ignore" }); } catch { resolve(null); return; }
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch {}
      killTimer = setTimeout(() => done(null), 1000);
      child.once("exit", () => done(null));
    }, timeoutMs);
    child.on("error", () => done(null)); child.on("exit", (code) => done(code));
  });
}
// Terminate a process tree owned by this script: on Windows taskkill /F /T must run BEFORE the root dies
// (killing the root first loses the tree); wait for exit and surface cleanup failures.
export async function terminateTree(pid, { env = process.env, cwd, group = false, platform = process.platform, timeoutMs = 5000, sleepFn = sleep } = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  const win = platform === "win32";
  if (win) {
    const code = await spawnWaitHidden("taskkill", ["/F", "/T", "/PID", String(pid)], { env, cwd, timeoutMs });
    if (code === null) throw new Error(`taskkill /F /T timed out for pid=${pid}`);
  } else {
    try { process.kill(group ? -pid : pid, "SIGKILL"); } catch (err) { if (err.code !== "ESRCH") throw err; }
  }
  const deadline = Date.now() + timeoutMs;
  while (isPidAlive(pid)) {
    if (Date.now() >= deadline) {
      if (win) await spawnWaitHidden("taskkill", ["/F", "/PID", String(pid)], { env, cwd, timeoutMs: 3000 });
      if (isPidAlive(pid)) throw new Error(`Failed to terminate process tree pid=${pid}`);
      break;
    }
    await sleepFn(80);
  }
}
export function runProcess(cmd, args, { cwd, env, logDir, timeoutMs = 60000 } = {}) {
  fs.mkdirSync(logDir, { recursive: true });
  const id = `${process.pid}-${++logSeq}`;
  const outPath = path.join(logDir, `proc-${id}.out.log`), errPath = path.join(logDir, `proc-${id}.err.log`);
  const read = (p) => { try { return fs.readFileSync(p, "utf8"); } catch { return ""; } };
  return new Promise((resolve, reject) => {
    let outFd, errFd, child;
    try {
      outFd = fs.openSync(outPath, "w");
      errFd = fs.openSync(errPath, "w");
      child = spawn(cmd, args, {
        cwd, env, windowsHide: true, detached: process.platform !== "win32", stdio: ["ignore", outFd, errFd],
      });
      } catch (err) {
      if (outFd !== undefined) fs.closeSync(outFd);
      if (errFd !== undefined) fs.closeSync(errFd);
      reject(err); return;
    }
    fs.closeSync(outFd); fs.closeSync(errFd);
    const exitPromise = new Promise((resolve) => child.on("exit", (code, signal) => resolve({ code: code ?? null, signal: signal || null })));
    let settled = false, timedOut = false;
    const finish = (error, res) => {
      if (settled) return; settled = true; clearTimeout(timer);
      fs.rmSync(outPath, { force: true }); fs.rmSync(errPath, { force: true });
      if (error) reject(error); else resolve(res);
    };
    const timer = setTimeout(async () => {
      timedOut = true;
      let cleanupErr = null;
      try {
        await terminateTree(child.pid, { env, cwd, group: process.platform !== "win32", timeoutMs: 3000 });
      } catch (err) { cleanupErr = err; }
      await withTimeout(exitPromise, 1000);
      finish(new Error(`Process timed out after ${timeoutMs}ms: ${cmd}${cleanupErr ? ` (cleanup failed: ${cleanupErr.message})` : ""}`));
    }, timeoutMs);
    child.on("error", (err) => finish(err));
    child.on("exit", (code, signal) => {
      if (timedOut) return;
      finish(null, { code: code ?? null, signal: signal || null, stdout: read(outPath), stderr: read(errPath) });
    });
  });
}
function findCsc(env) {
  const winDir = env.SystemRoot || env.WINDIR || "C:\\Windows";
  const candidates = [
    path.join(winDir, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"),
    path.join(winDir, "Microsoft.NET", "Framework", "v4.0.30319", "csc.exe"),
  ];
  for (const c of candidates) if (fs.existsSync(c)) return c;
  throw new Error("Windows .NET Framework csc.exe not found; cannot build windowless graceful-stop helper");
}
export async function prepareWindowsHelper(tempRoot, env, logDir) {
  const src = path.join(tempRoot, "winhelper.cs"), exe = path.join(tempRoot, "winhelper.exe");
  fs.copyFileSync(WIN_HELPER_SRC, src);
  const res = await runProcess(findCsc(env), ["/nologo", "/target:exe", `/out:${exe}`, src], { cwd: tempRoot, env, logDir, timeoutMs: 60000 });
  if (res.code !== 0 || !fs.existsSync(exe)) throw new Error(`Failed to compile Windows graceful-stop helper (csc exit ${res.code}): ${res.stderr || res.stdout}`.trim());
  return exe;
}
async function extractZip(zipPath, destDir, env, cwd, logDir) {
  fs.mkdirSync(destDir, { recursive: true });
  const tar = process.platform === "win32" ? path.join(env.SystemRoot || env.WINDIR || "C:\\Windows", "System32", "tar.exe") : "tar";
  const res = await runProcess(tar, ["-xf", zipPath, "-C", destDir], { cwd, env, logDir, timeoutMs: 120000 });
  if (res.code === 0) return;
  if (process.platform !== "win32") throw new Error(`tar failed to extract ${path.basename(zipPath)} (exit ${res.code}): ${res.stderr}`);
  const quote = (s) => `'${String(s).replace(/'/g, "''")}'`;
  const script = `$ErrorActionPreference='Stop'; Expand-Archive -LiteralPath ${quote(zipPath)} -DestinationPath ${quote(destDir)} -Force`;
  const ps = await runProcess("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script], { cwd, env, logDir, timeoutMs: 120000 });
  if (ps.code !== 0) throw new Error(`Failed to extract ${path.basename(zipPath)} (tar + Expand-Archive): ${ps.stderr || ps.stdout}`);
}
function requireFile(filePath, label) {
  let stat; try { stat = fs.statSync(filePath); } catch { throw new Error(`Missing ${label}: ${filePath}`); }
  if (!stat.isFile() || stat.size === 0) throw new Error(`Invalid or empty ${label}: ${filePath}`);
}
function readText(filePath) { try { return fs.readFileSync(filePath, "utf8"); } catch { return ""; } }
function isLoopbackAddr(addr) {
  const s = String(addr || "").trim();
  const m = s.match(/^\[([0-9a-fA-F:]+)\]:(\d+)$/) || s.match(/^([^:]+):(\d+)$/);
  if (!m) return false; const port = Number(m[2]);
  return Number.isInteger(port) && port > 0 && port <= 65535 && isLoopbackHost(m[1]);
}
function readServerState(serverJsonPath) { try { return JSON.parse(fs.readFileSync(serverJsonPath, "utf8")); } catch { return null; } }
export async function awaitHelperPid({ readState, isHostExited, timeoutMs = 10000, pollMs = 60, sleepFn = sleep }) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const raw = String(readState() || "");
    const m = raw.match(/(?:^|;)pid=(\d+)/);
    if (m) return Number(m[1]);
    if (raw.includes("error=")) throw new Error(`Windows helper failed to launch clowder serve: ${raw}`);
    if (isHostExited()) throw new Error(`Windows helper exited before reporting target pid${raw ? `: ${raw}` : ""}`);
    await sleepFn(pollMs);
  }
  throw new Error("Windows helper did not report target pid");
}
async function startServerWindows(ctx, cliPath, dbPath, serveCwd) {
  const stateFile = path.join(ctx.tempRoot, `winhost-${++ctx.seq}.state`);
  const host = spawn(ctx.winHelper, ["host", stateFile, serveCwd, cliPath, "serve", "--addr", "127.0.0.1:0", "--data", dbPath], {
    cwd: ctx.tempRoot, env: ctx.env, windowsHide: true, stdio: "ignore",
  });
  let hostError = null;
  host.on("error", (err) => { hostError = err; });
  const hostExit = new Promise((resolve) => host.on("exit", (code, signal) => resolve({ exited: true, code, signal })));
  const treeOpts = { env: ctx.env, cwd: ctx.tempRoot };
  const readState = () => readText(stateFile);
  const hostSettled = () => Boolean(hostError) || host.exitCode !== null;
  const readExit = () => {
    const raw = readState(), m = raw.match(/;code=(\d+)/);
    if (!m) return null; return { code: Number(m[1]), exited: /exited=1/.test(raw), raw };
  };
  let pid = 0;
  try {
    pid = await awaitHelperPid({ readState, isHostExited: hostSettled, timeoutMs: ctx.startTimeoutMs ?? 10000, sleepFn: ctx.sleepFn });
  } catch (err) {
    if (hostError) err.message += ` (${hostError.message})`;
    // PID not reported yet: give the helper's C# catch/finally a chance to terminate the target first.
    try {
      const exited = hostSettled() ? true : Boolean(await withTimeout(hostExit, 2500));
      if (!exited) {
        await terminateTree(host.pid, treeOpts);
        if (!(await withTimeout(hostExit, 3000))) throw new Error(`failed to terminate Windows helper pid=${host.pid}`);
      }
    } catch (killErr) { err.message += `\ncleanup failed: ${killErr.message}`; }
    throw err;
  }
  return {
    pid, hostPid: host.pid,
    isExited: () => hostSettled() || /exited=1/.test(readState()),
    waitExit: async (timeoutMs) => (await withTimeout(hostExit, timeoutMs)) ? readExit() : null,
    forceKill: async () => {
      if (!hostSettled()) {
        await terminateTree(pid, treeOpts);
        await withTimeout(hostExit, 3000);
        if (!hostSettled()) {
          await terminateTree(host.pid, treeOpts);
          if (!(await withTimeout(hostExit, 3000))) throw new Error(`failed to terminate Windows helper pid=${host.pid}`);
        }
      } else if (isPidAlive(pid)) await terminateTree(pid, treeOpts);
    },
    logs: () => readText(path.join(path.dirname(dbPath), "server.log")),
  };
}
function startServerUnix(ctx, cliPath, dbPath, serveCwd) {
  const id = ++ctx.seq;
  const outPath = path.join(ctx.logDir, `serve-${id}.out.log`), errPath = path.join(ctx.logDir, `serve-${id}.err.log`);
  const outFd = fs.openSync(outPath, "w"), errFd = fs.openSync(errPath, "w");
  let child;
  try {
    child = spawn(cliPath, ["serve", "--addr", "127.0.0.1:0", "--data", dbPath], {
      cwd: serveCwd, env: ctx.env, windowsHide: true, detached: true, stdio: ["ignore", outFd, errFd],
    });
  } finally { fs.closeSync(outFd); fs.closeSync(errFd); }
  let spawnErr = null;
  const exitPromise = new Promise((resolve) => {
    child.on("exit", (code, signal) => resolve({ exited: true, code, signal }));
    child.on("error", (err) => { spawnErr = err; resolve({ exited: true, code: null, signal: null, error: err.message }); });
  });
  const exited = () => spawnErr !== null || child.exitCode !== null || child.signalCode !== null;
  return {
    pid: child.pid,
    isExited: exited,
    exitedError: () => (spawnErr ? spawnErr.message : ""),
    terminate: () => { try { child.kill("SIGTERM"); } catch {} },
    waitExit: (timeoutMs) => withTimeout(exitPromise, timeoutMs, null),
    forceKill: async () => {
      if (exited()) return;
      await terminateTree(child.pid, { env: ctx.env, cwd: ctx.tempRoot, group: true, timeoutMs: 3000 });
      if (!(await withTimeout(exitPromise, 3000))) throw new Error(`clowder serve pid=${child.pid} did not exit after SIGKILL`);
    },
    logs: () => `${readText(outPath)}\n${readText(errPath)}`,
  };
}
async function waitForServerState(serverJsonPath, handle, dbPath, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    if (handle.isExited()) throw new Error(handle.exitedError?.() || "clowder serve exited before publishing server.json");
    const state = readServerState(serverJsonPath);
    if (state && state.pid === handle.pid) {
      last = state; const sameDb = isSamePath(state.dataPath, dbPath);
      if (sameDb && isLoopbackAddr(state.addr)) return state;
    }
    await sleep(100);
  }
  throw new Error(`Timed out waiting for valid server.json (pid=${handle.pid}, last=${JSON.stringify(last)})`);
}
async function waitHealthy(baseUrl, expectedTag, timeoutMs, isExited) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    if (isExited()) throw new Error("clowder serve exited before /api/v1/health passed");
    try {
      const res = await rawRequest(`${baseUrl}/api/v1/health`, { headers: { Accept: "application/json" }, timeoutMs: 5000 });
      verifyHealthResponse(expectedTag, res.status, res.body);
      return;
    } catch (err) { lastErr = err; await sleep(150); }
  }
  throw new Error(`Timed out waiting for /api/v1/health: ${lastErr ? lastErr.message : "no response"}`);
}
export async function startServer(ctx, cliPath, dbPath, serveCwd, expectedTag) {
  const serverJsonPath = path.join(path.dirname(dbPath), "server.json"); fs.rmSync(serverJsonPath, { force: true });
  const handle = process.platform === "win32"
    ? await startServerWindows(ctx, cliPath, dbPath, serveCwd)
    : startServerUnix(ctx, cliPath, dbPath, serveCwd);
  try {
    const state = await waitForServerState(serverJsonPath, handle, dbPath, ctx.startTimeoutMs ?? 30000);
    const baseUrl = `http://${state.addr}`;
    await waitHealthy(baseUrl, expectedTag, 30000, handle.isExited);
    return { handle, state, baseUrl };
  } catch (err) {
    try { await handle.forceKill(); } catch (killErr) { err.message += `\ncleanup failed: ${killErr.message}`; }
    const logs = (handle.logs() || "").trim().slice(-2000);
    throw new Error(`${err.message}${logs ? `\n--- server logs ---\n${logs}` : ""}`);
  }
}
async function stopServerGracefully(ctx, handle) {
  if (process.platform === "win32") {
    const outFile = path.join(ctx.tempRoot, `ctrlbreak-${++ctx.seq}.txt`);
    const res = await runProcess(ctx.winHelper, ["ctrlbreak", String(handle.pid), outFile], {
      cwd: ctx.tempRoot, env: ctx.env, logDir: ctx.logDir, timeoutMs: 10000,
    });
    const info = readText(outFile).trim();
    if (res.code !== 0 || !/sent=1/.test(info)) throw new Error(`Windows graceful stop failed (helper exit ${res.code}): ${info || res.stderr}`);
    const exit = await handle.waitExit(20000);
    if (!exit) throw new Error(`Timed out waiting for clowder serve pid=${handle.pid} after CTRL_BREAK_EVENT`);
    if (exit.code !== 0 || !exit.exited) throw new Error(`clowder serve did not exit gracefully after CTRL_BREAK_EVENT: ${exit.raw}`);
    return { exitCode: exit.code, detail: info };
  }
  handle.terminate();
  const exit = await handle.waitExit(15000);
  if (!exit) throw new Error(`Timed out waiting for clowder serve pid=${handle.pid} after SIGTERM`);
  if (exit.code !== 0 || exit.signal !== null) throw new Error(`clowder serve did not exit gracefully after SIGTERM: code=${exit.code} signal=${exit.signal}`);
  return { exitCode: exit.code, detail: "SIGTERM" };
}
export async function verifyRelease({ tag: requestedTag = "", log = console.log } = {}) {
  const tag = requestedTag ? validateTag(requestedTag) : await resolveLatestTag();
  log(`[verify-release] target tag: ${tag}`);
  return withTempRoot(async (tempRoot) => {
    const logDir = path.join(tempRoot, "logs");
    fs.mkdirSync(logDir, { recursive: true });
    const ctx = { tempRoot, logDir, seq: 0, env: buildIsolatedEnv(tempRoot), winHelper: null };
    return runReleaseSmoke(ctx, tag, log);
  }, () => log("[verify-release] ✓ temp dir removed"));
}
async function runReleaseSmoke(ctx, tag, log) {
  const { tempRoot, logDir, env } = ctx;
  const downloads = path.join(tempRoot, "downloads"); fs.mkdirSync(downloads, { recursive: true });
  const assetBase = `https://github.com/${REPO}/releases/download/${tag}`;
  log("[verify-release] 1/7 anonymous checksums.txt download");
  const checksumsPath = path.join(downloads, "checksums.txt");
  const checksumsDl = await downloadFile(`${assetBase}/checksums.txt`, checksumsPath);
  const checksums = parseChecksumIndex(fs.readFileSync(checksumsPath, "utf8"));
  log(`[verify-release] ✓ checksums.txt entries=${checksums.size} sha256=${checksumsDl.sha256}`);
  let cliPath;
  if (process.platform === "win32") {
    log("[verify-release] 2/7 download + verify + extract Windows CLI/desktop zips");
    const cliZipName = `clowder_${tag}_windows_amd64.zip`, desktopZipName = `Clowder-AI_${tag}_windows_amd64.zip`;
    const cliExpected = requireChecksum(checksums, cliZipName);
    const cliZipPath = path.join(downloads, cliZipName);
    const cliDl = await downloadFile(`${assetBase}/${cliZipName}`, cliZipPath, cliExpected);
    log(`[verify-release] ✓ ${cliZipName} sha256=${cliDl.sha256} bytes=${cliDl.bytes}`);
    const desktopShaName = `${desktopZipName}.sha256`, desktopShaPath = path.join(downloads, desktopShaName);
    await downloadFile(`${assetBase}/${desktopShaName}`, desktopShaPath);
    const desktopIndex = parseChecksumIndex(fs.readFileSync(desktopShaPath, "utf8"));
    const desktopExpected = requireChecksum(desktopIndex, desktopZipName);
    const desktopZipPath = path.join(downloads, desktopZipName);
    const desktopDl = await downloadFile(`${assetBase}/${desktopZipName}`, desktopZipPath, desktopExpected);
    log(`[verify-release] ✓ ${desktopZipName} sha256=${desktopDl.sha256} bytes=${desktopDl.bytes}`);
    const cliExtract = path.join(tempRoot, "extract-cli"), desktopExtract = path.join(tempRoot, "extract-desktop");
    await extractZip(cliZipPath, cliExtract, env, tempRoot, logDir);
    await extractZip(desktopZipPath, desktopExtract, env, tempRoot, logDir);
    cliPath = path.join(cliExtract, "clowder.exe");
    requireFile(cliPath, `${cliZipName} root clowder.exe`);
    requireFile(path.join(desktopExtract, "clowder-desktop.exe"), `${desktopZipName} root clowder-desktop.exe`);
    requireFile(path.join(desktopExtract, "clowder.exe"), `${desktopZipName} root clowder.exe`);
    log("[verify-release] ✓ Windows zip structure: CLI(zip)->clowder.exe; desktop(zip)->clowder-desktop.exe+clowder.exe");
    ctx.winHelper = await prepareWindowsHelper(tempRoot, env, logDir);
  } else {
    log("[verify-release] 2/7 install via scripts/install.sh into isolated CLOWDER_INSTALL_DIR");
    const installDir = path.join(tempRoot, "install");
    fs.mkdirSync(installDir, { recursive: true });
    const osName = process.platform === "darwin" ? "darwin" : "linux";
    const arch = process.arch === "arm64" ? "arm64" : "amd64";
    const archiveName = `clowder_${tag}_${osName}_${arch}.tar.gz`;
    requireChecksum(checksums, archiveName);
    const installScript = path.join(path.dirname(fileURLToPath(import.meta.url)), "install.sh");
    const installEnv = { ...env, CLOWDER_INSTALL_DIR: installDir, CLOWDER_VERSION: tag, CLOWDER_REPO: REPO };
    const res = await runProcess("sh", [installScript], { cwd: tempRoot, env: installEnv, logDir, timeoutMs: 300000 });
    if (res.code !== 0) throw new Error(`scripts/install.sh failed (exit ${res.code}): ${res.stderr || res.stdout}`);
    cliPath = path.join(installDir, "clowder");
    requireFile(cliPath, "installed clowder CLI");
    log(`[verify-release] ✓ scripts/install.sh installed ${archiveName} into isolated dir`);
  }
  log("[verify-release] 3/7 clowder version exact match");
  const verRes = await runProcess(cliPath, ["version"], { cwd: tempRoot, env, logDir, timeoutMs: 20000 });
  if (verRes.code !== 0) throw new Error(`clowder version failed (exit ${verRes.code}): ${verRes.stderr || verRes.stdout}`);
  verifyVersionOutput(verRes.stdout, tag);
  log(`[verify-release] ✓ version: ${verRes.stdout.trim()}`);
  const dataDir = path.join(tempRoot, "data"), dbPath = path.join(dataDir, "smoke.db");
  const serveCwd = path.join(tempRoot, "cwd-serve"), projectPath = path.join(tempRoot, "cwd-project", "smoke-project");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(serveCwd, { recursive: true });
  fs.mkdirSync(projectPath, { recursive: true });
  const projectName = `smoke-${crypto.randomBytes(4).toString("hex")}`;
  let handle = null;
  try {
    log("[verify-release] 4/7 isolated serve #1: health + HTML/assets");
    const run1 = await startServer(ctx, cliPath, dbPath, serveCwd, tag);
    handle = run1.handle;
    const surface1 = await verifyServerSurface(run1.baseUrl, tag);
    log(`[verify-release] ✓ run1 pid=${handle.pid} addr=${run1.state.addr} health=${surface1.health.status} root=${surface1.rootStatus} assets=${surface1.assets.length} [${surface1.assets.map((a) => `${a.ref}(${a.contentType},${a.bytes}B)`).join(", ")}]`);
    log("[verify-release] 5/7 primary public update check (/api/v1/update/check)");
    const upd = await verifyPublicUpdateCheck(run1.baseUrl);
    log(`[verify-release] ✓ update check state=${upd.state} latest=${upd.latestVersion} current=${upd.currentVersion || tag}`);
    log("[verify-release] 6/7 lightweight project write/read");
    const project = await verifyProjectWriteRead(run1.baseUrl, { name: projectName, path: projectPath });
    log(`[verify-release] ✓ project created id=${project.id} name=${project.name} path=${project.path}`);
    log("[verify-release] 7/7 graceful stop #1 + restart persistence");
    const stop1 = await stopServerGracefully(ctx, handle);
    handle = null;
    log(`[verify-release] ✓ run1 graceful stop exit=${stop1.exitCode} (${stop1.detail})`);
    const run2 = await startServer(ctx, cliPath, dbPath, serveCwd, tag);
    handle = run2.handle;
    if (run2.handle.pid === run1.handle.pid) throw new Error("Second server start reused the same PID");
    const persisted = await verifyProjectPersisted(run2.baseUrl, project);
    log(`[verify-release] ✓ run2 pid=${run2.handle.pid} addr=${run2.state.addr} health=200 persisted id=${persisted.id} name=${persisted.name} path=${persisted.path}`);
    const stop2 = await stopServerGracefully(ctx, handle);
    handle = null;
    log(`[verify-release] ✓ run2 graceful stop exit=${stop2.exitCode} (${stop2.detail})`);
    log(`[verify-release] PASS ${tag}: anonymous download + checksums + install/extract + version + serve/assets + update-check + write/read + graceful restart persistence`);
    return { tag, project, pid1: run1.handle.pid, pid2: run2.handle.pid, addr1: run1.state.addr, addr2: run2.state.addr };
  } finally {
    if (handle) await handle.forceKill();
  }
}
function usage() {
  console.log("Usage: node scripts/verify-public-release.mjs [--tag vX.Y.Z]\n\nWithout --tag, resolves the public latest release via HTTPS redirect (anonymous).");
}
async function main() {
  let tag = "";
  try {
    for (let i = 2; i < process.argv.length; i++) {
      const a = process.argv[i];
      if (a === "-h" || a === "--help") { usage(); return; }
      if (a === "--tag" || a.startsWith("--tag=")) {
        tag = a === "--tag" ? process.argv[++i] : a.slice(6);
        if (!tag) throw new Error("--tag requires a value");
      } else throw new Error(`Unknown argument: ${a}`);
    }
    if (tag) validateTag(tag);
  } catch (err) {
    console.error(`[verify-release] ${err.message}`); usage(); process.exitCode = 2; return;
  }
  try { await verifyRelease({ tag }); } catch (err) {
    console.error(`[verify-release] FAIL: ${err.message}`); process.exitCode = 1;
  }
}
const isMain = process.argv[1] && isSamePath(process.argv[1], fileURLToPath(import.meta.url));
if (isMain) main();
