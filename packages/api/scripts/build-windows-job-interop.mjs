/**
 * #DEF-002: build the Windows Job interop once, before runtime.
 *
 * `Add-Type -TypeDefinition` compiles through CodeDom and creates a fresh temp directory with an
 * explicit ACE. Under a restricted token (the UAT/sandbox case) that step fails with
 * a missing-privilege error before any provider can start. Compiling the same source with csc.exe at
 * build time lets the runtime load the assembly bytes directly, which does not touch the compiler
 * or that temp ACL path at all (and also works from a mapped/network drive).
 *
 * The desktop bundle already does this. Source checkouts did not, so every provider host paid the
 * Add-Type cost and inherited its failure mode. This script closes that gap. It is best-effort:
 * a missing csc or an unexpected compile failure leaves the existing Add-Type fallback in place
 * instead of breaking the build.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const API_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const DIST = join(API_ROOT, 'dist');

function findCompiler() {
  const systemRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
  for (const framework of ['Framework64', 'Framework']) {
    const compiler = join(systemRoot, 'Microsoft.NET', framework, 'v4.0.30319', 'csc.exe');
    if (existsSync(compiler)) return compiler;
  }
  return null;
}

async function main() {
  if (process.platform !== 'win32') {
    console.log('[windows-job-interop] skipped: not Windows');
    return;
  }
  const nativeModule = join(DIST, 'utils', 'windows-job-native.js');
  if (!existsSync(nativeModule)) {
    console.warn('[windows-job-interop] skipped: dist/utils/windows-job-native.js is missing');
    return;
  }
  const { WINDOWS_JOB_INTEROP_DLL, WINDOWS_JOB_INTEROP_SOURCE } = await import(
    pathToFileURL(nativeModule).href
  );
  const compiler = findCompiler();
  if (!compiler) {
    console.warn('[windows-job-interop] skipped: csc.exe was not found; runtime will fall back to Add-Type');
    return;
  }
  const dll = join(DIST, WINDOWS_JOB_INTEROP_DLL);
  const source = join(dirname(dll), 'ClowderJobInterop.cs');
  // csc stages its output through TEMP. A restricted host can leave the inherited TEMP read-only,
  // which fails with CS0016 even when the final output directory is writable. Give csc a temp
  // directory inside the build output, which this process has just proven writable.
  const cscTemp = join(DIST, '.windows-job-interop-tmp');
  mkdirSync(dirname(dll), { recursive: true });
  mkdirSync(cscTemp, { recursive: true });
  writeFileSync(source, WINDOWS_JOB_INTEROP_SOURCE);
  try {
    execFileSync(compiler, ['/nologo', '/optimize+', '/target:library', `/out:${dll}`, source], {
      stdio: 'ignore',
      windowsHide: true,
      env: { ...process.env, TEMP: cscTemp, TMP: cscTemp },
    });
    console.log(`[windows-job-interop] built ${WINDOWS_JOB_INTEROP_DLL} (${readFileSync(dll).length} bytes)`);
  } catch (error) {
    console.warn(`[windows-job-interop] csc failed; runtime will fall back to Add-Type: ${String(error)}`);
  } finally {
    try {
      unlinkSync(source);
    } catch {
      // Already gone or never written.
    }
    rmSync(cscTemp, { recursive: true, force: true });
  }
}

await main();
