import type { MemoryProjectDocuments } from '@clowder-ai/plugin-memory-contract/maintenance';
import { type MemoryPluginHost, MemoryProviderCallError } from '../plugin/host-surface/memory/memory-plugin-host.js';
import { IndexBuilder } from './IndexBuilder.js';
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
  #legacyBuilder?: IndexBuilder;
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
      legacy?: {
        owner: Pick<MemoryPluginHost, 'canUseHostMemory' | 'runHostMemory'>;
        excludes: string[];
        excludedThreads?: ConstructorParameters<typeof IndexBuilder>[6];
      };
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
    if (this.canRebuildOnHost()) return this.runLegacy((builder) => builder.rebuild(options));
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
    if (this.canRebuildOnHost()) return this.runLegacy((builder) => builder.incrementalUpdate(paths));
    if (paths.length) await this.call({ kind: 'update', paths });
  }

  async addExcludePatterns(paths: string[]): Promise<void> {
    if (this.canRebuildOnHost()) return this.runLegacy((builder) => builder.addExcludePatterns(paths));
    await this.call({ kind: 'exclude', paths });
    this.configuration.documents?.source.addExcludePatterns(paths);
  }

  canRebuildOnHost(): boolean {
    return this.configuration.legacy?.owner.canUseHostMemory() === true;
  }

  override refreshThreadIndex(options?: Parameters<IIndexBuilder['refreshThreadIndex']>[0]): Promise<RebuildResult> {
    return this.canRebuildOnHost()
      ? this.runLegacy((builder) => builder.refreshThreadIndex(options))
      : super.refreshThreadIndex(options);
  }

  override markThreadDirty(threadId: string): void {
    super.markThreadDirty(threadId);
    if (this.canRebuildOnHost()) this.legacyBuilder().markThreadDirty(threadId);
  }

  override accumulateSummaryDelta(threadId: string, content: string): Promise<void> {
    return this.canRebuildOnHost()
      ? this.runLegacy((builder) => builder.accumulateSummaryDelta(threadId, content))
      : super.accumulateSummaryDelta(threadId, content);
  }

  override flushDirtyThreads(): Promise<number> {
    return this.canRebuildOnHost()
      ? this.runLegacy((builder) => builder.flushDirtyThreads())
      : super.flushDirtyThreads();
  }

  override backfillPassagesFromTranscript(threadId: string, signal?: AbortSignal): Promise<number> {
    return this.canRebuildOnHost()
      ? this.runLegacy((builder) => builder.backfillPassagesFromTranscript(threadId, signal))
      : super.backfillPassagesFromTranscript(threadId, signal);
  }

  refreshHostPublication(): Promise<void> {
    return this.runLegacy(async (builder) => {
      await builder.refreshPublishedDocuments(true);
    });
  }

  private runLegacy<T>(work: (builder: IndexBuilder) => Promise<T> | T): Promise<T> {
    const owner = this.configuration.legacy?.owner;
    if (!owner) return Promise.reject(new MemoryProviderCallError('not_started'));
    return owner.runHostMemory(() => work(this.legacyBuilder()));
  }

  private legacyBuilder(): IndexBuilder {
    const { documents, legacy, sourceRoot, transcriptDataDir, messageListFn, threadListFn } = this.configuration;
    return (this.#legacyBuilder ??= new IndexBuilder(
      this.store,
      sourceRoot,
      undefined,
      transcriptDataDir,
      threadListFn,
      messageListFn,
      legacy?.excludedThreads,
      undefined,
      legacy?.excludes,
      documents,
    ));
  }

  private call(input: MemoryProjectDocuments['input']): Promise<RebuildResult | null> {
    const { project } = this.configuration;
    if (!project) throw new MemoryProviderCallError('not_started');
    return project(input);
  }
}
