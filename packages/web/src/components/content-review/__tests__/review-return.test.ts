import { describe, expect, it } from 'vitest';
import {
  createArtifactReviewSurface,
  resolveArtifactReviewTarget,
} from '@/components/workbench/artifact-review-surface';
import {
  createProductScheduleReturnSurface,
  createWorkspaceModeSurface,
  resolveProductScheduleReturnTarget,
} from '@/components/workbench/real-surface-adapters';
import {
  createInitialWorkbenchState,
  reduceWorkbench,
  restoreWorkbenchState,
} from '@/components/workbench/workbench-model';

const USER = { kind: 'user', reason: 'surface-tab' } as const;
const REVIEW_ID = `review-${'a'.repeat(64)}`;
const REVIEW = createArtifactReviewSurface(REVIEW_ID, 'thread-review-owner', '同一份审阅');
const OTHER_REVIEW = createArtifactReviewSurface(`review-${'b'.repeat(64)}`, 'thread-other-review-owner', '另一份审阅');
const SCHEDULE = createWorkspaceModeSurface('product-schedule', 'thread-schedule-source');
const firstReturn = createProductScheduleReturnSurface(SCHEDULE, 'schedule:task-one');
const secondReturn = createProductScheduleReturnSurface(SCHEDULE, 'schedule:task-two');
if (!firstReturn || !secondReturn) throw new Error('Valid owner return coordinates must be admitted');

describe('review source continuity', () => {
  it('ordinary close after reload restores the exact originating Task row', () => {
    let state = reduceWorkbench(createInitialWorkbenchState([SCHEDULE]), {
      type: 'open-artifact-with-return',
      artifact: REVIEW,
      returnSurface: firstReturn,
      entitlement: USER,
    });
    const reviewSurfaceId = state.activeSurfaceId;
    expect(reviewSurfaceId).not.toBeNull();
    if (reviewSurfaceId === null) throw new Error('The review must be active after opening');
    state = restoreWorkbenchState(JSON.parse(JSON.stringify(state)));
    const restoredReview = state.surfaces.find((surface) => surface.id === reviewSurfaceId);
    expect(restoredReview && resolveArtifactReviewTarget(restoredReview)).toEqual({
      reviewId: REVIEW_ID,
      threadId: 'thread-review-owner',
    });
    state = reduceWorkbench(state, {
      type: 'close-surface',
      surfaceId: reviewSurfaceId,
      entitlement: USER,
    });
    const returned = state.surfaces.find((surface) => surface.id === state.activeSurfaceId);
    expect(returned && resolveProductScheduleReturnTarget(returned)).toEqual({
      threadId: 'thread-schedule-source',
      itemRef: 'schedule:task-one',
    });
  });

  it('different reviews retain their own source row through reload and close', () => {
    let state = reduceWorkbench(createInitialWorkbenchState([SCHEDULE]), {
      type: 'open-artifact-with-return',
      artifact: REVIEW,
      returnSurface: firstReturn,
      entitlement: USER,
    });
    const firstReviewId = state.activeSurfaceId;
    if (firstReviewId === null) throw new Error('The first review must be active after opening');
    // The source stays a tab after the first open, so a second item can be opened from it.
    state = reduceWorkbench(state, {
      type: 'open-artifact-with-return',
      artifact: OTHER_REVIEW,
      returnSurface: secondReturn,
      entitlement: USER,
    });
    const secondReviewId = state.activeSurfaceId;
    expect(secondReviewId).not.toBe(firstReviewId);
    if (secondReviewId === null) throw new Error('The second review must be active after opening');
    state = restoreWorkbenchState(JSON.parse(JSON.stringify(state)));
    const reviews = state.surfaces.filter((surface) => surface.type === 'review');
    expect(reviews).toHaveLength(2);
    expect(reviews.map(resolveArtifactReviewTarget)).toEqual([
      { reviewId: REVIEW_ID, threadId: 'thread-review-owner' },
      { reviewId: OTHER_REVIEW.objectRef.id, threadId: 'thread-other-review-owner' },
    ]);

    state = reduceWorkbench(state, { type: 'activate-surface', surfaceId: firstReviewId, entitlement: USER });
    state = reduceWorkbench(state, {
      type: 'close-artifact-to-return',
      artifactSurfaceId: firstReviewId,
      entitlement: USER,
    });
    const first = state.surfaces.find((surface) => surface.id === state.activeSurfaceId);
    expect(first && resolveProductScheduleReturnTarget(first)).toEqual({
      threadId: 'thread-schedule-source',
      itemRef: 'schedule:task-one',
    });
    expect(state.surfaces.some((surface) => surface.id === secondReviewId)).toBe(true);

    state = reduceWorkbench(state, { type: 'activate-surface', surfaceId: secondReviewId, entitlement: USER });
    state = reduceWorkbench(state, {
      type: 'close-surface',
      surfaceId: secondReviewId,
      entitlement: USER,
    });
    const second = state.surfaces.find((surface) => surface.id === state.activeSurfaceId);
    expect(second && resolveProductScheduleReturnTarget(second)).toEqual({
      threadId: 'thread-schedule-source',
      itemRef: 'schedule:task-two',
    });
  });

  it('reopening one canonical review from another row updates its one Host binding', () => {
    let state = reduceWorkbench(createInitialWorkbenchState([SCHEDULE]), {
      type: 'open-artifact-with-return',
      artifact: REVIEW,
      returnSurface: firstReturn,
      entitlement: USER,
    });
    state = reduceWorkbench(state, {
      type: 'open-artifact-with-return',
      artifact: REVIEW,
      returnSurface: secondReturn,
      entitlement: USER,
    });
    state = restoreWorkbenchState(JSON.parse(JSON.stringify(state)));
    expect(state.surfaces.filter((surface) => surface.type === 'review')).toHaveLength(1);
    state = reduceWorkbench(state, { type: 'close-surface', surfaceId: REVIEW.id, entitlement: USER });
    const returned = state.surfaces.find((surface) => surface.id === state.activeSurfaceId);
    expect(returned && resolveProductScheduleReturnTarget(returned)).toEqual({
      threadId: 'thread-schedule-source',
      itemRef: 'schedule:task-two',
    });
  });
});
