import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { WorkspaceHtmlPreviews } from '../domains/workspace/workspace-html-preview.js';
import { WorkspaceSecurityError } from '../domains/workspace/workspace-security.js';
import { workspaceDirectHuman } from './workspace-direct-human.js';

/** The parent authenticates; opaque sandbox assets receive only this directory-scoped read capability. */
export function registerWorkspaceHtmlPreviewRoutes(
  app: FastifyInstance,
  resolveUserId: (request: FastifyRequest) => string | null,
  previews = new WorkspaceHtmlPreviews(),
) {
  app.addHook('onClose', async () => previews.clear());
  const principal = (request: FastifyRequest) => workspaceDirectHuman(request, resolveUserId);
  const frameBases = new WeakMap<FastifyRequest, string>();
  const failure = (error: unknown) => {
    if (
      (error instanceof WorkspaceSecurityError && error.code === 'NOT_FOUND') ||
      (error as NodeJS.ErrnoException)?.code === 'ENOENT'
    )
      return 404;
    return 403;
  };
  app.post('/api/workspace/html-preview', async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const userId = principal(request);
    if (!userId) return reply.code(401).send({ error: 'identity_required' });
    const query = z
      .object({
        worktreeId: z.string().min(1).max(256),
        path: z.string().min(1).max(4096),
        document: z.boolean().optional(),
      })
      .strict()
      .safeParse(request.body);
    if (!query.success) return reply.code(400).send({ error: 'invalid_html_target' });
    try {
      const origin = request.headers.origin ?? `${request.protocol}://${request.headers.host}`;
      if (query.data.document && (!/^https?:\/\//.test(origin) || new URL(origin).origin !== origin)) {
        return reply.code(403).send({ error: 'invalid_preview_origin' });
      }
      return await previews.prepare(
        userId,
        query.data.worktreeId,
        query.data.path,
        request.assertSessionCurrent,
        query.data.document ? origin : undefined,
      );
    } catch (error) {
      return reply.code(failure(error)).send({ error: 'html_preview_unavailable' });
    }
  });
  app.delete<{ Params: { id: string } }>('/api/workspace/html-preview/:id', async (request, reply) => {
    const userId = principal(request);
    if (!userId) return reply.code(401).send({ error: 'identity_required' });
    reply.header('Cache-Control', 'private, no-store');
    return previews.revoke(userId, request.params.id) ? reply.code(204).send() : reply.code(404).send();
  });
  app.get<{ Params: { id: string; '*': string } }>(
    '/api/workspace/html-preview/:id/*',
    {
      // Applied after global security/CORS hooks. A direct navigation to SVG or JS never gains a page principal.
      onSend: async (request, reply, payload) => {
        const base = frameBases.get(request);
        if (base) {
          reply.header('X-Frame-Options', 'SAMEORIGIN');
          reply.header(
            'Content-Security-Policy',
            [
              'sandbox allow-scripts',
              "default-src 'none'",
              "frame-ancestors 'self'",
              `img-src ${base} data: blob:`,
              `style-src ${base} 'unsafe-inline'`,
              `script-src ${base} 'unsafe-inline'`,
              `font-src ${base} data:`,
              `media-src ${base} blob:`,
              "connect-src 'none'",
              "frame-src 'none'",
              "worker-src 'none'",
              "object-src 'none'",
              "form-action 'none'",
              "base-uri 'none'",
            ].join('; '),
          );
          reply.removeHeader('Access-Control-Allow-Origin');
        } else {
          reply.header('Content-Security-Policy', "sandbox; default-src 'none'");
          reply.header('Access-Control-Allow-Origin', 'null');
        }
        reply.header('X-Content-Type-Options', 'nosniff');
        reply.header('Referrer-Policy', 'no-referrer');
        reply.header('Cache-Control', 'private, no-store');
        reply.removeHeader('Access-Control-Allow-Credentials');
        return payload;
      },
      logLevel: 'silent',
    },
    async (request, reply) => {
      try {
        const frame =
          request.headers['sec-fetch-dest'] === 'iframe' && request.headers['sec-fetch-site'] === 'same-origin';
        const asset = await previews.openAsset(request.params.id, request.params['*'], frame);
        if (asset.assetBase) frameBases.set(request, asset.assetBase);
        reply.type(asset.mime).header('Content-Length', asset.size);
        if (asset.size === 0) {
          await asset.handle.close();
          return reply.send(Buffer.alloc(0));
        }
        return reply.send(asset.handle.createReadStream({ end: asset.size - 1 }));
      } catch (error) {
        return reply.code(failure(error)).send({ error: 'page_asset_unavailable' });
      }
    },
  );
}
