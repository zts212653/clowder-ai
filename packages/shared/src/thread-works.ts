import { isWorksPanelArtifact } from './artifact-shelf.js';
import type { WorksPanelPolicy } from './deployment-defaults.js';
import { messageMediaItemKey } from './types/media-publication-source.js';
import type { ThreadArtifactDTO, ThreadArtifactType } from './types/thread-artifact.js';

export const WORK_TYPE_FILTERS = ['all', 'image', 'file', 'codepr', 'audio', 'video', 'widget'] as const;
export type WorkTypeFilter = (typeof WORK_TYPE_FILTERS)[number];

export function artifactCatalogueTime(artifact: ThreadArtifactDTO): number {
  return artifact.catalogueTime ?? artifact.createdAt;
}

export function matchesWorkType(artifact: { type: ThreadArtifactType }, type: WorkTypeFilter): boolean {
  if (type === 'codepr') return artifact.type === 'code' || artifact.type === 'pr';
  return type === 'all' || artifact.type === type;
}

/** Select displayed versions only from owner-proven families. All input DTOs remain available for exact returns. */
export function projectThreadWorks<T extends ThreadArtifactDTO>(
  artifacts: readonly T[],
  lineageResolved: boolean,
  policy?: WorksPanelPolicy,
): T[] {
  const families = new Map<string, T>();
  const ungrouped: T[] = [];
  for (const artifact of artifacts) {
    if (!isWorksPanelArtifact(artifact, policy)) continue;
    const work = lineageResolved && artifact.shelf === 'work' ? artifact.work : undefined;
    const key =
      work && Number.isSafeInteger(work.ownerRevision) && work.ownerRevision > 0
        ? `work:${work.contentRef}`
        : artifact.shelf === 'work' && artifact.ref
          ? JSON.stringify([artifact.type, 'threadId' in artifact ? artifact.threadId : null, artifact.ref])
          : artifact.sourceMessageId && artifact.publicationItem
            ? JSON.stringify([artifact.sourceMessageId, messageMediaItemKey(artifact.publicationItem)])
            : null;
    if (!key) {
      ungrouped.push(artifact);
      continue;
    }
    const previous = families.get(key);
    if (
      !previous ||
      (work && work.ownerRevision > (previous.work?.ownerRevision ?? 0)) ||
      ((!work || work.ownerRevision === previous.work?.ownerRevision) && artifact.createdAt > previous.createdAt)
    )
      families.set(key, artifact);
  }
  return [...families.values(), ...ungrouped].sort(
    (left, right) => artifactCatalogueTime(right) - artifactCatalogueTime(left),
  );
}
