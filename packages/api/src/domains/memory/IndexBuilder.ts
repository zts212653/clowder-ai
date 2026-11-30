// F102: IIndexBuilder — scan docs, parse frontmatter, build/rebuild evidence index
// F152 Phase A: refactored to use RepoScanner strategy (KD-5)

import { createHash } from 'node:crypto';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { access, readFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { setImmediate as yieldToIo } from 'node:timers/promises';
import { CatCafeScanner } from './CatCafeScanner.js';
import { isPublicTasteVignettePath } from './CatCafeScannerParsing.js';
import { GenericRepoScanner } from './GenericRepoScanner.js';
import type {
  EvidenceItem,
  EvidenceKind,
  IEmbeddingService,
  IIndexBuilder,
  RebuildResult,
  RepoScanner,
} from './interfaces.js';
import {
  MemoryIndexMaintenance,
  ThreadIndexSourceUnavailableError,
  type MessageListFn,
  type ThreadListFn,
} from './MemoryIndexMaintenance.js';
export type { MessageListFn, StoredMessageSnapshot, ThreadListFn, ThreadSnapshot } from './MemoryIndexMaintenance.js';
import type { PublishedDocumentIndex } from './PublishedDocumentIndex.js';
import type { PublishedDocumentSnapshot } from './PublishedDocumentSource.js';
import { writeEvidenceItems } from './write-evidence-items.js';

// Re-export for backward compatibility — external code imports KIND_DIRS from IndexBuilder
export { KIND_DIRS } from './CatCafeScanner.js';

import { mirrorDocAliases } from './doc-alias-mirror.js';
import {
  documentSourceClaims,
  publishDocumentSourceClaims,
  readDocumentSourceClaims,
} from './document-source-claims.js';
import {
  DOCUMENT_SOURCE_EDGE_PREDICATE,
  documentPathToAnchor,
  extractDocumentSourceEdges,
} from './document-source-edges.js';
import { isMarkdownSourcePath } from './MarkdownPassageIndexer.js';
import { runMemoryScan } from './MemoryProcess.js';
import { type PassageVectorStore } from './PassageVectorStore.js';
import { prepareDocumentVectors } from './prepare-document-vectors.js';
import { type DocumentPassageSource, replaceDocumentPassages } from './replace-document-passages.js';
import type { SqliteEvidenceStore } from './SqliteEvidenceStore.js';
import type { VectorStore } from './VectorStore.js';
import { createVectorInvalidator } from './vector-invalidation.js';
import { pruneDeletedDocumentProofs } from './vector-source-binding.js';

/**
 * Bump when scanner extraction logic changes (e.g., new fields derived from
 * the same source files). A version mismatch triggers an automatic full
 * re-index on the next rebuild(), so users only need to restart the API.
 *
 * History:
 *   1 — initial (implicit, pre-versioning)
 *   2 — CatCafeScanner: section headings → keywords (PR #1179)
 *   3 — Phase D: pathToAuthority backfill (authority derived from path)
 *   4 — F209 Phase B: entity mention extraction from docs/passages
 *   5 — visual artifact text indexing (SVG text + message block alt/caption)
 *   6 — non-feature docs use path anchors instead of feature_ids anchors (#2747)
 *   7 — architecture docs get first-class kind/authority/recency backfill
 *   8 — Markdown docs get raw passages; summary separators are skipped
 *   9 — temporal frontmatter fields: status/supersedes graph extraction
 *  10 — feature assets use path anchors; top-level feature specs own Fxxx
 *  11 — F287: approved Taste vignettes materialize complete decision passages
 *  12 — external-knowledge artifact roles, study tags, and authority backfill
 *  13 — pathToAuthority normalizes Windows backslash source paths (re-derive authority)
 *  14 — F321: quote text and owner comments backfill into canonical message passages
 *  15 — explicitly anchored supporting docs retain feature keywords across all scanners
 *  16 — split lessons hash and index their exact section body rather than only the title
 */
export const INDEXING_VERSION = 16;

/** Higher number = higher priority for anchor ownership */
const KIND_PRIORITY: Record<EvidenceKind, number> = {
  feature: 4,
  decision: 3,
  architecture: 3,
  plan: 2,
  discussion: 2,
  research: 2,
  diary: 1,
  session: 1,
  lesson: 1,
  thread: 1,
  'pack-knowledge': 0, // F129: pack knowledge — lowest priority, never overwrites global docs
};

/** Callback that returns thread IDs to exclude from session digest indexing. */
export type ExcludeThreadIdsFn = () => Set<string> | Promise<Set<string>>;

const PROJECT_MANIFESTS = [
  'package.json',
  'Cargo.toml',
  'go.mod',
  'pyproject.toml',
  'pom.xml',
  'build.gradle',
  'Gemfile',
  'composer.json',
  'pubspec.yaml',
];

function hasProjectManifest(dir: string): boolean {
  return PROJECT_MANIFESTS.some((f) => existsSync(join(dir, f)));
}

/** AC-A3: auto-select scanner + resolve the correct scan root (P1-1 fix) */
function detectScanner(docsRoot: string, exclude?: string[]): { scanner: RepoScanner; scanRoot: string } {
  // Cat-café repos have features/ or decisions/ inside docsRoot
  if (existsSync(join(docsRoot, 'features')) || existsSync(join(docsRoot, 'decisions'))) {
    return { scanner: new CatCafeScanner(exclude), scanRoot: docsRoot };
  }
  // docsRoot itself might be a project root (has manifests directly)
  if (hasProjectManifest(docsRoot)) {
    return { scanner: new GenericRepoScanner(), scanRoot: docsRoot };
  }
  // Production path: docsRoot is a docs/ subdirectory — check parent for manifests
  const parentDir = resolve(docsRoot, '..');
  if (parentDir !== resolve(docsRoot) && hasProjectManifest(parentDir)) {
    return { scanner: new GenericRepoScanner(), scanRoot: parentDir };
  }
  // Default: CatCafeScanner (backward compatible)
  return { scanner: new CatCafeScanner(exclude), scanRoot: docsRoot };
}

export class IndexBuilder extends MemoryIndexMaintenance implements IIndexBuilder {
  private readonly pendingMentionDocAnchors = new Set<string>();
  private publishedSnapshot?: PublishedDocumentSnapshot;
  private indexMutationTail: Promise<unknown> = Promise.resolve();

  /** F152 Phase A: pluggable scanner — defaults to CatCafeScanner */
  private readonly scanner: RepoScanner & {
    parseSingle?(f: string, r: string): import('./interfaces.js').ScannedEvidence | null;
  };

  /** F152 P1-1 fix: the root directory the scanner should scan (may differ from docsRoot) */
  private readonly scanRoot: string;

  constructor(
    store: SqliteEvidenceStore,
    private readonly docsRoot: string,
    embedDeps?: {
      embedding: IEmbeddingService;
      vectorStore: VectorStore;
      passageVectorStore?: PassageVectorStore;
    },
    transcriptDataDir?: string,
    threadListFn?: ThreadListFn,
    messageListFn?: MessageListFn,
    private readonly excludeThreadIdsFn?: ExcludeThreadIdsFn,
    scanner?: RepoScanner,
    exclude?: string[],
    readonly publishedDocuments?: PublishedDocumentIndex,
  ) {
    super(store, embedDeps, transcriptDataDir, threadListFn, messageListFn);
    if (scanner) {
      this.scanner = scanner;
      this.scanRoot = docsRoot;
    } else {
      const detected = detectScanner(docsRoot, exclude);
      this.scanner = detected.scanner;
      this.scanRoot = detected.scanRoot;
    }
    this.store.setSourceRoot(this.scanRoot, publishedDocuments ? 'published:project' : undefined);
  }

  addExcludePatterns(patterns: string[]): void {
    this.publishedDocuments?.source.addExcludePatterns(patterns);
    if (this.scanner instanceof CatCafeScanner) {
      this.scanner.addExcludePatterns(patterns);
    }
  }

  /** P2-4 fix: auto-skip soft clues for large repos (AC-A5 performance guard) */
  private buildScanOptions(): Record<string, unknown> {
    if (!(this.scanner instanceof GenericRepoScanner)) return {};
    try {
      const entryCount = readdirSync(this.scanRoot).length;
      return entryCount > 200 ? { skipSoftClues: true } : {};
    } catch {
      return {};
    }
  }

  /** Returns true when scanner logic has changed since last index build. */
  private hasIndexingVersionChanged(): boolean {
    try {
      const db = this.store.getDb();
      const row = db.prepare("SELECT value FROM embedding_meta WHERE key = 'indexing_version'").get() as
        | { value: string }
        | undefined;
      return row?.value !== String(INDEXING_VERSION);
    } catch {
      return true; // table missing or error → treat as version mismatch
    }
  }

  private async storeIndexingVersion(): Promise<void> {
    try {
      await this.store.runExclusive(() => {
        const db = this.store.getDb();
        db.prepare("INSERT OR REPLACE INTO embedding_meta (key, value) VALUES ('indexing_version', ?)").run(
          String(INDEXING_VERSION),
        );
      });
    } catch {
      // fail-open: version not persisted → next restart will re-index (safe)
    }
  }

  rebuild(options?: Parameters<IndexBuilder['rebuildOnce']>[0]): Promise<RebuildResult> {
    return this.serializeIndexMutation(() =>
      this.withPublishedSnapshot(async () => {
        const result = await this.rebuildOnce(options);
        await this.flushPendingMentions();
        if (this.publishedSnapshot) await this.publishedDocuments!.commit(this.publishedSnapshot);
        return result;
      }),
    );
  }

  private async withPublishedSnapshot<T>(operation: () => Promise<T>, fetchRemote = false): Promise<T> {
    try {
      this.publishedSnapshot = await this.publishedDocuments?.open(fetchRemote);
      return await operation();
    } catch (error) {
      this.publishedDocuments?.failure(error);
      throw error;
    } finally {
      this.publishedSnapshot = undefined;
    }
  }

  refreshPublishedDocuments(fetchRemote = false): Promise<void> {
    return this.serializeIndexMutation(() =>
      this.withPublishedSnapshot(async () => {
        if (!this.publishedSnapshot || !this.publishedDocuments) return;
        const paths = this.publishedDocuments.changes(this.publishedSnapshot);
        if (paths.length) await this.incrementalUpdateOnce(paths.map((path) => resolve(this.scanRoot, path)));
        await this.flushPendingMentions();
        await this.publishedDocuments.commit(this.publishedSnapshot);
      }, fetchRemote),
    );
  }

  private serializeIndexMutation<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.indexMutationTail.then(async () => {
      try {
        return await operation();
      } finally {
        await this.flushPendingMentions();
      }
    });
    this.indexMutationTail = result.catch(() => undefined);
    return result;
  }

  private async flushPendingMentions(): Promise<void> {
    if (!this.pendingMentionDocAnchors.size) return;
    await this.store.refreshEntityMentions([...this.pendingMentionDocAnchors]);
    this.pendingMentionDocAnchors.clear();
  }

  private async discover(): Promise<import('./interfaces.js').ScannedEvidence[]> {
    if (this.publishedSnapshot) return this.publishedSnapshot.scan();
    await access(this.scanRoot);
    if (this.scanner instanceof CatCafeScanner || this.scanner instanceof GenericRepoScanner) {
      return runMemoryScan({
        kind: 'scan',
        scanner: this.scanner instanceof CatCafeScanner ? 'cat-cafe' : 'generic',
        root: this.scanRoot,
        excludes: this.scanner instanceof CatCafeScanner ? this.scanner.getExcludePatterns() : undefined,
        options: this.buildScanOptions(),
      });
    }
    await yieldToIo();
    return this.scanner.discover(this.scanRoot, this.buildScanOptions());
  }

  private async rebuildOnce(options?: {
    force?: boolean;
    deferThreadIndexing?: boolean;
    deferDocumentEmbedding?: boolean;
    onProgress?: (phase: string, percent: number) => void;
  }): Promise<RebuildResult> {
    this.store.invalidateVectorProjection();
    const report = options?.onProgress ?? (() => {});
    const start = Date.now();
    let indexed = 0;
    let skipped = 0;

    // Auto-force when scanner logic has changed since last rebuild
    const versionChanged = this.hasIndexingVersionChanged();
    const effectiveForce = options?.force || versionChanged;

    report('scanning', 0);
    // F152 Phase A: delegate to pluggable scanner (KD-5)
    const scannedItems = await this.discover();
    report('scanning', 15);
    const currentAnchors = new Set<string>();
    const documentPassageSources: DocumentPassageSource[] = [];

    for (const scanned of scannedItems) {
      await yieldToIo();
      const sourceHash = scanned.rawContent
        ? createHash('sha256').update(scanned.rawContent).digest('hex').slice(0, 16)
        : ((scanned.item as EvidenceItem).sourceHash ??
          createHash('sha256').update(scanned.item.title).digest('hex').slice(0, 16));

      const item: EvidenceItem = {
        ...scanned.item,
        sourceHash,
        provenance: scanned.provenance,
      };

      currentAnchors.add(item.anchor);

      // Skip if hash unchanged AND provenance already populated (unless force/version bump)
      // P1-2 fix: don't skip when existing doc lacks provenance but new scan provides it
      if (!effectiveForce) {
        const existing = await this.store.getByAnchor(item.anchor);
        if (existing?.sourceHash === item.sourceHash) {
          const needsProvenanceBackfill = !existing?.provenance?.tier && item.provenance?.tier;
          if (!needsProvenanceBackfill) {
            skipped++;
            continue;
          }
        }
      }

      // Kind-priority guard: don't let lower-priority docs overwrite higher-priority ones
      const existing = await this.store.getByAnchor(item.anchor);
      if (existing && existing.sourcePath !== item.sourcePath) {
        const existingPriority = KIND_PRIORITY[existing.kind] ?? 0;
        const newPriority = KIND_PRIORITY[item.kind] ?? 0;
        const existingFileExists = existing.sourcePath
          ? this.publishedSnapshot
            ? this.publishedSnapshot.files.has(existing.sourcePath)
            : existsSync(join(this.docsRoot, existing.sourcePath))
          : false;
        if (existingFileExists) {
          // Anchor collision warning — two distinct files claim the same anchor
          console.warn(
            `[IndexBuilder] anchor collision: "${item.anchor}" claimed by ` +
              `"${item.sourcePath}" (${item.kind}, priority ${newPriority}) ` +
              `vs existing "${existing.sourcePath}" (${existing.kind}, priority ${existingPriority})`,
          );
          if (newPriority < existingPriority) {
            skipped++;
            continue;
          }
        }
      }

      this.pendingMentionDocAnchors.add(item.anchor);
      // A matching hash means passages completed, not merely metadata written.
      // Persist an incomplete stamp until the replacement transaction commits.
      if (!isPublicTasteVignettePath(item.sourcePath ?? ''))
        await this.store.upsertForDocumentIndex(
          isMarkdownSourcePath(item.sourcePath) ? { ...item, sourceHash: undefined } : item,
        );
      this.pendingDocumentVectorAnchors.add(item.anchor);
      if (isMarkdownSourcePath(item.sourcePath)) {
        documentPassageSources.push({
          item,
          passages: scanned.passages,
          ...(isPublicTasteVignettePath(item.sourcePath ?? '') ? { document: item } : {}),
        });
      }
      indexed++;
    }

    report('indexing', 30);

    await this.indexDocumentPassages(documentPassageSources);
    await this.refreshRebuiltDocumentEdges(scannedItems);
    report('indexing', 40);

    // Phase D-6: Index session digests (kind=session)
    if (this.transcriptDataDir) {
      const excludedThreadIds = this.excludeThreadIdsFn ? await this.excludeThreadIdsFn() : undefined;
      const sessionItems = await this.discoverSessionDigests(excludedThreadIds);
      for (const item of sessionItems) {
        currentAnchors.add(item.anchor);
        if (!options?.force) {
          const existing = await this.store.getByAnchor(item.anchor);
          if (existing?.sourceHash === item.sourceHash) {
            skipped++;
            continue;
          }
        }
        await this.store.upsert([item]);
        this.pendingDocumentVectorAnchors.add(item.anchor);
        indexed++;
      }
    }

    // Runtime startup reuses persisted chat history; hydrate it only after listen.
    if (!options?.deferThreadIndexing) {
      try {
        const result = await this.refreshThreadIndex({ force: options?.force, onProgress: report });
        indexed += result.docsIndexed;
        skipped += result.docsSkipped;
      } catch (error) {
        if (!(error instanceof ThreadIndexSourceUnavailableError)) throw error;
        console.warn(`[IndexBuilder] thread index refresh failed; preserving existing history: ${String(error)}`);
      }
    }

    report('cleanup', 70);
    // Remove stale anchors that no longer exist on disk
    // Thread refresh owns thread cleanup, including transient listing failures.
    const db = this.store.getDb();
    const allAnchors = db.prepare('SELECT anchor FROM evidence_docs').all() as Array<{ anchor: string }>;
    const removedAnchors: string[] = [];
    for (const row of allAnchors) {
      if (!currentAnchors.has(row.anchor)) {
        if (row.anchor.startsWith('thread-')) continue;
        await this.store.deleteByAnchor(row.anchor);
        this.pendingDocumentVectorAnchors.delete(row.anchor);
        removedAnchors.push(row.anchor);
      }
    }
    if (removedAnchors.length > 0) {
      await this.store.runExclusive(() => pruneDeletedDocumentProofs(db));
    }

    // F260 Phase A: mirror doc titles → doc_aliases (after stale removal, before embeddings)
    try {
      mirrorDocAliases(db);
    } catch {
      // fail-open: mirror errors don't block indexing
    }

    report('embedding', 80);
    // The model may have become ready after this pass began. Vector catch-up
    // reads the indexed rows and their source hashes without rescanning files.
    if (options?.deferDocumentEmbedding) {
      const deps = this.embedDeps;
      if (deps) {
        await prepareDocumentVectors(
          this.store,
          deps,
          this.pendingDocumentVectorAnchors,
          () => this.embedDeps?.embedding === deps.embedding && this.embedDeps.vectorStore === deps.vectorStore,
          Boolean(options.force),
        );
      }
    } else {
      try {
        await this.embedMissingDocumentVectors(Boolean(options?.force));
      } catch {
        // fail-open: lexical evidence remains usable without embeddings
      }
    }
    await publishDocumentSourceClaims(this.store, documentSourceClaims(scannedItems.map(({ item }) => item)));
    // Persist current indexing version so next startup can detect changes
    await this.storeIndexingVersion();
    await this.flushPendingMentions();
    report('done', 100);

    return { docsIndexed: indexed, docsSkipped: skipped, durationMs: Date.now() - start };
  }

  incrementalUpdate(changedPaths: string[]): Promise<void> {
    return this.serializeIndexMutation(() =>
      this.withPublishedSnapshot(() => this.incrementalUpdateOnce(changedPaths)),
    );
  }

  private async incrementalUpdateOnce(changedPaths: string[]): Promise<void> {
    // Two-pass: deletions first, then upserts.
    // This ensures that when a higher-priority owner is deleted and a lower-priority
    // doc is updated in the same batch, the deletion clears the way for the upsert.
    const toUpsert: Array<{ parsed: EvidenceItem; passages: string[]; rawContent?: string }> = [];
    const anchorsToDelete = new Set<string>();
    const claims = await this.loadDocumentSourceClaims();
    const affectedAnchors = new Set<string>();
    const documentPassageSources: DocumentPassageSource[] = [];
    const documentEmbeddingAnchors: string[] = [];

    const published = this.publishedSnapshot
      ? await this.publishedSnapshot.scan(changedPaths.map((path) => relative(this.scanRoot, path)))
      : undefined;
    for (const filePath of changedPaths) {
      const path = relative(this.scanRoot, filePath);
      const singles = published
        ? published
            .filter((row) => row.item.sourcePath === path)
            .map((row) => ({
              parsed: {
                ...row.item,
                sourceHash: createHash('sha256').update(row.rawContent).digest('hex').slice(0, 16),
                provenance: row.provenance,
              },
              passages: row.passages,
              rawContent: row.rawContent,
            }))
        : [await this.parseSingleFile(filePath)].filter((item): item is NonNullable<typeof item> => item !== null);
      const oldClaim = claims.get(path);
      if (oldClaim) affectedAnchors.add(oldClaim);
      claims.delete(path);
      for (const parsed of singles) {
        claims.set(path, parsed.parsed.anchor);
        affectedAnchors.add(parsed.parsed.anchor);
      }
      const previous = this.store
        .getDb()
        .prepare('SELECT anchor FROM evidence_docs WHERE source_path = ?')
        .all(path) as Array<{ anchor: string }>;
      for (const row of previous) {
        if (!singles.some((item) => item.parsed.anchor === row.anchor)) anchorsToDelete.add(row.anchor);
      }
      toUpsert.push(...singles);
    }

    // Pass 1: deletions (P1: sync vector deletion) + backfill from candidate docs
    const deletedAnchors: string[] = [];
    // Even a losing source affected its shared anchor and may have suppressed a self-path link.
    const pathLinkDependents = new Set(affectedAnchors);
    const db = this.store.getDb();
    for (const anchor of new Set([...affectedAnchors, ...anchorsToDelete])) {
      const inbound = db
        .prepare(
          "SELECT DISTINCT from_anchor AS anchor FROM edges WHERE to_anchor = ? AND relation = 'doc_link' AND provenance = 'content'",
        )
        .all(anchor) as Array<{ anchor: string }>;
      for (const source of inbound) pathLinkDependents.add(source.anchor);
    }
    for (const anchor of anchorsToDelete) {
      await this.store.deleteByAnchor(anchor);
      this.pendingDocumentVectorAnchors.delete(anchor);
      await this.store.runExclusive(() => pruneDeletedDocumentProofs(db, anchor));
      await this.refreshDocumentSourceEdges(anchor);
      deletedAnchors.push(anchor);
    }

    // Backfill only remaining claimants of retired identities; no corpus rediscovery.
    for (const anchor of deletedAnchors) {
      const candidates: typeof toUpsert = [];
      for (const [path, claimedAnchor] of claims) {
        if (claimedAnchor !== anchor) continue;
        const candidate = await this.parseSingleFile(resolve(this.scanRoot, path));
        if (candidate?.parsed.anchor === anchor) candidates.push(candidate);
      }
      candidates.sort((a, b) => (KIND_PRIORITY[b.parsed.kind] ?? 0) - (KIND_PRIORITY[a.parsed.kind] ?? 0));
      const best = candidates[0];
      if (best && !toUpsert.some((item) => item.parsed.anchor === anchor)) toUpsert.push(best);
    }

    // Pass 2: upserts (with kind-priority guard) + embed new/changed docs
    for (const { parsed, passages } of toUpsert) {
      const existing = await this.store.getByAnchor(parsed.anchor);
      if (existing) {
        const existingPriority = KIND_PRIORITY[existing.kind] ?? 0;
        const newPriority = KIND_PRIORITY[parsed.kind] ?? 0;
        if (newPriority < existingPriority) {
          continue;
        }
      }
      this.pendingMentionDocAnchors.add(parsed.anchor);
      if (!isPublicTasteVignettePath(parsed.sourcePath ?? ''))
        await this.store.upsertForDocumentIndex(
          isMarkdownSourcePath(parsed.sourcePath) ? { ...parsed, sourceHash: undefined } : parsed,
        );
      this.pendingDocumentVectorAnchors.add(parsed.anchor);
      if (isMarkdownSourcePath(parsed.sourcePath)) {
        documentPassageSources.push({
          item: parsed,
          passages,
          ...(isPublicTasteVignettePath(parsed.sourcePath ?? '') ? { document: parsed } : {}),
        });
      }
      if (!isPublicTasteVignettePath(parsed.sourcePath ?? '')) documentEmbeddingAnchors.push(parsed.anchor);
    }

    await this.indexDocumentPassages(documentPassageSources);
    // Passage publication finalizes the document source and invalidates prior vectors.
    // Taste still waits for embedMissingDocumentVectors after its lifecycle fence.
    for (const anchor of documentEmbeddingAnchors) {
      try {
        await this.embedCurrentDocument(anchor);
      } catch {
        // fail-open: skip embedding on error
      }
    }
    await this.refreshIncrementalDocumentEdges(toUpsert, pathLinkDependents, claims);

    await publishDocumentSourceClaims(this.store, claims);

    // F260 Phase A: refresh doc_aliases after incremental doc changes.
    // delete-rebuild pattern is O(N) but correct; acceptable for Phase A shadow-only scope.
    try {
      mirrorDocAliases(this.store.getDb());
    } catch {
      // fail-open: mirror errors don't block incremental update
    }
  }

  // ── Private ──────────────────────────────────────────────────────

  /** F152: Bridge — delegate single-file parsing to scanner (for incrementalUpdate) */
  private async parseSingleFile(filePath: string): Promise<{
    parsed: EvidenceItem;
    passages: string[];
    rawContent: string;
  } | null> {
    if (this.publishedSnapshot) {
      const scanned = (await this.publishedSnapshot.scan([relative(this.scanRoot, filePath)]))[0];
      return scanned
        ? {
            parsed: {
              ...scanned.item,
              sourceHash: createHash('sha256').update(scanned.rawContent).digest('hex').slice(0, 16),
              provenance: scanned.provenance,
            },
            passages: scanned.passages,
            rawContent: scanned.rawContent,
          }
        : null;
    }
    if ('parseSingle' in this.scanner && typeof this.scanner.parseSingle === 'function') {
      const scanned =
        this.scanner instanceof CatCafeScanner || this.scanner instanceof GenericRepoScanner
          ? await runMemoryScan<import('./interfaces.js').ScannedEvidence | null>({
              kind: 'scan',
              scanner: this.scanner instanceof CatCafeScanner ? 'cat-cafe' : 'generic',
              root: this.scanRoot,
              excludes: this.scanner instanceof CatCafeScanner ? this.scanner.getExcludePatterns() : undefined,
              singlePath: filePath,
            })
          : this.scanner.parseSingle(filePath, this.scanRoot);
      if (!scanned) return null;
      const sourceHash = scanned.rawContent
        ? createHash('sha256').update(scanned.rawContent).digest('hex').slice(0, 16)
        : undefined;
      return {
        parsed: { ...scanned.item, sourceHash, provenance: scanned.provenance },
        passages: scanned.passages,
        rawContent: scanned.rawContent,
      };
    }
    return null;
  }

  private async refreshRebuiltDocumentEdges(scanned: import('./interfaces.js').ScannedEvidence[]): Promise<void> {
    await this.store.runExclusive(() => {
      this.store.getDb().prepare(`DELETE FROM edges WHERE ${DOCUMENT_SOURCE_EDGE_PREDICATE}`).run();
    });
    const owners = this.store
      .getDb()
      .prepare('SELECT anchor, source_path AS sourcePath FROM evidence_docs')
      .all() as Array<{ anchor: string; sourcePath: string | null }>;
    const winners = new Map(owners.map((row) => [row.anchor, row.sourcePath]));
    const pathToAnchor = documentPathToAnchor(
      scanned.map(({ item }) => item),
      this.scanRoot,
    );
    for (const source of scanned) {
      await yieldToIo();
      if (!source.rawContent || winners.get(source.item.anchor) !== source.item.sourcePath) continue;
      for (const edge of extractDocumentSourceEdges(source.item, source.rawContent, pathToAnchor, this.scanRoot)) {
        await this.store.addEdge(edge);
      }
    }
  }

  private async loadDocumentSourceClaims(): Promise<Map<string, string>> {
    const existing = readDocumentSourceClaims(this.store);
    if (existing) return existing;
    // Legacy direct incremental entry lacks loser history. Initialize its derived graph once,
    // without rewriting document rows, passages or vectors. Normal startup rebuild already does this.
    const scanned = await this.discover();
    await this.refreshRebuiltDocumentEdges(scanned);
    return documentSourceClaims(scanned.map(({ item }) => item));
  }

  private async refreshIncrementalDocumentEdges(
    changed: Array<{ parsed: EvidenceItem; rawContent?: string }>,
    pathLinkDependents: Set<string>,
    claims: ReadonlyMap<string, string>,
  ): Promise<void> {
    const pathToAnchor = documentPathToAnchor(
      [...claims].map(([sourcePath, anchor]) => ({ sourcePath, anchor })),
      this.scanRoot,
    );
    const replacements = new Map<string, { parsed: EvidenceItem; rawContent?: string }>();
    for (const change of changed) {
      const winner = await this.store.getByAnchor(change.parsed.anchor);
      if (winner?.sourcePath === change.parsed.sourcePath) replacements.set(change.parsed.anchor, change);
    }
    // A Markdown path still names the same file after rekey, unlike an explicit [[old-anchor]] reference.
    // Reparse only sources whose resolved doc_link depended on an identity retired in this mutation.
    for (const anchor of pathLinkDependents) {
      if (replacements.has(anchor)) continue;
      const current = await this.store.getByAnchor(anchor);
      if (!current?.sourcePath) continue;
      const parsed = await this.parseSingleFile(resolve(this.scanRoot, current.sourcePath));
      if (parsed?.parsed.anchor === anchor) replacements.set(anchor, parsed);
    }
    for (const { parsed, rawContent } of replacements.values()) {
      await this.refreshDocumentSourceEdges(parsed.anchor, rawContent, parsed.sourcePath, pathToAnchor);
    }
  }

  private async refreshDocumentSourceEdges(
    anchor: string,
    rawContent = '',
    sourcePath?: string,
    pathToAnchor = new Map<string, string>(),
  ): Promise<void> {
    await this.store.runExclusive(() => {
      this.store
        .getDb()
        .prepare(`DELETE FROM edges WHERE from_anchor = ? AND ${DOCUMENT_SOURCE_EDGE_PREDICATE}`)
        .run(anchor);
    });
    for (const edge of extractDocumentSourceEdges({ anchor, sourcePath }, rawContent, pathToAnchor, this.scanRoot)) {
      await this.store.addEdge(edge);
    }
  }

  /**
   * D6: Discover sealed session digests from transcript data directory.
   * Scans dataDir/threads/{threadId}/{catId}/sessions/{sessionId}/digest.extractive.json
   */
  private async discoverSessionDigests(excludedThreadIds?: Set<string>): Promise<EvidenceItem[]> {
    if (!this.transcriptDataDir) return [];
    const results: EvidenceItem[] = [];
    const threadsDir = join(this.transcriptDataDir, 'threads');

    let threadIds: string[];
    try {
      threadIds = readdirSync(threadsDir).filter((e) => {
        try {
          return statSync(join(threadsDir, e)).isDirectory();
        } catch {
          return false;
        }
      });
    } catch {
      return results;
    }

    for (const threadId of threadIds) {
      if (excludedThreadIds?.has(threadId)) continue;
      const threadPath = join(threadsDir, threadId);
      let catIds: string[];
      try {
        catIds = readdirSync(threadPath).filter((e) => {
          try {
            return statSync(join(threadPath, e)).isDirectory();
          } catch {
            return false;
          }
        });
      } catch {
        continue;
      }

      for (const catId of catIds) {
        const sessionsPath = join(threadPath, catId, 'sessions');
        let sessionIds: string[];
        try {
          sessionIds = readdirSync(sessionsPath).filter((e) => {
            try {
              return statSync(join(sessionsPath, e)).isDirectory();
            } catch {
              return false;
            }
          });
        } catch {
          continue;
        }

        for (const sessionId of sessionIds) {
          const digestPath = join(sessionsPath, sessionId, 'digest.extractive.json');
          try {
            const raw = await readFile(digestPath, 'utf-8');
            const digest = JSON.parse(raw) as {
              sessionId: string;
              threadId: string;
              catId: string;
              seq: number;
              time: { createdAt: number; sealedAt: number };
              invocations?: Array<{ toolNames?: string[] }>;
              filesTouched?: Array<{ path: string }>;
            };

            const toolNames = (digest.invocations ?? [])
              .flatMap((inv) => inv.toolNames ?? [])
              .filter((v, i, a) => a.indexOf(v) === i);
            const files = (digest.filesTouched ?? []).map((f) => f.path);
            const summary = [
              `Session ${digest.seq} by ${digest.catId}`,
              toolNames.length > 0 ? `Tools: ${toolNames.join(', ')}` : '',
              files.length > 0
                ? `Files: ${files.slice(0, 5).join(', ')}${files.length > 5 ? ` (+${files.length - 5})` : ''}`
                : '',
            ]
              .filter(Boolean)
              .join('. ');

            const sourceHash = createHash('sha256').update(raw).digest('hex').slice(0, 16);
            const anchor = `session-${sessionId}`;

            results.push({
              anchor,
              kind: 'session',
              status: 'active',
              title: `Session ${digest.seq} — ${digest.catId} @ ${threadId.slice(0, 12)}`,
              summary,
              keywords: toolNames,
              sourcePath: `transcripts/threads/${threadId}/${catId}/sessions/${sessionId}`,
              sourceHash,
              updatedAt: new Date(digest.time.sealedAt).toISOString(),
            });
          } catch {
            // digest doesn't exist or parse error — skip
          }
        }
      }
    }

    return results;
  }

  private async indexDocumentPassages(sources: DocumentPassageSource[]): Promise<void> {
    const docs = sources.filter((source) => isMarkdownSourcePath(source.item.sourcePath));
    if (docs.length === 0) return;

    // Keep document transactions atomic, but amortize maintenance over bounded
    // groups: a checkpoint per small file makes cold Windows startup disk-bound.
    const db = this.store.getDb();
    const complete = db.prepare('UPDATE evidence_docs SET source_hash = ? WHERE anchor = ?');
    for (let offset = 0; offset < docs.length; offset += 16) {
      await this.store.runCheckpointedBatch(async () => {
        for (const source of docs.slice(offset, offset + 16)) {
          await yieldToIo();
          db.transaction(() => {
            // The lifecycle fence requires the approved hash at INSERT time. Publish
            // Taste metadata and complete passages atomically, never an empty hash.
            if (source.document) {
              writeEvidenceItems(db, [source.document]);
              const row = db
                .prepare('SELECT source_hash AS hash FROM evidence_docs WHERE anchor = ?')
                .get(source.item.anchor) as { hash: string } | undefined;
              if (row?.hash !== source.item.sourceHash) return;
            }
            replaceDocumentPassages(db, [source], createVectorInvalidator(db, 'passage_vectors'));
            complete.run(source.item.sourceHash ?? null, source.item.anchor);
          })();
        }
      });
    }
    for (const doc of docs) this.pendingMentionDocAnchors.add(doc.item.anchor);
  }
}

// Helper functions moved to CatCafeScanner.ts (F152 Phase A, KD-5)
