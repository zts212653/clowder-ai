import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { type PluginManagerPackageAsset, PluginManagerPackageAssetError } from '../domains/plugin/index.js';
import { createRequestStageTracker } from '../utils/request-stage-progress.js';
import { pluginAccessError, requirePluginOwnerLocalAccess, requirePluginReadAccess } from './plugin-access-guards.js';
import {
  invalidRequest,
  packageAssetStatus,
  pluginIdSchema,
  searchQuerySchema,
  sendContributionError,
  sendManagerError,
} from './plugin-manager-route-contract.js';
import type { PluginManagerRouteOptions } from './plugin-manager-routes.js';

const MAX_BATCH_ICON_IDS = 32;
const batchIconIdsSchema = z
  .object({
    ids: z
      .string()
      .trim()
      .min(1)
      .max(MAX_BATCH_ICON_IDS * 129),
  })
  .strict();

function parseBatchIconIds(raw: string): string[] | undefined {
  const parts = raw.split(',');
  if (parts.length > MAX_BATCH_ICON_IDS) return undefined;
  const ids = new Set<string>();
  for (const part of parts) {
    const parsed = pluginIdSchema.safeParse(part);
    if (!parsed.success) return undefined;
    ids.add(parsed.data);
  }
  return [...ids];
}

function iconDataUrl(asset: PluginManagerPackageAsset): string {
  if (asset.contentType !== 'image/png' && asset.contentType !== 'image/svg+xml') {
    throw new PluginManagerPackageAssetError('INVALID_ASSET', 'unsupported plugin icon content type');
  }
  return `data:${asset.contentType};base64,${asset.bytes.toString('base64')}`;
}

export function registerPluginManagerReadRoutes(app: FastifyInstance, options: PluginManagerRouteOptions): void {
  const accessOptions = { allowVerifiedCallbackPrincipal: true } as const;
  app.get('/api/plugin-manager/pdl', async (request, reply) => {
    const access = requirePluginReadAccess(request, accessOptions);
    if ('error' in access) return pluginAccessError(reply, access);
    try {
      // #2102: optional stage timeline surfaced through connection_diagnostic.
      return await options.manager.pdl(createRequestStageTracker(request));
    } catch (error) {
      return sendManagerError(reply, error);
    }
  });
  app.get<{ Params: { pluginId: string } }>('/api/plugin-manager/pdl/:pluginId/index', async (request, reply) => {
    const access = requirePluginReadAccess(request, accessOptions);
    if ('error' in access) return pluginAccessError(reply, access);
    const parsedId = pluginIdSchema.safeParse(request.params.pluginId);
    if (!parsedId.success) return invalidRequest(reply);
    try {
      return await options.manager.pdlIndex(parsedId.data, createRequestStageTracker(request));
    } catch (error) {
      return sendManagerError(reply, error);
    }
  });
  app.get<{ Params: { pluginId: string } }>('/api/plugin-manager/pdl/:pluginId', async (request, reply) => {
    const access = requirePluginReadAccess(request, accessOptions);
    if ('error' in access) return pluginAccessError(reply, access);
    const parsedId = pluginIdSchema.safeParse(request.params.pluginId);
    if (!parsedId.success) return invalidRequest(reply);
    try {
      const subtree = await options.manager.pdlSubtree(parsedId.data, async () => {
        // Projecting a request-bearing subtree immediately starts its webhook reads.
        // Leave at least 10s of the console's 30s GET deadline for the actual package read.
        const remaining = 20_000 - reply.elapsedTime;
        if (remaining > 0) await options.initialSetup?.waitForPlugin?.(parsedId.data, remaining);
      });
      try {
        request.assertSessionCurrent?.();
      } catch {
        return reply.code(401).send({ error: 'Plugin read endpoint requires an authenticated session' });
      }
      return subtree;
    } catch (error) {
      return sendManagerError(reply, error);
    }
  });
  app.get('/api/plugin-manager/plugins', async (request, reply) => {
    const access = requirePluginReadAccess(request, accessOptions);
    if ('error' in access) return pluginAccessError(reply, access);
    try {
      return await options.manager.list();
    } catch (error) {
      return sendManagerError(reply, error);
    }
  });

  app.get('/api/plugin-manager/plugins/search', async (request, reply) => {
    const access = requirePluginReadAccess(request, accessOptions);
    if ('error' in access) return pluginAccessError(reply, access);
    const parsed = searchQuerySchema.safeParse(request.query);
    if (!parsed.success) return invalidRequest(reply);
    try {
      return await options.manager.search(parsed.data.q);
    } catch (error) {
      return sendManagerError(reply, error);
    }
  });

  app.get('/api/plugin-manager/plugins/_local', async (request, reply) => {
    const access = requirePluginReadAccess(request, accessOptions);
    if ('error' in access) return pluginAccessError(reply, access);
    try {
      return await options.manager.listLocal();
    } catch (error) {
      return sendManagerError(reply, error);
    }
  });

  app.get('/api/plugin-manager/plugins/_local/search', async (request, reply) => {
    const access = requirePluginReadAccess(request, accessOptions);
    if ('error' in access) return pluginAccessError(reply, access);
    const parsed = searchQuerySchema.safeParse(request.query);
    if (!parsed.success) return invalidRequest(reply);
    try {
      return await options.manager.searchLocal(parsed.data.q);
    } catch (error) {
      return sendManagerError(reply, error);
    }
  });

  app.get<{ Querystring: { ids?: string } }>('/api/plugin-manager/plugins/_local/icons', async (request, reply) => {
    const access = requirePluginReadAccess(request, accessOptions);
    if ('error' in access) return pluginAccessError(reply, access);
    const query = batchIconIdsSchema.safeParse(request.query);
    if (!query.success) return invalidRequest(reply);
    const pluginIds = parseBatchIconIds(query.data.ids);
    if (!pluginIds) return invalidRequest(reply);
    const assetReader = options.asset;
    if (!assetReader?.readInstalledIcons) {
      return reply.status(503).send({ error: 'Plugin package assets are unavailable', code: 'ASSET_UNAVAILABLE' });
    }
    try {
      const icons = await assetReader.readInstalledIcons(pluginIds);
      return {
        icons: icons.map(({ pluginId, packageDigest, asset }) => ({
          pluginId,
          packageDigest,
          src: iconDataUrl(asset),
        })),
      };
    } catch (error) {
      if (error instanceof PluginManagerPackageAssetError) {
        return reply.status(packageAssetStatus(error.code)).send({ error: error.message, code: error.code });
      }
      return reply.status(500).send({ error: 'Plugin package asset failed', code: 'ASSET_FAILED' });
    }
  });

  app.get<{ Params: { pluginId: string } }>('/api/plugin-manager/plugins/_local/:pluginId', async (request, reply) => {
    const access = requirePluginReadAccess(request, accessOptions);
    if ('error' in access) return pluginAccessError(reply, access);
    const parsedId = pluginIdSchema.safeParse(request.params.pluginId);
    if (!parsedId.success) return invalidRequest(reply);
    try {
      await options.initialSetup?.waitForPlugin?.(parsedId.data);
      const detail = await options.manager.getLocal(parsedId.data);
      if (options.bindings && detail.plugin.artifact === 'installed') {
        const owner = request.callbackPrincipal?.userId ?? access.operator;
        detail.plugin = { ...detail.plugin, bindings: await options.bindings.list(parsedId.data, owner) };
      }
      return detail;
    } catch (error) {
      return sendManagerError(reply, error);
    }
  });

  app.get<{ Params: { pluginId: string } }>('/api/plugin-manager/plugins/:pluginId/icon', async (request, reply) => {
    const access = requirePluginReadAccess(request, accessOptions);
    if ('error' in access) return pluginAccessError(reply, access);
    const parsedId = pluginIdSchema.safeParse(request.params.pluginId);
    if (!parsedId.success) return invalidRequest(reply);
    if (!options.asset) {
      return reply.status(503).send({ error: 'Plugin package assets are unavailable', code: 'ASSET_UNAVAILABLE' });
    }
    try {
      const asset = await options.asset.readIcon(parsedId.data);
      return reply
        .type(asset.contentType)
        .header('ETag', asset.etag)
        .header('Cache-Control', 'private, max-age=3600')
        .header('X-Content-Type-Options', 'nosniff')
        .header('Cross-Origin-Resource-Policy', 'same-origin')
        .header('Content-Security-Policy', "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'")
        .send(asset.bytes);
    } catch (error) {
      if (error instanceof PluginManagerPackageAssetError) {
        return reply.status(packageAssetStatus(error.code)).send({ error: error.message, code: error.code });
      }
      return reply.status(500).send({ error: 'Plugin package asset failed', code: 'ASSET_FAILED' });
    }
  });

  app.get<{ Params: { pluginId: string } }>(
    '/api/plugin-manager/plugins/:pluginId/documentation',
    async (request, reply) => {
      const access = requirePluginOwnerLocalAccess(request, 'read');
      if ('error' in access) return pluginAccessError(reply, access);
      const parsedId = pluginIdSchema.safeParse(request.params.pluginId);
      if (!parsedId.success) return invalidRequest(reply);
      if (!options.documentation) {
        return reply
          .status(503)
          .send({ error: 'Plugin package documentation is unavailable', code: 'DOCUMENTATION_UNAVAILABLE' });
      }
      try {
        const readmeMarkdown = await options.documentation.readReadme(parsedId.data);
        return readmeMarkdown === undefined ? {} : { readmeMarkdown };
      } catch (error) {
        if (error instanceof PluginManagerPackageAssetError) {
          return reply.status(packageAssetStatus(error.code)).send({ error: error.message, code: error.code });
        }
        return reply.status(500).send({ error: 'Plugin package documentation failed', code: 'DOCUMENTATION_FAILED' });
      }
    },
  );

  app.get<{ Params: { pluginId: string } }>(
    '/api/plugin-manager/plugins/:pluginId/contributions/tools',
    async (request, reply) => {
      const access = requirePluginReadAccess(request, accessOptions);
      if ('error' in access) return pluginAccessError(reply, access);
      const parsedId = pluginIdSchema.safeParse(request.params.pluginId);
      if (!parsedId.success) return invalidRequest(reply);
      if (!options.contributions) {
        return reply
          .status(503)
          .send({ error: 'Plugin contributions are unavailable', code: 'CONTRIBUTION_UNAVAILABLE' });
      }
      try {
        return { pluginId: parsedId.data, tools: await options.contributions.listPluginTools(parsedId.data) };
      } catch (error) {
        return sendContributionError(reply, error);
      }
    },
  );

  app.get<{ Params: { pluginId: string } }>('/api/plugin-manager/plugins/:pluginId', async (request, reply) => {
    const access = requirePluginReadAccess(request, accessOptions);
    if ('error' in access) return pluginAccessError(reply, access);
    const parsedId = pluginIdSchema.safeParse(request.params.pluginId);
    if (!parsedId.success) return invalidRequest(reply);
    try {
      await options.initialSetup?.waitForPlugin?.(parsedId.data);
      const detail = await options.manager.get(parsedId.data);
      if (options.bindings && detail.plugin.artifact === 'installed') {
        const owner = request.callbackPrincipal?.userId ?? access.operator;
        detail.plugin = { ...detail.plugin, bindings: await options.bindings.list(parsedId.data, owner) };
      }
      return detail;
    } catch (error) {
      return sendManagerError(reply, error);
    }
  });
}
