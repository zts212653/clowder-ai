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
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
export const REPO = "zts212653/clowder-ai";
const USER_AGENT = "clowder-public-release-verify";
const TAG_RE = /^v[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/;
const BLOCKED_ENV = new Set(["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"]);
const ISOLATED_KEYS = new Set([
  "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TMPDIR", "TEMP", "TMP", "CURL_HOME", "CURLRC",
  "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "DO_NOT_TRACK",
]);
const DOWNLOAD_HOSTS = new Set(["github.com", "api.github.com"]);
const DOWNLOAD_DEADLINE_MS = 300000;
const DOWNLOAD_IDLE_MS = 180000;
const WIN_HELPER_CS = String.raw`
using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
public static class WinHelper {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct STARTUPINFO {
        public int cb; public string lpReserved, lpDesktop, lpTitle;
        public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
        public short wShowWindow, cbReserved2; public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId; }
    delegate bool HandlerRoutine(uint ctrlType);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool CreateProcessW(string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, ref STARTUPINFO si, out PROCESS_INFORMATION pi);
    [DllImport("kernel32.dll", SetLastError = true)] static extern uint WaitForSingleObject(IntPtr h, uint ms);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetExitCodeProcess(IntPtr h, out uint code);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateProcess(IntPtr h, uint code);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr h);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool FreeConsole();
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool AttachConsole(uint pid);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetConsoleCtrlHandler(HandlerRoutine handler, bool add);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool GenerateConsoleCtrlEvent(uint ctrlEvent, uint processGroupId);
    [DllImport("kernel32.dll", SetLastError = true)] static extern uint GetConsoleProcessList(uint[] list, uint count);
    [DllImport("kernel32.dll", SetLastError = true)] static extern uint GetLastError();
    static string Quote(string a) {
        if (a.Length > 0 && a.IndexOfAny(new char[] { ' ', '\t', '"' }) < 0) return a;
        var sb = new StringBuilder("\""); int bs = 0;
        foreach (char c in a) {
            if (c == '\\') { bs++; continue; }
            if (c == '"') { sb.Append('\\', bs * 2 + 1).Append('"'); bs = 0; continue; }
            if (bs > 0) { sb.Append('\\', bs); bs = 0; } sb.Append(c);
        }
        return sb.Append('\\', bs * 2).Append('"').ToString();
    }
    public static int Main(string[] args) {
        if (args.Length >= 1 && args[0] == "host") return Host(args);
        if (args.Length >= 3 && args[0] == "ctrlbreak") return CtrlBreak(uint.Parse(args[1]), args[2]);
        return 2;
    }
    static int Host(string[] args) {
        if (args.Length < 4) return 2;
        string state = args[1], cwd = args[2], exe = args[3];
        var cmd = new StringBuilder(Quote(exe));
        for (int i = 4; i < args.Length; i++) cmd.Append(' ').Append(Quote(args[i]));
        var si = new STARTUPINFO(); si.cb = Marshal.SizeOf(typeof(STARTUPINFO)); si.dwFlags = 1; si.wShowWindow = 0; // SW_HIDE
        PROCESS_INFORMATION pi;
        // CREATE_NEW_CONSOLE only: hidden dedicated console, target is group leader (group id == pid).
        // CREATE_NEW_PROCESS_GROUP is ignored with CREATE_NEW_CONSOLE; CTRL_BREAK_EVENT targets pi.dwProcessId.
        if (!CreateProcessW(exe, cmd, IntPtr.Zero, IntPtr.Zero, false, 0x10, IntPtr.Zero, cwd, ref si, out pi)) {
            try { File.WriteAllText(state, "error=" + GetLastError()); } catch {} return 3;
        }
        int targetPid = pi.dwProcessId, exitCode = 137; bool exited = false;
        try {
            File.WriteAllText(state, "pid=" + targetPid + ";code=running");
            uint wait = WaitForSingleObject(pi.hProcess, 120000), code = 0;
            exited = wait == 0 && GetExitCodeProcess(pi.hProcess, out code);
            if (exited) exitCode = (int)code; else TerminateProcess(pi.hProcess, 137);
            File.WriteAllText(state, "pid=" + targetPid + ";code=" + exitCode + ";exited=" + (exited ? "1" : "0"));
            return 0;
        } catch (Exception) {
            if (!exited) { TerminateProcess(pi.hProcess, 137); WaitForSingleObject(pi.hProcess, 5000); }
            try { File.WriteAllText(state, "pid=" + targetPid + ";code=137;exited=0;error=state-write-failed"); } catch {}
            return 4;
        } finally { CloseHandle(pi.hThread); CloseHandle(pi.hProcess); }
    }
    static int CtrlBreak(uint targetPid, string outPath) {
        var sb = new StringBuilder(); FreeConsole();
        bool attached = AttachConsole(targetPid);
        sb.Append("attached=").Append(attached ? "1" : "0").Append(";err=").Append(GetLastError()).Append(";");
        if (!attached) { File.WriteAllText(outPath, sb.ToString()); return 3; }
        HandlerRoutine handler = delegate(uint t) { return true; };
        bool set = SetConsoleCtrlHandler(handler, true); GC.KeepAlive(handler);
        uint[] pids = new uint[64]; uint n = GetConsoleProcessList(pids, (uint)pids.Length);
        uint self = (uint)Process.GetCurrentProcess().Id; bool targetPresent = false, safe = n >= 1 && n <= 2;
        sb.Append("handler=").Append(set ? "1" : "0").Append(";pids=");
        for (uint i = 0; i < n && i < pids.Length; i++) {
            sb.Append(pids[i]).Append(",");
            if (pids[i] == targetPid) targetPresent = true;
            if (pids[i] != targetPid && pids[i] != self) safe = false;
        }
        sb.Append(";self=").Append(self).Append(";");
        if (!targetPresent || !safe) { File.WriteAllText(outPath, sb.Append("refused=1;").ToString()); return 4; }
        // Console membership verified above (only target+self); group 0 signals every process in this
        // dedicated console. Helper's handler returns true (ignores it); target Go gets CTRL_BREAK_EVENT.
        bool sent = GenerateConsoleCtrlEvent(1, 0);
        sb.Append("sent=").Append(sent ? "1" : "0").Append(";err=").Append(GetLastError()).Append(";");
        File.WriteAllText(outPath, sb.ToString()); return sent ? 0 : 5;
    }
}
`;
export function validateTag(raw) {
  const tag = String(raw || "").trim(); if (!TAG_RE.test(tag)) throw new Error(`Invalid release tag "${raw}" (expected vX.Y.Z or vX.Y.Z-beta.N)`); return tag;
}
export function parseTagFromReleaseLocation(location) {
  if (!location) return "";
  try {
    const u = new URL(String(location), `https://github.com/${REPO}/releases`); if (u.protocol !== "https:" || u.hostname !== "github.com") return "";
    const m = u.pathname.match(/^\/zts212653\/clowder-ai\/releases\/tag\/([^/]+)\/?$/);
    return m ? decodeURIComponent(m[1]) : "";
  } catch { return ""; }
}
function isLoopbackHost(hostname) {
  const h = String(hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
  return h === "localhost" || h === "::1" || /^127(?:\.\d{1,3}){3}$/.test(h);
}
// Dedicated direct agent for loopback smoke endpoints: ignores HTTP(S)_PROXY / NODE_USE_ENV_PROXY
// without touching the global agent or proxy env, so public HTTPS downloads keep env proxy support.
const DIRECT_LOOPBACK_AGENT = new http.Agent({
  keepAlive: false, proxyEnv: {},
  createConnection: (opts, cb) => net.connect({ host: opts.host, port: opts.port }, cb),
});
function rawRequest(url, { method = "GET", headers = {}, body = null, timeoutMs = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(url); } catch (err) { reject(err); return; }
    const mod = u.protocol === "https:" ? https : u.protocol === "http:" ? http : null;
    if (!mod) { reject(new Error(`Unsupported URL protocol: ${url}`)); return; }
    const opts = { method, headers };
    if (u.protocol === "http:" && isLoopbackHost(u.hostname)) opts.agent = DIRECT_LOOPBACK_AGENT;
    const req = mod.request(u, opts, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode || 0, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on("error", reject);
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`Request timeout (${timeoutMs}ms): ${url}`)));
    req.on("error", reject);
    if (body) req.write(body); req.end();
  });
}
export async function resolveLatestTag({ request = rawRequest } = {}) {
  try {
    const res = await request(`https://github.com/${REPO}/releases/latest`, {
      headers: { "User-Agent": USER_AGENT, Accept: "text/html" }, timeoutMs: 20000,
    });
    if (res.status >= 300 && res.status < 400 && res.headers.location) {
      const tag = parseTagFromReleaseLocation(res.headers.location);
      if (tag) return validateTag(tag);
    }
  } catch { /* fall through to the anonymous GitHub API fallback */ }
  const res = await request(`https://api.github.com/repos/${REPO}/releases/latest`, {
    headers: { "User-Agent": USER_AGENT, Accept: "application/vnd.github+json" }, timeoutMs: 20000,
  });
  if (res.status !== 200) throw new Error(`Failed to resolve latest release tag (anonymous API HTTP ${res.status})`);
  let json;
  try { json = JSON.parse(res.body.toString("utf8")); } catch { throw new Error("Invalid JSON from anonymous latest-release API"); }
  return validateTag(json.tag_name);
}
export function parseChecksumIndex(text) {
  const index = new Map();
  for (const rawLine of String(text || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const m = line.match(/^([0-9a-fA-F]{64})[ \t]+\*?([^\s/\\]+)$/);
    if (!m) throw new Error(`Invalid checksum line: ${line}`);
    const hash = m[1].toLowerCase(), name = m[2];
    if (name === "." || name === "..") throw new Error(`Invalid checksum filename: ${name}`);
    if (index.has(name)) throw new Error(`Duplicate checksum entry: ${name}`);
    index.set(name, hash);
  }
  if (index.size === 0) throw new Error("Checksum file is empty");
  return index;
}
export function requireChecksum(index, filename) {
  if (!filename || /[\\/]/.test(filename) || filename === "." || filename === "..") throw new Error(`Invalid asset filename: ${filename}`);
  if (!index.has(filename)) throw new Error(`Checksum entry missing for ${filename}`);
  return index.get(filename);
}
export function verifyChecksum(actual, expected, label) {
  const a = String(actual || "").trim().toLowerCase(), e = String(expected || "").trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(a)) throw new Error(`Invalid actual SHA256 for ${label}: ${actual}`);
  if (!/^[0-9a-f]{64}$/.test(e)) throw new Error(`Invalid expected SHA256 for ${label}: ${expected}`);
  if (a !== e) throw new Error(`Checksum mismatch for ${label}: expected ${e}, got ${a}`);
  return a;
}
export function verifyVersionOutput(output, expectedTag) {
  const tag = validateTag(expectedTag);
  const line = String(output || "").split(/\r?\n/).map((s) => s.trim()).find(Boolean) || "";
  const fields = line.split(/\s+/); if (fields.length < 2 || fields[0] !== "clowder") throw new Error(`Unexpected version output: ${JSON.stringify(line)}`);
  if (fields[1] !== tag) throw new Error(`Version mismatch: expected ${tag}, got ${fields[1]}`);
  return fields[1];
}
export function extractAssetRefs(html) {
  const refs = [], re = /(?:src|href)\s*=\s*["'](\/assets\/[^"'<>]+\.(?:js|css))["']/g;
  let m;
  while ((m = re.exec(String(html || "")))) {
    const ref = m[1];
    if (ref.includes("..") || !/^\/assets\/[A-Za-z0-9._/-]+\.(?:js|css)$/.test(ref)) throw new Error(`Invalid asset reference in index.html: ${ref}`);
    if (!refs.includes(ref)) refs.push(ref);
  }
  for (const ext of [".js", ".css"]) if (!refs.some((r) => r.endsWith(ext))) throw new Error(`index.html is missing bundled /assets/*${ext} reference`);
  return refs;
}
export function verifyAssetResponse(ref, status, contentType, body) {
  if (status !== 200) throw new Error(`Static asset ${ref} returned HTTP ${status}`);
  const ct = String(contentType || "").trim();
  if (!ct) throw new Error(`Static asset ${ref} missing Content-Type`);
  if (/text\/html/i.test(ct)) throw new Error(`Static asset ${ref} returned HTML Content-Type: ${ct}`);
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body || ""), "utf8");
  if (buf.length === 0) throw new Error(`Static asset ${ref} returned empty body`);
  const head = buf.subarray(0, 256).toString("utf8").trimStart().toLowerCase();
  if (head.startsWith("<!doctype html") || head.startsWith("<html")) throw new Error(`Static asset ${ref} returned HTML body`);
  return { ref, contentType: ct, bytes: buf.length };
}
export function verifyHealthResponse(expectedTag, status, body) {
  if (status !== 200) throw new Error(`/api/v1/health returned HTTP ${status}`);
  let json;
  try { json = JSON.parse(Buffer.isBuffer(body) ? body.toString("utf8") : String(body || "")); } catch { throw new Error("Invalid JSON from /api/v1/health"); }
  if (json.status !== "ok") throw new Error(`/api/v1/health status is ${JSON.stringify(json.status)}`);
  if (json.version && json.version !== expectedTag) throw new Error(`/api/v1/health version mismatch: expected ${expectedTag}, got ${json.version}`);
  return json;
}
export function canonicalizePath(targetPath, { realpath = fs.realpathSync.native, pathMod = path } = {}) {
  const raw = String(targetPath || "").trim();
  if (!raw) return "";
  const resolved = pathMod.resolve(raw);
  const tail = [];
  let cur = resolved;
  while (true) {
    try {
      const real = realpath(cur);
      return tail.length ? pathMod.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = pathMod.dirname(cur);
      if (parent === cur) return resolved;
      tail.push(pathMod.basename(cur));
      cur = parent;
    }
  }
}
export function isSamePath(a, b, { realpath = fs.realpathSync.native, platform = process.platform } = {}) {
  if (!String(a || "").trim() || !String(b || "").trim()) return false;
  const pathMod = platform === "win32" ? path.win32 : path;
  const norm = (p) => {
    const c = canonicalizePath(p, { realpath, pathMod });
    return platform === "win32" ? c.toLowerCase() : c;
  };
  return norm(a) === norm(b);
}
export function verifyProjectPresence(payload, expected, opts = {}) {
  let data = payload;
  if (typeof payload === "string" || Buffer.isBuffer(payload)) {
    try { data = JSON.parse(Buffer.isBuffer(payload) ? payload.toString("utf8") : payload); } catch { throw new Error("Invalid JSON from /api/v1/projects"); }
  }
  const projects = Array.isArray(data) ? data : data && data.projects;
  if (!Array.isArray(projects)) throw new Error("Unexpected /api/v1/projects payload: missing projects array");
  const found = projects.find((p) => p && p.id === expected.id); if (!found) throw new Error(`Persisted project ${expected.id} missing from /api/v1/projects`);
  if (found.name !== expected.name) throw new Error(`Persisted project ${expected.id} name mismatch: expected ${expected.name}, got ${found.name}`);
  if (!isSamePath(found.path, expected.path, opts)) throw new Error(`Persisted project ${expected.id} path mismatch: expected ${canonicalizePath(expected.path, { realpath: opts.realpath, pathMod: opts.platform === "win32" ? path.win32 : path }) || expected.path}, got ${found.path}`);
  return found;
}
export async function verifyServerSurface(baseUrl, expectedTag, { request = rawRequest } = {}) {
  const base = String(baseUrl).replace(/\/+$/, "");
  const healthRes = await request(`${base}/api/v1/health`, { headers: { Accept: "application/json" }, timeoutMs: 15000 });
  const health = verifyHealthResponse(expectedTag, healthRes.status, healthRes.body);
  const rootRes = await request(`${base}/`, { headers: { Accept: "text/html" }, timeoutMs: 15000 });
  if (rootRes.status !== 200) throw new Error(`GET / returned HTTP ${rootRes.status}`);
  const rootContentType = String(rootRes.headers["content-type"] || "");
  if (!/text\/html/i.test(rootContentType)) throw new Error(`GET / did not return text/html (got ${rootContentType || "<empty>"})`);
  const refs = extractAssetRefs(rootRes.body.toString("utf8"));
  const assets = [];
  for (const ref of refs) {
    const res = await request(`${base}${ref}`, { headers: { Accept: "*/*" }, timeoutMs: 15000 });
    assets.push(verifyAssetResponse(ref, res.status, res.headers["content-type"], res.body));
  }
  return { health, rootStatus: rootRes.status, rootContentType, assets };
}
export async function verifyProjectWriteRead(baseUrl, project, { request = rawRequest } = {}) {
  const base = String(baseUrl).replace(/\/+$/, "");
  const res = await request(`${base}/api/v1/projects`, {
    method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: Buffer.from(JSON.stringify(project)), timeoutMs: 15000,
  });
  if (res.status !== 201) throw new Error(`POST /api/v1/projects returned HTTP ${res.status}: ${res.body.toString("utf8").slice(0, 300)}`);
  let created;
  try { created = JSON.parse(res.body.toString("utf8")); } catch { throw new Error("Invalid JSON from POST /api/v1/projects"); }
  if (!created || !created.id) throw new Error("Created project is missing id");
  const expected = { id: created.id, name: project.name, path: project.path };
  verifyProjectPresence({ projects: [created] }, expected);
  const listRes = await request(`${base}/api/v1/projects`, { headers: { Accept: "application/json" }, timeoutMs: 15000 });
  if (listRes.status !== 200) throw new Error(`GET /api/v1/projects returned HTTP ${listRes.status}`);
  verifyProjectPresence(listRes.body, expected);
  return expected;
}
export function verifyUpdateCheckResponse(status, body) {
  if (status !== 200) throw new Error(`POST /api/v1/update/check returned HTTP ${status}`);
  let json;
  try { json = JSON.parse(Buffer.isBuffer(body) ? body.toString("utf8") : String(body || "")); } catch { throw new Error("Invalid JSON from /api/v1/update/check"); }
  if (json.error) throw new Error(`/api/v1/update/check returned error: ${json.error}`);
  if (json.state !== "up_to_date" && json.state !== "available") throw new Error(`/api/v1/update/check unexpected state=${JSON.stringify(json.state)}`);
  if (!String(json.latestVersion || "").trim()) throw new Error("/api/v1/update/check missing latestVersion");
  return json;
}
export async function verifyPublicUpdateCheck(baseUrl, { request = rawRequest } = {}) {
  const base = String(baseUrl).replace(/\/+$/, "");
  const res = await request(`${base}/api/v1/update/check`, { method: "POST", headers: { Accept: "application/json" }, timeoutMs: 30000 });
  return verifyUpdateCheckResponse(res.status, res.body);
}
export async function verifyProjectPersisted(baseUrl, expected, { request = rawRequest } = {}) {
  const base = String(baseUrl).replace(/\/+$/, "");
  const res = await request(`${base}/api/v1/projects`, { headers: { Accept: "application/json" }, timeoutMs: 15000 });
  if (res.status !== 200) throw new Error(`GET /api/v1/projects returned HTTP ${res.status}`);
  return verifyProjectPresence(res.body, expected);
}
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
export function validateDownloadUrl(raw) {
  let u;
  try { u = new URL(String(raw)); } catch { throw new Error(`Invalid download URL: ${raw}`); }
  if (u.protocol !== "https:") throw new Error(`Anonymous downloads must use HTTPS: ${raw}`);
  if (u.username || u.password) throw new Error(`Download URL must not contain credentials: ${raw}`);
  const host = u.hostname.toLowerCase();
  if (!DOWNLOAD_HOSTS.has(host) && !host.endsWith(".githubusercontent.com")) throw new Error(`Download host not allowed: ${host || "<empty>"}`);
  return u;
}
export function downloadHttps(url, destTmp, opts = {}) {
  const { redirects = 0, deadline = Date.now() + DOWNLOAD_DEADLINE_MS, request = https.get } = opts;
  return new Promise((resolve, reject) => {
    let u;
    try { u = validateDownloadUrl(url); } catch (err) { reject(err); return; }
    const remaining = deadline - Date.now();
    if (remaining <= 0) { reject(new Error(`Download deadline exceeded (${DOWNLOAD_DEADLINE_MS}ms): ${url}`)); return; }
    let settled = false, out = null, req = null, activeRes = null;
    const finish = (err, val) => {
      if (settled) return; settled = true; clearTimeout(timer);
      if (!err) { resolve(val); return; }
      try { out?.destroy(); } catch {} try { activeRes?.destroy(); } catch {} try { req?.destroy(); } catch {}
      reject(err);
    };
    const timer = setTimeout(() => finish(new Error(`Download deadline exceeded (${DOWNLOAD_DEADLINE_MS}ms): ${url}`)), remaining);
    try {
      req = request(u, { headers: { "User-Agent": USER_AGENT, Accept: "application/octet-stream" } }, (res) => {
        activeRes = res;
        const status = res.statusCode || 0;
        if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
          res.resume();
          if (redirects >= 5) { finish(new Error(`Too many redirects downloading ${url}`)); return; }
          let next;
          try { next = validateDownloadUrl(new URL(res.headers.location, u).href); } catch (err) { finish(err); return; }
          clearTimeout(timer);
          downloadHttps(next, destTmp, { redirects: redirects + 1, deadline, request }).then((r) => finish(null, r), (e) => finish(e));
          return;
        }
        if (status !== 200) { res.resume(); finish(new Error(`Download failed HTTP ${status}: ${url}`)); return; }
        const hash = crypto.createHash("sha256");
        out = fs.createWriteStream(destTmp); let bytes = 0;
        res.on("data", (chunk) => { hash.update(chunk); bytes += chunk.length; });
        res.on("error", (err) => finish(err));
        out.on("error", (err) => finish(err));
        out.on("finish", () => finish(null, { sha256: hash.digest("hex"), bytes }));
        res.pipe(out);
      });
      req.setTimeout(DOWNLOAD_IDLE_MS, () => req.destroy(new Error(`Download timeout: ${url}`)));
      req.on("error", (err) => finish(err));
    } catch (err) { finish(err); }
  });
}
async function downloadFile(url, dest, expectedSha256 = "") {
  const tmp = `${dest}.part`;
  fs.rmSync(tmp, { force: true });
  try {
    const result = await downloadHttps(url, tmp);
    if (expectedSha256) verifyChecksum(result.sha256, expectedSha256, path.basename(dest));
    fs.rmSync(dest, { force: true }); fs.renameSync(tmp, dest); return result;
  } catch (err) {
    fs.rmSync(tmp, { force: true }); throw err;
  }
}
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
  fs.writeFileSync(src, WIN_HELPER_CS, "utf8");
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
