// F186 Phase B: Level 0 scanner — indexes any markdown directory without structure assumptions

import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { matchGlob } from './CatCafeScanner.js';
import type { RepoScanner, ScannedEvidence } from './interfaces.js';
import { isMarkdownSeparator, stripYamlFrontmatter } from './MarkdownPassageIndexer.js';

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.hg',
  '.svn',
  'dist',
  'build',
  'out',
  '.next',
  '.nuxt',
  '__pycache__',
  '.tox',
  'target',
  'vendor',
  '.claude',
  '.obsidian',
  '.worktrees',
  '.vscode',
  '.idea',
  'coverage',
  '.cache',
  '.turbo',
  'tmp',
  '.tmp',
  '.output',
  'venv',
  '.venv',
  'env',
  '.env',
]);

const MAX_DEPTH = 10;

export class FlatScanner implements RepoScanner {
  constructor(
    protected readonly collectionId: string,
    protected readonly exclude?: string[],
  ) {}

  discover(root: string): ScannedEvidence[] {
    const results: ScannedEvidence[] = [];
    const boundRoot = resolve(root);
    this.walkDir(boundRoot, boundRoot, results, 0);
    return results;
  }

  parseSingle(filePath: string, root: string): ScannedEvidence | null {
    const boundRoot = resolve(root);
    const file = resolve(filePath);
    const rel = relativeWithinRoot(boundRoot, file);
    if (!rel || !file.endsWith('.md') || this.isExcluded(rel)) return null;
    if (!this.hasScannableAncestors(file, boundRoot)) return null;
    return this.parseFile(file, boundRoot);
  }

  private hasScannableAncestors(file: string, boundRoot: string): boolean {
    try {
      // Match walkDir: neither a linked file nor a linked/skipped/excluded/nested-git ancestor belongs to this scan.
      if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) return false;
      let depth = 0;
      for (let dir = dirname(file); relative(boundRoot, dir) !== ''; dir = dirname(dir)) {
        depth++;
        if (depth > MAX_DEPTH || !this.isScannableAncestorDir(dir, boundRoot)) return false;
      }
      return true;
    } catch {
      // Stale or unreadable paths must not abort the remaining incremental batch.
      return false;
    }
  }

  private isScannableAncestorDir(dir: string, boundRoot: string): boolean {
    if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return false;
    if (SKIP_DIRS.has(basename(dir))) return false;
    if (this.isExcluded(relative(boundRoot, dir))) return false;
    return !isGitRepositoryRoot(dir);
  }

  protected walkDir(dir: string, root: string, results: ScannedEvidence[], depth: number): void {
    if (depth > MAX_DEPTH) return;
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }

    for (const entry of entries) {
      const fullPath = join(dir, entry);
      try {
        const stat = lstatSync(fullPath);
        if (stat.isSymbolicLink()) continue;
        if (stat.isDirectory()) {
          if (SKIP_DIRS.has(entry)) continue;
          if (this.isExcluded(relative(root, fullPath))) continue;
          // Nested repositories own separate collections. The explicitly bound root is still scanned.
          if (isGitRepositoryRoot(fullPath)) continue;
          this.walkDir(fullPath, root, results, depth + 1);
        } else if (stat.isFile() && entry.endsWith('.md')) {
          if (this.isExcluded(relative(root, fullPath))) continue;
          const evidence = this.parseFile(fullPath, root);
          if (evidence) results.push(evidence);
        }
      } catch {
        /* skip inaccessible */
      }
    }
  }

  protected parseFile(filePath: string, root: string): ScannedEvidence | null {
    let content: string;
    try {
      content = readFileSync(filePath, 'utf-8');
    } catch {
      return null;
    }

    const rel = relative(root, filePath);
    const stem = basename(filePath, '.md');
    const anchor = `${this.collectionId}:doc/${rel.replace(/\.md$/, '')}`;
    const title = extractTitle(content) ?? stem;
    const summary = extractSummary(content);
    const keywords = extractSectionKeywords(content);

    return {
      item: {
        anchor,
        kind: 'research',
        status: 'active',
        title,
        sourcePath: rel,
        updatedAt: new Date().toISOString(),
        ...(summary ? { summary } : {}),
        ...(keywords.length > 0 ? { keywords } : {}),
      },
      provenance: { tier: 'derived', source: rel },
      rawContent: content,
      passages: [],
    };
  }

  private isExcluded(relPath: string): boolean {
    if (!this.exclude?.length) return false;
    const globPath = relPath.replaceAll(sep, '/');
    return this.exclude.some((pattern) => matchGlob(pattern, globPath));
  }
}

function isGitRepositoryRoot(dir: string): boolean {
  const gitPath = join(dir, '.git');
  const stat = lstatSync(gitPath, { throwIfNoEntry: false });
  if (stat?.isDirectory()) return true;
  // A symlink or an arbitrary file named .git is not proof of a repository boundary.
  if (!stat?.isFile()) return false;
  const marker = /^gitdir: ([^\r\n]+)\r?\n?$/.exec(readFileSync(gitPath, 'utf-8'));
  return Boolean(marker?.[1].trim());
}

function relativeWithinRoot(boundRoot: string, file: string): string | null {
  const rel = relative(boundRoot, file);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
  return rel;
}

function normalizeLineEndings(content: string): string {
  return content.replace(/\r\n?/g, '\n');
}

function extractTitle(content: string): string | null {
  const body = stripYamlFrontmatter(normalizeLineEndings(content));
  return body.match(/^#\s+(.+)$/m)?.[1]?.trim() ?? null;
}

function isPureWikiLinkNavigation(text: string): boolean {
  if (!text.includes('[[')) return false;
  const remainder = text.replace(/\[\[[^\]\n]+\]\]/g, '').replace(/[\s·|•/\\,、\-–—]+/g, '');
  return remainder.length === 0;
}

type SummaryFence = { char: '`' | '~'; length: number } | null;

function advanceSummaryFence(
  rawLine: string,
  activeFence: SummaryFence,
): { fence: SummaryFence; isFenceLine: boolean } {
  const fenceMatch = rawLine.match(/^\s{0,3}([`~]{3,})(.*)$/);
  const marker = fenceMatch?.[1];
  if (!marker) return { fence: activeFence, isFenceLine: false };
  const char = marker[0] as '`' | '~';
  const suffix = fenceMatch[2] ?? '';
  if (activeFence == null) return { fence: { char, length: marker.length }, isFenceLine: true };
  if (activeFence.char === char && marker.length >= activeFence.length && suffix.trim() === '') {
    return { fence: null, isFenceLine: true };
  }
  return { fence: activeFence, isFenceLine: false };
}

function isSummaryBoundaryLine(trimmed: string): boolean {
  return !trimmed || isMarkdownSeparator(trimmed) || isPureWikiLinkNavigation(trimmed) || trimmed.startsWith('#');
}

function isSkippedSummaryBlockStart(trimmed: string): boolean {
  return trimmed.startsWith('>') || trimmed.startsWith('|');
}

function extractSummary(content: string): string | null {
  const afterTitle = stripYamlFrontmatter(normalizeLineEndings(content)).replace(/^#.*$/m, '');
  const paragraphs: string[] = [];
  let buffer: string[] = [];
  let activeFence: SummaryFence = null;
  let inSkippedBlock = false;

  const flush = () => {
    if (buffer.length === 0) return;
    const joined = buffer.join(' ').replace(/\s+/g, ' ').trim();
    buffer = [];
    if (joined) paragraphs.push(joined);
  };

  for (const rawLine of afterTitle.split('\n')) {
    const fenceStep = advanceSummaryFence(rawLine, activeFence);
    if (fenceStep.isFenceLine) {
      flush();
      inSkippedBlock = false;
      activeFence = fenceStep.fence;
      continue;
    }
    if (activeFence != null) continue;

    const trimmed = rawLine.trim();
    if (isSummaryBoundaryLine(trimmed)) {
      flush();
      inSkippedBlock = false;
      continue;
    }
    if (isSkippedSummaryBlockStart(trimmed)) {
      flush();
      inSkippedBlock = true;
      continue;
    }
    if (!inSkippedBlock) buffer.push(trimmed);
  }
  flush();

  const first = paragraphs[0];
  if (!first) return null;
  return first.length > 300 ? `${first.slice(0, 297)}...` : first;
}

function extractSectionKeywords(content: string): string[] {
  const keywords: string[] = [];
  let inFence = false;
  for (const line of content.split(/\r?\n/)) {
    if (/^\s{0,3}[`~]{3,}/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const heading = line.match(/^##+\s+(.+)$/)?.[1]?.trim();
    if (heading && heading.length <= 80) keywords.push(heading);
  }
  return keywords;
}
