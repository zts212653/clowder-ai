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
