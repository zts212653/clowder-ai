import type { MatterEntryView } from '@cat-cafe/shared';

export const DEFAULT_RECENT_MATTER_ENTRIES = 5;

export interface MatterEntryGroup {
  key: string;
  primary: MatterEntryView;
  entries: MatterEntryView[];
}

function entryTimestamp(entry: MatterEntryView): number | undefined {
  if (entry.recordedAt !== undefined) return entry.recordedAt;
  return 'timestamp' in entry.source ? entry.source.timestamp : undefined;
}

export function sortMatterEntriesNewestFirst(entries: readonly MatterEntryView[]): MatterEntryView[] {
  return entries
    .map((entry, index) => ({ entry, index, time: entryTimestamp(entry) }))
    .sort((a, b) => {
      if (a.time !== undefined && b.time !== undefined && a.time !== b.time) return b.time - a.time;
      return a.index - b.index;
    })
    .map((item) => item.entry);
}

function sameAuthor(left: MatterEntryView['summaryAuthor'], right: MatterEntryView['summaryAuthor']): boolean {
  return JSON.stringify(left ?? null) === JSON.stringify(right ?? null);
}

function canShareSummaryGroup(previous: MatterEntryView, candidate: MatterEntryView): boolean {
  if (!previous.summary?.trim() || previous.summary !== candidate.summary) return false;
  if (previous.status !== candidate.status) return false;
  if (previous.summaryAuthorRole !== candidate.summaryAuthorRole) return false;
  if (!sameAuthor(previous.summaryAuthor, candidate.summaryAuthor)) return false;
  return previous.recordedAt === candidate.recordedAt;
}

/**
 * Multi-source matter writes store one entry per source with the same summary and timestamp.
 * Group adjacent identical-summary entries from the same write batch so the summary renders once
 * while keeping every source link and owner action intact.
 */
export function groupMatterEntries(entries: readonly MatterEntryView[]): MatterEntryGroup[] {
  const groups: MatterEntryGroup[] = [];
  for (const entry of entries) {
    const current = groups[groups.length - 1];
    if (current && canShareSummaryGroup(current.primary, entry)) {
      current.entries.push(entry);
    } else {
      groups.push({ key: entry.entryId, primary: entry, entries: [entry] });
    }
  }
  return groups;
}

export function isLongMatterText(text: string, maxChars = 280, maxLines = 6): boolean {
  return text.length > maxChars || text.split('\n').length > maxLines;
}
