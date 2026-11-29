'use client';

import type { MatterEntryView, MatterSourceReference, MessageFrom } from '@cat-cafe/shared';
import Link from 'next/link';
import { type ReactNode, type RefObject, useLayoutEffect, useRef, useState } from 'react';
import { useCatData } from '@/hooks/useCatData';
import { MemoryWatcherAuthor } from './MemoryAuthorBadge';
import { isLongMatterText, type MatterEntryGroup } from './matter-entry-groups';
import { formatMemoryDate } from './use-memory-read';

export function matterSourceHref(source: MatterSourceReference): string {
  const path = `/thread/${encodeURIComponent(source.threadId)}`;
  return 'messageId' in source ? `${path}?message=${encodeURIComponent(source.messageId)}` : path;
}

export function MatterSummaryAuthor({ author, sourceRole }: { author?: MessageFrom; sourceRole?: 'watcher' }) {
  const { getCatById } = useCatData();
  if (author?.kind === 'agent' && sourceRole === 'watcher') {
    const cat = getCatById(author.catId);
    const name = cat?.nickname || cat?.displayName || author.catId;
    return <MemoryWatcherAuthor catId={author.catId} catName={name} size={16} suffix="的归纳（非原话）" />;
  }
  if (sourceRole === 'watcher' || (author?.kind === 'system' && author.service === 'watcher-panel')) {
    return <span>守望猫的归纳（非原话）</span>;
  }
  const name =
    author?.kind === 'agent'
      ? (getCatById(author.catId)?.displayName ?? author.catId)
      : author?.kind === 'user'
        ? '你'
        : undefined;
  return <span>{name ? `${name}的归纳（非原话）` : '归纳作者未知（非原话）'}</span>;
}

export interface MatterTextClampOptions {
  maxChars?: number;
  maxLines?: number;
  clampClassName?: string;
  expandLabel?: string;
  collapseLabel?: string;
  hideToggle?: boolean;
}

export function useClampedElementsOverflow(
  rootRef: RefObject<HTMLElement | null>,
  enabled: boolean,
  fallback: boolean,
  revision: string,
  selector?: string,
): boolean {
  const [overflowing, setOverflowing] = useState(fallback);
  useLayoutEffect(() => {
    if (!enabled) return;
    const resolveElements = (): HTMLElement[] => {
      const root = rootRef.current;
      if (!root) return [];
      return selector ? [...root.querySelectorAll<HTMLElement>(selector)] : [root];
    };
    const measure = () => {
      void revision;
      const elements = resolveElements();
      const laidOut = elements.some((el) => el.clientHeight > 0 || el.scrollHeight > 0);
      setOverflowing(laidOut ? elements.some((el) => el.scrollHeight > el.clientHeight + 1) : fallback);
    };
    measure();
    const elements = resolveElements();
    const details = rootRef.current?.closest('details');
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null;
    if (observer) {
      if (rootRef.current) observer.observe(rootRef.current);
      for (const el of elements) {
        observer.observe(el);
        if (el.parentElement) observer.observe(el.parentElement);
      }
    }
    details?.addEventListener('toggle', measure);
    window.addEventListener('resize', measure);
    return () => {
      observer?.disconnect();
      details?.removeEventListener('toggle', measure);
      window.removeEventListener('resize', measure);
    };
  }, [rootRef, enabled, fallback, revision, selector]);
  return overflowing;
}

export function CollapsibleMatterText({
  text,
  maxChars = 280,
  maxLines = 6,
  clampClassName = 'line-clamp-6',
  expandLabel = '展开全文',
  collapseLabel = '收起全文',
  hideToggle = false,
  className = 'whitespace-pre-wrap break-words text-sm leading-relaxed',
}: MatterTextClampOptions & { text: string; className?: string }) {
  const [expanded, setExpanded] = useState(false);
  const textRef = useRef<HTMLParagraphElement | null>(null);
  const fallback = isLongMatterText(text, maxChars, maxLines);
  const overflowing = useClampedElementsOverflow(textRef, !expanded && !hideToggle, fallback, text);
  const showToggle = !hideToggle && (expanded || overflowing);
  return (
    <div className="space-y-1">
      <p
        ref={textRef}
        data-matter-clamped-text={!expanded ? 'true' : undefined}
        className={!expanded ? `${className} ${clampClassName}` : className}
      >
        {text}
      </p>
      {showToggle && (
        <button
          type="button"
          aria-expanded={expanded}
          className="shell-focusable text-xs text-cafe-accent hover:underline"
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? collapseLabel : expandLabel}
        </button>
      )}
    </div>
  );
}

function entryStatusSuffix(status: MatterEntryView['status']): string {
  if (status === 'active') return '';
  return ` · ${status === 'superseded' ? '已替换' : '不再适用'}`;
}

function MatterEntrySourceItem({
  entry,
  inlineChip = false,
  clampQuote,
  actions,
}: {
  entry: MatterEntryView;
  inlineChip?: boolean;
  clampQuote?: MatterTextClampOptions;
  actions?: ReactNode;
}) {
  const { getCatById } = useCatData();
  const speaker = (author: MessageFrom) =>
    author.kind === 'user'
      ? '你'
      : author.kind === 'agent'
        ? (getCatById(author.catId)?.displayName ?? author.catId)
        : '系统或外部来源';
  const author = 'author' in entry.source ? entry.source.author : undefined;
  const timestamp = 'timestamp' in entry.source ? entry.source.timestamp : undefined;
  const sourceLabel =
    entry.attribution === 'quoted_in_message'
      ? entry.verifiedQuotedAuthor
        ? `${speaker(entry.verifiedQuotedAuthor)} · 引自原消息`
        : author
          ? `${speaker(author)}的消息引用`
          : '原引用作者未知'
      : author
        ? speaker(author)
        : '线程出处';
  const statusText = entryStatusSuffix(entry.status);

  if (inlineChip && entry.sourceStatus !== 'changed' && !actions) {
    return (
      <span
        data-matter-entry-id={entry.entryId}
        className="inline-flex flex-wrap items-center gap-x-1.5 text-xs text-cafe-muted"
      >
        <span>
          {sourceLabel}
          {timestamp !== undefined ? ` · ${formatMemoryDate(timestamp)}` : ''}
          {statusText}
        </span>
        <Link href={matterSourceHref(entry.source)} className="shell-focusable text-cafe-accent hover:underline">
          {'messageId' in entry.source ? '查看原消息' : '查看原对话'}
        </Link>
      </span>
    );
  }

  return (
    <div data-matter-entry-id={entry.entryId} className="space-y-1.5">
      <p className="text-xs text-cafe-muted">
        {sourceLabel}
        {timestamp !== undefined ? ` · ${formatMemoryDate(timestamp)}` : ''}
        {statusText}
      </p>
      {entry.sourceStatus === 'changed' ? (
        <p className="text-sm text-cafe-muted">来源消息已更正，归纳尚未复核；请回原对话核对。</p>
      ) : entry.quote ? (
        clampQuote ? (
          <blockquote>
            <CollapsibleMatterText text={entry.quote} {...clampQuote} />
          </blockquote>
        ) : (
          <blockquote className="whitespace-pre-wrap break-words text-sm leading-relaxed">{entry.quote}</blockquote>
        )
      ) : (
        'kind' in entry.source && (
          <p className="text-xs text-cafe-muted">
            {entry.source.origin === 'invocation' ? '记录发生处，未核验逐字原话。' : '回源指针，未核验逐字原话。'}
            {entry.source.kind === 'thread' ? '仅定位到线程，可在原对话中查找。' : ''}
          </p>
        )
      )}
      <div className="flex flex-wrap items-center gap-4">
        <Link
          href={matterSourceHref(entry.source)}
          className="shell-focusable inline-block text-sm text-cafe-accent hover:underline"
        >
          {'messageId' in entry.source ? '查看原消息' : '查看原对话'}
        </Link>
        {actions}
      </div>
    </div>
  );
}

export function MatterEntryGroupContent({
  group,
  clampSummary,
  compactSources = false,
  maxCollapsedSources,
  renderActions,
}: {
  group: MatterEntryGroup;
  clampSummary?: MatterTextClampOptions;
  compactSources?: boolean;
  maxCollapsedSources?: number;
  renderActions?: (entry: MatterEntryView) => ReactNode;
}) {
  const { primary, entries } = group;
  const multi = entries.length > 1;
  const hasSummary = Boolean(primary.summary);
  const shownEntries =
    compactSources && hasSummary && maxCollapsedSources !== undefined ? entries.slice(0, maxCollapsedSources) : entries;
  return (
    <div className="space-y-2">
      {primary.summary && (
        <div className="space-y-1">
          <p className="text-xs text-cafe-muted">
            <MatterSummaryAuthor author={primary.summaryAuthor} sourceRole={primary.summaryAuthorRole} />
          </p>
          {clampSummary ? (
            <CollapsibleMatterText text={primary.summary} {...clampSummary} />
          ) : (
            <p className="whitespace-pre-wrap break-words text-sm leading-relaxed">{primary.summary}</p>
          )}
        </div>
      )}
      {compactSources && hasSummary && !renderActions ? (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
          {shownEntries.map((entry) => (
            <MatterEntrySourceItem key={entry.entryId} entry={entry} inlineChip />
          ))}
        </div>
      ) : (
        <div className={multi ? 'space-y-2.5 border-l border-cafe-subtle pl-3' : 'space-y-2'}>
          {entries.map((entry) => (
            <MatterEntrySourceItem
              key={entry.entryId}
              entry={entry}
              clampQuote={compactSources && !hasSummary ? clampSummary : undefined}
              actions={renderActions?.(entry)}
            />
          ))}
        </div>
      )}
    </div>
  );
}

/** One presentation for the Memory page, write card and response-source expansion. */
export function MatterEntryContent({
  entry,
  clampSummary,
}: {
  entry: MatterEntryView;
  clampSummary?: MatterTextClampOptions;
}) {
  return (
    <MatterEntryGroupContent
      group={{ key: entry.entryId, primary: entry, entries: [entry] }}
      clampSummary={clampSummary}
    />
  );
}
