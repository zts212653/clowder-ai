/** Members adjust the owner's console theme from a conversation: inspect the structure, edit entries, switch themes. */

import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import {
  readConsoleThemeBaseline,
  readConsoleThemes,
  saveConsoleThemes,
} from '../../config/user-preferences-console-themes.js';
import { readUserPreferencesStrict } from '../../config/user-preferences-store.js';
import type { InvocationRegistry } from '../../domains/cats/services/agents/invocation/InvocationRegistry.js';
import {
  activateTheme,
  describeStructure,
  editTarget,
  editThemes,
  parseEntryOps,
  THEMES_MAX_BYTES,
  type ThemeBaseline,
  ThemeDocError,
  type ThemesState,
  themePack,
  themesSize,
  validateBaseline,
  validateThemesState,
} from '../../domains/console-themes/documents.js';
import type { SocketManager } from '../../infrastructure/websocket/index.js';
import { requireCallbackAuth } from '../callback-auth-prehandler.js';

export const CONSOLE_THEME_CHANGED = 'console_theme_changed';

export interface CallbackConsoleThemeDeps {
  registry: InvocationRegistry;
  socketManager: SocketManager;
  projectRoot: string;
}

const editSchema = z
  .object({
    themeId: z.string().min(1).max(200).optional(),
    createNew: z.boolean().optional(),
    name: z.string().trim().min(1).max(120).optional(),
    entryOps: z.array(z.unknown()).min(1).max(50),
  })
  .strict();
const activateSchema = z.object({ id: z.string().min(1).max(200) }).strict();
const inspectSchema = z
  .object({ section: z.enum(['summary', 'structure']).optional(), themeId: z.string().min(1).max(200).optional() })
  .strict();

const NO_BASELINE =
  'The console has not published the structure of this theme yet: ask the owner to open the console with it once, then retry.';

export function registerCallbackConsoleThemeRoutes(app: FastifyInstance, deps: CallbackConsoleThemeDeps): void {
  // Everything after the request is parsed runs synchronously (read → apply → write), so two member edits or an
  // edit and a switch cannot interleave and drop each other's changes.
  const readState = (owner: string): ThemesState => {
    const stored = readConsoleThemes(deps.projectRoot, owner);
    return stored ? validateThemesState(stored) : { active: 'sys:1', customs: [] };
  };
  const baseline = (owner: string, pack: string): ThemeBaseline => {
    const stored = readConsoleThemeBaseline(deps.projectRoot, owner, pack);
    if (!stored) throw new ThemeDocError(409, NO_BASELINE);
    return validateBaseline(stored);
  };
  // Read-only themes are what the console lists for the package it renders now. Other packages' stored baselines keep
  // the catalog from when they were last open (it may list packages removed since), so they are only a fallback.
  const readOnlyThemes = (owner: string, state: ThemesState) => {
    const all = readUserPreferencesStrict(deps.projectRoot).consoleThemeBaselines?.[owner] ?? {};
    const current = (all as Record<string, Partial<ThemeBaseline>>)[themePack(state, state.active)];
    if (current?.readOnly) return current.readOnly.map((t) => ({ id: t.id, name: t.name }));
    const seen = new Map<string, { id: string; name: string }>();
    for (const b of Object.values(all)) {
      for (const t of (b as Partial<ThemeBaseline>).readOnly ?? [])
        if (!seen.has(t.id)) seen.set(t.id, { id: t.id, name: t.name });
    }
    return [...seen.values()];
  };
  const save = (owner: string, state: ThemesState) => {
    if (themesSize(state) > THEMES_MAX_BYTES) throw new ThemeDocError(413, 'themes exceed 2 MB');
    saveConsoleThemes(deps.projectRoot, owner, state);
    deps.socketManager.emitToUser(owner, CONSOLE_THEME_CHANGED, { active: state.active });
  };
  const failed = (reply: FastifyReply, error: unknown) => {
    if (!(error instanceof ThemeDocError)) throw error;
    reply.status(error.status);
    return { error: error.message };
  };

  app.get('/api/callbacks/console-theme', async (request, reply) => {
    const record = requireCallbackAuth(request, reply);
    if (!record) return;
    const parsed = inspectSchema.safeParse(request.query ?? {});
    if (!parsed.success) {
      reply.status(400);
      return { error: 'Invalid query', details: parsed.error.issues };
    }
    try {
      const state = readState(record.userId);
      const themeId = parsed.data.themeId ?? state.active;
      const summary = {
        active: state.active,
        readOnly: readOnlyThemes(record.userId, state),
        customs: state.customs.map((c) => ({
          id: c.id,
          name: c.name,
          from: c.from ?? null,
          edited: Object.keys(c.full ?? {}),
        })),
      };
      if (parsed.data.section !== 'structure') return summary;
      return {
        ...summary,
        themeId,
        ...describeStructure(baseline(record.userId, themePack(state, themeId)), state, themeId),
      };
    } catch (error) {
      return failed(reply, error);
    }
  });

  app.post('/api/callbacks/console-theme/edit', async (request, reply) => {
    const record = requireCallbackAuth(request, reply);
    if (!record) return;
    const parsed = editSchema.safeParse(request.body);
    if (!parsed.success) {
      reply.status(400);
      return { error: 'Invalid request body', details: parsed.error.issues };
    }
    if (!(await deps.registry.isLatest(record.invocationId))) return { status: 'stale_ignored' };
    try {
      const { entryOps, ...rest } = parsed.data;
      const edit = { ...rest, entryOps: parseEntryOps(entryOps) };
      const state = readState(record.userId);
      const result = editThemes(state, baseline(record.userId, themePack(state, editTarget(state, edit))), edit);
      save(record.userId, result.state);
      return { active: result.state.active, created: result.created, theme: result.theme };
    } catch (error) {
      return failed(reply, error);
    }
  });

  app.post('/api/callbacks/console-theme/activate', async (request, reply) => {
    const record = requireCallbackAuth(request, reply);
    if (!record) return;
    const parsed = activateSchema.safeParse(request.body);
    if (!parsed.success) {
      reply.status(400);
      return { error: 'Invalid request body', details: parsed.error.issues };
    }
    if (!(await deps.registry.isLatest(record.invocationId))) return { status: 'stale_ignored' };
    try {
      const state = readState(record.userId);
      const ids = readOnlyThemes(record.userId, state).map((t) => t.id);
      const next = activateTheme(state, ids, parsed.data.id);
      save(record.userId, next);
      return { active: next.active };
    } catch (error) {
      return failed(reply, error);
    }
  });
}
