#!/usr/bin/env node
/**
 * Start the production Next server after proving the baked /api rewrite target
 * matches the API this process is pointed at. Next freezes rewrites at build
 * time, so a port drift otherwise surfaces later as a bare 21-byte proxy 500 on
 * every same-origin /api request, indistinguishable from a real API bug.
 */
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { inspectProxyTarget, proxyTargetError } = require('./web-proxy-target.cjs');

const webRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const result = inspectProxyTarget({ webRoot, env: process.env });
if (!result.ok) {
  console.error(`[web] ${proxyTargetError(result)}`);
  process.exit(1);
}
if (result.reason === 'no-explicit-runtime-target') {
  console.error(
    `[web] /api proxy target was baked as ${result.baked}; set API_SERVER_PORT/FRONTEND_PORT to the same values used at build time.`,
  );
}

const child = spawn(process.execPath, [join(webRoot, 'node_modules', 'next', 'dist', 'bin', 'next'), 'start'], {
  cwd: webRoot,
  stdio: 'inherit',
  env: process.env,
});
child.on('error', (error) => {
  console.error(`[web] Unable to start next start: ${error.message}`);
  process.exit(1);
});
child.on('exit', (code, signal) => {
  if (signal) {
    try {
      process.kill(process.pid, signal);
    } catch {
      /* platform refused to re-raise */
    }
    process.exit(1);
  }
  process.exit(code ?? 1);
});
