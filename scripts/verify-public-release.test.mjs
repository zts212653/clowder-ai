import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import {
  awaitHelperPid,
  buildIsolatedEnv,
  canonicalizePath,
  downloadHttps,
  extractAssetRefs,
  isSamePath,
  parseChecksumIndex,
  parseTagFromReleaseLocation,
  prepareWindowsHelper,
  requireChecksum,
  resolveLatestTag,
  runProcess,
  startServer,
  validateTag,
  validateDownloadUrl,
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
  withTempRoot,
} from "./verify-public-release.mjs";

const MODULE_URL = new URL("./verify-public-release.mjs", import.meta.url).href;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function isAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (err) { return err.code === "EPERM"; }
}
// Real v2.0.47 public release samples (anonymous download).
const REAL_CHECKSUMS = [
  "ab38b5ba85792b16f1662e8aecabadbd5b72907522cbc4583324bac6745fbb48  clowder_v2.0.47_darwin_arm64.tar.gz",
  "1774681e7901ca6c9126fcaaf2e6fe9c464b91e184095bc1a13d7039935f1c51  clowder_v2.0.47_linux_amd64.tar.gz",
  "bfa916bc80865883a778ed891ec63b22e938478f1ed39f5ed7937195f0df228e  clowder_v2.0.47_linux_arm64.tar.gz",
  "ed5bc41f323259d4ccd84c0c5a23c851210fbffc5f31312672379e127f57c408  clowder_v2.0.47_windows_amd64.zip",
].join("\n") + "\n";
const REAL_DESKTOP_SHA256 = "0320cade4f45ce63db315872c33cf0455bdb359fc7d772c6b9f33d30e86f1bf4  Clowder-AI_v2.0.47_windows_amd64.zip\n";
const REAL_VERSION_OUTPUT = "clowder v2.0.47 (0515518, 2026-12-21T14:58:32Z, windows/amd64)\n";

test("real checksums.txt and .zip.sha256 parse and enforce exact filename/hash", () => {
  const checksums = parseChecksumIndex(REAL_CHECKSUMS);
  assert.equal(checksums.size, 4);
  assert.equal(
    requireChecksum(checksums, "clowder_v2.0.47_windows_amd64.zip"),
    "ed5bc41f323259d4ccd84c0c5a23c851210fbffc5f31312672379e127f57c408",
  );
  const desktop = parseChecksumIndex(REAL_DESKTOP_SHA256);
  const desktopHash = requireChecksum(desktop, "Clowder-AI_v2.0.47_windows_amd64.zip");
  assert.equal(desktopHash, "0320cade4f45ce63db315872c33cf0455bdb359fc7d772c6b9f33d30e86f1bf4");
  assert.equal(verifyChecksum(desktopHash.toUpperCase(), desktopHash, "desktop zip"), desktopHash);

  assert.throws(() => verifyChecksum("0".repeat(64), desktopHash, "desktop zip"), /Checksum mismatch/);
  assert.throws(() => verifyChecksum("not-a-hash", desktopHash, "desktop zip"), /Invalid actual SHA256/);
  assert.throws(() => verifyChecksum(desktopHash, "f".repeat(64), "desktop zip"), /Checksum mismatch/);

  assert.throws(() => requireChecksum(checksums, "Clowder-AI_v2.0.47_windows_amd64.zip"), /Checksum entry missing/);
  assert.throws(() => requireChecksum(checksums, "clowder_v2.0.47_windows_arm64.zip"), /Checksum entry missing/);
  assert.throws(() => requireChecksum(desktop, "Clowder-AI_v2.0.47_windows_amd64-installer.exe"), /Checksum entry missing/);
  assert.throws(() => requireChecksum(desktop, "../Clowder-AI_v2.0.47_windows_amd64.zip"), /Invalid asset filename/);
  assert.throws(() => parseChecksumIndex("deadbeef  clowder_v2.0.47_windows_amd64.zip\n"), /Invalid checksum line/);
  assert.throws(() => parseChecksumIndex("\n\n"), /Checksum file is empty/);
});

test("version output requires exact tag match (v2.0.4 must not pass v2.0.47)", () => {
  assert.equal(validateTag("v2.0.47"), "v2.0.47");
  assert.equal(validateTag("v2.1.0-beta.1"), "v2.1.0-beta.1");
  assert.throws(() => validateTag("2.0.47"), /Invalid release tag/);
  assert.throws(() => validateTag("v2.0.47/../../evil"), /Invalid release tag/);

  assert.equal(verifyVersionOutput(REAL_VERSION_OUTPUT, "v2.0.47"), "v2.0.47");
  assert.throws(
    () => verifyVersionOutput("clowder v2.0.4 (abcdef0, 2026-01-01T00:00:00Z, windows/amd64)\n", "v2.0.47"),
    /Version mismatch/,
  );
  assert.throws(
    () => verifyVersionOutput("clowder v2.0.47 (abcdef0, 2026-01-01T00:00:00Z, linux/amd64)\n", "v2.0.4"),
    /Version mismatch/,
  );
  assert.throws(() => verifyVersionOutput("something else\n", "v2.0.47"), /Unexpected version output/);
  assert.throws(() => verifyVersionOutput("", "v2.0.47"), /Unexpected version output/);
});

test("index.html asset refs require JS+CSS and reject HTML masquerading on assets", () => {
  const html = `<!doctype html><html><head><link rel="stylesheet" crossorigin href="/assets/index-def456.css"></head>` +
    `<body><div id="root"></div><script type="module" crossorigin src="/assets/index-abc123.js"></script></body></html>`;
  assert.deepEqual(extractAssetRefs(html), ["/assets/index-def456.css", "/assets/index-abc123.js"]);
  assert.deepEqual(extractAssetRefs(html).sort(), ["/assets/index-abc123.js", "/assets/index-def456.css"]);
  assert.throws(() => extractAssetRefs(`<script src="/assets/index-abc123.js"></script>`), /missing bundled \/assets\/\*\.css/);
  assert.throws(() => extractAssetRefs(`<link rel="stylesheet" href="/assets/index-def456.css">`), /missing bundled \/assets\/\*\.js/);
  assert.throws(() => extractAssetRefs(`<script src="/assets/../secret.js"></script><link rel="stylesheet" href="/assets/a.css">`), /Invalid asset reference/);

  assert.equal(verifyAssetResponse("/assets/index-abc123.js", 200, "text/javascript; charset=utf-8", "console.log(1)").bytes, 14);
  assert.equal(verifyAssetResponse("/assets/index-def456.css", 200, "text/css; charset=utf-8", "body{margin:0}").bytes, 14);
  assert.throws(() => verifyAssetResponse("/assets/index-abc123.js", 200, "text/html; charset=utf-8", "<!doctype html><html></html>"), /HTML Content-Type/);
  assert.throws(() => verifyAssetResponse("/assets/index-abc123.js", 200, "text/javascript", "<!doctype html><html></html>"), /HTML body/);
  assert.throws(() => verifyAssetResponse("/assets/index-abc123.js", 404, "text/javascript", "console.log(1)"), /HTTP 404/);
  assert.throws(() => verifyAssetResponse("/assets/index-abc123.js", 200, "text/javascript", ""), /empty body/);

  assert.equal(verifyHealthResponse("v2.0.47", 200, JSON.stringify({ status: "ok", version: "v2.0.47" })).version, "v2.0.47");
  assert.throws(() => verifyHealthResponse("v2.0.47", 500, "{}"), /HTTP 500/);
  assert.throws(() => verifyHealthResponse("v2.0.47", 200, JSON.stringify({ status: "ok", version: "v2.0.4" })), /version mismatch/);
});

test("isolated env clears CLOWDER_* / tokens and redirects HOME/TEMP/XDG into temp root", async () => {
  await withTempRoot(async (root) => {
    const env = buildIsolatedEnv(root, {
      PATH: "C:\\Windows\\System32",
      KEEP_ME: "1",
      clowder_data_path: "/real/db",
      CLOWDER_API_URL: "http://127.0.0.1:3030",
      CLOWDER_TOPIC_ID: "topic-1",
      GH_TOKEN: "ghp_secret",
      GITHUB_TOKEN: "ghp_secret2",
      HOME: "/real/home",
      USERPROFILE: "/real/home",
      APPDATA: "/real/appdata",
      LOCALAPPDATA: "/real/localappdata",
      TEMP: "/real/tmp",
      TMP: "/real/tmp",
      XDG_CACHE_HOME: "/real/cache",
      CURL_HOME: "/real/curl-home",
      do_not_track: "0",
    });
    assert.equal(env.KEEP_ME, "1");
    assert.equal(env.PATH, "C:\\Windows\\System32");
    assert.equal(env.DO_NOT_TRACK, "1");
    assert.equal(env.do_not_track, undefined);
    for (const key of Object.keys(env)) assert.ok(!/^CLOWDER_/i.test(key), `leaked ${key}`);
    assert.equal(env.GH_TOKEN, undefined);
    assert.equal(env.GITHUB_TOKEN, undefined);
    for (const key of [
      "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA",
      "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME",
      "TMPDIR", "TEMP", "TMP", "CURL_HOME",
    ]) {
      assert.ok(env[key].startsWith(root), `${key} must be inside temp root, got ${env[key]}`);
      assert.ok(fs.existsSync(env[key]), `${key} directory must exist`);
    }
    assert.equal(fs.existsSync(path.join(env.CURL_HOME, ".curlrc")), false);
  });
});

test("persisted project presence rejects missing record and field mismatches", () => {
  const expected = { id: "proj-1", name: "smoke", path: "/tmp/smoke-project" };
  const ok = { projects: [{ id: "proj-1", name: "smoke", path: "/tmp/smoke-project" }] };
  assert.equal(verifyProjectPresence(JSON.stringify(ok), expected).id, "proj-1");
  assert.throws(() => verifyProjectPresence({ projects: [{ id: "other", name: "smoke", path: "/tmp/smoke-project" }] }, expected), /missing from/);
  assert.throws(() => verifyProjectPresence({ projects: [] }, expected), /missing from/);
  assert.throws(() => verifyProjectPresence({ projects: [{ id: "proj-1", name: "wrong", path: "/tmp/smoke-project" }] }, expected), /name mismatch/);
  assert.throws(() => verifyProjectPresence({ projects: [{ id: "proj-1", name: "smoke", path: "/tmp/other" }] }, expected), /path mismatch/);
  assert.throws(() => verifyProjectPresence({ projects: [{ id: "proj-1", name: "smoke", path: "" }] }, { id: "proj-1", name: "smoke", path: process.cwd() }), /path mismatch/);
  assert.throws(() => verifyProjectPresence({ nope: true }, expected), /missing projects array/);
});

test("canonical path comparison aligns Windows 8.3 short paths, casing, symlinks and withTempRoot", async () => {
  const winOpts = {
    platform: "win32",
    realpath: (p) => {
      if (p.includes("nonexistent")) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return p.replace(/RUNNER~1/i, "runneradmin");
    },
  };
  const shortProj = "C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\clowder-public-verify-abc\\smoke-project";
  const longProj = "c:\\Users\\runneradmin\\AppData\\Local\\Temp\\clowder-public-verify-abc\\smoke-project";
  assert.equal(isSamePath(shortProj, longProj, winOpts), true);
  assert.equal(isSamePath(`${shortProj}\\nonexistent.db`, `${longProj}\\nonexistent.db`, winOpts), true);
  assert.equal(isSamePath(shortProj, "C:\\Users\\runneradmin\\AppData\\Local\\Temp\\other", winOpts), false);
  assert.equal(
    verifyProjectPresence(
      { projects: [{ id: "p-win", name: "smoke", path: longProj }] },
      { id: "p-win", name: "smoke", path: shortProj },
      winOpts,
    ).id,
    "p-win",
  );
  await withTempRoot(async (root) => {
    assert.equal(root, fs.realpathSync.native(root));
    assert.equal(canonicalizePath(root), root);
    const realDir = path.join(root, "real-proj");
    const linkDir = path.join(root, "link-proj");
    fs.mkdirSync(realDir);
    try { fs.symlinkSync(realDir, linkDir, "dir"); } catch { return; }
    assert.equal(verifyProjectPresence({ projects: [{ id: "p-sym", name: "smoke", path: realDir }] }, { id: "p-sym", name: "smoke", path: linkDir }).id, "p-sym");
  });
});

test("offline HTTP stub covers health/assets, write/read, HTML spoof and missing persistence", async () => {
  await withTempRoot(async (root) => {
    const projects = [];
    let spoofAsset = false;
    const server = http.createServer((req, res) => {
      const url = new URL(req.url, "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/api/v1/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "ok", version: "v2.0.47" }));
        return;
      }
      if (req.method === "GET" && url.pathname === "/") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><link rel="stylesheet" href="/assets/index-def456.css"><script type="module" src="/assets/index-abc123.js"></script>`);
        return;
      }
      if (req.method === "GET" && url.pathname === "/assets/index-abc123.js") {
        if (spoofAsset) {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end("<!doctype html><html>spa fallback</html>");
        } else {
          res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8" });
          res.end("console.log('ok');");
        }
        return;
      }
      if (req.method === "GET" && url.pathname === "/assets/index-def456.css") {
        res.writeHead(200, { "Content-Type": "text/css; charset=utf-8" });
        res.end("body{margin:0}");
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/v1/projects") {
        let body = "";
        req.on("data", (c) => { body += c; });
        req.on("end", () => {
          const input = JSON.parse(body);
          const created = { id: "p-1", name: input.name, path: input.path, topicGroups: [] };
          projects.push(created);
          res.writeHead(201, { "Content-Type": "application/json" });
          res.end(JSON.stringify(created));
        });
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/v1/projects") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ projects }));
        return;
      }
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("not found");
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const surface = await verifyServerSurface(base, "v2.0.47");
      assert.equal(surface.health.status, "ok");
      assert.equal(surface.rootStatus, 200);
      assert.equal(surface.assets.length, 2);

      const projectPath = path.join(root, "smoke-project");
      fs.mkdirSync(projectPath, { recursive: true });
      const project = await verifyProjectWriteRead(base, { name: "smoke", path: projectPath });
      assert.equal(project.id, "p-1");
      const persisted = await verifyProjectPersisted(base, project);
      assert.equal(persisted.name, "smoke");

      projects.length = 0;
      await assert.rejects(verifyProjectPersisted(base, project), /missing from \/api\/v1\/projects/);

      spoofAsset = true;
      await assert.rejects(verifyServerSurface(base, "v2.0.47"), /HTML Content-Type/);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

test("temp root cleanup runs on success and error paths", async () => {
  let successRoot = "";
  const result = await withTempRoot(async (root) => {
    successRoot = root;
    fs.writeFileSync(path.join(root, "partial.part"), "data");
    return "done";
  });
  assert.equal(result, "done");
  assert.equal(fs.existsSync(successRoot), false);

  let failRoot = "";
  let cleanups = 0;
  await assert.rejects(
    withTempRoot(async (root) => {
      failRoot = root;
      fs.mkdirSync(path.join(root, "nested"));
      fs.writeFileSync(path.join(root, "nested", "partial.part"), "data");
      throw new Error("simulated failure");
    }, () => { cleanups += 1; }),
    /simulated failure/,
  );
  assert.equal(fs.existsSync(failRoot), false);
  assert.equal(cleanups, 1);
});

test("latest-tag resolution prefers HTTPS redirect and falls back to anonymous API", async () => {
  assert.equal(
    parseTagFromReleaseLocation("https://github.com/zts212653/clowder-ai/releases/tag/v2.0.47"),
    "v2.0.47",
  );
  assert.equal(
    parseTagFromReleaseLocation("https://github.com/zts212653/clowder-ai/releases/tag/v2.1.0-beta.1"),
    "v2.1.0-beta.1",
  );
  assert.equal(parseTagFromReleaseLocation("https://github.com/other/repo/releases/tag/v2.0.47"), "");
  assert.equal(parseTagFromReleaseLocation("https://evil.example/zts212653/clowder-ai/releases/tag/v2.0.47"), "");
  assert.equal(parseTagFromReleaseLocation(""), "");

  const calls = [];
  const redirectTag = await resolveLatestTag({
    request: async (url, opts) => {
      calls.push({ url, headers: opts.headers });
      return {
        status: 302,
        headers: { location: "https://github.com/zts212653/clowder-ai/releases/tag/v2.0.47" },
        body: Buffer.alloc(0),
      };
    },
  });
  assert.equal(redirectTag, "v2.0.47");
  assert.equal(calls.length, 1);
  assert.ok(!Object.keys(calls[0].headers).some((k) => /authorization/i.test(k)));

  const apiCalls = [];
  const fallbackTag = await resolveLatestTag({
    request: async (url, opts) => {
      apiCalls.push({ url, headers: opts.headers });
      if (url.includes("/releases/latest") && url.includes("api.github.com")) {
        return { status: 200, headers: {}, body: Buffer.from(JSON.stringify({ tag_name: "v2.0.48-beta.1" })) };
      }
      return { status: 200, headers: {}, body: Buffer.alloc(0) };
    },
  });
  assert.equal(fallbackTag, "v2.0.48-beta.1");
  assert.equal(apiCalls.length, 2);
  assert.ok(apiCalls.every((c) => !Object.keys(c.headers).some((k) => /authorization/i.test(k))));
});

test("loopback API requests bypass env proxy even with NODE_USE_ENV_PROXY=1", async () => {
  await withTempRoot(async (root) => {
    const hits = { target: 0, proxy: 0 };
    const projects = [];
    const server = http.createServer((req, res) => {
      hits.target++;
      const url = new URL(req.url, "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/api/v1/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "ok", version: "v2.0.47" }));
        return;
      }
      if (req.method === "GET" && url.pathname === "/") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><link rel="stylesheet" href="/assets/index-def456.css"><script type="module" src="/assets/index-abc123.js"></script>`);
        return;
      }
      if (req.method === "GET" && url.pathname === "/assets/index-abc123.js") {
        res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8" });
        res.end("console.log('ok');");
        return;
      }
      if (req.method === "GET" && url.pathname === "/assets/index-def456.css") {
        res.writeHead(200, { "Content-Type": "text/css; charset=utf-8" });
        res.end("body{margin:0}");
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/v1/projects") {
        let body = "";
        req.on("data", (c) => { body += c; });
        req.on("end", () => {
          const input = JSON.parse(body);
          const created = { id: "proxy-p1", name: input.name, path: input.path };
          projects.push(created);
          res.writeHead(201, { "Content-Type": "application/json" });
          res.end(JSON.stringify(created));
        });
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/v1/projects") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ projects }));
        return;
      }
      res.writeHead(404); res.end("not found");
    });
    const proxy = http.createServer((req, res) => {
      hits.proxy++;
      res.writeHead(502, { "Content-Type": "text/plain" });
      res.end("proxy must not receive loopback API traffic");
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const proxyUrl = `http://127.0.0.1:${proxy.address().port}`;
    try {
      const script = path.join(root, "proxy-child.mjs");
      const outFile = path.join(root, "proxy-child.json");
      fs.writeFileSync(script, `
import fs from "node:fs";
import { verifyServerSurface, verifyProjectWriteRead, verifyProjectPersisted } from ${JSON.stringify(MODULE_URL)};
try {
  const base = process.env.TEST_BASE_URL;
  const surface = await verifyServerSurface(base, "v2.0.47");
  const created = await verifyProjectWriteRead(base, { name: "proxy-check", path: process.env.TEST_PROJECT_PATH });
  const persisted = await verifyProjectPersisted(base, created);
  fs.writeFileSync(process.env.TEST_OUT, JSON.stringify({ ok: true, assets: surface.assets.length, id: persisted.id }));
} catch (err) {
  fs.writeFileSync(process.env.TEST_OUT, JSON.stringify({ ok: false, error: String(err && err.stack || err) }));
  process.exitCode = 1;
}
`);
      const childEnv = {};
      for (const [k, v] of Object.entries(process.env)) {
        if (/^(https?_proxy|no_proxy|all_proxy|node_use_env_proxy)$/i.test(k)) continue;
        if (v !== undefined) childEnv[k] = v;
      }
      Object.assign(childEnv, {
        NODE_USE_ENV_PROXY: "1", HTTP_PROXY: proxyUrl, HTTPS_PROXY: proxyUrl, NO_PROXY: "", no_proxy: "",
        TEST_BASE_URL: base, TEST_OUT: outFile, TEST_PROJECT_PATH: path.join(root, "project"),
      });
      const code = await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [script], { env: childEnv, stdio: "ignore", windowsHide: true });
        child.on("error", reject);
        child.on("exit", resolve);
      });
      const result = JSON.parse(fs.readFileSync(outFile, "utf8"));
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(code, 0, JSON.stringify(result));
      assert.equal(hits.proxy, 0, "env proxy must receive zero loopback API requests");
      assert.ok(hits.target >= 7, `real loopback server must receive all requests, got ${hits.target}`);
      assert.equal(result.id, "proxy-p1");
      assert.equal(result.assets, 2);
    } finally {
      await new Promise((resolve) => server.close(resolve));
      await new Promise((resolve) => proxy.close(resolve));
    }
  });
});

test("download policy enforces HTTPS, GitHub host allowlist, credential ban and deadline", async () => {
  assert.throws(() => validateDownloadUrl("http://github.com/zts212653/clowder-ai/releases/download/v2.0.47/checksums.txt"), /must use HTTPS/);
  assert.throws(() => validateDownloadUrl("https://user:pass@github.com/zts212653/clowder-ai/releases/download/v2.0.47/checksums.txt"), /credentials/);
  assert.throws(() => validateDownloadUrl("https://evil.example/checksums.txt"), /not allowed/);
  assert.throws(() => validateDownloadUrl("https://githubusercontent.com.evil.example/checksums.txt"), /not allowed/);
  assert.equal(validateDownloadUrl("https://github.com/zts212653/clowder-ai/releases/download/v2.0.47/checksums.txt").hostname, "github.com");
  assert.equal(validateDownloadUrl("https://release-assets.githubusercontent.com/blob/1?sig=x").hostname, "release-assets.githubusercontent.com");

  function fakeGet(handler) {
    const calls = [];
    const request = (u, opts, cb) => {
      calls.push(String(u));
      const req = new EventEmitter();
      let res = null;
      req.setTimeout = () => {};
      req.destroy = (err) => { if (res) res.destroy(err); };
      queueMicrotask(() => handler(String(u), (response) => { res = response; cb(response); }));
      return req;
    };
    return { request, calls };
  }

  await withTempRoot(async (root) => {
    const dest = path.join(root, "asset.bin");
    const okFake = fakeGet((u, cb) => {
      const res = new PassThrough();
      if (u.startsWith("https://github.com/")) {
        res.statusCode = 302; res.headers = { location: "https://release-assets.githubusercontent.com/blob/1" };
        cb(res); res.end();
      } else {
        res.statusCode = 200; res.headers = {};
        cb(res); res.write("hello"); res.end(" world");
      }
    });
    const out = await downloadHttps("https://github.com/zts212653/clowder-ai/releases/download/v2.0.47/checksums.txt", dest, { request: okFake.request });
    assert.equal(out.bytes, 11);
    assert.equal(out.sha256, crypto.createHash("sha256").update("hello world").digest("hex"));
    assert.equal(fs.readFileSync(dest, "utf8"), "hello world");
    assert.deepEqual(okFake.calls, [
      "https://github.com/zts212653/clowder-ai/releases/download/v2.0.47/checksums.txt",
      "https://release-assets.githubusercontent.com/blob/1",
    ]);

    const badRedirect = fakeGet((u, cb) => {
      const res = new PassThrough();
      res.statusCode = 302; res.headers = { location: "https://evil.example/checksums.txt" };
      cb(res); res.end();
    });
    await assert.rejects(
      downloadHttps("https://github.com/zts212653/clowder-ai/releases/download/v2.0.47/checksums.txt", path.join(root, "bad.bin"), { request: badRedirect.request }),
      /not allowed/,
    );
    assert.equal(badRedirect.calls.length, 1, "redirect to non-GitHub host must not be requested");

    const slow = fakeGet((u, cb) => {
      const res = new PassThrough();
      res.statusCode = 200; res.headers = {};
      const iv = setInterval(() => res.write("x"), 25);
      res.on("close", () => clearInterval(iv));
      cb(res);
    });
    const started = Date.now();
    await assert.rejects(
      downloadHttps("https://github.com/zts212653/clowder-ai/releases/download/v2.0.47/slow.bin", path.join(root, "slow.bin"), {
        request: slow.request, deadline: started + 250,
      }),
      /deadline exceeded/i,
    );
    assert.ok(Date.now() - started < 3000);
  });
});

test("Windows helper pid state protocol surfaces launch error and timeout", async () => {
  await assert.rejects(awaitHelperPid({ readState: () => "error=2", isHostExited: () => false, timeoutMs: 500 }), /failed to launch/);
  await assert.rejects(awaitHelperPid({ readState: () => "", isHostExited: () => true, timeoutMs: 500 }), /exited before reporting/);
  assert.equal(await awaitHelperPid({ readState: () => "pid=4321;code=running", isHostExited: () => false }), 4321);
  await assert.rejects(
    awaitHelperPid({ readState: () => "", isHostExited: () => false, timeoutMs: 120, pollMs: 30 }),
    /did not report target pid/,
  );
});

test("runProcess timeout kills spawned process tree (no orphan child)", async () => {
  await withTempRoot(async (root) => {
    const logDir = path.join(root, "logs");
    const pidFile = path.join(root, "tree.json");
    const env = { ...buildIsolatedEnv(root), TREE_PID_FILE: pidFile };
    const script = `const fs=require('fs'),{spawn}=require('child_process');` +
      `const c=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore',windowsHide:true});` +
      `fs.writeFileSync(process.env.TREE_PID_FILE,JSON.stringify({parent:process.pid,child:c.pid}));` +
      `setInterval(()=>{},1000);`;
    await assert.rejects(runProcess(process.execPath, ["-e", script], { cwd: root, env, logDir, timeoutMs: 2000 }), /Process timed out/);
    const pids = JSON.parse(fs.readFileSync(pidFile, "utf8"));
    assert.ok(pids.parent > 0 && pids.child > 0);
    for (let i = 0; i < 40 && (isAlive(pids.parent) || isAlive(pids.child)); i++) await sleep(100);
    assert.equal(isAlive(pids.parent), false, `parent pid=${pids.parent} still alive`);
    assert.equal(isAlive(pids.child), false, `child pid=${pids.child} still alive`);
  });
});

test("startServer startup failure reaps helper/target tree with no orphan residue", async () => {
  await withTempRoot(async (root) => {
    const logDir = path.join(root, "logs");
    fs.mkdirSync(logDir, { recursive: true });
    const env = buildIsolatedEnv(root);
    const ctx = { tempRoot: root, logDir, seq: 0, env, winHelper: null, startTimeoutMs: 1500 };
    if (process.platform === "win32") ctx.winHelper = await prepareWindowsHelper(root, env, logDir);
    const dbPath = path.join(root, "data", "smoke.db");
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const serveCwd = path.join(root, "cwd-serve");
    fs.mkdirSync(serveCwd, { recursive: true });
    const missing = path.join(root, process.platform === "win32" ? "missing-cli.exe" : "missing-cli");
    await assert.rejects(startServer(ctx, missing, dbPath, serveCwd, "v2.0.47"), /(ENOENT|failed to launch|exited)/);

    const pidFile = path.join(root, "fake-tree.json");
    ctx.env = { ...env, FAKE_PID_FILE: pidFile };
    fs.writeFileSync(path.join(serveCwd, "serve"),
      `const fs=require('fs'),{spawn}=require('child_process');` +
      `const c=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore',windowsHide:true});` +
      `fs.writeFileSync(process.env.FAKE_PID_FILE,JSON.stringify({parent:process.pid,child:c.pid}));` +
      `setInterval(()=>{},1000);`);
    await assert.rejects(startServer(ctx, process.execPath, dbPath, serveCwd, "v2.0.47"), /server\.json/);
    const pids = JSON.parse(fs.readFileSync(pidFile, "utf8"));
    assert.ok(pids.parent > 0 && pids.child > 0, `fake server should report pids, got ${JSON.stringify(pids)}`);
    for (let i = 0; i < 40 && (isAlive(pids.parent) || isAlive(pids.child)); i++) await sleep(100);
    assert.equal(isAlive(pids.parent), false, `target pid=${pids.parent} still alive after startup failure`);
    assert.equal(isAlive(pids.child), false, `target child pid=${pids.child} still alive after startup failure`);
  });
});

test("verifyPublicUpdateCheck accepts up_to_date/available and rejects GitHub JSON decode errors", async () => {
  const okUpToDate = verifyUpdateCheckResponse(200, JSON.stringify({ state: "up_to_date", currentVersion: "v2.0.48", latestVersion: "v2.0.48" }));
  assert.equal(okUpToDate.latestVersion, "v2.0.48");
  const okAvailable = verifyUpdateCheckResponse(200, JSON.stringify({ state: "available", currentVersion: "v2.0.47", latestVersion: "v2.0.48" }));
  assert.equal(okAvailable.state, "available");

  assert.throws(
    () => verifyUpdateCheckResponse(200, JSON.stringify({
      state: "error",
      error: "解析 GitHub Release 失败: json: cannot unmarshal number into Go struct field Release.id of type string",
    })),
    /cannot unmarshal number/,
  );
  assert.throws(() => verifyUpdateCheckResponse(200, JSON.stringify({ state: "idle", latestVersion: "v2.0.48" })), /unexpected state/);
  assert.throws(() => verifyUpdateCheckResponse(200, JSON.stringify({ state: "up_to_date", latestVersion: "" })), /missing latestVersion/);
  assert.throws(() => verifyUpdateCheckResponse(500, "{}"), /HTTP 500/);

  const calls = [];
  const res = await verifyPublicUpdateCheck("http://127.0.0.1:43210/", {
    request: async (url, opts) => {
      calls.push({ url, method: opts.method });
      return { status: 200, headers: {}, body: Buffer.from(JSON.stringify({ state: "up_to_date", latestVersion: "v2.0.48" })) };
    },
  });
  assert.deepEqual(calls, [{ url: "http://127.0.0.1:43210/api/v1/update/check", method: "POST" }]);
  assert.equal(res.latestVersion, "v2.0.48");
});
