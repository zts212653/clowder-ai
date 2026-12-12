import { existsSync, readdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { deploymentDefaults } from '@cat-cafe/shared';
import { parse as parseYaml } from 'yaml';
import { findMonorepoRoot } from '../utils/monorepo-root.js';

interface RoadmapFeatureRow {
  id: string;
  name: string;
  status: string;
  owner: string;
  link?: string;
}

function parseTableCells(line: string): string[] {
  const normalized = line.trim();
  if (!normalized.startsWith('|')) return [];
  const body = normalized.endsWith('|') ? normalized.slice(1, -1) : normalized.slice(1);
  return body.split('|').map((cell) => cell.trim());
}

function isSeparatorRow(cells: string[]): boolean {
  return cells.every((cell) => /^:?-{3,}:?$/.test(cell));
}

function extractLink(linkCell: string): string | undefined {
  const match = linkCell.match(/\[[^\]]+\]\(([^)]+)\)/);
  return match?.[1]?.trim() || undefined;
}

function parseActiveFeaturesFromBacklog(
  markdown: string,
  documentPath = deploymentDefaults.roadmapPath,
): RoadmapFeatureRow[] {
  const lines = markdown.split(/\r?\n/);
  const requiredColumns = ['id', '名称', 'status', 'owner'];
  const headerIndex = lines.findIndex((line) => {
    if (!line.trim().startsWith('|')) return false;
    const cells = parseTableCells(line);
    const lowerCells = cells.map((c) => c.trim().toLowerCase());
    return requiredColumns.every((col) => lowerCells.includes(col));
  });
  if (headerIndex < 0) {
    throw new Error(`${basename(documentPath)} missing required columns: ${requiredColumns.join(', ')}.`);
  }
  const headerCells = parseTableCells(lines[headerIndex]!);
  const colIndex = new Map<string, number>();
  for (const [i, cell] of headerCells.entries()) colIndex.set(cell.trim().toLowerCase(), i);
  const idCol = colIndex.get('id')!;
  const nameCol = colIndex.get('名称')!;
  const statusCol = colIndex.get('status')!;
  const ownerCol = colIndex.get('owner')!;
  const linkCol = colIndex.get('link');
  const rows: RoadmapFeatureRow[] = [];
  const seen = new Set<string>();
  for (let index = headerIndex + 1; index < lines.length; index += 1) {
    const line = lines[index]?.trim() ?? '';
    if (line.length === 0) continue;
    if (!line.startsWith('|')) break;
    const cells = parseTableCells(line);
    if (cells.length < requiredColumns.length || isSeparatorRow(cells)) continue;
    const id = cells[idCol]?.trim().toUpperCase() ?? '';
    if (!/^F\d{3}$/.test(id) || seen.has(id)) continue;
    seen.add(id);
    const link = linkCol != null ? extractLink(cells[linkCol] ?? '') : undefined;
    rows.push({
      id,
      name: cells[nameCol]?.trim() ?? '',
      status: cells[statusCol]?.trim() ?? 'idea',
      owner: cells[ownerCol]?.trim() ?? '三猫',
      ...(link ? { link } : {}),
    });
  }
  return rows;
}

export interface FeatIndexEntry {
  featId: string;
  name: string;
  status: string;
  owner?: string;
  keyDecisions?: string[];
}

interface FeatureDocEntry {
  featId: string;
  name?: string;
  status?: string;
  owner?: string;
  keyDecisions?: string[];
}

function normalizeFeatId(value: string): string {
  return value.trim().toUpperCase();
}

function isFeatId(value: string): boolean {
  return /^F\d{3}$/.test(value);
}

function extractFrontmatter(content: string): { frontmatter: Record<string, unknown>; body: string } {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!match) return { frontmatter: {}, body: content };
  try {
    const parsed = parseYaml(match[1] ?? '');
    const frontmatter = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
    return { frontmatter, body: content.slice((match[0] ?? '').length) };
  } catch {
    return { frontmatter: {}, body: content };
  }
}

function pickString(obj: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  }
  return undefined;
}

function extractHeadingTitle(body: string): string | undefined {
  const heading = body.match(/^#\s+(.+)$/m)?.[1]?.trim();
  if (!heading) return undefined;
  return heading.replace(/^F\d{3}\s*:\s*/i, '').trim();
}

function extractQuotedMetadataField(body: string, field: 'Status' | 'Owner'): string | undefined {
  const match = body.match(new RegExp(`^>\\s*.*?\\*\\*${field}\\*\\*:\\s*([^|\\n]+)`, 'im'))?.[1]?.trim();
  if (!match) return undefined;
  return match.replace(/^`|`$/g, '').trim();
}

function extractStatusFromBody(body: string): string | undefined {
  return extractQuotedMetadataField(body, 'Status');
}

function extractOwnerFromBody(body: string): string | undefined {
  return extractQuotedMetadataField(body, 'Owner');
}

function extractFeatureIds(frontmatter: Record<string, unknown>, fallbackFileName: string): string[] {
  const ids: string[] = [];
  const raw = frontmatter.feature_ids;
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item !== 'string') continue;
      const normalized = normalizeFeatId(item);
      if (isFeatId(normalized)) ids.push(normalized);
    }
  }

  if (ids.length > 0) return ids;

  const fallback = normalizeFeatId(fallbackFileName.match(/(F\d{3})/)?.[1] ?? '');
  if (isFeatId(fallback)) return [fallback];
  return [];
}

function extractKeyDecisions(frontmatter: Record<string, unknown>): string[] | undefined {
  const value = frontmatter.keyDecisions;
  if (!Array.isArray(value)) return undefined;
  const decisions = value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
  return decisions.length > 0 ? decisions : undefined;
}

async function readFeatureDocEntries(featuresDir: string): Promise<FeatureDocEntry[]> {
  if (!existsSync(featuresDir)) return [];
  let fileNames: string[] = [];
  try {
    fileNames = readdirSync(featuresDir).filter((name) => /\.md$/i.test(name));
  } catch {
    return [];
  }

  const entries: FeatureDocEntry[] = [];
  for (const fileName of fileNames) {
    const filePath = join(featuresDir, fileName);
    let raw: string;
    try {
      raw = await readFile(filePath, 'utf-8');
    } catch {
      continue;
    }
    const { frontmatter, body } = extractFrontmatter(raw);
    const featureIds = extractFeatureIds(frontmatter, fileName);
    if (featureIds.length === 0) continue;

    const name = pickString(frontmatter, ['name', 'title']) ?? extractHeadingTitle(body);
    const status = pickString(frontmatter, ['status']) ?? extractStatusFromBody(body);
    const owner = pickString(frontmatter, ['owner']) ?? extractOwnerFromBody(body);
    const keyDecisions = extractKeyDecisions(frontmatter);

    for (const featId of featureIds) {
      entries.push({
        featId,
        ...(name ? { name } : {}),
        ...(status ? { status } : {}),
        ...(owner ? { owner } : {}),
        ...(keyDecisions ? { keyDecisions } : {}),
      });
    }
  }

  return entries;
}

function toSortedEntries(entries: FeatIndexEntry[]): FeatIndexEntry[] {
  return entries.sort((a, b) => {
    const left = Number.parseInt(a.featId.slice(1), 10);
    const right = Number.parseInt(b.featId.slice(1), 10);
    return left - right;
  });
}

export async function readFeatIndexEntries(): Promise<FeatIndexEntry[]> {
  const root = findMonorepoRoot();
  const featuresDir = join(root, 'docs', 'features');
  const backlogPath = join(root, deploymentDefaults.roadmapPath);

  const docEntries = await readFeatureDocEntries(featuresDir);
  const map = new Map<string, FeatureDocEntry>();
  for (const entry of docEntries) {
    map.set(entry.featId, {
      featId: entry.featId,
      ...(entry.name ? { name: entry.name } : {}),
      ...(entry.status ? { status: entry.status } : {}),
      ...(entry.owner ? { owner: entry.owner } : {}),
      ...(entry.keyDecisions ? { keyDecisions: entry.keyDecisions } : {}),
    });
  }

  if (existsSync(backlogPath)) {
    try {
      const backlog = await readFile(backlogPath, 'utf-8');
      const backlogRows = parseActiveFeaturesFromBacklog(backlog, deploymentDefaults.roadmapPath);
      for (const row of backlogRows) {
        const current = map.get(row.id);
        if (!current) {
          map.set(row.id, {
            featId: row.id,
            name: row.name,
            status: row.status,
            owner: row.owner,
          });
          continue;
        }

        map.set(row.id, {
          featId: row.id,
          ...(current.name ? { name: current.name } : { name: row.name }),
          ...(current.status ? { status: current.status } : { status: row.status }),
          ...(current.owner ? { owner: current.owner } : { owner: row.owner }),
          ...(current.keyDecisions ? { keyDecisions: current.keyDecisions } : {}),
        });
      }
    } catch {
      // Ignore an unreadable configured roadmap and keep feature-doc-only entries.
    }
  }

  const merged: FeatIndexEntry[] = [];
  for (const [featId, entry] of map.entries()) {
    merged.push({
      featId,
      name: entry.name ?? featId,
      status: entry.status ?? 'spec',
      ...(entry.owner ? { owner: entry.owner } : {}),
      ...(entry.keyDecisions ? { keyDecisions: entry.keyDecisions } : {}),
    });
  }

  return toSortedEntries(merged);
}
