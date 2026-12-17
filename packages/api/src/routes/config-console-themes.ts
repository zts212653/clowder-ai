import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  readConsoleThemes,
  saveConsoleThemeBaseline,
  saveConsoleThemes,
} from '../config/user-preferences-console-themes.js';
import {
  THEMES_MAX_BYTES,
  ThemeDocError,
  themesSize,
  validateBaseline,
  validateThemesState,
} from '../domains/console-themes/documents.js';
import { resolveOwnerGate } from '../utils/owner-gate.js';
import { resolveStrictUserId } from '../utils/request-identity.js';

const saveSchema = z.object({ themes: z.record(z.unknown()) }).strict();
const baselineSchema = z.object({ baseline: z.record(z.unknown()) }).strict();
/** Fastify's default body limit is 1 MiB; a 2 MB document plus its JSON envelope must still arrive. */
const bodyLimit = THEMES_MAX_BYTES + 256 * 1024;

/** The console's custom themes live in the owner's preferences, so clearing the browser keeps them. */
export async function configConsoleThemeRoutes(
  app: FastifyInstance,
  opts: { projectRoot: string; onSaved?: (userId: string, active: string) => void },
): Promise<void> {
  function owner(request: FastifyRequest, reply: FastifyReply): string | null {
    const userId = resolveStrictUserId(request);
    if (!userId) {
      reply.code(401);
      return null;
    }
    const denied = resolveOwnerGate(userId);
    if (denied) {
      reply.code(denied.status);
      return null;
    }
    return userId;
  }

  app.get('/api/config/console-themes', async (request, reply) => {
    const ownerUserId = owner(request, reply);
    if (!ownerUserId) return { error: 'Owner identity required' };
    return { themes: readConsoleThemes(opts.projectRoot, ownerUserId) };
  });

  app.post('/api/config/console-themes', { bodyLimit }, async (request, reply) => {
    const ownerUserId = owner(request, reply);
    if (!ownerUserId) return { error: 'Owner identity required' };
    const parsed = saveSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'Invalid themes' });
    let themes: ReturnType<typeof validateThemesState>;
    try {
      themes = validateThemesState(parsed.data.themes);
    } catch (error) {
      if (error instanceof ThemeDocError) return reply.code(error.status).send({ error: error.message });
      throw error;
    }
    if (themesSize(themes) > THEMES_MAX_BYTES) return reply.code(413).send({ error: 'Themes exceed 2 MB' });
    saveConsoleThemes(opts.projectRoot, ownerUserId, themes);
    opts.onSaved?.(ownerUserId, themes.active);
    return { themes };
  });

  // The console publishes its structure baseline after it boots; member edits (callback routes) work on it.
  app.post('/api/config/console-themes/baseline', { bodyLimit }, async (request, reply) => {
    const ownerUserId = owner(request, reply);
    if (!ownerUserId) return { error: 'Owner identity required' };
    const parsed = baselineSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'Invalid baseline' });
    try {
      const baseline = validateBaseline(parsed.data.baseline);
      if (themesSize(baseline) > THEMES_MAX_BYTES) return reply.code(413).send({ error: 'Baseline exceeds 2 MB' });
      return { saved: saveConsoleThemeBaseline(opts.projectRoot, ownerUserId, baseline.pack, baseline) };
    } catch (error) {
      if (error instanceof ThemeDocError) return reply.code(error.status).send({ error: error.message });
      throw error;
    }
  });
}
