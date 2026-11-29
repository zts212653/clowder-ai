'use client';
import type { MatterWriteRef, MatterWriteSnapshot } from '@cat-cafe/shared';
import Link from 'next/link';
import { useRef, useState } from 'react';
import { useRereadOnMemoryChange } from '@/hooks/use-memory-change-reread';
import { useCatData } from '@/hooks/useCatData';
import {
  CollapsibleMatterText,
  MatterEntryGroupContent,
  MatterSummaryAuthor,
  useClampedElementsOverflow,
} from '../memory/page/MatterEntryContent';
import { MemoryWatcherAuthor } from '../memory/page/MemoryAuthorBadge';
import { groupMatterEntries, isLongMatterText } from '../memory/page/matter-entry-groups';
import { formatMemoryDate, useMemoryRead } from '../memory/page/use-memory-read';
import { useShellCopy } from '../shell/shell-copy';
import { matterWriteDiff } from './matter-write-diff';
import { memoryGroupCopy } from './memory-group.shell-copy';

const WRITE_PREVIEW_MAX_CHARS = 220;
const WRITE_PREVIEW_MAX_LINES = 4;
const MAX_COLLAPSED_SOURCES = 4;

/** The original write receipt owns fixed content. Every read still rechecks the canonical page's permissions. */
export function MemoryGroupMatterWrite({
  matterId,
  writeRef,
  threadId,
}: {
  matterId: string;
  writeRef: MatterWriteRef;
  threadId?: string;
}) {
  const t = useShellCopy(memoryGroupCopy);
  const { getCatById } = useCatData();
  const [expanded, setExpanded] = useState(false);
  const writeBodyRef = useRef<HTMLDivElement | null>(null);
  const params = new URLSearchParams({ actorKey: writeRef.actorKey, requestId: writeRef.requestId });
  const read = useMemoryRead<MatterWriteSnapshot>(
    `/api/memory/matters/${encodeURIComponent(matterId)}/write-receipt?${params}`,
  );
  useRereadOnMemoryChange({ matterId }, read.retry);
  const saved = read.data;
  const description = saved?.descriptionChange;
  const showDescription = Boolean(
    saved &&
      description &&
      !(saved.operation === 'create' && saved.entries.some((entry) => entry.summary === description.after)),
  );
  const diff = description ? matterWriteDiff(description.before, description.after) : undefined;
  const entryGroups = saved ? groupMatterEntries(saved.entries) : [];
  const isLong = (value?: string) =>
    Boolean(value && isLongMatterText(value, WRITE_PREVIEW_MAX_CHARS, WRITE_PREVIEW_MAX_LINES));
  const fallbackTextLong =
    Boolean(showDescription && diff && (isLong(diff.removed) || isLong(diff.added))) ||
    entryGroups.some(
      (group) =>
        isLong(group.primary.summary) || (!group.primary.summary && group.entries.some((entry) => isLong(entry.quote))),
    );
  const textOverflowing = useClampedElementsOverflow(
    writeBodyRef,
    Boolean(saved) && !expanded,
    fallbackTextLong,
    saved ? `${saved.matter.revision}:${saved.recordedAt}` : 'loading',
    '[data-matter-clamped-text="true"]',
  );
  const href = `/memory?matter=${encodeURIComponent(matterId)}${threadId ? `&from=${encodeURIComponent(threadId)}` : ''}`;
  const retry = (
    <button type="button" className="shell-focusable text-cafe-accent underline" onClick={read.retry}>
      {t.reread}
    </button>
  );
  if (read.loading) return <p role="status">{t.readingRecord}</p>;
  if (
    read.error ||
    !saved ||
    saved.matter.matterId !== matterId ||
    saved.matter.revision !== writeRef.revision ||
    saved.operation !== writeRef.operation
  )
    return (
      <div className="space-y-2 text-sm">
        <p role="status">{t.recordUnreadable}</p>
        {retry}
      </div>
    );
  const previousGroups = saved.previousEntries ? groupMatterEntries(saved.previousEntries) : [];
  const hasInlineAuthor =
    Boolean(showDescription && diff) || entryGroups.some((group) => Boolean(group.primary.summary));
  const watcherCat =
    !hasInlineAuthor && saved.writer?.kind === 'agent' && saved.writerRole === 'watcher'
      ? saved.writer.catId
      : undefined;
  const visibleGroups = expanded ? entryGroups : entryGroups.slice(0, 1);
  const shownSourceCount = visibleGroups.reduce(
    (sum, group) =>
      sum +
      (!expanded && group.primary.summary
        ? Math.min(group.entries.length, MAX_COLLAPSED_SOURCES)
        : group.entries.length),
    0,
  );
  const hiddenSourceCount = expanded ? 0 : Math.max(0, saved.entries.length - shownSourceCount);
  const structuralFold =
    entryGroups.length > 1 ||
    saved.entries.length > MAX_COLLAPSED_SOURCES ||
    entryGroups.some(
      (group) =>
        Boolean(group.primary.summary) &&
        group.entries.some((entry) => entry.sourceStatus !== 'changed' && Boolean(entry.quote)),
    );
  const collapsibleWrite = expanded || structuralFold || textOverflowing;
  const clampWrite = expanded
    ? undefined
    : {
        maxChars: WRITE_PREVIEW_MAX_CHARS,
        maxLines: WRITE_PREVIEW_MAX_LINES,
        clampClassName: 'line-clamp-4',
        hideToggle: true,
      };

  return (
    <article className="space-y-2.5 break-words text-sm">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-cafe-muted">
        <span>
          {t.matterOperations[saved.operation]} · {t.writeRevision(saved.matter.revision)} ·{' '}
          {formatMemoryDate(saved.recordedAt)}
        </span>
        {watcherCat ? (
          <>
            <span>·</span>
            <MemoryWatcherAuthor
              catId={watcherCat}
              catName={getCatById(watcherCat)?.nickname || getCatById(watcherCat)?.displayName || watcherCat}
              size={16}
            />
          </>
        ) : null}
      </div>
      <h4 className="font-medium">
        <Link href={href} className="shell-focusable hover:underline">
          {saved.matter.title}
        </Link>
      </h4>
      {saved.sourcesChanged && <p className="text-xs text-cafe-muted">{t.sourceChanged}</p>}
      {saved.titleChange && (
        <div className="space-y-1">
          <p className="text-xs text-cafe-muted">{t.changedTitle}</p>
          <del className="block whitespace-pre-wrap text-cafe-muted">{saved.titleChange.before}</del>
          <ins className="block whitespace-pre-wrap no-underline">{saved.titleChange.after}</ins>
        </div>
      )}
      <div ref={writeBodyRef} className="space-y-2.5">
        {showDescription && description && diff && (
          <div className="space-y-1">
            <p className="text-xs text-cafe-muted">
              <MatterSummaryAuthor author={description.author} sourceRole={description.authorRole} />
            </p>
            {diff.removed && (
              <div>
                <p className="text-xs text-cafe-muted">{t.removedText}</p>
                {clampWrite ? (
                  <CollapsibleMatterText
                    text={diff.removed}
                    className="whitespace-pre-wrap break-words text-sm leading-relaxed text-cafe-muted line-through"
                    {...clampWrite}
                  />
                ) : (
                  <p className="whitespace-pre-wrap break-words text-sm leading-relaxed text-cafe-muted line-through">
                    {diff.removed}
                  </p>
                )}
              </div>
            )}
            {diff.added && (
              <div>
                <p className="text-xs text-cafe-muted">{t.addedText}</p>
                {clampWrite ? (
                  <CollapsibleMatterText text={diff.added} {...clampWrite} />
                ) : (
                  <p className="whitespace-pre-wrap break-words text-sm leading-relaxed">{diff.added}</p>
                )}
              </div>
            )}
          </div>
        )}
        {visibleGroups.map((group) => (
          <MatterEntryGroupContent
            key={group.key}
            group={group}
            compactSources={!expanded}
            maxCollapsedSources={MAX_COLLAPSED_SOURCES}
            clampSummary={clampWrite}
          />
        ))}
      </div>
      {hiddenSourceCount > 0 && <p className="text-xs text-cafe-muted">{t.hiddenSources(hiddenSourceCount)}</p>}
      {previousGroups.length ? (
        <details className="text-xs text-cafe-muted">
          <summary className="shell-focusable cursor-pointer">{t.beforeCorrection}</summary>
          <div className="mt-2 space-y-2 text-cafe-primary">
            {previousGroups.map((group) => (
              <MatterEntryGroupContent
                key={group.key}
                group={group}
                clampSummary={{
                  maxChars: WRITE_PREVIEW_MAX_CHARS,
                  maxLines: WRITE_PREVIEW_MAX_LINES,
                  clampClassName: 'line-clamp-4',
                  expandLabel: t.expandWriteText,
                  collapseLabel: t.collapseWriteText,
                }}
              />
            ))}
          </div>
        </details>
      ) : null}
      {!saved.entries.length && !saved.titleChange && !showDescription && saved.operation === 'append' && (
        <p>{t.joined}</p>
      )}
      <div className="flex flex-wrap items-center gap-4 text-xs">
        {collapsibleWrite && (
          <button
            type="button"
            aria-expanded={expanded}
            className="shell-focusable font-medium text-cafe-accent underline"
            onClick={() => setExpanded((value) => !value)}
          >
            {expanded ? t.collapseWriteText : t.expandWriteText}
          </button>
        )}
        <Link href={href} className="shell-focusable text-cafe-accent underline">
          {t.viewCurrentPage}
        </Link>
        {retry}
      </div>
    </article>
  );
}
