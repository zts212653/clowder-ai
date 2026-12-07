// F102: IMaterializationService — approved marker → .md file → trigger reindex
// Phase A: basic skeleton; Phase B: full .md patch + git commit

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type {
  EvidenceKind,
  IMarkerQueue,
  IMaterializationService,
  MaterializeIndexBuilder,
  MaterializeOptions,
  MaterializeResult,
} from './interfaces.js';
import { EVIDENCE_KINDS } from './interfaces.js';

const KIND_TO_DIR: Omit<Record<EvidenceKind, string>, 'diary'> = {
  feature: 'features',
  decision: 'decisions',
  architecture: 'architecture',
  plan: 'plans',
  session: 'evidence',
  lesson: 'lessons',
  thread: 'evidence',
  discussion: 'discussions',
  research: 'research',
  'pack-knowledge': 'pack-knowledge',
};

function isOutputDeclinedByScanner(
  updateResult: Awaited<ReturnType<MaterializeIndexBuilder['incrementalUpdate']>>,
  resolvedOutput: string,
): updateResult is { indexedPaths: string[]; declinedPaths: string[] } {
  return (
    updateResult != null &&
    typeof updateResult === 'object' &&
    Array.isArray(updateResult.indexedPaths) &&
    !updateResult.indexedPaths.some((indexedPath) => resolve(indexedPath) === resolvedOutput)
  );
}

function resolveMaterializationKind(value: unknown): Exclude<EvidenceKind, 'diary'> {
  if (typeof value !== 'string' || !EVIDENCE_KINDS.includes(value as EvidenceKind)) {
    throw new Error(`Invalid targetKind: ${String(value)}`);
  }
  if (value === 'diary') {
    throw new Error('Diary evidence comes from the private product store and cannot be materialized into docs');
  }
  return value as Exclude<EvidenceKind, 'diary'>;
}

export class MaterializationService implements IMaterializationService {
  constructor(
    private readonly markerQueue: IMarkerQueue,
    private readonly docsRoot: string,
    private readonly indexBuilder?: MaterializeIndexBuilder,
  ) {}

  isDefaultTargetRoot(targetRoot: string): boolean {
    try {
      return realpathSync(targetRoot) === realpathSync(this.docsRoot);
    } catch {
      return false;
    }
  }

  async canMaterialize(markerId: string): Promise<boolean> {
    const markers = await this.markerQueue.list();
    const marker = markers.find((m) => m.id === markerId);
    return marker?.status === 'approved';
  }

  async materialize(markerId: string, options?: MaterializeOptions): Promise<MaterializeResult> {
    const markers = await this.markerQueue.list();
    const marker = markers.find((m) => m.id === markerId);
    if (!marker) throw new Error(`Marker not found: ${markerId}`);
    if (marker.status !== 'approved') {
      throw new Error(`Marker ${markerId} not approved (status: ${marker.status})`);
    }

    // Validate and determine output path based on targetKind
    const kind = resolveMaterializationKind(marker.targetKind ?? 'lesson');
    const anchor = `${kind}-${markerId}`;
    const subDir = KIND_TO_DIR[kind];
    const root = options?.targetRoot ?? this.docsRoot;
    const dir = join(root, subDir);
    mkdirSync(dir, { recursive: true });

    // Conflict handling: append -N suffix if file already exists
    let outputPath = join(dir, `${anchor}.md`);
    if (existsSync(outputPath)) {
      let n = 2;
      while (existsSync(join(dir, `${anchor}-${n}.md`))) n++;
      outputPath = join(dir, `${anchor}-${n}.md`);
    }

    // Write .md file with frontmatter
    const frontmatter = [
      '---',
      `anchor: ${anchor}`,
      `doc_kind: ${kind}`,
      `materialized_from: ${markerId}`,
      `created: ${new Date().toISOString().split('T')[0]}`,
    ];
    if (marker.targetCollectionId) frontmatter.push(`target_collection: ${marker.targetCollectionId}`);
    if (marker.sourceCollectionId) frontmatter.push(`source_collection: ${marker.sourceCollectionId}`);
    frontmatter.push('---');
    const md = [...frontmatter, '', marker.content, ''].join('\n');
    writeFileSync(outputPath, md);

    // Git commit the materialized file — OPT-IN only (default off). Auto-committing
    // onto the current branch (e.g. runtime/main-sync) silently diverges it and
    // breaks the next ff-only sync; callers must opt in explicitly.
    const committed = options?.commit === true ? this.commitFile(outputPath, anchor) : false;

    // Trigger reindex: use override if provided, null = skip, undefined = default
    const effectiveBuilder = options?.indexBuilder === undefined ? this.indexBuilder : options.indexBuilder;
    const { reindexed, reindexError } = effectiveBuilder
      ? await this.reindexMaterializedFile(effectiveBuilder, markerId, outputPath)
      : { reindexed: false, reindexError: undefined };

    // Transition marker to materialized
    await this.markerQueue.transition(markerId, 'materialized');

    return {
      markerId,
      outputPath,
      anchor,
      committed,
      reindexed,
      ...(reindexError ? { reindexError } : {}),
    };
  }

  private async reindexMaterializedFile(
    builder: MaterializeIndexBuilder,
    markerId: string,
    outputPath: string,
  ): Promise<{ reindexed: boolean; reindexError?: string }> {
    try {
      const resolvedOutput = resolve(outputPath);
      const updateResult = await builder.incrementalUpdate([outputPath]);
      if (isOutputDeclinedByScanner(updateResult, resolvedOutput)) {
        const reindexError = `Scanner declined materialized document: ${outputPath}`;
        console.warn('[memory] materialize document declined by scanner', {
          markerId,
          outputPath,
          declinedPaths: updateResult.declinedPaths,
        });
        return { reindexed: false, reindexError };
      }
      return { reindexed: true };
    } catch (err) {
      const reindexError = err instanceof Error ? err.message : String(err);
      console.warn('[memory] materialize incrementalUpdate failed', {
        markerId,
        outputPath,
        error: reindexError,
      });
      return { reindexed: false, reindexError };
    }
  }

  /** Git-commit a materialized file (opt-in). Returns false if not in a repo or the commit fails. */
  private commitFile(outputPath: string, anchor: string): boolean {
    try {
      const cwd = dirname(outputPath);
      execFileSync('git', ['add', outputPath], { cwd, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', `materialize: ${anchor}`], { cwd, stdio: 'pipe' });
      return true;
    } catch {
      // Not in a git repo or commit failed — continue gracefully
      return false;
    }
  }
}
