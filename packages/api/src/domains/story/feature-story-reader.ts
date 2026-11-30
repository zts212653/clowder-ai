import type { FeatTrajectoryProjection, FeatureStoryRenderingDTO } from '@cat-cafe/shared';
import { buildFeatureStoryRendering } from './buildFeatureStoryRendering.js';

export interface FeatureStoryReadSources {
  loadTrajectory(featId: string): Promise<FeatTrajectoryProjection | null>;
  loadThreadTitle?(threadId: string): Promise<string | null>;
}

export async function readFeatureStoryRendering(
  featId: string,
  sources: FeatureStoryReadSources,
): Promise<FeatureStoryRenderingDTO | null> {
  const projection = await sources.loadTrajectory(featId);
  if (!projection) return null;

  const rendering = buildFeatureStoryRendering(projection, new Map(), `${featId}: Feature Story`);
  const loadThreadTitle = sources.loadThreadTitle?.bind(sources);
  if (!loadThreadTitle) return rendering;

  // The rendered lanes already de-duplicate all thread sources.
  await Promise.all(
    rendering.lanes.map(async (lane) => {
      try {
        lane.threadName = (await loadThreadTitle(lane.threadId)) ?? lane.threadId;
      } catch {
        // Keep the ID when a thread title is unavailable.
      }
    }),
  );
  return rendering;
}
