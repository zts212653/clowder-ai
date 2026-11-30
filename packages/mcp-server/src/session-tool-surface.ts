import { createHash } from 'node:crypto';

/**
 * The locked 11-tool research-collaboration core (F286/F333 phase 3).
 * Order is part of the contract: it is the stable prefix shown to the model.
 */
export const CORE_11_TOOL_NAMES = [
  'cat_cafe_get_thread_context',
  'cat_cafe_get_message',
  'cat_cafe_list_threads',
  'cat_cafe_search_evidence',
  'cat_cafe_read_memory',
  'cat_cafe_post_message',
  'cat_cafe_list_tasks',
  'cat_cafe_read_entrusted_work',
  'cat_cafe_update_entrusted_work',
  'cat_cafe_get_hold_status',
  'cat_cafe_hold_ball',
] as const;

export type CoreToolName = (typeof CORE_11_TOOL_NAMES)[number];
export type SurfaceCacheKey = `sha256:${string}`;

export interface SessionToolBundle {
  readonly id: string;
  readonly toolNames: readonly string[];
}

export interface SessionToolSurfaceInput {
  /** Tools the member is already authorized to use; omitted means "no extra restriction". */
  readonly authorizedToolNames?: readonly string[];
  /** Deterministic task bundles selected for this turn. */
  readonly bundles?: readonly SessionToolBundle[];
  readonly projectId?: string;
  readonly memberAuthDigest?: string;
  readonly pluginActivationRev?: string;
  readonly projectionRev?: string;
}

export interface SessionToolSurface {
  readonly visibleToolNames: readonly string[];
  readonly taskBundles: readonly string[];
  readonly surfaceCacheKey: SurfaceCacheKey;
}

/**
 * Pure, deterministic tool-surface assembly with no model call.
 *
 * Every layer can only shrink: authorized names intersect the selected core and
 * bundle tools. Ordering is stable (core in its locked order, then bundles by id
 * and tools lexicographically) so a later turn reuses the same prompt-cache
 * prefix. The cache key changes only when an input that affects visibility
 * changes.
 */
export function resolveSessionToolSurface(input: SessionToolSurfaceInput = {}): SessionToolSurface {
  const authorized = input.authorizedToolNames ? new Set(input.authorizedToolNames) : undefined;
  const visible: string[] = [];
  const seen = new Set<string>();
  const add = (name: string) => {
    if (seen.has(name)) return;
    if (authorized && !authorized.has(name)) return;
    seen.add(name);
    visible.push(name);
  };
  for (const name of CORE_11_TOOL_NAMES) add(name);

  const bundles = [...(input.bundles ?? [])].sort((left, right) => left.id.localeCompare(right.id));
  for (const bundle of bundles) {
    for (const name of [...bundle.toolNames].sort((left, right) => left.localeCompare(right))) add(name);
  }

  const taskBundles = bundles.map((bundle) => bundle.id);
  const digest = createHash('sha256')
    .update(
      JSON.stringify([
        'session-tool-surface:v1',
        input.projectId ?? '',
        input.memberAuthDigest ?? '',
        input.pluginActivationRev ?? '',
        input.projectionRev ?? '',
        taskBundles,
        visible,
      ]),
    )
    .digest('hex');
  return {
    visibleToolNames: visible,
    taskBundles,
    surfaceCacheKey: `sha256:${digest}`,
  };
}
