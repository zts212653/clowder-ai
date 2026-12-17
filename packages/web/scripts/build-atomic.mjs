#!/usr/bin/env node
/**
 * Atomic production build for packages/web.
 *
 * `next build` writes into `.next` in place, so a lint/type/webpack failure
 * after compilation has started leaves the live directory without a BUILD_ID
 * and with half-written chunks. A running `next start` then serves stale HTML
 * that references chunks the disk no longer has (HTTP 400) and the app hangs on
 * its shell fallback.
 *
 * This wrapper builds into `.next-build-staging` first and only swaps it into
 * `.next` after exit code 0 plus a staged BUILD_ID. Postbuild keeps writing the
 * deployment stamp into `.next`, so `next start`, the build stamp and the
 * deployment revision guard are unchanged.
 */
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { STAGING_DIR, discardStaging, runAtomicBuild } = require('./atomic-build-lib.cjs');

const webRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const nextBin = join(webRoot, 'node_modules', 'next', 'dist', 'bin', 'next');

function build() {
  return new Promise((resolve) => {
    // A production build with type-checking can exhaust the default old-space on
    // small UAT machines (0xC0000409); a larger bounded heap keeps it deterministic
    // while the caller's own NODE_OPTIONS still wins.
    const nodeOptions = process.env.NODE_OPTIONS ?? '';
    const child = spawn(process.execPath, [nextBin, 'build', ...process.argv.slice(2)], {
      cwd: webRoot,
      // next.config.js maps this to distDir; nothing is written to `.next` yet.
      env: {
        ...process.env,
        NODE_OPTIONS: nodeOptions.includes('--max-old-space-size')
          ? nodeOptions
          : `${nodeOptions} --max-old-space-size=8192`.trim(),
        CAT_CAFE_WEB_ATOMIC_DIST_DIR: STAGING_DIR,
      },
      stdio: 'inherit',
    });
    child.on('error', (error) => {
      console.error(`[web] Unable to start next build: ${error.message}`);
      resolve(1);
    });
    child.on('exit', (code, signal) => {
      if (signal) {
        // Preserve the signal semantics the previous wrapper provided.
        if (existsStaging()) discardStaging({ webRoot });
        try {
          process.kill(process.pid, signal);
        } catch {
          /* the platform refused to re-raise; fall through to a failure code */
        }
        resolve(1);
        return;
      }
      resolve(code ?? 1);
    });
  });
}

function existsStaging() {
  try {
    require('node:fs').lstatSync(join(webRoot, STAGING_DIR));
    return true;
  } catch {
    return false;
  }
}

let result;
try {
  result = await runAtomicBuild({ webRoot, run: build });
} catch (error) {
  console.error(`[web] ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
if (!result.ok) {
  console.error(
    `[web] Build failed (exit ${result.code}). Existing .next and its BUILD_ID were left untouched; ` +
      'the staging directory was removed.',
  );
  process.exit(result.code === 0 ? 1 : result.code);
}
console.log(`[web] Promoted staging build ${result.buildId} into ${'.next'}; previous build directory is clean.`);
