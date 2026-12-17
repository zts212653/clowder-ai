import { describe, expect, it } from 'vitest';
import { createFileSurface } from '@/components/workbench/real-surface-adapters';
import type { WorkspaceSurfaceDescriptor } from '@/components/workbench/workbench-contract';
import {
  createInitialWorkbenchState,
  reduceWorkbench,
  restoreWorkbenchState,
} from '@/components/workbench/workbench-model';
import { resolveEntrustedWorkActionTarget } from '@/hooks/useWorkspaceNavigate';

const capabilities: WorkspaceSurfaceDescriptor['capabilities'] = {
  split: true,

  pin: true,
  closePolicy: 'detach-host',
  restorePolicy: 'descriptor',
};

const productSchedule: WorkspaceSurfaceDescriptor = {
  id: 'workspace:mode:product-schedule',
  type: 'workspace',
  renderer: 'workspace-destination',
  title: 'Schedule',
  context: '托付工作的截止与审阅时间',
  objectRef: { kind: 'workspace-destination', id: 'mode:product-schedule' },
  ownerStateRef: { owner: 'f284-workspace-launcher', key: 'mode:product-schedule' },
  resultTargetRef: {
    owner: 'f310-product-schedule-navigation',
    key: encodeURIComponent(JSON.stringify(['global', 'task:work:ppt|4'])),
  },
  capabilities,
};

const artifact: WorkspaceSurfaceDescriptor = {
  id: 'artifact:thread-ppt:artifact-id',
  type: 'artifact',
  renderer: 'artifact-view',
  title: 'Tomorrow presentation',
  context: 'Thread 产物 · file',
  objectRef: { kind: 'artifact', id: 'artifact-id' },
  ownerStateRef: { owner: 'f232-thread-artifacts', key: 'thread-ppt' },
  resultTargetRef: { owner: 'thread-message', key: 'thread-ppt:message-artifact' },
  capabilities,
};

const user = { kind: 'user', reason: 'workspace-home-selection' } as const;

describe('F310 same-source Workspace return', () => {
  it('opens the resolved FILE, keeps the Schedule tab beside it and returns to that row', () => {
    const file = createFileSurface({ worktreeId: 'original-root', path: 'docs/后续建设.md' });
    let state = reduceWorkbench(createInitialWorkbenchState([productSchedule]), {
      type: 'open-artifact-with-return',
      artifact: file,
      returnSurface: productSchedule,
      entitlement: user,
    });
    expect(state.activeSurfaceId).toBe(file.id);
    expect(state.surfaces.find((s) => s.id === file.id)?.returnTargetRef).toEqual(productSchedule.resultTargetRef);
    expect(state.surfaces).toContainEqual(productSchedule);
    state = reduceWorkbench(state, {
      type: 'close-artifact-to-return',
      artifactSurfaceId: file.id,
      entitlement: { kind: 'user', reason: 'close-button' },
    });
    expect(state.surfaces).toEqual([productSchedule]);
    expect(state.activeSurfaceId).toBe(productSchedule.id);
  });

  it('does not infer a Task return for a normal unbound file from an unrelated Schedule tab', () => {
    const file = createFileSurface({ worktreeId: 'original-root', path: 'docs/plain.md' });
    const state = createInitialWorkbenchState([file, productSchedule]);
    expect(
      reduceWorkbench(state, {
        type: 'close-artifact-to-return',
        artifactSurfaceId: file.id,
        entitlement: user,
      }),
    ).toBe(state);
  });

  it('keeps the existing entitlement, valid file owner and live source requirements', () => {
    const file = createFileSurface({ worktreeId: 'original-root', path: 'docs/prepared.md' });
    const state = createInitialWorkbenchState([productSchedule]);
    const input = {
      type: 'open-artifact-with-return',
      artifact: file,
      returnSurface: productSchedule,
      entitlement: user,
    } as const;
    expect(reduceWorkbench(state, { ...input, entitlement: { kind: 'background', reason: 'owner-background' } })).toBe(
      state,
    );
    expect(
      reduceWorkbench(state, { ...input, artifact: { ...file, ownerStateRef: { owner: 'foreign', key: 'root' } } }),
    ).toBe(state);
    const withoutSource = createInitialWorkbenchState([file]);
    expect(reduceWorkbench(withoutSource, input)).toBe(withoutSource);
  });

  it('types producer action refs into their existing canonical surfaces', () => {
    expect(resolveEntrustedWorkActionTarget('/api/proposals/proposal%2Fone')).toEqual({
      kind: 'approval',
      producerId: 'F128',
      proposalId: 'proposal/one',
    });
    expect(resolveEntrustedWorkActionTarget('/api/meeting-intakes/intake%2Fone/confirm')).toBeNull();
    expect(resolveEntrustedWorkActionTarget('/api/meeting-intakes/intake-1/retry')).toBeNull();
    expect(resolveEntrustedWorkActionTarget('/api/tasks/task-1')).toBeNull();
    expect(
      resolveEntrustedWorkActionTarget(
        '/collective?connectionId=con_aaaaaaaa&workId=work_aaaaaaaa&workRevision=4&channelId=general&resultEventId=evt_result0000&resultRevision=2',
      ),
    ).toEqual({
      kind: 'collective-work',
      connectionId: 'con_aaaaaaaa',
      workId: 'work_aaaaaaaa',
      workRevision: 4,
      channelId: 'general',
      resultEventId: 'evt_result0000',
      resultRevision: 2,
      actionRef:
        '/collective?connectionId=con_aaaaaaaa&workId=work_aaaaaaaa&workRevision=4&channelId=general&resultEventId=evt_result0000&resultRevision=2',
    });
    expect(
      resolveEntrustedWorkActionTarget(
        '/collective?connectionId=con_aaaaaaaa&workId=work_aaaaaaaa&workRevision=4&channelId=general&resultEventId=evt_result0000',
      ),
    ).toMatchObject({ resultRevision: 1 });
    expect(
      resolveEntrustedWorkActionTarget(
        '/collective?connectionId=con_aaaaaaaa&workId=work_aaaaaaaa&workRevision=4&channelId=general&resultEventId=evt_result0000&resultRevision=2&taskId=private',
      ),
    ).toBeNull();
    expect(
      resolveEntrustedWorkActionTarget(
        '/collective?target=accountability&connectionId=con_aaaaaaaa&workId=work_aaaaaaaa&workRevision=4&channelId=general&roadmapId=roadmap_aaaaaaaa&accountabilityRequestId=accountability_aaaaaaaa',
      ),
    ).toEqual({
      kind: 'collective-accountability',
      connectionId: 'con_aaaaaaaa',
      workId: 'work_aaaaaaaa',
      workRevision: 4,
      channelId: 'general',
      roadmapId: 'roadmap_aaaaaaaa',
      accountabilityRequestId: 'accountability_aaaaaaaa',
      actionRef:
        '/collective?target=accountability&connectionId=con_aaaaaaaa&workId=work_aaaaaaaa&workRevision=4&channelId=general&roadmapId=roadmap_aaaaaaaa&accountabilityRequestId=accountability_aaaaaaaa',
    });
    expect(
      resolveEntrustedWorkActionTarget(
        '/collective?target=accountability&connectionId=con_aaaaaaaa&workId=work_aaaaaaaa&workRevision=4&channelId=general&roadmapId=roadmap_aaaaaaaa&accountabilityRequestId=accountability_aaaaaaaa&resultEventId=evt_result0000',
      ),
    ).toBeNull();
  });

  it('opens Artifact as the active tab while the exact Schedule return coordinate stays in the stack', () => {
    let state = createInitialWorkbenchState([productSchedule]);
    state = reduceWorkbench(state, {
      type: 'open-artifact-with-return',
      artifact,
      returnSurface: productSchedule,
      entitlement: user,
    });

    expect(state.surfaces).toEqual([
      productSchedule,
      { ...artifact, returnTargetRef: productSchedule.resultTargetRef },
    ]);
    expect(state.activeSurfaceId).toBe(artifact.id);

    state = reduceWorkbench(state, {
      type: 'close-artifact-to-return',
      artifactSurfaceId: artifact.id,
      entitlement: { kind: 'user', reason: 'close-button' },
    });

    expect(state.surfaces).toEqual([productSchedule]);
    expect(state.activeSurfaceId).toBe(productSchedule.id);
    expect(state.surfaces[0]?.resultTargetRef).toEqual(productSchedule.resultTargetRef);
  });

  it('preserves the exact product Schedule row through the same Artifact return action', () => {
    let state = createInitialWorkbenchState([productSchedule]);
    state = reduceWorkbench(state, {
      type: 'open-artifact-with-return',
      artifact,
      returnSurface: productSchedule,
      entitlement: user,
    });

    expect(state.activeSurfaceId).toBe(artifact.id);
    expect(state.surfaces).toContainEqual(productSchedule);

    state = reduceWorkbench(state, {
      type: 'close-artifact-to-return',
      artifactSurfaceId: artifact.id,
      entitlement: { kind: 'user', reason: 'close-button' },
    });

    expect(state.surfaces).toEqual([productSchedule]);
    expect(state.activeSurfaceId).toBe(productSchedule.id);
    expect(state.surfaces[0]?.resultTargetRef).toEqual(productSchedule.resultTargetRef);
  });

  it('the ordinary tab close also restores the exact return', () => {
    let state = reduceWorkbench(createInitialWorkbenchState([productSchedule]), {
      type: 'open-artifact-with-return',
      artifact,
      returnSurface: productSchedule,
      entitlement: user,
    });
    state = reduceWorkbench(state, {
      type: 'close-surface',
      surfaceId: artifact.id,
      entitlement: { kind: 'user', reason: 'close-button' },
    });
    expect(state.activeSurfaceId).toBe(productSchedule.id);
    expect(state.surfaces).toEqual([productSchedule]);
  });

  it('persists the Artifact return edge and never borrows a different current item after reload', () => {
    let state = reduceWorkbench(createInitialWorkbenchState([productSchedule]), {
      type: 'open-artifact-with-return',
      artifact,
      returnSurface: productSchedule,
      entitlement: user,
    });
    // The Schedule tab has since moved to a different item; the Artifact keeps its own return edge.
    state = {
      ...state,
      surfaces: state.surfaces.map((surface) =>
        surface.id === productSchedule.id
          ? {
              ...productSchedule,
              resultTargetRef: {
                owner: 'f310-product-schedule-navigation',
                key: encodeURIComponent(JSON.stringify(['global', 'task:work:other|9'])),
              },
            }
          : surface,
      ),
    };
    state = restoreWorkbenchState(JSON.parse(JSON.stringify(state)));
    state = reduceWorkbench(state, { type: 'close-surface', surfaceId: artifact.id, entitlement: user });
    expect(state.surfaces[0]?.resultTargetRef).toEqual(productSchedule.resultTargetRef);
    expect(state.activeSurfaceId).toBe(productSchedule.id);
  });

  it('closing an unrelated Artifact leaves a different work item tab untouched', () => {
    const state = createInitialWorkbenchState([artifact, productSchedule]);
    const closed = reduceWorkbench(state, { type: 'close-surface', surfaceId: artifact.id, entitlement: user });
    expect(closed.surfaces).toEqual([productSchedule]);
  });
});
