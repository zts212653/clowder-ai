'use client';

import type { MatterEntryView, MatterReadReceipt, MatterReadSummary } from '@cat-cafe/shared';
import Link from 'next/link';
import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { RecallEvent } from '@/hooks/recall-types';
import { apiFetch } from '@/utils/api-client';
import { RecallIcon } from '../memory/RecallRow';
import { MatterReadContent } from './MatterReadContent';

/** Groups explicit drilled Matter reads in one reply so multiple reads of the same page collapse into one line. */
export function groupMatterRecallEvents(events: readonly RecallEvent[]): RecallEvent[][] {
  const groups = new Map<string, RecallEvent[]>();
  for (const item of events) {
    if (
      item.resolverFamily !== 'matter' ||
      item.source !== 'pull' ||
      item.cueStatus !== 'drilled' ||
      !item.matterRead
    ) {
      continue;
    }
    const key = item.matterRead.status === 'not_available' ? '__not_available__' : `matter:${item.matterRead.matterId}`;
    const existing = groups.get(key);
    if (existing) existing.push(item);
    else groups.set(key, [item]);
  }
  return [...groups.values()];
}

function mergeReceipts(receipts: readonly MatterReadReceipt[]): MatterReadReceipt {
  if (receipts.some((item) => item.status === 'not_available')) return { status: 'not_available' };
  const changedItem = receipts.find((item) => item.status === 'changed');
  if (changedItem && changedItem.status === 'changed') return changedItem;
  const currentItems = receipts.filter(
    (item): item is Extract<MatterReadReceipt, { status: 'current' }> => item.status === 'current',
  );
  const first = currentItems[0];
  if (!first) return { status: 'not_available' };
  if (currentItems.length === 1) return first;
  let latestPage = first.page;
  let maxLatestRevision = first.latestRevision;
  const entriesById = new Map<string, MatterEntryView>();
  for (const item of currentItems) {
    if (item.page.matter.revision >= latestPage.matter.revision) latestPage = item.page;
    if (
      item.latestRevision !== undefined &&
      (maxLatestRevision === undefined || item.latestRevision > maxLatestRevision)
    ) {
      maxLatestRevision = item.latestRevision;
    }
    for (const entry of item.page.entries) {
      if (!entriesById.has(entry.entryId)) entriesById.set(entry.entryId, entry);
    }
  }
  return {
    status: 'current',
    page: { matter: latestPage.matter, entries: [...entriesById.values()] },
    ...(maxLatestRevision !== undefined && maxLatestRevision > latestPage.matter.revision
      ? { latestRevision: maxLatestRevision }
      : {}),
  };
}

function findKnownTitle(summaries: readonly MatterReadSummary[], read: MatterReadReceipt | null): string | undefined {
  if (read?.status === 'current') return read.page.matter.title;
  if (read?.status === 'changed' && read.title) return read.title;
  for (let index = summaries.length - 1; index >= 0; index--) {
    const item = summaries[index];
    if (item && item.status !== 'not_available' && item.title) return item.title;
  }
  return undefined;
}

function resolvePresentation(summaries: readonly MatterReadSummary[], read: MatterReadReceipt | null) {
  let status: MatterReadSummary['status'] = 'current';
  if (read) {
    status = read.status;
  } else if (summaries.some((item) => item.status === 'not_available')) {
    status = 'not_available';
  } else if (summaries.some((item) => item.status === 'changed')) {
    status = 'changed';
  }

  if (status === 'not_available') {
    return {
      status,
      label: '参考资料已不可用',
      changedDetail: '',
      matterId: undefined,
    };
  }

  const matterSummary = summaries.find(
    (item): item is Exclude<MatterReadSummary, { status: 'not_available' }> => item.status !== 'not_available',
  );
  const matterId = matterSummary ? matterSummary.matterId : undefined;
  const knownTitle = findKnownTitle(summaries, read);

  if (status === 'changed') {
    const isRetired =
      (read?.status === 'changed' && read.matterStatus === 'retired') ||
      summaries.some((item) => item.status === 'changed' && item.matterStatus === 'retired');
    if (isRetired) {
      return {
        status,
        label: knownTitle ? `参考资料「${knownTitle}」已撤下` : '参考资料已撤下',
        changedDetail: knownTitle ? `「${knownTitle}」已撤下，不再展示当时读取的旧内容` : '来源已撤下',
        matterId,
      };
    }
    return {
      status,
      label: knownTitle ? `参考资料「${knownTitle}」已更正` : '参考资料已更正',
      changedDetail: knownTitle ? `「${knownTitle}」中当时读取的来源已更正` : '来源已更正',
      matterId,
    };
  }

  const currentSummaries = summaries.filter(
    (item): item is Extract<MatterReadSummary, { status: 'current' }> => item.status === 'current',
  );
  const latest = currentSummaries[currentSummaries.length - 1];
  if (!latest) {
    return { status, label: '参考资料', changedDetail: '', matterId };
  }
  const title = knownTitle ? knownTitle : latest.title;
  const pageUpdated =
    read?.status === 'current'
      ? read.latestRevision !== undefined && read.latestRevision > read.page.matter.revision
      : currentSummaries.some((item) => item.pageUpdated === true);
  const baseText =
    currentSummaries.length > 1
      ? `读了「${title}」（${currentSummaries.length} 次读取）`
      : latest.summaryCount
        ? `读了「${title}」的 ${latest.summaryCount} 条归纳${latest.messageCount ? `及 ${latest.messageCount} 条摘录` : ''}`
        : `参考了「${title}」的 ${latest.messageCount} 条消息`;
  return {
    status,
    label: pageUpdated ? `${baseText} · 这页后来又有更新` : baseText,
    changedDetail: '',
    matterId,
  };
}

/** Only persisted, explicit, nonempty reads reach this line; listing a page never does. */
export function MatterRecallLine({
  event,
  events,
  threadId,
}: {
  event: RecallEvent;
  events?: readonly RecallEvent[];
  threadId: string;
}) {
  const [openIdentity, setOpenIdentity] = useState<string | null>(null);
  const [readState, setReadState] = useState<{ identity: string; receipt: MatterReadReceipt } | null>(null);
  const [failedIdentity, setFailedIdentity] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);

  const validEvents = useMemo(() => {
    const sourceEvents = events && events.length > 0 ? events : [event];
    return sourceEvents.filter(
      (item) => Boolean(item.matterRead) && item.source === 'pull' && item.cueStatus === 'drilled',
    );
  }, [event, events]);

  const receiptIdentity = useMemo(
    () =>
      JSON.stringify([
        threadId,
        validEvents.map((item) => [item.invocationId, item.catId, item.cueId, item.matterRead]),
      ]),
    [threadId, validEvents],
  );
  const open = openIdentity === receiptIdentity;
  const read = readState?.identity === receiptIdentity ? readState.receipt : null;
  const failed = failedIdentity === receiptIdentity;
  const fetchTargetsJson = useMemo(
    () =>
      JSON.stringify(
        validEvents
          .filter((item) => Boolean(item.invocationId && item.cueId && item.catId))
          .map((item) => ({
            invocationId: item.invocationId as string,
            cueId: item.cueId as string,
            catId: item.catId as string,
          })),
      ),
    [validEvents],
  );

  useEffect(() => {
    if (!open) return;
    const targets = JSON.parse(fetchTargetsJson) as Array<{ invocationId: string; cueId: string; catId: string }>;
    if (targets.length === 0) return;
    let active = true;
    setReadState(null);
    setFailedIdentity(null);
    Promise.all(
      targets.map(async (target) => {
        const url = `/api/threads/${encodeURIComponent(threadId)}/invocations/${encodeURIComponent(target.invocationId)}/memory-cues/${encodeURIComponent(target.cueId)}/matter?catId=${encodeURIComponent(target.catId)}`;
        const response = await apiFetch(url, undefined, { afterCurrentGet: true });
        if (!response.ok) throw new Error('read unavailable');
        return (await response.json()) as MatterReadReceipt;
      }),
    )
      .then((receipts) => {
        if (active) setReadState({ identity: receiptIdentity, receipt: mergeReceipts(receipts) });
      })
      .catch(() => {
        if (active) setFailedIdentity(receiptIdentity);
      });
    return () => {
      active = false;
    };
  }, [open, receiptIdentity, fetchTargetsJson, threadId, attempt]);

  useEffect(() => {
    if (!open) return;
    const close = () => {
      setOpenIdentity(null);
      trigger.current?.focus();
    };
    const key = (keyboardEvent: KeyboardEvent) => {
      if (keyboardEvent.key === 'Escape') close();
    };
    const outside = (pointerEvent: PointerEvent) => {
      if (
        !panel.current?.contains(pointerEvent.target as Node) &&
        !trigger.current?.contains(pointerEvent.target as Node)
      )
        setOpenIdentity(null);
    };
    const scroll = (scrollEvent: Event) => {
      if (!(scrollEvent.target instanceof Node) || !panel.current?.contains(scrollEvent.target)) setOpenIdentity(null);
    };
    document.addEventListener('keydown', key);
    document.addEventListener('pointerdown', outside);
    window.addEventListener('resize', close);
    window.addEventListener('scroll', scroll, true);
    panel.current?.focus();
    return () => {
      document.removeEventListener('keydown', key);
      document.removeEventListener('pointerdown', outside);
      window.removeEventListener('resize', close);
      window.removeEventListener('scroll', scroll, true);
    };
  }, [open]);

  if (validEvents.length === 0) return null;
  const summaries = validEvents.map((item) => item.matterRead as MatterReadSummary);
  const { label, changedDetail, matterId } = resolvePresentation(summaries, read);
  const rect = trigger.current?.getBoundingClientRect();
  const width = typeof window === 'undefined' ? 0 : Math.min(760, window.innerWidth - 24);
  const top = rect ? Math.max(12, Math.min(rect.bottom + 6, window.innerHeight - 200)) : 12;

  return (
    <div className="relative mb-3 text-sm" data-testid="matter-recall-line">
      <button
        ref={trigger}
        type="button"
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => setOpenIdentity(open ? null : receiptIdentity)}
        className="shell-focusable inline-flex items-start gap-2 text-left text-cafe-muted hover:text-cafe"
      >
        <span aria-hidden="true" className="mt-0.5">
          <RecallIcon kind="read" />
        </span>
        {label}
      </button>
      {open &&
        rect &&
        createPortal(
          <div
            ref={panel}
            role="dialog"
            aria-label="参考消息"
            tabIndex={-1}
            className="cafe-presentation z-[70] overflow-y-auto rounded-xl border border-cafe-subtle bg-[var(--shell-paper)] p-4 text-cafe shadow-lg outline-none"
            style={{
              position: 'fixed',
              width,
              left: Math.max(12, Math.min(rect.left, window.innerWidth - width - 12)),
              top,
              maxHeight: window.innerHeight - top - 12,
              backgroundColor: 'var(--shell-paper, var(--cafe-surface-canvas))',
            }}
          >
            {!read && !failed && (
              <p role="status" className="text-sm text-cafe-muted">
                正在读取…
              </p>
            )}
            {failed && (
              <p role="alert" className="text-sm text-cafe-muted">
                暂时无法读取{' '}
                <button
                  type="button"
                  className="text-cafe-accent underline"
                  onClick={() => setAttempt((value) => value + 1)}
                >
                  重试
                </button>
              </p>
            )}
            {read?.status === 'current' && <MatterReadContent page={read.page} latestRevision={read.latestRevision} />}
            {read?.status === 'changed' && <p className="text-sm text-cafe-muted">{changedDetail}</p>}
            {read?.status === 'not_available' && <p className="text-sm text-cafe-muted">来源已不可用</p>}
            {matterId && read?.status !== 'not_available' && (
              <div className="mt-3 text-right">
                <Link
                  className="shell-focusable text-sm text-cafe-muted hover:underline"
                  href={`/memory?matter=${encodeURIComponent(matterId)}&from=${encodeURIComponent(threadId)}`}
                >
                  查看全部 ›
                </Link>
              </div>
            )}
          </div>,
          document.body,
        )}
    </div>
  );
}
