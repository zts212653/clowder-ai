'use client';

import type { MatterPage, MatterWriteSnapshot, RememberGroupRow } from '@cat-cafe/shared';
import { type RefObject, useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { useRereadOnMemoryChange } from '@/hooks/use-memory-change-reread';
import { summarizeMemoryReceipts } from '@/lib/memory-receipt-fold';
import type { ChatMessage } from '@/stores/chat-types';
import { OPEN_FOLD_FOR_NAVIGATION_EVENT } from '@/utils/scrollToMessage';
import { MemoryIcon } from '../icons/MemoryIcon';
import { DEFAULT_RECENT_MATTER_ENTRIES } from '../memory/page/matter-entry-groups';
import { isPersonDetail, type PersonDetail } from '../memory/page/people-types';
import { useMemoryRead } from '../memory/page/use-memory-read';
import { RichCardRenderer } from '../rich/RichBlockContent';
import { useShellCopy } from '../shell/shell-copy';
import { MemoryGroupCard } from './MemoryGroupCard';
import { memoryGroupCopy } from './memory-group.shell-copy';

/**
 * The name of the page a row landed on, read the same way the expanded rows read it. It rereads when that page (or a
 * person) changes, so a page forgotten or renamed from its expanded card does not keep its old name here.
 */
function usePageName(row: RememberGroupRow, wanted: boolean): { name: string; unreadable: boolean } {
  const matterId = row.target === 'matter' ? row.resultRef : undefined;
  const writeRef = matterId ? row.matterWriteRef : undefined;
  const personId = row.target === 'person_revision' ? row.personId : undefined;
  const params = writeRef ? new URLSearchParams({ actorKey: writeRef.actorKey, requestId: writeRef.requestId }) : null;
  const write = useMemoryRead<MatterWriteSnapshot>(
    `/api/memory/matters/${encodeURIComponent(matterId ?? '')}/write-receipt?${params ?? ''}`,
    undefined,
    wanted && Boolean(writeRef),
  );
  // The same page read MemoryGroupMatter makes, so the line costs no read the card would not have made.
  const page = useMemoryRead<MatterPage>(
    `/api/memory/matters/${encodeURIComponent(matterId ?? '')}?limit=${DEFAULT_RECENT_MATTER_ENTRIES}`,
    undefined,
    wanted && Boolean(matterId && !writeRef),
  );
  const person = useMemoryRead<PersonDetail>(
    `/api/memory/people/${encodeURIComponent(personId ?? '')}`,
    isPersonDetail,
    wanted && Boolean(personId),
  );
  useRereadOnMemoryChange({ matterId, personId }, matterId ? (writeRef ? write.retry : page.retry) : person.retry);
  const name = write.data?.matter.title ?? page.data?.matter.title ?? person.data?.displayName ?? '';
  const read = matterId ? (writeRef ? write : page) : personId ? person : undefined;
  return { name, unreadable: !read || (!read.loading && !name) };
}

/** The first of `rows` that reads names the line; one that cannot (gone, not visible, not readable now) yields the next. */
function FoldPageName({ rows, wanted }: { rows: readonly RememberGroupRow[]; wanted: boolean }) {
  const [row, ...rest] = rows;
  const { name, unreadable } = usePageName(row as RememberGroupRow, wanted);
  if (name) return <span className="min-w-0 truncate">· {name}</span>;
  return wanted && unreadable && rest.length ? <FoldPageName rows={rest} wanted /> : null;
}

/**
 * True once the line has been on screen and the browser is idle: a line nobody has seen reads nothing, and one that is
 * seen does not compete with the chat's first screen. Without the browser APIs (tests, old engines) it is true at once.
 */
function useSeenWhenIdle(ref: RefObject<HTMLElement | null>): boolean {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const node = ref.current;
    if (ready || !node) return;
    let idle: number | undefined;
    const start = () => {
      if (typeof window.requestIdleCallback === 'function')
        idle = window.requestIdleCallback(() => setReady(true), { timeout: 2000 });
      else setReady(true);
    };
    const observer =
      typeof IntersectionObserver === 'function'
        ? new IntersectionObserver((entries) => {
            if (!entries.some((entry) => entry.isIntersecting)) return;
            observer?.disconnect();
            start();
          })
        : undefined;
    if (observer) observer.observe(node);
    else start();
    return () => {
      observer?.disconnect();
      if (idle !== undefined) window.cancelIdleCallback?.(idle);
    };
  }, [ready, ref]);
  return ready;
}

/**
 * You 11-27 option A: one quiet line for the memory a turn wrote, folded by default. Counts come from the receipts
 * themselves, so they are right before any page is read; the first page that reads gives the line its name. Every failure still
 * on a receipt shows a red dot: a retried request rewrites its own receipt, so a failure left on screen was never
 * confirmed recovered. Opening it shows each receipt's own card in place (only then are the cards drawn and read).
 * Each receipt keeps its message id here, so a jump to it opens the fold and lands on it.
 */
export function MemoryReceiptFoldView({
  receipts,
  threadId,
  catLabel,
}: {
  receipts: readonly ChatMessage[];
  threadId?: string;
  /** Shown when the line stands alone (no reply to sit under), so it still says whose memory it is. */
  catLabel?: string;
}) {
  const t = useShellCopy(memoryGroupCopy);
  const summary = summarizeMemoryReceipts(receipts);
  const line = useRef<HTMLElement | null>(null);
  const seen = useSeenWhenIdle(line);
  // The cards (and their reads) exist only while the line is open. Closed, each receipt keeps an empty marker with its
  // message id and card id, so a jump finds it and opens the line, and the card then renders in that place.
  const [open, setOpen] = useState(false);
  // A jump that opens the line draws the cards at once, so it measures and scrolls with them in place (a second
  // receipt is not pushed off screen by the first one appearing afterwards).
  const fold = useRef<HTMLDetailsElement | null>(null);
  useEffect(() => {
    const node = fold.current;
    if (!node) return;
    const openForNavigation = () => flushSync(() => setOpen(true));
    node.addEventListener(OPEN_FOLD_FOR_NAVIGATION_EVENT, openForNavigation);
    return () => node.removeEventListener(OPEN_FOLD_FOR_NAVIGATION_EVENT, openForNavigation);
  }, []);
  return (
    <details
      ref={fold}
      data-memo-fold
      onToggle={(event) => setOpen(event.currentTarget.open)}
      className="group mt-2 text-xs text-cafe-muted"
    >
      <summary
        ref={line}
        aria-label={t.foldLabel}
        className="shell-focusable inline-flex max-w-full cursor-pointer select-none list-none items-center gap-1.5 rounded px-1 py-0.5 hover:bg-cafe-surface-sunken"
      >
        <MemoryIcon className="h-3.5 w-3.5 shrink-0" />
        {catLabel && <span className="shrink-0 font-medium">{catLabel}</span>}
        {summary.written > 0 && <span className="shrink-0">{t.foldWritten(summary.written)}</span>}
        {summary.nameCandidates.length > 0 && <FoldPageName rows={summary.nameCandidates} wanted={seen} />}
        {summary.pages.length > 1 && <span className="shrink-0">{t.foldMorePages(summary.pages.length - 1)}</span>}
        {summary.failed > 0 && (
          <span className="inline-flex shrink-0 items-center gap-1 text-conn-red-text">
            <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-conn-red-text" />
            {summary.written > 0 ? t.foldFailed(summary.failed) : t.foldFailedOnly(summary.failed)}
          </span>
        )}
      </summary>
      <div className="mt-2 space-y-3">
        {receipts.map((receipt) => {
          const block = receipt.extra?.rich?.blocks?.[0];
          if (block?.kind !== 'card') return null;
          const coordinate = threadId
            ? { threadId, messageId: receipt.id, messageRevision: String(receipt.timestamp) }
            : undefined;
          return (
            // The card keeps its own coordinate inside the message, as RichBlocks gives it, so a jump to this card
            // (message + block) lands here too.
            <div key={receipt.id} data-message-id={receipt.id}>
              <div data-rich-block-id={block.id}>
                {open && (
                  <MemoryGroupCard
                    block={block}
                    coordinate={coordinate}
                    renderOriginal={(original, ref) => (
                      <RichCardRenderer
                        block={original}
                        publication={ref}
                        messageId={ref.messageId}
                        catId={receipt.catId ?? undefined}
                      />
                    )}
                  />
                )}
              </div>
            </div>
          );
        })}
      </div>
    </details>
  );
}
