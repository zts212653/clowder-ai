import { z } from 'zod';

// E22's manifest data envelope. The copied engine owns PDL component/view semantics.
const declaration = z.record(z.unknown());
/**
 * A neutral front-end intent a plugin may handle. The Host never knows intent
 * names or plugin ids: it looks for any enabled plugin that declared the same
 * name and opens the view declared here with a one-shot prefill object.
 *
 *   intents:
 *     issueReport:
 *       open: { node: <plugin view id>, as: float }
 */
const pluginIntentName = z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/);
const pluginIntent = z
  .object({
    open: z
      .object({
        node: z.string().min(1).max(200),
        as: z.enum(['float', 'cover', 'beside']).optional(),
      })
      .strict(),
  })
  .passthrough();
export const pluginPdlSchema = z
  .object({
    id: z.string().min(1).optional(),
    icon: z.string().optional(),
    // Nodes by id: PDL views, or independent pages (type: 'frame' with src / route / bridge / focus).
    views: z.record(declaration).optional(),
    // Nodes the plugin adds to the one tree (anchor / at / node), and templates registered by type.
    inserts: z.array(declaration).optional(),
    templates: z.array(declaration).optional(),
    popups: z.record(declaration).optional(),
    icons: z.record(z.string()).optional(),
    // Console package parts: text namespace and texts by language, row templates, plugin-relative requests, the
    // plugin's own drawings (components: draw only) and host blocks they replace (same contract).
    ns: z.string().optional(),
    i18n: z.record(z.record(z.unknown())).optional(),
    rows: z.record(declaration).optional(),
    requests: z.record(declaration).optional(),
    // Named front-end intents (e.g. issueReport) the plugin can receive from the Host.
    intents: z.record(pluginIntentName, pluginIntent).optional(),
    components: z
      .object({ js: z.array(z.string()), css: z.array(z.string()) })
      .strict()
      .optional(),
    replaces: z.record(declaration).optional(),
    // Served index only: revision of the subtree that is fetched on first projection.
    subtree: z.string().optional(),
  })
  .strict();
export type PluginPdlFragment = z.infer<typeof pluginPdlSchema>;
/** What registers at start: everything but view content, popups, requests and components (kept when it replaces). */
export interface PluginPdlResponse {
  fragments: Record<string, PluginPdlFragment>;
}
/** A plugin's subtree, fetched the first time one of its nodes is projected (E22). */
export type PluginPdlSubtree = Pick<PluginPdlFragment, 'views' | 'popups' | 'requests' | 'components'>;

// Keys of a node declaration (where it opens, its route, its page); everything else in a view is its content.
const NODE_KEYS = new Set(['type', 'route', 'src', 'bridge', 'focus', 'popup', 'panel', 'open', 'exit']);
export function pluginPdlSplit(fragment: PluginPdlFragment): { index: PluginPdlFragment; subtree: PluginPdlSubtree } {
  const { views, popups, requests, components, ...rest } = fragment;
  // A plugin that replaces host blocks loads its components with the index: the replacement holds from the first screen.
  if (rest.replaces) Object.assign(rest, { components });
  const index: PluginPdlFragment = views
    ? {
        ...rest,
        views: Object.fromEntries(
          Object.entries(views).map(([id, view]) => [
            id,
            Object.fromEntries(Object.entries(view).filter(([key]) => NODE_KEYS.has(key))),
          ]),
        ),
      }
    : rest;
  return { index, subtree: rest.replaces ? { views, popups, requests } : { views, popups, requests, components } };
}
