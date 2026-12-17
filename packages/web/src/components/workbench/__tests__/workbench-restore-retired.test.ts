import { describe, expect, it } from 'vitest';
import { createArtifactReviewSurface } from '../artifact-review-surface';
import { createFileSurface, isRealSurfaceOwnerAvailable } from '../real-surface-adapters';
import type { WorkspaceSurfaceDescriptor } from '../workbench-contract';
import { restoreWorkbenchState } from '../workbench-restore';

// Layouts written before 2026-12 carried a sidecar region and a `capabilities.sidecar` flag on every tab,
// and could hold Needs Me, Eval or Community tabs. All were retired; restoring such a layout must not look broken.
const LEGACY_CAPABILITIES = {
  split: true,
  sidecar: true,
  pin: true,
  closePolicy: 'detach-host',
  restorePolicy: 'descriptor',
} as const;

function stored(surface: WorkspaceSurfaceDescriptor) {
  return { ...surface, capabilities: LEGACY_CAPABILITIES };
}

const FILE = createFileSurface({ worktreeId: 'worktree-a', path: 'docs/plan.md' });
const OTHER_FILE = createFileSurface({ worktreeId: 'worktree-b', path: 'notes.md' });
const NEEDS_ME_TAB = {
  id: 'workspace:mode:needs-me',
  type: 'workspace',
  renderer: 'workspace-destination',
  title: 'Needs Me',
  context: '只放需要你判断或修复的事项',
  objectRef: { kind: 'workspace-destination', id: 'mode:needs-me' },
  ownerStateRef: { owner: 'f284-workspace-launcher', key: 'mode:needs-me' },
  resultTargetRef: {
    owner: 'f310-needs-me-navigation',
    key: encodeURIComponent(JSON.stringify(['global', 'task:work:ppt|4'])),
  },
  capabilities: LEGACY_CAPABILITIES,
};

function layout(overrides: Record<string, unknown>) {
  return {
    schemaVersion: 2,
    layoutOwner: 'f307',
    previewSurfaceId: null,
    surfaces: [stored(FILE)],
    pinnedSurfaceIds: [],
    activeSurfaceId: FILE.id,
    split: null,
    sidecar: null,
    recentlyClosed: [],
    activity: [],
    ...overrides,
  };
}

const restore = (value: unknown) => restoreWorkbenchState(value, { isOwnerRefAvailable: isRealSurfaceOwnerAvailable });

// Eval and Community were launcher mode tabs; their persisted shape is the same as Needs Me's.
function deletedModeTab(mode: 'eval' | 'community', title: string) {
  const ref = `mode:${mode}`;
  return {
    ...NEEDS_ME_TAB,
    id: `workspace:${ref}`,
    title,
    context: title,
    objectRef: { kind: 'workspace-destination', id: ref },
    ownerStateRef: { owner: 'f284-workspace-launcher', key: ref },
    resultTargetRef: { owner: 'f284-workspace-launcher', key: `thread-a:${ref}` },
  };
}

describe('restoring layouts that reference retired Workspace parts', () => {
  it.each([
    ['Needs Me', NEEDS_ME_TAB],
    ['Eval', deletedModeTab('eval', '评估')],
    ['Community', deletedModeTab('community', '社区')],
  ])('drops a stored %s tab quietly, even when it was active, pinned, split or recently closed', (_name, deleted) => {
    const restored = restore(
      layout({
        surfaces: [stored(FILE), deleted, stored(OTHER_FILE)],
        activeSurfaceId: deleted.id,
        pinnedSurfaceIds: [deleted.id, FILE.id],
        split: { primarySurfaceId: FILE.id, secondarySurfaceId: deleted.id },
        recentlyClosed: [deleted],
      }),
    );

    expect(restored.surfaces.map((surface) => surface.id)).toEqual([FILE.id, OTHER_FILE.id]);
    expect(restored.activeSurfaceId).toBe(FILE.id);
    expect(restored.pinnedSurfaceIds).toEqual([FILE.id]);
    expect(restored.split).toBeNull();
    expect(restored.recentlyClosed).toEqual([]);
    expect(restored.activity).toEqual([]);
  });

  it('keeps tabs opened from the retired Needs Me page and only forgets their return to it', () => {
    const needsMeReturn = NEEDS_ME_TAB.resultTargetRef;
    const openedFile = { ...stored(FILE), returnTargetRef: needsMeReturn };
    const closedReview = {
      ...stored(createArtifactReviewSurface(`review-${'c'.repeat(64)}`, 'thread-review-owner', '审阅')),
      returnTargetRef: needsMeReturn,
    };
    // Shape written by the previous desktop reducer: the opened file is active, Needs Me sits in the sidecar.
    const restored = restore(
      layout({
        surfaces: [openedFile, stored(OTHER_FILE)],
        activeSurfaceId: FILE.id,
        sidecar: NEEDS_ME_TAB,
        recentlyClosed: [closedReview],
      }),
    );

    expect(restored.surfaces.map((surface) => surface.id)).toEqual([FILE.id, OTHER_FILE.id]);
    expect(restored.surfaces[0]).not.toHaveProperty('returnTargetRef');
    expect(restored.activeSurfaceId).toBe(FILE.id);
    expect(restored.recentlyClosed.map((surface) => surface.id)).toEqual([closedReview.id]);
    expect(restored.recentlyClosed[0]).not.toHaveProperty('returnTargetRef');
    expect(restored.activity).toEqual([]);
  });

  it('keeps a file opened from a card on the retired Eval page and only forgets its way back to that card', () => {
    const evalCardOrigin = {
      kind: 'workspace-card',
      threadId: 'thread-a',
      destination: 'eval',
      anchorId: 'eval:event-1',
      viewportOffsetPx: 12,
    };
    const openedFile = { ...stored(FILE), navigationOrigin: evalCardOrigin };
    const restored = restore(
      layout({ surfaces: [openedFile, stored(OTHER_FILE)], activeSurfaceId: FILE.id, recentlyClosed: [] }),
    );

    expect(restored.surfaces.map((surface) => surface.id)).toEqual([FILE.id, OTHER_FILE.id]);
    expect(restored.surfaces[0]).not.toHaveProperty('navigationOrigin');
    expect(restored.activeSurfaceId).toBe(FILE.id);
    expect(restored.activity).toEqual([]);
  });

  // The Eval verdict card also lived under Settings; opened there it saved a settings origin whose anchor was `eval:<id>`.
  // The person could reach Eval through its subtab, so the saved href need not name `obs=eval`.
  it.each([
    ['names the Eval subpage', '/settings?s=ops&ops=observability&obs=eval'],
    ['was reached through the subtab', '/settings?s=ops&ops=observability'],
  ])('keeps files opened from the retired Settings Eval card whose href %s and only forgets their way back', (_name, href) => {
    const settingsEvalOrigin = (id: string) => ({
      kind: 'settings',
      href,
      anchorId: `eval:${id}`,
      viewportOffsetPx: 8,
    });
    const openedFile = { ...stored(FILE), navigationOrigin: settingsEvalOrigin('verdict-1') };
    const closedFile = { ...stored(OTHER_FILE), navigationOrigin: settingsEvalOrigin('verdict-2') };
    const restored = restore(
      layout({ surfaces: [openedFile], activeSurfaceId: FILE.id, recentlyClosed: [closedFile] }),
    );

    expect(restored.surfaces.map((surface) => surface.id)).toEqual([FILE.id]);
    expect(restored.surfaces[0]).not.toHaveProperty('navigationOrigin');
    expect(restored.recentlyClosed.map((surface) => surface.id)).toEqual([OTHER_FILE.id]);
    expect(restored.recentlyClosed[0]).not.toHaveProperty('navigationOrigin');
    expect(restored.activity).toEqual([]);
  });

  it('keeps the way back to a Settings card that still exists', () => {
    const settingsOrigin = {
      kind: 'settings',
      href: '/settings?s=env',
      anchorId: 'settings-file:docs/plan.md',
      viewportOffsetPx: 8,
    };
    const restored = restore(
      layout({ surfaces: [{ ...stored(FILE), navigationOrigin: settingsOrigin }], activeSurfaceId: FILE.id }),
    );

    expect(restored.surfaces[0]?.navigationOrigin).toEqual(settingsOrigin);
  });

  it('drops a stored sidecar quietly and keeps every tab', () => {
    const restored = restore(layout({ surfaces: [stored(FILE)], sidecar: stored(OTHER_FILE) }));

    expect(restored.surfaces.map((surface) => surface.id)).toEqual([FILE.id]);
    expect(restored).not.toHaveProperty('sidecar');
    expect(restored.activity).toEqual([]);
  });

  it('restores tabs saved after the sidecar capability was removed', () => {
    const restored = restore(layout({ surfaces: [FILE, OTHER_FILE], activeSurfaceId: OTHER_FILE.id }));

    expect(restored.surfaces).toEqual([FILE, OTHER_FILE]);
    expect(restored.activeSurfaceId).toBe(OTHER_FILE.id);
    expect(restored.activity).toEqual([]);
  });

  it('still warns when a live tab, not a retired one, was lost', () => {
    const restored = restore(layout({ surfaces: [stored(FILE), { ...stored(OTHER_FILE), title: '' }] }));

    expect(restored.surfaces.map((surface) => surface.id)).toEqual([FILE.id]);
    expect(restored.activity).toEqual([expect.objectContaining({ kind: 'restore-warning' })]);
  });
});
