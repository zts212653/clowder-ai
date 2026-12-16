import { resolveWorkspaceDestinationTarget } from './real-surface-adapters';
import type { WorkspaceSurfaceDescriptor } from './workbench-contract';

/** Keep persisted descriptors readable, but direct explicit visits to their single current entry. */
export function retiredWorkspaceDestination(surface: WorkspaceSurfaceDescriptor): 'home' | null {
  return resolveWorkspaceDestinationTarget(surface)?.destinationRef === 'host:now' ? 'home' : null;
}

/**
 * Old destinations are invalid even if the user has installed a replacement plugin.
 * Persisted tabs pointing at them are dropped quietly on restore.
 */
const DELETED_WORKSPACE_DESTINATION_REFS: ReadonlySet<string> = new Set([
  'mode:needs-me',
  'mode:eval',
  'mode:community',
  'mode:recall',
]);

export function isDeletedWorkspaceDestination(surface: WorkspaceSurfaceDescriptor): boolean {
  return (
    surface.objectRef.kind === 'workspace-destination' && DELETED_WORKSPACE_DESTINATION_REFS.has(surface.objectRef.id)
  );
}

/** Return owners of deleted pages. A tab opened from one stays; only its way back is forgotten on restore. */
const RETIRED_RETURN_TARGET_OWNERS: ReadonlySet<string> = new Set(['f310-needs-me-navigation']);

export function isRetiredReturnTargetOwner(owner: string): boolean {
  return RETIRED_RETURN_TARGET_OWNERS.has(owner);
}

/** A file opened from a card on a deleted page. The tab stays; only its way back to that card is forgotten. */
// Eval cards lived on the Workspace Eval page and under Settings → Observability → Eval. Opened from Settings they
// saved a settings origin anchored at `eval:<id>`; the href need not name the subpage because it was reachable by tab.
export function isRetiredNavigationOrigin(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false;
  const origin = value as { kind?: unknown; destination?: unknown; anchorId?: unknown };
  if (origin.kind === 'workspace-card') return origin.destination === 'eval';
  return origin.kind === 'settings' && typeof origin.anchorId === 'string' && origin.anchorId.startsWith('eval:');
}
