import { randomUUID } from 'node:crypto';
import { createServer, type RequestListener, type Server } from 'node:http';
import { extname } from 'node:path';
import type { DesktopWindowContribution } from '@clowder-ai/plugin-contract';
import type { StaticContentProviderContribution } from '../content-editor-runtime/admission.js';
import { snapshotPluginSurfaceAssets } from './package-surface-assets.js';
import type { VerifiedPluginPackage } from './types.js';

export interface StaticSurfaceServer {
  readonly origin: string;
  readonly pathPrefix: string;
  close(): Promise<void>;
}

const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1']);

/**
 * The frontend base URL is resolved to one loopback spelling (`localhost` by
 * default), but a browser may open the same web app via `127.0.0.1` or `[::1]`
 * — or `FRONTEND_URL` may name a different alias than the page. Browsers compare
 * `frame-ancestors` against the real ancestor origin, so a single spelling
 * silently blocks the renderer iframe (P41: the preview handshake then times out
 * and the workbench falls back to the default application). List every loopback
 * alias of the configured frontend port; never widen a non-loopback origin.
 */
export function editorFrameAncestorOrigins(parent: URL): string[] {
  // CSP frame-ancestors rejects IPv6 literal sources, so only the two textual
  // loopback spellings a browser can compare are listed. Both resolve to either
  // loopback family, so the transport family does not matter here.
  const hosts = LOOPBACK_HOSTNAMES.has(parent.hostname) ? ['localhost', '127.0.0.1'] : [parent.hostname];
  return hosts.map((hostname) => `${parent.protocol}//${hostname}${parent.port ? `:${parent.port}` : ''}`);
}

const MIME_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
};

export async function startStaticSurfaceServer(options: {
  readonly package: VerifiedPluginPackage;
  readonly contributions: readonly (StaticContentProviderContribution | DesktopWindowContribution)[];
  readonly containment:
    | { readonly kind: 'editor'; readonly parentOrigin: string }
    | { readonly kind: 'desktop-companion' };
  readonly isCurrent: () => Promise<boolean>;
  readonly onFailure?: () => void;
}): Promise<StaticSurfaceServer> {
  const parent = options.containment.kind === 'editor' ? new URL(options.containment.parentOrigin) : undefined;
  if (
    parent &&
    options.containment.kind === 'editor' &&
    (parent.origin !== options.containment.parentOrigin ||
      !['http:', 'https:'].includes(parent.protocol) ||
      parent.username ||
      parent.password)
  ) {
    throw new Error('invalid editor parent origin');
  }
  const files = await snapshotPluginSurfaceAssets(options.package, options.contributions);
  const hostname = `${parent ? 'editor' : 'companion'}-${randomUUID().replaceAll('-', '')}.localhost`;
  const pathPrefix = `/packages/${randomUUID()}/assets/`;
  const frameAncestorOrigins = parent ? editorFrameAncestorOrigins(parent) : [];
  const policy = [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "connect-src 'none'",
    "worker-src 'none'",
    "child-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    ...(parent ? [] : ["media-src 'self' blob:"]),
    `frame-ancestors ${frameAncestorOrigins.length > 0 ? frameAncestorOrigins.join(' ') : "'none'"}`,
  ].join('; ');
  let origin = '';
  const serve: RequestListener = (req, res) => {
    void (async () => {
      if (req.headers.host !== new URL(origin).host) {
        res.writeHead(421).end();
        return;
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405).end();
        return;
      }
      if (!req.url?.startsWith(pathPrefix)) {
        res.writeHead(404).end();
        return;
      }
      const bytes = files.get(req.url.slice(pathPrefix.length));
      if (!bytes) {
        res.writeHead(404).end();
        return;
      }
      if (!(await options.isCurrent())) {
        res.writeHead(410).end();
        return;
      }
      res.writeHead(200, {
        'content-type': MIME_TYPES[extname(req.url)] ?? 'application/octet-stream',
        'content-length': bytes.length,
        'content-security-policy': policy,
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
        'cache-control': 'no-store',
        'cross-origin-resource-policy': 'same-origin',
        'permissions-policy': parent
          ? 'camera=(), microphone=(), geolocation=(), usb=(), payment=()'
          : 'camera=(), microphone=(self), display-capture=(self), geolocation=(), usb=(), payment=()',
      });
      res.end(req.method === 'HEAD' ? undefined : bytes);
    })().catch(() => {
      if (!res.headersSent) res.writeHead(503);
      res.end();
    });
  };
  const ipv4 = createServer(serve);
  await listenOnLoopback(ipv4, 0, '127.0.0.1');
  const address = ipv4.address();
  if (!address || typeof address === 'string') {
    await closeServer(ipv4);
    throw new Error('editor server has no port');
  }
  const listeners = [ipv4];
  const ipv6 = createServer(serve);
  try {
    // Chromium can try ::1 before 127.0.0.1 for the dedicated .localhost origin.
    await listenOnLoopback(ipv6, address.port, '::1');
    listeners.push(ipv6);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'EAFNOSUPPORT' && code !== 'EADDRNOTAVAIL' && code !== 'EPROTONOSUPPORT') {
      await closeServer(ipv4);
      throw error;
    }
  }
  origin = `http://${hostname}:${address.port}`;
  for (const server of listeners) server.on('error', () => options.onFailure?.());
  return {
    origin,
    pathPrefix,
    async close() {
      await Promise.all(listeners.map(closeServer));
    },
  };
}

function listenOnLoopback(server: Server, port: number, host: '127.0.0.1' | '::1'): Promise<void> {
  server.requestTimeout = 10_000;
  server.headersTimeout = 10_000;
  return new Promise((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolveListen();
    });
  });
}

function closeServer(server: Server): Promise<void> {
  server.closeAllConnections();
  return new Promise((resolveClose, reject) =>
    server.close((error) => {
      if (error && (error as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING') reject(error);
      else resolveClose();
    }),
  );
}
