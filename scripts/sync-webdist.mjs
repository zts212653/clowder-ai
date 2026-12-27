#!/usr/bin/env node
/**
 * Sync built `web/dist` into `internal/server/webdist` while precompressing
 * compressible text assets (.js/.mjs/.css/.svg/.json/.webmanifest >= 1 KiB)
 * into `.gz` files so the Go binary embeds compact bytes and both local and
 * relay HTTP servers can stream precompressed assets directly.
 *
 * `index.html` and already-compressed formats (.woff2/.webp/.png/.jpg/.ico)
 * are copied verbatim.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const MIN_GZIP_BYTES = 1024;
const COMPRESSIBLE_EXTS = new Set([".js", ".mjs", ".css", ".svg", ".json", ".webmanifest"]);

function parseArgs(argv) {
  let src = path.join(ROOT, "web", "dist");
  let dst = path.join(ROOT, "internal", "server", "webdist");
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--src" && argv[i + 1]) src = path.resolve(argv[++i]);
    else if (argv[i] === "--dst" && argv[i + 1]) dst = path.resolve(argv[++i]);
  }
  return { src, dst };
}

function shouldPrecompress(relPath, size) {
  if (size < MIN_GZIP_BYTES) return false;
  if (relPath === "index.html") return false;
  return COMPRESSIBLE_EXTS.has(path.extname(relPath).toLowerCase());
}

export function syncWebDist(srcDir, dstDir) {
  if (!fs.existsSync(path.join(srcDir, "index.html"))) {
    throw new Error(`Missing built index.html in ${srcDir}`);
  }
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(dstDir)) {
    if (entry === ".gitkeep") continue;
    fs.rmSync(path.join(dstDir, entry), { recursive: true, force: true });
  }

  let rawTotal = 0;
  let outTotal = 0;
  let gzCount = 0;

  function walk(curSrc, relPrefix) {
    for (const entry of fs.readdirSync(curSrc, { withFileTypes: true })) {
      const srcPath = path.join(curSrc, entry.name);
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const dstPath = path.join(dstDir, ...rel.split("/"));
      if (entry.isDirectory()) {
        fs.mkdirSync(dstPath, { recursive: true });
        walk(srcPath, rel);
        continue;
      }
      const buf = fs.readFileSync(srcPath);
      rawTotal += buf.length;
      if (shouldPrecompress(rel, buf.length)) {
        const gz = zlib.gzipSync(buf, { level: 9 });
        if (gz.length < buf.length) {
          fs.writeFileSync(`${dstPath}.gz`, gz);
          outTotal += gz.length;
          gzCount += 1;
          continue;
        }
      }
      fs.writeFileSync(dstPath, buf);
      outTotal += buf.length;
    }
  }

  walk(srcDir, "");
  return { rawTotal, outTotal, gzCount };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const { src, dst } = parseArgs(process.argv.slice(2));
  const { rawTotal, outTotal, gzCount } = syncWebDist(src, dst);
  const savedMiB = (rawTotal - outTotal) / (1024 * 1024);
  console.log(
    `[sync-webdist] synced ${dst} (${(rawTotal / 1048576).toFixed(2)} MiB -> ${(outTotal / 1048576).toFixed(2)} MiB, ${gzCount} gzipped, saved ${savedMiB.toFixed(2)} MiB)`
  );
}
