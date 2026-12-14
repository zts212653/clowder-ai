const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const API_REWRITE_SOURCE = '/api/:path*';

/** The API origin Next baked into the production rewrite manifest at build time. */
function bakedApiBaseUrl(webRoot) {
  try {
    const manifest = JSON.parse(readFileSync(join(webRoot, '.next', 'routes-manifest.json'), 'utf8'));
    const rewrite = (manifest.rewrites ?? []).find((entry) => entry.source === API_REWRITE_SOURCE);
    if (!rewrite || typeof rewrite.destination !== 'string') return undefined;
    const match = /^(https?:\/\/[^/]+)/.exec(rewrite.destination);
    return match?.[1];
  } catch {
    return undefined;
  }
}

/** The API origin this process was started with. Mirrors next.config.js resolution order. */
function runtimeApiBaseUrl(env) {
  if (env.NEXT_PUBLIC_API_URL) return env.NEXT_PUBLIC_API_URL.replace(/\/+$/, '');
  const apiPort = Number(env.API_SERVER_PORT);
  if (Number.isInteger(apiPort) && apiPort > 0) return `http://localhost:${apiPort}`;
  const frontendPort = Number(env.FRONTEND_PORT);
  if (Number.isInteger(frontendPort) && frontendPort > 0) return `http://localhost:${frontendPort + 1}`;
  return undefined;
}

/**
 * Next production rewrites are frozen into `.next/routes-manifest.json` at build
 * time; `next start` never re-reads API_SERVER_PORT/FRONTEND_PORT. A build made
 * with the default port served beside an API on another port makes every proxied
 * `/api/*` answer the proxy layer's bare 21-byte `Internal Server Error`, which
 * looks like a per-route API bug. Refuse to start with that mismatch instead.
 */
function inspectProxyTarget({ webRoot, env }) {
  const baked = bakedApiBaseUrl(webRoot);
  const runtime = runtimeApiBaseUrl(env);
  if (!baked) return { ok: false, reason: 'missing-manifest', baked, runtime };
  if (!runtime) return { ok: true, reason: 'no-explicit-runtime-target', baked, runtime };
  if (new URL(baked).origin === new URL(runtime).origin) return { ok: true, reason: 'matched', baked, runtime };
  return { ok: false, reason: 'mismatched', baked, runtime };
}

function proxyTargetError(result) {
  if (result.reason === 'missing-manifest')
    return (
      'Web 构建产物缺少 .next/routes-manifest.json 或 /api rewrite。请先完成生产构建再启动。'
    );
  return (
    `Web 构建产物把 /api 代理目标烘焙为 ${result.baked}，但本次启动的 API 地址是 ${result.runtime}。` +
    'Next 的 rewrites 在构建期固化、启动期不再读取 API_SERVER_PORT/FRONTEND_PORT，' +
    '因此所有经 Web 的 /api 请求都会被代理层直接返回 21 字节 "Internal Server Error"。' +
    '请用与运行期一致的 API_SERVER_PORT/FRONTEND_PORT 重新构建，或用匹配的端口启动 API/Web。'
  );
}

module.exports = { bakedApiBaseUrl, inspectProxyTarget, proxyTargetError, runtimeApiBaseUrl };
