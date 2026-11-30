import type { MemoryProjectDocuments } from '@clowder-ai/plugin-memory-contract/maintenance';
import { MemoryProviderCallError } from '../plugin/host-surface/memory/memory-plugin-host.js';
import type { IIndexBuilder, RebuildResult } from './interfaces.js';
import {
  MemoryIndexMaintenance,
  ThreadIndexSourceUnavailableError,
  type ThreadIndexWriter,
  type ThreadRecallWriter,
} from './MemoryIndexMaintenance.js';
import type { PublishedDocumentIndex } from './PublishedDocumentIndex.js';
import { projectSourceCoordinates } from './project-source-coordinates.js';
import type { SqliteEvidenceStore } from './SqliteEvidenceStore.js';

export type ProjectIndexPort = (input: MemoryProjectDocuments['input']) => Promise<RebuildResult | null>;

export class HostedProjectIndex extends MemoryIndexMaintenance implements IIndexBuilder {
  constructor(
    store: SqliteEvidenceStore,
    readonly configuration: {
      project: ProjectIndexPort | undefined;
      documents: PublishedDocumentIndex | undefined;
      sourceRoot: string;
      threadWriter?: ThreadIndexWriter;
      recallWriter?: ThreadRecallWriter;
      transcriptDataDir?: string;
      threadListFn?: ConstructorParameters<typeof MemoryIndexMaintenance>[3];
      messageListFn?: ConstructorParameters<typeof MemoryIndexMaintenance>[4];
    },
  ) {
    super(
      store,
      undefined,
      configuration.transcriptDataDir,
      configuration.threadListFn,
      configuration.messageListFn,
      configuration.threadWriter,
      configuration.recallWriter,
    );
    const root = configuration.documents
      ? configuration.sourceRoot
      : projectSourceCoordinates(configuration.sourceRoot).scanRoot;
    store.setSourceRoot(root, configuration.documents ? 'published:project' : undefined);
  }

  async rebuild(options?: Parameters<IIndexBuilder['rebuild']>[0]): Promise<RebuildResult> {
    const started = Date.now();
    options?.onProgress?.('scanning', 0);
    const documents = await this.call({ kind: 'rebuild', force: options?.force });
    if (!documents) throw new MemoryProviderCallError('unknown');
    if (!options?.deferThreadIndexing) {
      try {
        const threads = await this.refreshThreadIndex({ force: options?.force, onProgress: options?.onProgress });
        documents.docsIndexed += threads.docsIndexed;
        documents.docsSkipped += threads.docsSkipped;
      } catch (error) {
        if (
          !(error instanceof ThreadIndexSourceUnavailableError) &&
          !(error instanceof MemoryProviderCallError && error.effect === 'not_started')
        )
          throw error;
      }
    }
    if (!options?.deferDocumentEmbedding) {
      await this.embedMissingDocumentVectors(Boolean(options?.force)).catch(() => {
        // The plugin's lexical rebuild has committed even if the accelerator is unavailable.
      });
    }
    options?.onProgress?.('done', 100);
    return { ...documents, durationMs: Date.now() - started };
  }

  async incrementalUpdate(paths: string[]): Promise<void> {
    if (paths.length) await this.call({ kind: 'update', paths });
  }

  async addExcludePatterns(paths: string[]): Promise<void> {
    await this.call({ kind: 'exclude', paths });
    this.configuration.documents?.source.addExcludePatterns(paths);
  }

  private call(input: MemoryProjectDocuments['input']): Promise<RebuildResult | null> {
    const { project } = this.configuration;
    if (!project) throw new MemoryProviderCallError('not_started');
    return project(input);
  }
}
