/**
 * Console theme tools — members adjust the owner's console from a conversation.
 *
 * The owner's theme documents are the same ones the console's theme calculator edits
 * (`/api/config/console-themes`); the server applies entry edits with the console's own
 * copy-on-write and placement rules and pushes the change to every open console.
 */

import { z } from 'zod';
import { defineMcpCanonicalFactory } from '../tool-governance-migration.js';
import { callbackGet, callbackPost } from './callback-tools.js';

const defineTool = defineMcpCanonicalFactory('console-theme-tools.ts', undefined, {
  resourceFamily: 'console-theme',
  authority: 'callback-owner',
});

const admissionReason = {
  disposition: 'accepted-boundary' as const,
  kind: 'resource-entry' as const,
  admissionRef: 'file:docs/architecture/console-theme-member-adjustment.md' as const,
};

export const themeInspectInputSchema = {
  section: z
    .enum(['summary', 'structure'])
    .optional()
    .describe(
      'summary (default): active theme and the themes to switch to. structure: also containers and the entries in every slot.',
    ),
  themeId: z.string().min(1).optional().describe('Describe this theme instead of the active one (structure section).'),
};

const entryOpSchema = z.discriminatedUnion('op', [
  z
    .object({
      op: z.literal('move'),
      id: z.string().min(1).describe('Entry id from the structure section.'),
      toSlot: z.string().min(1).describe('Target slot id.'),
      after: z.string().nullable().optional().describe('Sibling entry id to follow; null = first; omit = last.'),
    })
    .strict(),
  z
    .object({
      op: z.literal('open'),
      id: z.string().min(1),
      target: z
        .string()
        .nullable()
        .describe('Where it opens: null = follow its container, "float" = popup window, or a container key.'),
    })
    .strict(),
  z.object({ op: z.literal('hide'), id: z.string().min(1), hidden: z.boolean() }).strict(),
]);

export const themeEditInputSchema = {
  entryOps: z.array(entryOpSchema).min(1).max(50).describe('Entry edits, applied in order.'),
  themeId: z.string().min(1).optional().describe('Edit this custom theme instead of the active one.'),
  createNew: z.boolean().optional().describe('Copy the theme into a new custom theme before editing.'),
  name: z.string().min(1).max(120).optional().describe('Name of the new copy, or rename the edited custom theme.'),
};

export const themeActivateInputSchema = {
  id: z.string().min(1).describe('Theme id from the summary: sys:<n>, pkg:<package id> or a custom theme id.'),
};

export async function handleThemeInspect(input: z.infer<z.ZodObject<typeof themeInspectInputSchema>>) {
  const query: Record<string, string> = {};
  if (input.section) query.section = input.section;
  if (input.themeId) query.themeId = input.themeId;
  return callbackGet('/api/callbacks/console-theme', Object.keys(query).length ? query : undefined);
}
export async function handleThemeEdit(input: z.infer<z.ZodObject<typeof themeEditInputSchema>>) {
  return callbackPost('/api/callbacks/console-theme/edit', input);
}
export async function handleThemeActivate(input: z.infer<z.ZodObject<typeof themeActivateInputSchema>>) {
  return callbackPost('/api/callbacks/console-theme/activate', input);
}

export const consoleThemeTools = [
  defineTool({
    name: 'cat_cafe_theme_inspect',
    description:
      "Read the owner's console theme: the active theme, the themes to switch to and (section 'structure') the layout containers and the entries in every slot, with their open settings. " +
      'Use when: the owner asks you to move a console entry, change where it opens, hide it, or switch themes — read ids here first. ' +
      'NOT for: chat backgrounds or colours. GOTCHA: plugin entries are inserted by the browser and are not listed; ' +
      'the structure comes from what the console last published, so if it says it has none, ask the owner to open the console with that theme once.',
    inputSchema: themeInspectInputSchema,
    handler: handleThemeInspect,
    governance: {
      implementationExport: 'handleThemeInspect',
      action: 'read',
      risk: { level: 'read', openWorld: false },
      runtimeProfiles: ['full', 'readonly'],
      standaloneReason: admissionReason,
    },
  }),
  defineTool({
    name: 'cat_cafe_theme_edit',
    description:
      "Adjust the owner's console entries like the theme calculator does: move an entry to another slot, set where it opens (follow container / popup / a container), or hide/show it. " +
      'A built-in theme is first copied into a custom theme that becomes active (the owner can switch back any time); open consoles update without reloading. ' +
      'Use when: the owner asks for a console layout change in conversation. Output: the edited theme id/name and whether it was created. ' +
      'GOTCHA: edits the console refuses (move range, page-only slots, forced containers, essential entries, views without a popup) are refused here too, with the reason.',
    inputSchema: themeEditInputSchema,
    handler: handleThemeEdit,
    governance: {
      implementationExport: 'handleThemeEdit',
      action: 'update',
      risk: { level: 'write', openWorld: false },
      runtimeProfiles: ['full'],
      standaloneReason: admissionReason,
    },
  }),
  defineTool({
    name: 'cat_cafe_theme_activate',
    description:
      "Switch the owner's active console theme (a system theme, an installed theme package or a custom theme). Nothing is deleted. " +
      'Use when: the owner asks to switch or restore a theme. Switching to another package reloads open consoles.',
    inputSchema: themeActivateInputSchema,
    handler: handleThemeActivate,
    governance: {
      implementationExport: 'handleThemeActivate',
      action: 'update',
      risk: { level: 'write', openWorld: false },
      runtimeProfiles: ['full'],
      standaloneReason: admissionReason,
    },
  }),
] as const;
