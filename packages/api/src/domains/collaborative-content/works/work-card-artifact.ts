import {
  artifactShelf,
  type ThreadArtifactDTO,
  type ThreadArtifactType,
  type WorkVideoContext,
} from '@cat-cafe/shared';
import { MediaOwnerError } from '../../video-studio/content-owner/media-errors.js';
import type { WorkReadResult } from './types.js';

/** Presentation only: the catalogue and a source-proven file landing name the same owner version. */
export function workCardArtifact(item: WorkReadResult, production?: WorkVideoContext['production']): ThreadArtifactDTO {
  const createdAt = Date.parse(item.revision.committedAt);
  if (!Number.isFinite(createdAt)) throw new MediaOwnerError('media_unavailable');
  return {
    shelf: artifactShelf({ kind: 'saved-work' }),
    type: workArtifactType(item.description.mediaType),
    name: item.version.title,
    mime: item.description.mediaType,
    catId: item.revision.committedBy.kind === 'cat' ? item.revision.committedBy.actorId : null,
    createdAt,
    sourceMessageId: null,
    ref: item.reference.contentRef,
    ...(item.description.mediaType === 'text/html'
      ? {}
      : {
          url: `/api/content-publications/${encodeURIComponent(item.reference.contentRef)}/media/${item.reference.ownerRevision}`,
        }),
    work: {
      ...item.reference,
      currentOwnerRevision: item.currentOwnerRevision,
      ...(production
        ? { versionCreatedAt: Date.parse(production.createdAt), versionTimeSource: production.sourceRef }
        : {}),
    },
  };
}
export function workArtifactType(mediaType: string): ThreadArtifactType {
  if (mediaType === 'text/html') return 'widget';
  if (mediaType === 'video/mp4') return 'video';
  return mediaType.startsWith('image/') ? 'image' : 'file';
}
