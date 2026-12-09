import { deploymentDefaults } from '@cat-cafe/shared';
// F102: Memory service factory — creates SQLite-backed memory services

import { createHash } from 'node:crypto';
import { mkdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { type MemoryDataLocations, resolveMemoryDataLocations } from '../../config/memory-data-locations.js';
import type { VectorIndexWriter } from './commit-store-vectors.js';
import { loadEntitySeeds, shouldSkipProposalEntity } from './entity-seeds.js';
import { loadExternalCollections } from './external-collections.js';
import { GlobalIndexBuilder } from './GlobalIndexBuilder.js';
import { HostedProjectIndex, type ProjectIndexPort } from './HostedProjectIndex.js';
import type {
  EmbedConfig,
  IEmbeddingService,
  IEvidenceStore,
  IKnowledgeResolver,
  IMarkerQueue,
  IMaterializationService,
  IReflectionService,
} from './interfaces.js';
import { resolveEmbedConfig } from './interfaces.js';
import { KnowledgeResolver } from './KnowledgeResolver.js';
import { LibraryCatalog } from './LibraryCatalog.js';
import { MarkerQueue } from './MarkerQueue.js';
import { MaterializationService } from './MaterializationService.js';
import { MemoryEmbeddingLifecycle } from './MemoryEmbeddingLifecycle.js';
import type { MessageListFn, ThreadIndexWriter, ThreadListFn, ThreadRecallWriter } from './MemoryIndexMaintenance.js';
import type { PassageVectorStore } from './PassageVectorStore.js';
import { PublishedDocumentIndex } from './PublishedDocumentIndex.js';
import { PublishedDocumentSource } from './PublishedDocumentSource.js';
import { createPersonalMemoryStore, registerPrivateAndExternalCollections } from './private-collection-bindings.js';
import { ReflectionService } from './ReflectionService.js';
import { SqliteEvidenceStore, type SqliteEvidenceStoreOptions } from './SqliteEvidenceStore.js';
import { TasteMemoryLifecycleStore } from './taste/TasteMemoryLifecycleStore.js';
import type { VectorStore } from './VectorStore.js';

export interface MemoryServices {
  close(): Promise<void>;
  evidenceStore: IEvidenceStore;
  publishedDocuments?: PublishedDocumentIndex;
  /** Phase G: direct store access for summary compaction task (getDb()) */
  store: SqliteEvidenceStore;
  /** F227: typed event index (magic-word / cognitive-transition events). */
  /** Resolved runtime event-memory DB path (trusted config, may be absolute). */
  eventMemoryDbPath: string;
  markerQueue: IMarkerQueue;
  reflectionService: IReflectionService;
  knowledgeResolver: IKnowledgeResolver;
  indexBuilder?: HostedProjectIndex;
  projectIndexExcludes: string[];
  materializationService?: IMaterializationService;
  embeddingLifecycle: MemoryEmbeddingLifecycle;
  embeddingService?: IEmbeddingService;
  legacyEmbeddingService?: IEmbeddingService;
  vectorStore?: VectorStore;
  passageVectorStore?: PassageVectorStore;
  /** F-4: Global knowledge index builder (Skills + MEMORY.md) */
  globalIndexBuilder?: GlobalIndexBuilder;
  /** F152 Phase C: Global knowledge store for distillation */
  globalStore?: SqliteEvidenceStore;
  /** F186 Phase A: Collection registry */
  catalog?: LibraryCatalog;
  /** F186 Phase D: All collection stores (built-in + external) */
  collectionStores?: Map<string, IEvidenceStore>;
  /** F186 Phase D: Data directory for external collection persistence */
  dataDir?: string;
}

export interface MemoryConfig {
  type: 'sqlite';
  publishedProjectRoot?: string;
  /** API composition-root diagnostics apply only to the project connection shared with schedulerDb. */
  readDiagnostics?: SqliteEvidenceStoreOptions['readDiagnostics'];
  /** For sqlite: path to evidence.sqlite file */
  sqlitePath?: string;
  /** Shared deployment coordinates used by the Host and the admitted plugin. */
  dataLocations?: MemoryDataLocations;
  /** For sqlite: root docs/ directory for IndexBuilder */
  docsRoot?: string;
  /** For sqlite: markers directory (docs/markers/) */
  markersDir?: string;
  /** Phase D-6: transcript data directory for session digest indexing */
  transcriptDataDir?: string;
  /** Phase C: embedding configuration */
  embed?: Partial<EmbedConfig>;
  /** Phase E-1: callback that returns all threads for summary indexing */
  threadListFn?: ThreadListFn;
  /** Phase E-3: callback that returns messages for a given thread (passage indexing) */
  messageListFn?: MessageListFn;
  /** F-4: path to global knowledge SQLite (default: <dataDir>/global_knowledge.sqlite) */
  globalDbPath?: string;
  /** F-4: Skills root directory (default: ~/.claude/skills/) */
  skillsRoot?: string;
  /** F-4: Claude projects memory root (default: ~/.claude/projects/) */
  memoryRoot?: string;
  /** F186: External collection data directory (default: ~/.cat-cafe) */
  dataDir?: string;
  legacyLibraryWritersRetired?: true;
  /** F209 Phase B.1: explicit entity seed file (default: config/entity-seeds.json). */
  entitySeedPath?: string;
  /** F209 Phase B.1: one-way F032 roster → entity registry mirror (default: true). */
  includeRosterEntitySeeds?: boolean;
  /** F263: owner identity enabling local private profile/personal Collection bindings. */
  privateUserId?: string;
  projectIndex?: ProjectIndexPort;
  threadWriter?: ThreadIndexWriter;
  recallWriter?: ThreadRecallWriter;
  vectorWriter?: VectorIndexWriter;
  hostFallback?: NonNullable<HostedProjectIndex['configuration']['legacy']>['owner'];
}

export function computeChildExcludes(parentRoot: string, children: Array<{ root: string }>): string[] {
  const absParent = resolve(parentRoot);
  const excludes: string[] = [];
  for (const child of children) {
    const absChild = resolve(child.root);
    if (absChild.startsWith(absParent + '/') && absChild !== absParent) {
      const rel = relative(absParent, absChild);
      excludes.push(`${rel}/**`);
    }
  }
  return excludes;
}

export async function createMemoryServices(config: MemoryConfig): Promise<MemoryServices> {
  const sqlitePath = config.sqlitePath ?? 'evidence.sqlite';
  const {
    dataDir,
    eventDbPath: eventMemoryDbPath,
    globalDbPath: globalPath,
  } = config.dataLocations ?? resolveMemoryDataLocations(config);
  const docsRoot = config.docsRoot ?? 'docs';
  const markersDir = config.markersDir ?? 'docs/markers';
  const embedConfig = resolveEmbedConfig(config.embed);

  const store = new SqliteEvidenceStore(sqlitePath, undefined, {
    readDiagnostics: config.readDiagnostics,
    vectorWriter: config.vectorWriter,
  });
  await store.initialize();
  const stores = new Map<string, IEvidenceStore>();
  stores.set('project:cat-cafe', store);
  const entitySeeds = loadEntitySeeds({
    explicitSeedPath: config.entitySeedPath,
    includeRoster: config.includeRosterEntitySeeds,
  });
  if (entitySeeds.length > 0) {
    // INV-5: Don't overwrite approved-via-Hub entities with seed data on restart.
    // Check DB for each seed: if existing entity has proposal provenance, skip.
    const safeSeeds = [];
    for (const seed of entitySeeds) {
      const existing = await store.getEntity(seed.entityId);
      if (existing && shouldSkipProposalEntity(existing)) continue;
      safeSeeds.push(seed);
    }
    if (safeSeeds.length > 0) {
      await store.upsertEntities(safeSeeds, { source: 'seed-sync' });
    }
  }

  // Pre-load external manifests to compute child excludes (AC-H1)
  // Must happen before IndexBuilder so CatCafeScanner gets the exclude patterns
  const externals = loadExternalCollections(dataDir);
  const childExcludes = computeChildExcludes(docsRoot, externals);

  const publishedDocuments = config.publishedProjectRoot
    ? new PublishedDocumentIndex(
        new PublishedDocumentSource(config.publishedProjectRoot, {
          exclude: childExcludes,
          ownerUserId: config.privateUserId,
          lifecycle: new TasteMemoryLifecycleStore(store.getDb()),
          lifecycleRevision: () =>
            createHash('sha256')
              .update(
                JSON.stringify(
                  store
                    .getDb()
                    .prepare(
                      'SELECT source_path, status, projected_revision FROM taste_memory_lifecycle ORDER BY owner_user_id, source_path',
                    )
                    .all(),
                ),
              )
              .digest('hex')
              .slice(0, 16),
        }),
        store,
      )
    : undefined;
  const indexBuilder = new HostedProjectIndex(store, {
    project: config.projectIndex,
    threadWriter: config.threadWriter,
    recallWriter: config.recallWriter,
    documents: publishedDocuments,
    sourceRoot: docsRoot,
    transcriptDataDir: config.transcriptDataDir,
    threadListFn: config.threadListFn,
    messageListFn: config.messageListFn,
    legacy: config.hostFallback ? { owner: config.hostFallback, excludes: childExcludes } : undefined,
  });
  const embeddingLifecycle = new MemoryEmbeddingLifecycle(store, indexBuilder, embedConfig, {
    requireLegacyConsumer: true,
    getDependentStores: () =>
      [...stores].flatMap(([id, candidate]) => {
        const status = catalog.get(id)?.status;
        return candidate instanceof SqliteEvidenceStore && (!status || status === 'active') ? [candidate] : [];
      }),
  });

  const markerQueue = new MarkerQueue(markersDir);
  const materializationService = new MaterializationService(markerQueue, docsRoot, indexBuilder);
  const reflectionService = new ReflectionService(
    async () => '[reflect not configured — use search_evidence to find project knowledge]',
  );

  // F-4: Global knowledge store (optional — fail-open if missing/broken)
  let globalStore: SqliteEvidenceStore | undefined;
  let personalStore: SqliteEvidenceStore | undefined;
  let globalIndexBuilder: GlobalIndexBuilder | undefined;
  try {
    if (globalPath !== ':memory:' && sqlitePath !== ':memory:') {
      const primary = statSync(sqlitePath, { bigint: true });
      const global = statSync(globalPath, { bigint: true, throwIfNoEntry: false });
      if (global && global.dev === primary.dev && global.ino === primary.ino) {
        throw new Error('Global knowledge must use a separate SQLite database');
      }
    }
    mkdirSync(dirname(globalPath), { recursive: true });
    globalStore = new SqliteEvidenceStore(globalPath);
    await globalStore.initialize();
    personalStore = await createPersonalMemoryStore({
      dataDir,
      globalPath,
      memoryRoot: config.memoryRoot,
      privateUserId: config.privateUserId,
    });
    globalIndexBuilder = new GlobalIndexBuilder({
      skillsRoot: config.skillsRoot ?? join(homedir(), '.claude', 'skills'),
      memoryRoot: config.memoryRoot ?? join(homedir(), '.claude', 'projects'),
      globalStore,
      personalStore,
      distilledRoot: join(dataDir, 'distilled-truths'),
    });
  } catch {
    globalStore?.close();
    personalStore?.close();
    globalStore = undefined;
    personalStore = undefined;
    globalIndexBuilder = undefined;
    // fail-open: no global knowledge → project-only search
  }

  const catalog = new LibraryCatalog();
  const now = new Date().toISOString();

  catalog.register({
    id: 'project:cat-cafe',
    kind: 'project',
    name: 'cat-cafe',
    displayName: `${deploymentDefaults.brand.displayName} Project`,
    root: docsRoot,
    sensitivity: 'internal',
    scannerLevel: 0,
    exclude: childExcludes.length > 0 ? childExcludes : undefined,
    indexPolicy: { autoRebuild: true },
    reviewPolicy: { authorityCeiling: 'validated', requireOwnerApproval: false },
    createdAt: now,
    updatedAt: now,
  });

  if (globalStore) {
    catalog.register({
      id: 'global:methods',
      kind: 'global',
      name: 'methods',
      displayName: 'Global Methods',
      root: dirname(globalPath),
      sensitivity: 'internal',
      scannerLevel: 0,
      indexPolicy: { autoRebuild: false },
      reviewPolicy: { authorityCeiling: 'validated', requireOwnerApproval: false },
      createdAt: now,
      updatedAt: now,
    });
    stores.set('global:methods', globalStore);
  }
  await registerPrivateAndExternalCollections({
    catalog,
    stores,
    externalManifests: config.legacyLibraryWritersRetired ? [] : externals,
    dataDir,
    memoryRoot: config.memoryRoot,
    privateUserId: config.privateUserId,
    personalStore,
    now,
  });

  if (!config.vectorWriter && embedConfig.embedMode !== 'off') await embeddingLifecycle.activate(embedConfig.embedMode);

  const knowledgeResolver = new KnowledgeResolver({ projectStore: store, globalStore, catalog, stores });

  let shutdown: Promise<void> | undefined;

  return {
    close() {
      return (shutdown ??= (async () => {
        await publishedDocuments?.stop();
        embeddingLifecycle.deactivate();
        await Promise.all(
          [...new Set(stores.values())]
            .filter((store): store is SqliteEvidenceStore => store instanceof SqliteEvidenceStore)
            .map((store) => store.runExclusive(() => store.close())),
        );
      })());
    },
    evidenceStore: store,
    publishedDocuments,
    store,
    eventMemoryDbPath,
    markerQueue,
    reflectionService,
    knowledgeResolver,
    indexBuilder,
    projectIndexExcludes: childExcludes,
    materializationService,
    embeddingLifecycle,
    get embeddingService(): IEmbeddingService | undefined {
      return embeddingLifecycle.getService();
    },
    get legacyEmbeddingService(): IEmbeddingService | undefined {
      return embeddingLifecycle.getLegacyConsumerService();
    },
    get vectorStore(): VectorStore | undefined {
      return embeddingLifecycle.getVectorStore();
    },
    get passageVectorStore(): PassageVectorStore | undefined {
      return embeddingLifecycle.getPassageVectorStore();
    },
    globalIndexBuilder,
    globalStore,
    catalog,
    collectionStores: stores,
    dataDir,
  };
}
