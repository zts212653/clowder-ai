import { describe, expect, it } from 'vitest';

import {
  createWorkspaceModeSurface,
  isRealSurfaceOwnerAvailable,
  REAL_SURFACE_OWNERS,
  SURFACE_CAPABILITIES,
} from '../real-surface-adapters';
import { isDeletedWorkspaceDestination } from '../retired-workspace-destinations';
import type { WorkspaceSurfaceDescriptor } from '../workbench-contract';
import { restoreWorkbenchState } from '../workbench-model';

/** The exact descriptor shape the launcher persisted for a mode tab before the page was deleted. */
function persistedModeTab(mode: string, title: string, threadId = 'thread-a'): WorkspaceSurfaceDescriptor {
  const ref = `mode:${mode}`;
  return {
    id: `workspace:${ref}`,
    type: 'workspace',
    renderer: 'workspace-destination',
    title,
    context: title,
    objectRef: { kind: 'workspace-destination', id: ref },
    ownerStateRef: { owner: REAL_SURFACE_OWNERS.workspace, key: ref },
    resultTargetRef: { owner: REAL_SURFACE_OWNERS.workspace, key: `${threadId}:${ref}` },
    capabilities: SURFACE_CAPABILITIES,
  };
}

const LEGACY_TAB = persistedModeTab('recall', '记忆');
const EVAL_TAB = persistedModeTab('eval', '评估');
const COMMUNITY_TAB = persistedModeTab('community', '社区');

describe('deleted Workspace destinations (eval, community)', () => {
  it('recognises only the deleted destination refs', () => {
    expect(isDeletedWorkspaceDestination(LEGACY_TAB)).toBe(true);
    expect(isDeletedWorkspaceDestination(EVAL_TAB)).toBe(true);
    expect(isDeletedWorkspaceDestination(COMMUNITY_TAB)).toBe(true);
    expect(isDeletedWorkspaceDestination(createWorkspaceModeSurface('trajectory', 'thread-a'))).toBe(false);
  });

  it('drops persisted eval/community tabs quietly and keeps every other tab', () => {
    const trajectory = createWorkspaceModeSurface('trajectory', 'thread-a');
    const tasks = createWorkspaceModeSurface('tasks', 'thread-a');
    const restored = restoreWorkbenchState(
      {
        schemaVersion: 2,
        layoutOwner: 'f307',
        surfaces: [LEGACY_TAB, trajectory, EVAL_TAB, tasks, COMMUNITY_TAB],
        pinnedSurfaceIds: [],
        activeSurfaceId: trajectory.id,
        split: null,
        sidecar: null,
        recentlyClosed: [LEGACY_TAB, persistedModeTab('eval', '评估', 'thread-b'), COMMUNITY_TAB],
        activity: [],
        recentSurfaceIdsByThread: { 'thread-a': [LEGACY_TAB.id, EVAL_TAB.id, trajectory.id, COMMUNITY_TAB.id] },
      },
      { isOwnerRefAvailable: isRealSurfaceOwnerAvailable },
    );

    expect(restored.surfaces.map((surface) => surface.id)).toEqual([trajectory.id, tasks.id]);
    expect(restored.activeSurfaceId).toBe(trajectory.id);
    expect(restored.recentlyClosed).toEqual([]);
    expect(restored.recentSurfaceIdsByThread).toEqual({ 'thread-a': [trajectory.id] });
    expect(restored.activity.filter((entry) => entry.kind === 'restore-warning')).toEqual([]);
  });
});
