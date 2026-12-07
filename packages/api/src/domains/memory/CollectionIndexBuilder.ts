import { createHash } from 'node:crypto';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { extractFrontmatter, extractSupersedes } from './CatCafeScanner.js';
import type { CollectionManifest } from './collection-types.js';
import { embedIndexedItems } from './embed-utils.js';
import type {
  EvidenceItem,
  IEmbeddingService,
  IncrementalUpdateResult,
  RepoScanner,
  ScannedEvidence,
} from './interfaces.js';
import { passageVectorKey } from './PassageVectorStore.js';
import type { SecretFinding } from './SecretScanner.js';
import { SecretScanner } from './SecretScanner.js';
import type { SqliteEvidenceStore } from './SqliteEvidenceStore.js';
import type { VectorStore } from './VectorStore.js';
import { createVectorInvalidator } from './vector-invalidation.js';

function normalizeCollectionSourcePath(sourcePath: string | null | undefined): string | null {
  return sourcePath ? sourcePath.replaceAll('\\', '/') : null;
}

function isSameCollectionSourcePath(a: string | null | undefined, b: string | null | undefined): boolean {
  return normalizeCollectionSourcePath(a) === normalizeCollectionSourcePath(b);
}

export interface CollectionRebuildResult {
  indexed: number;
  skipped: number;
  blocked: boolean;
  secretFindings: SecretFinding[];
  rejectedAnchors?: string[];
}

export interface CollectionEmbedDeps {
  getEmbeddingService: () => IEmbeddingService | undefined;
  vectorStore: VectorStore;
}

export interface CollectionIndexBuilderOptions {
  /**
   * When `true` (external collections), `rebuild()` rejects secret-bearing documents
   * individually so legal sibling documents remain indexed and usable, blocking the
   * whole collection only when zero clean documents remain. Defaults to `false` so
   * non-external / generic callers retain collection-wide fail-closed policy (AC-C1/P1-A).
   */
  perDocumentSecretRejection?: boolean;
}

export class CollectionSecretRejectionError extends Error {
  readonly code = 'COLLECTION_SECRET_REJECTED';

  constructor(
    readonly collectionId: string,
    readonly rejectedAnchors: string[],
    readonly secretFindings: SecretFinding[],
  ) {
    super(
      `Collection ${collectionId} incremental update rejected ${rejectedAnchors.length} document(s) by SecretScanner (${secretFindings.length} finding(s))`,
    );
    this.name = 'CollectionSecretRejectionError';
  }
}

function createLiveEmbeddingCapability(getEmbeddingService: () => IEmbeddingService | undefined): IEmbeddingService {
  const requireService = (): IEmbeddingService => {
    const service = getEmbeddingService();
    if (!service) throw new Error('Embedding capability is no longer active');
    return service;
  };

  return {
    load: () => requireService().load(),
    embed: (texts) => requireService().embed(texts),
    isReady: () => getEmbeddingService()?.isReady() === true,
    reprobeIfNeeded: async () => {
      const service = getEmbeddingService();
      if (service) await service.reprobeIfNeeded();
    },
    getModelInfo: () => requireService().getModelInfo(),
    // The builder borrows the lifecycle-owned service and must never dispose it.
    dispose: () => {},
  };
}

export class CollectionIndexBuilder {
  private readonly perDocumentSecretRejection: boolean;

  constructor(
    private readonly store: SqliteEvidenceStore,
    private readonly manifest: CollectionManifest,
    private readonly scanner: RepoScanner,
    private readonly embedDeps?:
      | CollectionEmbedDeps
      | (() => CollectionEmbedDeps | undefined | Promise<CollectionEmbedDeps | undefined>),
    options?: CollectionIndexBuilderOptions,
  ) {
    this.store.setSourceRoot(this.manifest.root, this.manifest.id);
    this.perDocumentSecretRejection = options?.perDocumentSecretRejection === true;
  }

  private async screenRebuildDocuments(results: ScannedEvidence[]): Promise<{
    cleanResults: ScannedEvidence[];
    rejectedAnchors: string[];
    secretFindings: SecretFinding[];
    blocked: boolean;
  }> {
    if (!this.perDocumentSecretRejection) {
      const { findings } = SecretScanner.scanBatch(
        results.map((r) => ({ path: r.item.sourcePath ?? r.item.anchor, content: r.rawContent })),
      );
      if (findings.length > 0) {
        await this.purgeCollection();
        return { cleanResults: [], rejectedAnchors: [], secretFindings: findings, blocked: true };
      }
      return { cleanResults: results, rejectedAnchors: [], secretFindings: [], blocked: false };
    }

    return this.screenPerDocumentRebuild(results);
  }

  private async screenPerDocumentRebuild(results: ScannedEvidence[]): Promise<{
    cleanResults: ScannedEvidence[];
    rejectedAnchors: string[];
    secretFindings: SecretFinding[];
    blocked: boolean;
  }> {
    const cleanResults: ScannedEvidence[] = [];
    const rejectedAnchors: string[] = [];
    const secretFindings: SecretFinding[] = [];
    const purgedAnchors = new Set<string>();

    for (const entry of results) {
      const { findings } = SecretScanner.scanBatch([
        { path: entry.item.sourcePath ?? entry.item.anchor, content: entry.rawContent },
      ]);
      if (findings.length === 0) {
        cleanResults.push(entry);
        continue;
      }
      rejectedAnchors.push(entry.item.anchor);
      secretFindings.push(...findings);
      this.collectPriorAndCurrentAnchors(purgedAnchors, entry.item.anchor, entry.item.sourcePath);
    }

    await this.purgeAnchors(purgedAnchors);
    if (rejectedAnchors.length > 0 && cleanResults.length === 0) {
      await this.purgeCollection();
      return { cleanResults: [], rejectedAnchors, secretFindings, blocked: true };
    }
    return { cleanResults, rejectedAnchors, secretFindings, blocked: false };
  }

  async rebuild(options?: { force?: boolean }): Promise<CollectionRebuildResult> {
    const force = options?.force ?? false;
    const results = this.scanner.discover(this.manifest.root);

    const screened = await this.screenRebuildDocuments(results);
    if (screened.blocked) {
      return {
        indexed: 0,
        skipped: 0,
        blocked: true,
        secretFindings: screened.secretFindings,
        ...(screened.rejectedAnchors.length > 0 ? { rejectedAnchors: screened.rejectedAnchors } : {}),
      };
    }

    const { indexed, skipped, indexedItems, ownedResults } = await this.indexResults(screened.cleanResults, force);
    await this.replaceFrontmatterSupersedesEdges(ownedResults);

    const buildResult = (): CollectionRebuildResult => ({
      indexed,
      skipped,
      blocked: false,
      secretFindings: screened.secretFindings,
      ...(screened.rejectedAnchors.length > 0 ? { rejectedAnchors: screened.rejectedAnchors } : {}),
    });

    if (this.embedDeps) {
      try {
        const deps = typeof this.embedDeps === 'function' ? await this.embedDeps() : this.embedDeps;
        if (!deps) return buildResult();
        const { getEmbeddingService, vectorStore } = deps;
        const embedding = createLiveEmbeddingCapability(getEmbeddingService);
        const store = this.store;
        await embedIndexedItems({
          items: indexedItems,
          sourceStore: this.store,
          embedding,
          vectorStore,
          allDocsProvider: () => {
            const db = store.getDb();
            const prefix = `${this.manifest.id}:`;
            const allDocs = db
              .prepare('SELECT anchor, title, summary FROM evidence_docs WHERE anchor LIKE ?')
              .all(`${prefix}%`) as Array<{ anchor: string; title: string; summary: string | null }>;
            return allDocs.map(
              (d) => ({ anchor: d.anchor, title: d.title, summary: d.summary ?? undefined }) as EvidenceItem,
            );
          },
        });
      } catch {
        // fail-open: embedding errors don't block indexing
      }
    }

    return buildResult();
  }

  async incrementalUpdate(changedPaths: string[]): Promise<IncrementalUpdateResult> {
    if (!('parseSingle' in this.scanner && typeof this.scanner.parseSingle === 'function')) {
      return { indexedPaths: [], declinedPaths: changedPaths.map((p) => resolve(p)) };
    }
    const parseSingle = (
      this.scanner as { parseSingle(f: string, r: string): ScannedEvidence | null }
    ).parseSingle.bind(this.scanner);

    const partitioned = this.partitionIncrementalBatch(changedPaths, parseSingle);
    await this.purgeAnchors(partitioned.anchorsToPurge);

    const indexedPaths = await this.upsertIncrementalEntries(partitioned.cleanEntries);
    if (partitioned.rejectedAnchors.length > 0) {
      throw new CollectionSecretRejectionError(
        this.manifest.id,
        partitioned.rejectedAnchors,
        partitioned.rejectedFindings,
      );
    }

    return { indexedPaths, declinedPaths: partitioned.declinedPaths };
  }

  private partitionIncrementalBatch(
    changedPaths: string[],
    parseSingle: (filePath: string, root: string) => ScannedEvidence | null,
  ) {
    const declinedPaths: string[] = [];
    const rejectedAnchors: string[] = [];
    const rejectedFindings: SecretFinding[] = [];
    const anchorsToPurge = new Set<string>();
    const cleanEntries: Array<{ absPath: string; scanned: ScannedEvidence }> = [];

    for (const filePath of changedPaths) {
      const absPath = resolve(filePath);
      const relPath = this.relativeSourcePath(absPath);
      const scanned = parseSingle(filePath, this.manifest.root);
      if (!scanned) {
        declinedPaths.push(absPath);
        this.collectPriorAnchorsForPath(anchorsToPurge, relPath);
        continue;
      }

      const sourcePathKey = scanned.item.sourcePath ?? relPath ?? undefined;
      const { findings } = SecretScanner.scanBatch([
        { path: scanned.item.sourcePath ?? scanned.item.anchor, content: scanned.rawContent },
      ]);
      if (findings.length > 0) {
        rejectedAnchors.push(scanned.item.anchor);
        rejectedFindings.push(...findings);
        this.collectPriorAndCurrentAnchors(anchorsToPurge, scanned.item.anchor, sourcePathKey);
        continue;
      }

      this.collectRenamedPriorAnchors(anchorsToPurge, scanned.item.anchor, sourcePathKey);
      cleanEntries.push({ absPath, scanned });
    }

    return { declinedPaths, rejectedAnchors, rejectedFindings, anchorsToPurge, cleanEntries };
  }

  private async upsertIncrementalEntries(
    cleanEntries: Array<{ absPath: string; scanned: ScannedEvidence }>,
  ): Promise<string[]> {
    const now = new Date().toISOString();
    const indexedPaths: string[] = [];
    for (const { absPath, scanned } of cleanEntries) {
      const hash = createHash('sha256').update(scanned.rawContent).digest('hex');
      const item: EvidenceItem = {
        ...scanned.item,
        sourceHash: hash,
        updatedAt: now,
        authority: this.manifest.reviewPolicy.authorityCeiling,
      };
      const existing = await this.store.getByAnchor(item.anchor);
      await this.prepareCleanAnchorWrite(existing, item);
      await this.store.upsert([item]);
      await this.refreshFrontmatterSupersedesEdges(item.anchor, scanned.rawContent);
      indexedPaths.push(absPath);
    }
    return indexedPaths;
  }

  private collectPriorAnchorsForPath(target: Set<string>, relPath: string | null | undefined): void {
    if (!relPath) return;
    for (const priorAnchor of this.findExistingAnchorsForSourcePath(relPath)) {
      target.add(priorAnchor);
    }
  }

  private collectPriorAndCurrentAnchors(target: Set<string>, currentAnchor: string, relPath: string | undefined): void {
    this.collectPriorAnchorsForPath(target, relPath);
    const owner = this.store
      .getDb()
      .prepare('SELECT source_path FROM evidence_docs WHERE anchor = ?')
      .get(currentAnchor) as { source_path: string | null } | undefined;
    // A rejected file cannot retire another source's existing anchor, especially
    // when that owner is absent from this incremental batch and will not be rewritten.
    if (!owner?.source_path || isSameCollectionSourcePath(owner.source_path, relPath)) target.add(currentAnchor);
  }

  private collectRenamedPriorAnchors(target: Set<string>, currentAnchor: string, relPath: string | undefined): void {
    if (!relPath) return;
    for (const priorAnchor of this.findExistingAnchorsForSourcePath(relPath)) {
      if (priorAnchor !== currentAnchor) target.add(priorAnchor);
    }
  }

  private async purgeAnchors(anchorsToPurge: Iterable<string>): Promise<void> {
    for (const anchor of anchorsToPurge) {
      await this.purgeAnchorAndEdges(anchor);
    }
  }

  private canSkipUnchangedItem(
    existing: EvidenceItem | null,
    incomingSourcePath: string | undefined,
    hash: string,
    force: boolean,
  ): boolean {
    return (
      !force &&
      existing != null &&
      isSameCollectionSourcePath(existing.sourcePath, incomingSourcePath) &&
      existing.sourceHash === hash &&
      existing.authority === this.manifest.reviewPolicy.authorityCeiling
    );
  }

  private async prepareCleanAnchorWrite(existing: EvidenceItem | null, item: EvidenceItem): Promise<void> {
    if (!existing) return;
    if (!isSameCollectionSourcePath(existing.sourcePath, item.sourcePath)) {
      await this.purgeAnchorAndEdges(item.anchor);
      return;
    }
    if (existing.sourceHash !== item.sourceHash) {
      await this.clearDerivedArtifactsForAnchor(item.anchor);
    }
  }

  private async clearDerivedArtifactsForAnchor(anchor: string): Promise<void> {
    await this.store.runExclusive(() => {
      const db = this.store.getDb();
      const invalidateDocument = createVectorInvalidator(db, 'evidence_vectors');
      const invalidatePassage = createVectorInvalidator(db, 'passage_vectors');
      db.transaction(() => {
        if (!anchor.startsWith('thread-')) {
          const passages = db
            .prepare('SELECT passage_id AS passageId FROM evidence_passages WHERE doc_anchor = ?')
            .all(anchor) as Array<{ passageId: string }>;
          for (const passage of passages) {
            invalidatePassage(passageVectorKey(anchor, passage.passageId));
          }
          db.prepare('DELETE FROM evidence_passages WHERE doc_anchor = ?').run(anchor);
        }
        invalidateDocument(anchor);
      })();
    });
  }

  private relativeSourcePath(absFilePath: string): string | null {
    const boundRoot = resolve(this.manifest.root);
    const rel = relative(boundRoot, absFilePath);
    if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
    return rel;
  }

  private findExistingAnchorsForSourcePath(relPath: string): string[] {
    if (!relPath) return [];
    const prefix = `${this.manifest.id}:`;
    const posixRel = relPath.replaceAll('\\', '/');
    const winRel = relPath.replaceAll('/', '\\');
    const rows = this.store
      .getDb()
      .prepare('SELECT anchor FROM evidence_docs WHERE anchor LIKE ? AND source_path IN (?, ?)')
      .all(`${prefix}%`, posixRel, winRel) as Array<{ anchor: string }>;
    return rows.map((row) => row.anchor);
  }

  private async purgeAnchorAndEdges(anchor: string): Promise<void> {
    await this.store.deleteByAnchor(anchor);
    await this.deleteFrontmatterSupersedesEdges(anchor);
  }

  private async indexResults(results: ScannedEvidence[], force: boolean) {
    const now = new Date().toISOString();
    let indexed = 0;
    let skipped = 0;
    const indexedItems: EvidenceItem[] = [];
    const ownedResults: ScannedEvidence[] = [];
    const resultsByAnchor = new Map<string, ScannedEvidence[]>();
    for (const result of results) {
      const candidates = resultsByAnchor.get(result.item.anchor);
      if (candidates) candidates.push(result);
      else resultsByAnchor.set(result.item.anchor, [result]);
    }

    for (const [anchor, candidates] of resultsByAnchor) {
      const existing = await this.store.getByAnchor(anchor);
      // Keep the current owner whenever it is still eligible. A new owner must
      // be selected consistently even when filesystem traversal order changes.
      const currentOwner =
        existing && candidates.find(({ item }) => isSameCollectionSourcePath(existing.sourcePath, item.sourcePath));
      const result =
        currentOwner ??
        candidates.reduce((first, next) =>
          (next.item.sourcePath ?? '') < (first.item.sourcePath ?? '') ? next : first,
        );
      ownedResults.push(result);
      const hash = createHash('sha256').update(result.rawContent).digest('hex');

      if (this.canSkipUnchangedItem(existing, result.item.sourcePath, hash, force)) {
        skipped++;
        continue;
      }

      const item: EvidenceItem = {
        ...result.item,
        sourceHash: hash,
        updatedAt: now,
        authority: this.manifest.reviewPolicy.authorityCeiling,
      };
      await this.prepareCleanAnchorWrite(existing, item);
      await this.store.upsert([item]);
      indexedItems.push(item);
      indexed++;
    }

    await this.cleanStale(new Set(resultsByAnchor.keys()));
    return { indexed, skipped, indexedItems, ownedResults };
  }

  private async purgeCollection(): Promise<void> {
    const prefix = `${this.manifest.id}:`;
    const db = this.store.getDb();
    const rows = db.prepare('SELECT anchor FROM evidence_docs WHERE anchor LIKE ?').all(`${prefix}%`) as {
      anchor: string;
    }[];
    for (const row of rows) {
      await this.store.deleteByAnchor(row.anchor);
    }
    await this.deleteCollectionFrontmatterSupersedesEdges();
  }

  private async cleanStale(currentAnchors: Set<string>): Promise<void> {
    const prefix = `${this.manifest.id}:`;
    const db = this.store.getDb();
    const rows = db.prepare('SELECT anchor FROM evidence_docs WHERE anchor LIKE ?').all(`${prefix}%`) as {
      anchor: string;
    }[];
    for (const row of rows) {
      if (!currentAnchors.has(row.anchor)) {
        await this.store.deleteByAnchor(row.anchor);
      }
    }
  }

  private async replaceFrontmatterSupersedesEdges(results: ScannedEvidence[]): Promise<void> {
    await this.deleteCollectionFrontmatterSupersedesEdges();

    for (const result of results) {
      await this.addFrontmatterSupersedesEdges(result.item.anchor, result.rawContent);
    }
  }

  private async refreshFrontmatterSupersedesEdges(anchor: string, rawContent: string): Promise<void> {
    await this.deleteFrontmatterSupersedesEdges(anchor);
    await this.addFrontmatterSupersedesEdges(anchor, rawContent);
  }

  private async deleteCollectionFrontmatterSupersedesEdges(): Promise<void> {
    const prefix = `${this.manifest.id}:`;
    await this.store.runExclusive(() => {
      this.store
        .getDb()
        .prepare(
          "DELETE FROM edges WHERE relation = 'supersedes' AND provenance = 'frontmatter' AND from_anchor LIKE ?",
        )
        .run(`${prefix}%`);
    });
  }

  private async deleteFrontmatterSupersedesEdges(anchor: string): Promise<void> {
    await this.store.runExclusive(() => {
      this.store
        .getDb()
        .prepare("DELETE FROM edges WHERE relation = 'supersedes' AND provenance = 'frontmatter' AND from_anchor = ?")
        .run(anchor);
    });
  }

  private async addFrontmatterSupersedesEdges(fromAnchor: string, rawContent: string): Promise<void> {
    if (!rawContent) return;
    const refs = extractSupersedes(extractFrontmatter(rawContent));
    if (refs.length === 0) return;

    for (const ref of refs) {
      const toAnchor = this.collectionScopedAnchor(ref);
      if (toAnchor === fromAnchor) continue;
      await this.store.addEdge({
        fromAnchor,
        toAnchor,
        relation: 'supersedes',
        provenance: 'frontmatter',
        fromCollectionId: this.manifest.id,
        toCollectionId: this.manifest.id,
        edgeSensitivity: this.manifest.sensitivity,
      });
    }
  }

  private collectionScopedAnchor(anchor: string): string {
    const prefix = `${this.manifest.id}:`;
    return anchor.startsWith(prefix) ? anchor : `${prefix}${anchor}`;
  }
}
