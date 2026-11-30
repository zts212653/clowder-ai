/**
 * F333 切片 T5-B: video project runtime composition.
 *
 * `collaborative-content` no longer constructs project services; the Host
 * composition root injects this bundle through the `project-source` port. When
 * `project` moves into a plugin, this module moves with it unchanged.
 */

import {
  createWorkspaceContentSource,
  resolveWorkspaceContentRoot,
} from '../../workspace/workspace-content-source-factory.js';
import type { ProjectContentOwnerService } from '../content-owner/service.js';
import type { AuthorizeVideoProjectCat } from './access.js';
import { VideoProjectAssetIndex } from './asset-index.js';
import { VideoProjectScreeningService } from './screening-service.js';
import type { AuthorizeScreeningCatSource } from './screening-types.js';
import { type AuthorizeVideoProjectSelfReviewSource, VideoProjectSelfReviewService } from './self-review.js';
import { VideoProjectService } from './service.js';

export function createVideoProjectComposition(options: {
  readonly owner: ProjectContentOwnerService;
  readonly ownerUserId: string;
  readonly authorizeVideoProjectCat?: AuthorizeVideoProjectCat;
  readonly authorizeScreeningCatSource?: AuthorizeScreeningCatSource;
  readonly authorizeVideoProjectSelfReviewSource?: AuthorizeVideoProjectSelfReviewSource;
}) {
  const projects = new VideoProjectService({
    owner: options.owner,
    ownerUserId: options.ownerUserId,
    assets: new VideoProjectAssetIndex({ resolveRoot: resolveWorkspaceContentRoot }),
    ...(options.authorizeVideoProjectCat ? { authorizeCat: options.authorizeVideoProjectCat } : {}),
  });
  const projectMediaSource = createWorkspaceContentSource(options.ownerUserId);
  const screenings = new VideoProjectScreeningService({
    owner: options.owner,
    projects,
    workspace: projectMediaSource,
    appendScreening: (input) => projects.appendScreening(input),
    ...(options.authorizeScreeningCatSource ? { authorizeCatSource: options.authorizeScreeningCatSource } : {}),
  });
  const selfReviews = new VideoProjectSelfReviewService({
    projects,
    appendSelfReview: (input) => projects.appendSelfReview(input),
    ...(options.authorizeVideoProjectSelfReviewSource
      ? { authorizeSource: options.authorizeVideoProjectSelfReviewSource }
      : {}),
  });
  return { projects, screenings, selfReviews, projectMediaSource };
}

export type VideoProjectComposition = ReturnType<typeof createVideoProjectComposition>;
