import type { GlobalArtifactDTO } from '@cat-cafe/shared';
import type { GlobalArtifactWorkLineageResolverHolder } from '../domains/video-studio/content-owner/global-artifact-work-lineage.js';

/**
 * Project the F309 work lineage onto collected artifacts.
 *
 * A message-origin work carries `work.contentRef` ONLY after this projection, so
 * any identity match that skips it (e.g. "save this work by contentRef") silently
 * finds nothing and would store a delivery without its source coordinates.
 */
export async function projectArtifactWorks(
  holder: GlobalArtifactWorkLineageResolverHolder | undefined,
  ownerUserId: string,
  artifacts: GlobalArtifactDTO[],
): Promise<GlobalArtifactDTO[]> {
  const resolver = holder?.current;
  if (!resolver) return artifacts;
  try {
    const works = await resolver.resolve({ ownerUserId, artifacts });
    if (works.length !== artifacts.length) throw new Error('Artifact work lineage result length mismatch');
    return artifacts.map((artifact, index) => (works[index] ? { ...artifact, work: works[index] } : artifact));
  } catch {
    return artifacts;
  }
}

export interface SourceWorkCoordinates {
  readonly threadId?: string;
  readonly messageId?: string;
  readonly ownerRevision?: number;
}

/** Owner-scoped lookup of a work's jump coordinates by its fixed `contentRef`. */
export async function findSourceWorkCoordinates(input: {
  holder: GlobalArtifactWorkLineageResolverHolder | undefined;
  ownerUserId: string;
  artifacts: GlobalArtifactDTO[];
  contentRef: string;
}): Promise<SourceWorkCoordinates | null> {
  const projected = await projectArtifactWorks(input.holder, input.ownerUserId, input.artifacts);
  const artifact = projected.find((candidate) => candidate.work?.contentRef === input.contentRef);
  if (!artifact) return null;
  return {
    ...(artifact.threadId ? { threadId: artifact.threadId } : {}),
    ...(artifact.sourceMessageId ? { messageId: artifact.sourceMessageId } : {}),
    ...(artifact.work?.ownerRevision !== undefined ? { ownerRevision: artifact.work.ownerRevision } : {}),
  };
}
