import { readFile, writeFile } from 'node:fs/promises';
import type { SignalArticle } from '@cat-cafe/shared';
import { SignalArticleSchema, SignalArticleStatusSchema } from '@cat-cafe/shared';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import type { InboxRecord } from './inbox-records.js';

export interface SignalArticleDetail extends SignalArticle {
  readonly content: string;
  /** The original page's full text has been fetched (enrich ran); before that the content is the feed summary. */
  readonly enriched?: boolean;
}

export interface ParsedArticleDocument {
  readonly article: SignalArticle;
  readonly content: string;
  readonly frontmatter: Record<string, unknown>;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function pickString(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value !== 'string') continue;
    const normalized = value.trim();
    if (normalized.length > 0) {
      return normalized;
    }
  }
  return undefined;
}

function toStringArray(value: unknown): readonly string[] {
  if (!Array.isArray(value)) {
    return [];
  }

  const results: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const normalized = item.trim();
    if (normalized.length > 0) {
      results.push(normalized);
    }
  }

  return results;
}

const VALUE_START_PREFIXES = new Set([':', '[', ',', '-']);

function scanDoubleQuotedScalar(
  yamlText: string,
  startIndex: number,
): { readonly chunk: string; readonly endIndex: number; readonly closed: boolean } {
  let chunk = '"';
  let escaped = false;

  for (let i = startIndex + 1; i < yamlText.length; i += 1) {
    const ch = yamlText[i];
    if (escaped) {
      chunk += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      chunk += ch;
      escaped = true;
      continue;
    }
    if (ch === '"') {
      return { chunk: `${chunk}"`, endIndex: i, closed: true };
    }
    chunk += ch === '\r' ? '\\r' : ch === '\n' ? '\\n' : ch;
  }

  return { chunk, endIndex: yamlText.length - 1, closed: false };
}

function findFrontmatterEndIndex(normalizedMarkdown: string): number {
  let lastNonSpace = '';

  for (let i = 4; i < normalizedMarkdown.length; i += 1) {
    if (
      normalizedMarkdown.startsWith('\n---\n', i) ||
      (normalizedMarkdown.startsWith('\n---', i) && i + 4 === normalizedMarkdown.length)
    ) {
      return i;
    }
    const ch = normalizedMarkdown[i];
    if (ch === '"' && VALUE_START_PREFIXES.has(lastNonSpace)) {
      const scanned = scanDoubleQuotedScalar(normalizedMarkdown, i);
      if (!scanned.closed) {
        break;
      }
      i = scanned.endIndex;
      lastNonSpace = '"';
      continue;
    }
    if (ch !== ' ' && ch !== '\t') {
      lastNonSpace = ch;
    }
  }

  return normalizedMarkdown.indexOf('\n---\n', 4);
}

function repairUnescapedDoubleQuotedNewlines(yamlText: string): string {
  let result = '';
  let lastNonSpace = '';

  for (let i = 0; i < yamlText.length; i += 1) {
    const ch = yamlText[i];
    if (ch === '"' && VALUE_START_PREFIXES.has(lastNonSpace)) {
      const scanned = scanDoubleQuotedScalar(yamlText, i);
      result += scanned.chunk;
      i = scanned.endIndex;
      lastNonSpace = '"';
      continue;
    }

    result += ch;
    if (ch !== ' ' && ch !== '\t') {
      lastNonSpace = ch;
    }
  }

  return result;
}

function parseFrontmatterYaml(yamlText: string): unknown {
  try {
    return parseYaml(yamlText) as unknown;
  } catch (error) {
    const repaired = repairUnescapedDoubleQuotedNewlines(yamlText);
    if (repaired === yamlText) {
      throw error;
    }
    return parseYaml(repaired) as unknown;
  }
}

function parseFrontmatter(rawMarkdown: string): {
  readonly frontmatter: Record<string, unknown>;
  readonly content: string;
} {
  const normalized = rawMarkdown.replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) {
    return {
      frontmatter: {},
      content: rawMarkdown,
    };
  }

  const endIndex = findFrontmatterEndIndex(normalized);
  if (endIndex === -1) {
    return {
      frontmatter: {},
      content: rawMarkdown,
    };
  }

  const yamlText = normalized.slice(4, endIndex);
  const parsed = parseFrontmatterYaml(yamlText);
  const contentStart = normalized.startsWith('\n---\n', endIndex) ? endIndex + 5 : endIndex + 4;

  return {
    frontmatter: asRecord(parsed) ?? {},
    content: normalized.slice(contentStart),
  };
}

function toSignalArticle(record: InboxRecord, frontmatter: Record<string, unknown>): SignalArticle {
  const statusCandidate = pickString(frontmatter, ['status']) ?? 'inbox';
  const statusResult = SignalArticleStatusSchema.safeParse(statusCandidate);
  const status = statusResult.success ? statusResult.data : 'inbox';
  const summary = pickString(frontmatter, ['summary']);

  const note = pickString(frontmatter, ['note']);
  const deletedAt = pickString(frontmatter, ['deletedAt']);

  return SignalArticleSchema.parse({
    id: pickString(frontmatter, ['id']) ?? record.id,
    title: pickString(frontmatter, ['title']) ?? record.title,
    url: pickString(frontmatter, ['url']) ?? record.url,
    source: pickString(frontmatter, ['source']) ?? record.source,
    tier: typeof frontmatter.tier === 'number' ? frontmatter.tier : record.tier,
    publishedAt: pickString(frontmatter, ['publishedAt']) ?? record.fetchedAt,
    fetchedAt: pickString(frontmatter, ['fetchedAt']) ?? record.fetchedAt,
    status,
    tags: toStringArray(frontmatter.tags),
    ...(summary ? { summary } : {}),
    ...(note ? { note } : {}),
    ...(deletedAt ? { deletedAt } : {}),
    filePath: record.filePath,
  }) as SignalArticle;
}

export async function readArticleDocument(record: InboxRecord): Promise<ParsedArticleDocument> {
  const raw = await readFile(record.filePath, 'utf-8');
  const parsed = parseFrontmatter(raw);
  const article = toSignalArticle(record, parsed.frontmatter);

  return {
    article,
    content: parsed.content.trim(),
    frontmatter: parsed.frontmatter,
  };
}

export function toUpdatedFrontmatter(
  previousFrontmatter: Record<string, unknown>,
  article: SignalArticle,
): Record<string, unknown> {
  const { summary: _prevSummary, note: _prevNote, deletedAt: _prevDeleted, ...base } = previousFrontmatter;
  return {
    ...base,
    id: article.id,
    title: article.title,
    url: article.url,
    source: article.source,
    tier: article.tier,
    publishedAt: article.publishedAt,
    fetchedAt: article.fetchedAt,
    status: article.status,
    tags: article.tags,
    ...(article.summary ? { summary: article.summary } : {}),
    ...(article.note ? { note: article.note } : {}),
    ...(article.deletedAt ? { deletedAt: article.deletedAt } : {}),
  };
}

export async function writeArticleDocument(options: {
  readonly filePath: string;
  readonly frontmatter: Record<string, unknown>;
  readonly content: string;
}): Promise<void> {
  const raw = `---\n${stringifyYaml(options.frontmatter)}---\n${options.content.startsWith('\n') ? options.content : `\n${options.content}`}`;
  await writeFile(options.filePath, raw, 'utf-8');
}
