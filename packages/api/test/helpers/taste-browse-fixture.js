import { projectTasteMemory } from '../../dist/routes/taste-browse-model.js';
import { readTasteMemoryById, visibleTasteMemories } from '../../dist/routes/taste-browse-reader.js';

export function createTasteBrowseFixture(repository, lifecycle) {
  const project = (owner, entry) => ({
    ...entry,
    takeawayCandidate: lifecycle?.candidateFor(owner, entry.sourcePath, entry.revision) ?? null,
  });
  return {
    async list(owner, privateAccess) {
      return (await visibleTasteMemories(repository, owner, privateAccess, lifecycle)).map((entry) =>
        project(owner, entry),
      );
    },
    async search(owner, privateAccess, { query, depth, limit }) {
      const terms = query.toLocaleLowerCase().split(/\s+/u);
      const memories = await visibleTasteMemories(repository, owner, privateAccess, lifecycle);
      const entries = memories
        .map((memory) => projectTasteMemory(memory, null))
        .filter((entry) => {
          const text = [entry.takeaway, entry.scene, ...entry.quotes, ...entry.tags]
            .filter(Boolean)
            .join('\n')
            .toLocaleLowerCase();
          return terms.every((term) => text.includes(term));
        });
      return {
        type: 'memory',
        status: 'ready',
        results: entries.slice(0, limit).map((entry) => ({
          id: entry.id,
          title: entry.title,
          snippet: (depth === 'raw' ? entry.quotes.join('\n') : entry.scene).slice(0, 480),
          displayType: '品味',
          authority: null,
          updatedAt: entry.when,
          destination: { kind: 'taste', id: entry.id, revision: entry.revision },
          graph: null,
        })),
        hasMore: entries.length > limit,
      };
    },
    async get(owner, memoryId, privateAccess) {
      const entry = await readTasteMemoryById(repository, owner, privateAccess, memoryId, lifecycle);
      return entry ? project(owner, entry) : null;
    },
    async actionSource(owner, memoryId, privateAccess) {
      const known = lifecycle?.sourcePathForMemoryId(owner, memoryId);
      if (known) return privateAccess || known.startsWith('docs/taste/vignettes/') ? known : null;
      return (await readTasteMemoryById(repository, owner, privateAccess, memoryId, lifecycle))?.sourcePath ?? null;
    },
  };
}
