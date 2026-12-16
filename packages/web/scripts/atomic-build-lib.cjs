const fs = require('node:fs');
const path = require('node:path');

/** Production build directory read by `next start`. */
const DIST_DIR = '.next';
/** Staging directory the atomic wrapper builds into before any swap. */
const STAGING_DIR = '.next-build-staging';
/** Previous build kept only while a swap is in progress. */
const PREVIOUS_DIR = '.next-prev';

function exists(target) {
  try {
    fs.lstatSync(target);
    return true;
  } catch {
    return false;
  }
}

function readBuildId(distPath) {
  try {
    const value = fs.readFileSync(path.join(distPath, 'BUILD_ID'), 'utf8').trim();
    return value || null;
  } catch {
    return null;
  }
}

function removeDirectory(target) {
  fs.rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

/**
 * Next writes required-server-files.json while the build runs in the staging
 * directory, so `config.distDir` and every `files[]` entry can still name
 * `.next-build-staging`. Rename the directory without rewriting this file and
 * `next start` looks for the staging path that no longer exists. Rewrite the
 * staging copy first: a failure here leaves the live `.next` untouched.
 */
function rewriteRequiredServerFiles(staging) {
  const file = path.join(staging, 'required-server-files.json');
  if (!exists(file)) return 0;
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error('暂存构建的 required-server-files.json 无法解析，拒绝替换现有 .next；线上构建保持不变。', {
      cause: error,
    });
  }
  const rewritePath = (value) => {
    if (typeof value !== 'string') return value;
    if (value === STAGING_DIR) return DIST_DIR;
    if (value.startsWith(`${STAGING_DIR}\\`)) return DIST_DIR + value.slice(STAGING_DIR.length);
    if (value.startsWith(`${STAGING_DIR}/`)) return DIST_DIR + value.slice(STAGING_DIR.length);
    return value;
  };
  let rewritten = 0;
  if (parsed && typeof parsed === 'object' && parsed.config && typeof parsed.config === 'object') {
    const nextDistDir = rewritePath(parsed.config.distDir);
    if (nextDistDir !== parsed.config.distDir) {
      parsed.config.distDir = nextDistDir;
      rewritten += 1;
    }
  }
  if (parsed && typeof parsed === 'object' && Array.isArray(parsed.files)) {
    parsed.files = parsed.files.map((entry) => {
      const next = rewritePath(entry);
      if (next !== entry) rewritten += 1;
      return next;
    });
  }
  if (!rewritten) return 0;
  const temporary = `${file}.tmp`;
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(parsed)}\n`);
    fs.renameSync(temporary, file);
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    throw new Error('暂存构建的 required-server-files.json 无法写回，拒绝替换现有 .next；线上构建保持不变。', {
      cause: error,
    });
  }
  return rewritten;
}

/**
 * Windows keeps directory handles open while a dev/start process is serving.
 * Report the retry action instead of leaking a bare EPERM.
 */
function renameWithDiagnostics(from, to, action) {
  try {
    fs.renameSync(from, to);
  } catch (error) {
    if (['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY'].includes(error.code)) {
      throw new Error(
        `无法${action} ${path.basename(from)} → ${path.basename(to)}（${error.code}）：` +
          '请先停止正在运行的 next start/dev 或关闭占用该目录的进程后重试；现有构建未被替换。',
        { cause: error },
      );
    }
    throw error;
  }
}

/**
 * Promote a verified staging build into place. The current build stays at
 * `.next` until the staging directory is complete; if the swap itself fails the
 * previous build is restored before the error escapes, so a failed build can
 * never leave a half-written `.next` for the running server to serve.
 */
function promoteStaging({ webRoot }) {
  const dist = path.join(webRoot, DIST_DIR);
  const staging = path.join(webRoot, STAGING_DIR);
  const previous = path.join(webRoot, PREVIOUS_DIR);
  const buildId = readBuildId(staging);
  if (!buildId) throw new Error('暂存构建缺少 BUILD_ID，拒绝替换现有 .next；线上构建保持不变。');
  rewriteRequiredServerFiles(staging);
  if (exists(previous)) removeDirectory(previous);
  const hadDist = exists(dist);
  if (hadDist) renameWithDiagnostics(dist, previous, '备份旧构建');
  try {
    renameWithDiagnostics(staging, dist, '切换新构建');
  } catch (error) {
    if (hadDist && !exists(dist)) {
      try {
        fs.renameSync(previous, dist);
      } catch {
        // Keep .next-prev for manual recovery; the diagnostic above names it.
      }
    }
    throw error;
  }
  if (exists(previous)) removeDirectory(previous);
  return buildId;
}

function discardStaging({ webRoot }) {
  removeDirectory(path.join(webRoot, STAGING_DIR));
}

/**
 * Run one build attempt. A failing build only discards its staging directory;
 * the live `.next` (and its BUILD_ID) is never touched until a successful build
 * has produced a staging BUILD_ID.
 */
async function runAtomicBuild({ webRoot, run }) {
  discardStaging({ webRoot });
  const code = await run();
  if (code !== 0) {
    discardStaging({ webRoot });
    return { ok: false, code };
  }
  let buildId;
  try {
    buildId = promoteStaging({ webRoot });
  } catch (error) {
    // A blocked swap restores `.next` inside promoteStaging; never leave the
    // half-built staging directory behind for the next run to inherit.
    discardStaging({ webRoot });
    throw error;
  }
  return { ok: true, code: 0, buildId };
}

module.exports = {
  DIST_DIR,
  STAGING_DIR,
  PREVIOUS_DIR,
  discardStaging,
  promoteStaging,
  readBuildId,
  runAtomicBuild,
};
