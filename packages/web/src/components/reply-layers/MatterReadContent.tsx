'use client';

import type { MatterPage } from '@cat-cafe/shared';
import { useMemo, useState } from 'react';
import { CollapsibleMatterText, MatterEntryGroupContent, MatterSummaryAuthor } from '../memory/page/MatterEntryContent';
import {
  DEFAULT_RECENT_MATTER_ENTRIES,
  groupMatterEntries,
  sortMatterEntriesNewestFirst,
} from '../memory/page/matter-entry-groups';

const RECALL_STEP = 20;

/** The enclosing receipt has already fenced this exact page and its source revisions. */
export function MatterReadContent({ page, latestRevision }: { page: MatterPage; latestRevision?: number }) {
  const [visibleCount, setVisibleCount] = useState(DEFAULT_RECENT_MATTER_ENTRIES);
  const sorted = useMemo(() => sortMatterEntriesNewestFirst(page.entries), [page.entries]);
  const visible = sorted.slice(0, visibleCount);
  const groups = useMemo(() => groupMatterEntries(visible), [visible]);
  const remaining = Math.max(0, sorted.length - visible.length);

  return (
    <div className="space-y-4 [overflow-wrap:anywhere]">
      <section aria-label="猫的归纳" className="rounded-lg bg-cafe-surface-sunken p-3">
        <p className="mb-2 text-xs text-cafe-muted">
          <MatterSummaryAuthor author={page.matter.descriptionAuthor} sourceRole={page.matter.descriptionAuthorRole} />{' '}
          · 第 {page.matter.revision} 版
          {latestRevision !== undefined && latestRevision > page.matter.revision ? ' · 这页后来又有更新' : ''}
        </p>
        {page.matter.description?.trim() ? (
          <CollapsibleMatterText
            text={page.matter.description}
            maxChars={240}
            maxLines={4}
            clampClassName="line-clamp-4"
            expandLabel="展开完整说明"
            collapseLabel="收起说明"
          />
        ) : (
          <p className="whitespace-pre-wrap text-sm leading-relaxed">这次读取没有附语境说明。</p>
        )}
      </section>
      <section aria-label="原话与出处" className="divide-y divide-cafe-subtle">
        {groups.map((group) => (
          <article key={group.key} className="space-y-2 py-3 first:pt-0">
            <MatterEntryGroupContent
              group={group}
              clampSummary={{
                maxChars: 300,
                maxLines: 6,
                clampClassName: 'line-clamp-6',
                expandLabel: '展开全文',
                collapseLabel: '收起全文',
              }}
            />
          </article>
        ))}
      </section>
      {remaining > 0 && (
        <button
          type="button"
          className="shell-focusable text-xs text-cafe-accent underline"
          onClick={() => setVisibleCount((count) => count + RECALL_STEP)}
        >
          {`更早的 ${remaining} 条`}
        </button>
      )}
    </div>
  );
}
