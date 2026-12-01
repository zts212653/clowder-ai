import { resolveWorksPanelPolicy, type WorksPanelPolicy } from './deployment-defaults.js';
import type { ThreadArtifactDTO } from './types/thread-artifact.js';

const panelPolicy = resolveWorksPanelPolicy();

/** F232 KD-10: classify where provenance is known, before lineage or catalogue filtering. */
export type ArtifactShelf = 'work' | 'material';
export type ArtifactShelfSource =
  | { kind: 'saved-work' | 'pr' | 'accepted-workspace' | 'implicit-ledger' }
  | {
      kind: 'message';
      producer: 'cat' | 'human';
      content: 'image' | 'video' | 'file' | 'html_widget' | 'audio' | 'diff' | 'interactive';
    };

export function artifactShelf(source: ArtifactShelfSource): ArtifactShelf | undefined {
  if (source.kind === 'implicit-ledger') return undefined;
  if (source.kind !== 'message') return 'work';
  if (source.content === 'audio' || source.content === 'diff' || source.content === 'interactive') return 'material';
  return source.producer === 'cat' ? 'work' : 'material';
}

type CatalogueArtifact = Pick<ThreadArtifactDTO, 'shelf' | 'catId' | 'type'>;

/** Public Works retains its existing structured attachments without rewriting their provenance. */
export function isWorksPanelArtifact(artifact: CatalogueArtifact, policy: WorksPanelPolicy = panelPolicy): boolean {
  if (artifact.shelf === 'work') return true;
  if (policy === 'split-shelves' || artifact.shelf !== 'material') return false;
  return artifact.catId === null
    ? artifact.type === 'image' || artifact.type === 'video' || artifact.type === 'file'
    : artifact.type === 'audio';
}

export function isMaterialShelfArtifact(artifact: CatalogueArtifact, policy: WorksPanelPolicy = panelPolicy): boolean {
  return artifact.shelf === 'material' && !isWorksPanelArtifact(artifact, policy);
}

/** Home recent reads stay work-only; the full catalogue follows its deployment's panel contract. */
export function isWorksCatalogueArtifact(
  artifact: CatalogueArtifact,
  home: boolean,
  policy: WorksPanelPolicy = panelPolicy,
): boolean {
  return home
    ? artifact.shelf === 'work'
    : policy === 'split-shelves'
      ? artifact.shelf !== undefined
      : isWorksPanelArtifact(artifact, policy);
}
