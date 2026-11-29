'use client';
import type { MatterPage, MatterWriteSourceInput } from '@cat-cafe/shared';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { CollapsibleMatterText, MatterEntryGroupContent, MatterSummaryAuthor } from './MatterEntryContent';
import { MemoryMatterActions } from './MemoryMatterActions';
import { MemoryMatterSourceForm } from './MemoryMatterSourceForm';
import { MemoryReadState } from './MemoryReadState';
import { DEFAULT_RECENT_MATTER_ENTRIES, groupMatterEntries } from './matter-entry-groups';
import { useMatterMutation } from './use-matter-mutation';
import { useMatterSourceDraft } from './use-matter-source-draft';
import { useMemoryPageTail } from './use-memory-page-tail';
import { formatMemoryDate, useMemoryRead } from './use-memory-read';

const TAIL_PAGE_LIMIT = 20;

export function MemoryMatterDetail({ matterId, from }: { matterId: string; from?: string | null }) {
  const path = `/api/memory/matters/${encodeURIComponent(matterId)}?history=true&limit=${DEFAULT_RECENT_MATTER_ENTRIES}`;
  const read = useMemoryRead<MatterPage>(path);
  const {
    data: extra,
    loading: loadingMore,
    error: moreError,
    cursor,
    loadMore,
  } = useMemoryPageTail(
    path,
    read.data,
    (previous, page) => ({
      ...page,
      entries: [...(previous?.entries ?? []), ...page.entries],
    }),
    TAIL_PAGE_LIMIT,
  );
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [removed, setRemoved] = useState(false);
  const action = useMatterMutation((receipt, context) => {
    setEditing(false);
    sourceForm.applied(receipt.entryIds, context);
    if (receipt.outcome === 'forgotten') setRemoved(true);
    else read.retry();
  });
  useEffect(() => {
    setTitle(read.data?.matter.title ?? '');
    setDescription(read.data?.matter.description ?? '');
  }, [read.data]);
  const back = `/memory${from ? `?from=${encodeURIComponent(from)}` : ''}`;
  const matter = read.data?.matter;
  const entries = [...(read.data?.entries ?? []), ...(extra?.entries ?? [])];
  const entryGroups = groupMatterEntries(entries);
  const total = extra?.totalEntries ?? read.data?.totalEntries;
  const remaining = total !== undefined ? Math.max(0, total - entries.length) : undefined;
  const sourceForm = useMatterSourceDraft(entries, action.refusal, matter?.revision);
  const replacement = sourceForm.form?.target;
  // `source` is omitted when the owner kept the entry's link and quotation: the server then keeps the original source
  // and its version (#7188), where re-sending it would re-anchor it to the message as it reads now.
  const saveSource = ({ source, summary }: { source?: MatterWriteSourceInput; summary?: string }) => {
    if (!matter || !replacement || sourceForm.blocked) return;
    if (replacement === 'append' && !source) return;
    // A save waiting for a retry keeps its own request; this one is not sent, and what the owner typed stays.
    // The input goes with the change, so its answer is read against what was saved, not against the form by then.
    action.submit(
      replacement === 'append' && source
        ? {
            operation: 'append',
            matterId,
            expectedRevision: matter.revision,
            sources: [source],
            ...(summary ? { summary } : {}),
          }
        : {
            operation: 'correct',
            matterId,
            expectedRevision: matter.revision,
            entryId: replacement,
            ...(source ? { source } : {}),
            ...(summary ? { summary } : {}),
          },
      sourceForm.saveContext(),
    );
  };
  return (
    <section aria-label="事情详情" className="mx-auto max-w-4xl space-y-5">
      <Link href={back} className="shell-focusable text-sm text-cafe-muted hover:underline">
        ‹ 全部记忆
      </Link>
      {removed ? (
        <p role="status" className="text-sm text-cafe-muted">
          已忘掉这件事
        </p>
      ) : (
        <>
          <MemoryReadState loading={read.loading} error={read.error} empty={false} noun="事情" retry={read.retry} />
          {action.error && (action.retryable || sourceForm.refusalVisible(action.refusal)) && (
            <p role="alert" className="text-sm text-cafe-muted">
              {action.error}{' '}
              <button
                type="button"
                className="underline"
                onClick={() => (action.retryable ? void action.retry() : read.refresh())}
              >
                {action.retryable ? '重试' : '重新读取'}
              </button>
            </p>
          )}
          {matter && (
            <>
              <header className="flex flex-wrap items-start justify-between gap-3">
                <h1 className="text-xl font-medium">{matter.title}</h1>
                <span className="text-xs text-cafe-muted">
                  {matter.status === 'retired' ? '已不再使用' : formatMemoryDate(matter.updatedAt)}
                </span>
              </header>
              {matter.description && (
                <div className="rounded-lg bg-cafe-surface-sunken p-4">
                  <p className="mb-2 text-xs text-cafe-muted">
                    猫的说明 ·{' '}
                    <MatterSummaryAuthor author={matter.descriptionAuthor} sourceRole={matter.descriptionAuthorRole} />
                  </p>
                  {read.data?.summaryStatus === 'sources_changed' && (
                    <p role="status" className="mb-2 text-sm text-cafe-muted">
                      来源已更正，猫的归纳尚未复核。请核对原话后更新说明。
                    </p>
                  )}
                  <CollapsibleMatterText
                    text={matter.description}
                    maxChars={240}
                    maxLines={4}
                    clampClassName="line-clamp-4"
                    expandLabel="展开完整说明"
                    collapseLabel="收起说明"
                  />
                </div>
              )}
              <div className="flex gap-4 text-sm text-cafe-accent">
                <button
                  type="button"
                  className="shell-focusable hover:underline"
                  disabled={action.busy}
                  onClick={() => setEditing(!editing)}
                >
                  编辑说明
                </button>
                <button
                  type="button"
                  className="shell-focusable hover:underline"
                  disabled={action.busy}
                  onClick={() => sourceForm.open('append')}
                >
                  添加来源
                </button>
              </div>
              {editing && (
                <form
                  className="space-y-3"
                  onSubmit={(event) => {
                    event.preventDefault();
                    action.submit({
                      operation: 'edit',
                      matterId,
                      expectedRevision: matter.revision,
                      title,
                      description,
                    });
                  }}
                >
                  <label className="block text-sm">
                    标题
                    <input
                      required
                      maxLength={160}
                      value={title}
                      onChange={(event) => setTitle(event.target.value)}
                      className="mt-1 w-full rounded-lg border border-cafe-subtle bg-[var(--console-card-bg)] p-2"
                    />
                  </label>
                  <label className="block text-sm">
                    说明
                    <textarea
                      maxLength={4000}
                      value={description}
                      onChange={(event) => setDescription(event.target.value)}
                      className="mt-1 min-h-24 w-full rounded-lg border border-cafe-subtle bg-[var(--console-card-bg)] p-2"
                    />
                  </label>
                  <button
                    type="submit"
                    className="shell-focusable text-sm text-cafe-accent underline"
                    disabled={action.busy}
                  >
                    保存
                  </button>
                </form>
              )}
              {sourceForm.continuation ? (
                <p role="status" className="text-sm text-cafe-muted">
                  这一条在你编辑时已被更正。{' '}
                  <button
                    type="button"
                    className="shell-focusable underline"
                    onClick={() => sourceForm.continuation && sourceForm.open(sourceForm.continuation)}
                  >
                    改到当前这条
                  </button>
                  （你已填的内容会保留）
                </p>
              ) : sourceForm.retired ? (
                <p role="status" className="text-sm text-cafe-muted">
                  这一条在你编辑时已标为不再适用，没法再更换它的来源。
                </p>
              ) : (
                sourceForm.unresolved && (
                  <p role="status" className="text-sm text-cafe-muted">
                    这一条在你编辑时已被更正，更正后的那条还没加载出来。保存时会先核对，再告诉你该改到哪一条；也可以加载更早的条目来找。
                  </p>
                )
              )}
              {sourceForm.form && action.retryable && (
                <p role="status" className="text-sm text-cafe-muted">
                  上一次保存还没确认结果，请先点上面的「重试」；你之后改的内容会留在表单里。
                </p>
              )}
              {sourceForm.form?.afterSave && (
                <p role="status" className="text-sm text-cafe-muted">
                  上一次保存已写入；表单里是你之后改的内容，还没保存。
                </p>
              )}
              {sourceForm.awaitingTarget && (
                <p role="status" className="text-sm text-cafe-muted">
                  这一条还没加载出来，你没改过的地方先空着，要等它加载出来才能补上原来的内容，所以现在还不能保存。
                  {cursor && (
                    <>
                      {' '}
                      <button
                        type="button"
                        className="shell-focusable underline"
                        disabled={loadingMore}
                        onClick={() => void loadMore()}
                      >
                        {loadingMore ? '正在读取…' : '加载更早的条目'}
                      </button>
                    </>
                  )}
                </p>
              )}
              {sourceForm.form?.carried && (
                <p role="status" className="text-sm text-cafe-muted">
                  表单里是你刚才没保存的内容。{' '}
                  <button type="button" className="shell-focusable underline" onClick={sourceForm.restart}>
                    改用这一条原来的内容
                  </button>
                </p>
              )}
              {sourceForm.form && (
                <MemoryMatterSourceForm
                  key={sourceForm.form.key}
                  busy={action.busy}
                  held={sourceForm.blocked}
                  entry={sourceForm.targetView}
                  draft={sourceForm.form.draft}
                  onDraftChange={sourceForm.edit}
                  submit={saveSource}
                  cancel={sourceForm.close}
                />
              )}
              <div className="divide-y divide-cafe-subtle rounded-xl border border-cafe-subtle bg-[var(--console-card-bg)] px-4">
                {entryGroups.map((group) => (
                  <article key={group.key} className="space-y-3 py-4">
                    <MatterEntryGroupContent
                      group={group}
                      clampSummary={{
                        maxChars: 300,
                        maxLines: 6,
                        clampClassName: 'line-clamp-6',
                        expandLabel: '展开全文',
                        collapseLabel: '收起全文',
                      }}
                      renderActions={(entry) =>
                        entry.status === 'active' ? (
                          <span className="inline-flex flex-wrap gap-4 text-sm">
                            <button
                              type="button"
                              className="shell-focusable text-cafe-muted hover:underline"
                              disabled={action.busy}
                              onClick={() => sourceForm.open(entry.entryId)}
                            >
                              更换来源
                            </button>
                            <button
                              type="button"
                              className="shell-focusable text-cafe-muted hover:underline"
                              disabled={action.busy}
                              onClick={() =>
                                action.submit({
                                  operation: 'retire_entry',
                                  matterId,
                                  expectedRevision: matter.revision,
                                  entryId: entry.entryId,
                                })
                              }
                            >
                              标为不再适用
                            </button>
                          </span>
                        ) : undefined
                      }
                    />
                  </article>
                ))}
              </div>
              {(cursor || moreError) && (
                <button
                  type="button"
                  className="shell-focusable text-sm text-cafe-accent underline"
                  disabled={loadingMore}
                  onClick={() => (moreError ? read.retry() : void loadMore())}
                >
                  {loadingMore
                    ? '正在读取…'
                    : moreError
                      ? '页面已变化，重新读取'
                      : remaining !== undefined && remaining > 0
                        ? `更早的 ${remaining} 条`
                        : '加载更多'}
                </button>
              )}
              <MemoryMatterActions
                matter={matter}
                onChanged={(receipt) => (receipt.outcome === 'forgotten' ? setRemoved(true) : read.retry())}
              />
            </>
          )}
        </>
      )}
    </section>
  );
}
