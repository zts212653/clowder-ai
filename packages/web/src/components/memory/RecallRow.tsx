'use client';
import { useState } from 'react';
import { recallDeliveryLabel, recallResultTitle, recallTypeLabel } from '@/hooks/recall-display';
import type { RecallKind } from '@/hooks/recall-feed-model';
import { recallEventDisplayTitle, recallEventResultLabel, recallKind } from '@/hooks/recall-feed-model';
import type { RecallEvent } from '@/hooks/recall-types';
import { RecallDestinations } from './RecallDestinations';

export function RecallIcon({ kind }: { kind: RecallKind }) {
  return (
    <svg
      aria-hidden="true"
      className="h-4 w-4 shrink-0"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {kind === 'search' ? (
        <>
          <circle cx="10" cy="10" r="6" />
          <path d="m15 15 5 5" />
        </>
      ) : kind === 'graph' ? (
        <>
          <circle cx="6" cy="12" r="2" />
          <circle cx="18" cy="5" r="2" />
          <circle cx="18" cy="19" r="2" />
          <path d="m8 11 8-5M8 13l8 5" />
        </>
      ) : (
        <>
          <path d="M4 5h6l2 2 2-2h6v14h-6l-2 2-2-2H4zM12 7v14" />
        </>
      )}
    </svg>
  );
}
function recallEmptyDetail(event: RecallEvent): string {
  switch (event.resultStatus) {
    case 'error':
      return '工具调用失败';
    case 'timeout':
      return '工具调用超时';
    case 'cancelled':
      return '检索在返回结果前取消';
    case 'parser_miss':
      return '搜了，工具也返回了结果，但没能读出来；不是没找到';
    case 'result_unmerged':
      return '搜了，但这次的结果没有记下来；不是没找到';
    case 'no_results':
      return '没找到';
    default:
      return event.resultCount === 0 ? '没找到' : '搜了，但命中详情没有记下来；不是没找到';
  }
}

export function RecallCard({
  event,
  allowDeliveryExpansion = true,
}: {
  event: RecallEvent;
  allowDeliveryExpansion?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const title = recallEventDisplayTitle(event);
  const results = event.results ?? [];
  const kind = recallKind(event);
  const expandable = kind !== 'delivery' || allowDeliveryExpansion;
  const summary = (
    <>
      <span
        className="mt-1 text-cafe-secondary"
        title={{ search: '检索', graph: '关系查询', delivery: '递送', read: '读取' }[kind]}
      >
        <RecallIcon kind={kind} />
      </span>
      <span className="min-w-0 flex-1">
        <span className={`block text-sm text-cafe-black ${expanded ? 'break-words' : 'truncate'}`} title={title}>
          {title}
        </span>
        <span className="mt-1 block text-compact text-cafe-secondary">
          {recallDeliveryLabel(event) && `${recallDeliveryLabel(event)} · `}
          {recallEventResultLabel(event)}
        </span>
      </span>
    </>
  );
  return (
    <div data-recall-event-id={event.id} className="min-w-0">
      {expandable ? (
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
          className="flex w-full items-start gap-3 rounded-md px-2 py-2 text-left hover:bg-cafe-surface focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--cafe-accent)]"
        >
          {summary}
        </button>
      ) : (
        <div className="flex w-full items-start gap-3 rounded-md px-2 py-2">{summary}</div>
      )}
      {expandable && expanded && (
        <div className="ml-8 mt-1 rounded-lg border border-cafe-border-subtle bg-cafe-surface-canvas px-3 py-1 text-compact">
          {!results.length && <p className="py-3 text-cafe-secondary">{recallEmptyDetail(event)}</p>}
          {results.map((item, index) => (
            <div
              key={`${item.anchor ?? item.title}:${index}`}
              className="border-b border-cafe-border-subtle py-3 last:border-b-0"
            >
              <div className="flex items-start gap-2">
                <span className="shrink-0 rounded bg-cafe-surface px-2 py-0.5 text-xs text-cafe-secondary">
                  {recallTypeLabel(item.sourceType)}
                </span>
                <span className="min-w-0 flex-1 break-words text-sm text-cafe-black">{recallResultTitle(item)}</span>
              </div>
              {item.snippet && <p className="mt-2 break-words text-compact text-cafe-secondary">{item.snippet}</p>}
              <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="text-cafe-secondary">
                  {event.cueStatus ? recallEventResultLabel(event) : item.consumed ? '之后读了' : '之后没看到读取'}
                </span>
                <RecallDestinations item={item} />
              </div>
            </div>
          ))}
          {event.resultCount != null && event.resultCount > results.length && (
            <p className="py-3 text-xs text-cafe-secondary">
              另外 {event.resultCount - results.length} 条的详情没有记录下来
            </p>
          )}
        </div>
      )}
    </div>
  );
}
