import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import multipart from '@fastify/multipart';
import type { FastifyInstance } from 'fastify';
import {
  InvalidThemePackageError,
  ThemePackageInUseError,
  ThemePackageNotFoundError,
} from '../domains/console-themes/errors.js';
import {
  assetMimes,
  deletePackage,
  exportCustomTheme,
  exportPackage,
  installPackage,
  listPackages,
  packageDir,
  readPackage,
  themeId,
  themeRoots,
} from '../domains/console-themes/packages.js';
import { InstanceOperationQueue } from '../domains/plugin/lifecycle/instance-operation-queue.js';
import { resolveOwnerGate } from '../utils/owner-gate.js';
import { resolveStrictUserId } from '../utils/request-identity.js';

export async function consoleThemePackageRoutes(
  app: FastifyInstance,
  opts: { projectRoot: string; builtinRoot: string },
): Promise<void> {
  const roots = themeRoots(opts.projectRoot, opts.builtinRoot);
  const url = '/api/console-themes/packages';
  const packageUrl = url + '/:id';
  const operations = new InstanceOperationQueue();
  // Package replacement and dependency checks share one catalogue, so a reader or writer sees a full revision.
  const withPackages = <T>(operation: () => Promise<T>) => operations.run(roots.custom, operation);
  // Same owner gate as the theme preferences: whoever may use this console may manage its themes.
  app.addHook('onRequest', async (request, reply) => {
    const userId = resolveStrictUserId(request);
    if (!userId) return reply.code(401).send({ error: 'Owner identity required' });
    const denied = resolveOwnerGate(userId);
    if (denied) return reply.code(denied.status).send({ error: 'Owner identity required' });
  });
  app.addHook('preValidation', async (request, reply) => {
    const params = request.params as { id?: string; file?: string };
    if (params.id !== undefined && !themeId.test(params.id)) return reply.code(400).send({ error: 'Invalid theme id' });
    if (params.file !== undefined && !/^[^/\\\0]+\.(png|jpg|jpeg|webp|gif|svg|woff2|woff|ttf)$/.test(params.file)) {
      return reply.code(400).send({ error: 'Invalid asset file' });
    }
  });
  app.setErrorHandler((error, request, reply) => {
    if (error instanceof InvalidThemePackageError && request.method !== 'GET') {
      return reply.code(400).send({ error: error.message });
    }
    if (error instanceof ThemePackageInUseError) return reply.code(409).send({ error: error.message });
    if (
      error instanceof ThemePackageNotFoundError ||
      (request.method === 'GET' && (error as NodeJS.ErrnoException).code === 'ENOENT')
    ) {
      return reply.code(404).send({ error: 'Theme or asset not found' });
    }
    if (error.statusCode && error.statusCode >= 400 && error.statusCode < 500) return reply.send(error);
    request.log.warn({ err: error }, 'Theme package operation failed');
    return reply.code(503).send({ error: 'Theme packages are temporarily unavailable' });
  });
  // The package zip arrives like other console uploads: one multipart file.
  await app.register(multipart, { limits: { fileSize: 32 * 1024 * 1024, files: 1 } });

  app.post(url, async (request, reply) => {
    const file = request.isMultipart() ? await request.file() : undefined;
    if (!file) return reply.code(400).send({ error: 'Expected a zip file' });
    const zip = await file.toBuffer();
    return withPackages(() => installPackage(roots, zip));
  });
  app.get(url, async () => ({ packages: await withPackages(() => listPackages(roots)) }));
  app.get<{ Params: { id: string } }>(packageUrl, async (request) =>
    withPackages(() => readPackage(roots, request.params.id)),
  );
  app.get<{ Params: { id: string; file: string } }>(`${url}/:id/assets/:file`, async (request, reply) => {
    const { id, file } = request.params;
    const mime = assetMimes[extname(file)];
    const asset = await withPackages(async () => readFile(join(await packageDir(roots, id), 'assets', file)));
    reply.header('X-Content-Type-Options', 'nosniff');
    if (mime === 'image/svg+xml') {
      reply.header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox");
    }
    return reply.type(mime).send(asset);
  });
  app.delete<{ Params: { id: string } }>(packageUrl, async (request, reply) => {
    await withPackages(() => deletePackage(roots, request.params.id));
    return reply.code(204).send();
  });
  app.get<{ Params: { id: string } }>(`${url}/:id/export`, async (request, reply) => {
    const { id } = request.params;
    return reply
      .type('application/zip')
      .header('content-disposition', `attachment; filename="${id}.theme.zip"`)
      .send(await withPackages(() => exportPackage(roots, id)));
  });
  app.post<{ Body: { theme?: unknown } }>(
    '/api/console-themes/export',
    { bodyLimit: 8 * 1024 * 1024 },
    async (request, reply) => {
      const { id, zip } = exportCustomTheme(request.body?.theme);
      return reply
        .type('application/zip')
        .header('content-disposition', `attachment; filename="${id}.theme.zip"`)
        .send(zip);
    },
  );
}
