/**
 * F208: Parse family baseline lines from cat-dossier.md for the always-on L0 roster.
 *
 * Format: one fenced ```yaml block whose first line is `# structured-family-baselines`.
 * Each entry declares `{ id, label, baseline }`. Families with blank/missing `baseline`
 * or no listed teammates are omitted from the rendered roster. The entry whose id is
 * `*` speaks for the whole household, the current cat included, so it is shown even
 * when no teammate is available.
 */
import { parseDocument } from 'yaml';
import type { CatConfig } from '../types/cat.js';
import type { DossierProfileDiagnostic } from './parse-dossier-profiles.js';

export interface DossierFamilyBaseline {
  readonly id: string;
  readonly label: string;
  readonly baseline: string;
}

const FAMILY_BASELINES_CAT_ID = 'family-baselines';
/** Family id of the household-wide line, e.g. every cat at home is a tom (M130). */
const HOUSEHOLD_FAMILY_ID = '*';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeInlineText(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function parseFamilyBaselineEntry(
  entry: unknown,
  line: number,
  seenIds: Set<string>,
  diagnostics: DossierProfileDiagnostic[],
): DossierFamilyBaseline | null {
  if (!isRecord(entry)) {
    diagnostics.push({ catId: FAMILY_BASELINES_CAT_ID, reason: 'invalid_yaml', line });
    return null;
  }
  const id = typeof entry.id === 'string' ? entry.id.trim() : '';
  const label = typeof entry.label === 'string' ? normalizeInlineText(entry.label) : '';
  const hasValidBaselineType = entry.baseline === undefined || typeof entry.baseline === 'string';
  if (!id || !label || !hasValidBaselineType) {
    diagnostics.push({ catId: FAMILY_BASELINES_CAT_ID, reason: 'invalid_yaml', line });
    return null;
  }
  if (seenIds.has(id)) {
    diagnostics.push({ catId: FAMILY_BASELINES_CAT_ID, reason: 'duplicate_profile', line });
    return null;
  }
  seenIds.add(id);
  const baseline = typeof entry.baseline === 'string' ? normalizeInlineText(entry.baseline) : '';
  return baseline ? { id, label, baseline } : null;
}

function parseFamilyBaselineBlock(
  blockContent: string,
  line: number,
  seenIds: Set<string>,
  diagnostics: DossierProfileDiagnostic[],
): DossierFamilyBaseline[] {
  let parsed: unknown;
  try {
    const doc = parseDocument(blockContent);
    if (doc.errors.length > 0) {
      diagnostics.push({ catId: FAMILY_BASELINES_CAT_ID, reason: 'invalid_yaml', line });
      return [];
    }
    parsed = doc.toJS();
  } catch {
    diagnostics.push({ catId: FAMILY_BASELINES_CAT_ID, reason: 'invalid_yaml', line });
    return [];
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.families)) {
    diagnostics.push({ catId: FAMILY_BASELINES_CAT_ID, reason: 'invalid_yaml', line });
    return [];
  }
  const baselines: DossierFamilyBaseline[] = [];
  for (const entry of parsed.families) {
    const item = parseFamilyBaselineEntry(entry, line, seenIds, diagnostics);
    if (item) baselines.push(item);
  }
  return baselines;
}

/**
 * Parse `# structured-family-baselines` YAML block(s) from dossier markdown.
 * Returns only entries with non-empty `baseline`, preserving declared order.
 */
export function parseDossierFamilyBaselinesWithDiagnostics(markdownContent: string): {
  familyBaselines: DossierFamilyBaseline[];
  diagnostics: DossierProfileDiagnostic[];
} {
  const familyBaselines: DossierFamilyBaseline[] = [];
  const diagnostics: DossierProfileDiagnostic[] = [];
  const seenIds = new Set<string>();
  let seenBlock = false;

  const yamlBlockPattern = /^([ \t]*)```yaml\r?\n([\s\S]*?)(^\1```[ \t]*\r?$|(?![\s\S]))/gm;
  for (const match of markdownContent.matchAll(yamlBlockPattern)) {
    const blockContent = match[2].trim();
    const markerMatch = blockContent.match(/^# structured-family-baselines[ \t]*$/m);
    if (!markerMatch) continue;

    const markerOffset = match.index + match[0].indexOf(markerMatch[0]);
    const line = markdownContent.slice(0, markerOffset).split('\n').length;
    if (!match[3]) {
      diagnostics.push({ catId: FAMILY_BASELINES_CAT_ID, reason: 'unclosed_block', line });
      continue;
    }
    if (seenBlock) {
      diagnostics.push({ catId: FAMILY_BASELINES_CAT_ID, reason: 'duplicate_profile', line });
      continue;
    }
    seenBlock = true;
    familyBaselines.push(...parseFamilyBaselineBlock(blockContent, line, seenIds, diagnostics));
  }

  return { familyBaselines, diagnostics };
}

export function parseDossierFamilyBaselines(markdownContent: string): DossierFamilyBaseline[] {
  return parseDossierFamilyBaselinesWithDiagnostics(markdownContent).familyBaselines;
}

/**
 * Format one compact baseline line per family that has both a non-empty baseline
 * and at least one listed teammate (matched by breedId or displayName prefix).
 * The household entry (`HOUSEHOLD_FAMILY_ID`) is always shown, even for an empty roster.
 */
export function formatDossierFamilyBaselineLines(
  teammates: readonly Pick<CatConfig, 'breedId' | 'displayName'>[],
  familyBaselines: readonly DossierFamilyBaseline[],
): string[] {
  if (familyBaselines.length === 0) return [];
  const lines: string[] = [];
  for (const family of familyBaselines) {
    const label = normalizeInlineText(family.label);
    const baseline = normalizeInlineText(family.baseline);
    if (!label || !baseline) continue;
    const hasMember =
      family.id === HOUSEHOLD_FAMILY_ID ||
      teammates.some(
        (member) =>
          member.breedId === family.id ||
          (typeof member.displayName === 'string' && member.displayName.trim().startsWith(label)),
      );
    if (!hasMember) continue;
    lines.push(`- ${label}：${baseline}`);
  }
  return lines;
}
