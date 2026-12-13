/** Serve existing stored attachment URLs independently of any installed plugin. */
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import fastifyStatic from '@fastify/static';
import type { FastifyPluginAsync } from 'fastify';
import { setStoredFileHeaders } from './file-byte-response-headers.js';

export interface StoredAttachmentMediaRoutesOptions {
  mediaDir: string;
}

export const storedAttachmentMediaRoutes: FastifyPluginAsync<StoredAttachmentMediaRoutesOptions> = async (
  app,
  opts,
) => {
  const root = resolve(opts.mediaDir);
  // A fresh workspace may serve persisted attachment links before any connector has run.
  await mkdir(root, { recursive: true }).catch((error: NodeJS.ErrnoException) => {
    app.log.warn({ code: error.code }, 'Unable to prepare attachment storage');
  });
  await app.register(fastifyStatic, {
    root,
    // Persisted messages retain these URLs; this route contains no platform handling.
    prefix: '/api/connector-media/',
    decorateReply: false,
    setHeaders: setStoredFileHeaders,
  });
};
