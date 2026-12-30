import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import path from "node:path";

export const REPO = "zts212653/clowder-ai";
const USER_AGENT = "clowder-public-release-verify";
const TAG_RE = /^v[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/;
const DOWNLOAD_HOSTS = new Set(["github.com", "api.github.com"]);
const DOWNLOAD_DEADLINE_MS = 300000;
const DOWNLOAD_IDLE_MS = 180000;

export function validateTag(raw) {
  const tag = String(raw || "").trim();
  if (!TAG_RE.test(tag)) throw new Error(`Invalid release tag "${raw}" (expected vX.Y.Z or vX.Y.Z-beta.N)`);
  return tag;
}

export function parseTagFromReleaseLocation(location) {
  if (!location) return "";
  try {
    const u = new URL(String(location), `https://github.com/${REPO}/releases`);
    if (u.protocol !== "https:" || u.hostname !== "github.com") return "";
    const m = u.pathname.match(/^\/zts212653\/clowder-ai\/releases\/tag\/([^/]+)\/?$/);
    return m ? decodeURIComponent(m[1]) : "";
  } catch {
    return "";
  }
}

export function isLoopbackHost(hostname) {
  const h = String(hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
  return h === "localhost" || h === "::1" || /^127(?:\.\d{1,3}){3}$/.test(h);
}

// Dedicated direct agent for loopback smoke endpoints: ignores HTTP(S)_PROXY / NODE_USE_ENV_PROXY
// without touching the global agent or proxy env, so public HTTPS downloads keep env proxy support.
const DIRECT_LOOPBACK_AGENT = new http.Agent({
  keepAlive: false,
  proxyEnv: {},
  createConnection: (opts, cb) => net.connect({ host: opts.host, port: opts.port }, cb),
});

export function rawRequest(url, { method = "GET", headers = {}, body = null, timeoutMs = 30000 } = {}) {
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
    if (body) req.write(body);
    req.end();
  });
}

export async function resolveLatestTag({ request = rawRequest } = {}) {
  try {
    const res = await request(`https://github.com/${REPO}/releases/latest`, {
      headers: { "User-Agent": USER_AGENT, Accept: "text/html" },
      timeoutMs: 20000,
    });
    if (res.status >= 300 && res.status < 400 && res.headers.location) {
      const tag = parseTagFromReleaseLocation(res.headers.location);
      if (tag) return validateTag(tag);
    }
  } catch { /* fall through to the anonymous GitHub API fallback */ }
  const res = await request(`https://api.github.com/repos/${REPO}/releases/latest`, {
    headers: { "User-Agent": USER_AGENT, Accept: "application/vnd.github+json" },
    timeoutMs: 20000,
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
  const fields = line.split(/\s+/);
  if (fields.length < 2 || fields[0] !== "clowder") throw new Error(`Unexpected version output: ${JSON.stringify(line)}`);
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
  const found = projects.find((p) => p && p.id === expected.id);
  if (!found) throw new Error(`Persisted project ${expected.id} missing from /api/v1/projects`);
  if (found.name !== expected.name) throw new Error(`Persisted project ${expected.id} name mismatch: expected ${expected.name}, got ${found.name}`);
  if (!isSamePath(found.path, expected.path, opts)) {
    const expectedPath = canonicalizePath(expected.path, { realpath: opts.realpath, pathMod: opts.platform === "win32" ? path.win32 : path }) || expected.path;
    throw new Error(`Persisted project ${expected.id} path mismatch: expected ${expectedPath}, got ${found.path}`);
  }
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
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: Buffer.from(JSON.stringify(project)),
    timeoutMs: 15000,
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

export async function downloadFile(url, dest, expectedSha256 = "") {
  const tmp = `${dest}.part`;
  fs.rmSync(tmp, { force: true });
  try {
    const result = await downloadHttps(url, tmp);
    if (expectedSha256) verifyChecksum(result.sha256, expectedSha256, path.basename(dest));
    fs.rmSync(dest, { force: true });
    fs.renameSync(tmp, dest);
    return result;
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}
