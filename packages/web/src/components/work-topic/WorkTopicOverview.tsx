'use client';
import { useMemo } from 'react';
import type { ChatData } from '@/pdl/chat-models';
import { useRecentWorks } from '@/pdl/useRecentWorks';
import { useWorkTopicBindings } from '@/pdl/useWorkTopicBindings';

/**
 * Default-UI overview for one work topic: conversations, directories and works.
 *
 * It consumes ONLY the PDL public bindings (`useWorkTopicBindings` /
 * `useRecentWorks`), so it keeps working with no appearance theme installed and
 * never reads or writes business state itself. `#topic/<id>` is the canonical
 * deep link; this page also serves the `/topics/<id>` path form.
 */
export function WorkTopicOverview({ topicId, data = null }: { topicId: string; data?: ChatData | null }) {
  const bindings = useWorkTopicBindings(true, { activeTopicId: topicId });
  const detail = bindings.data.detail.detail;
  const recent = useRecentWorks(data, true, { workTopicId: topicId });
  // The Host returns saved deliveries as cards; `artifacts` alone would show an
  // empty section for a topic whose only cards are deliveries.
  const works = useMemo(() => {
    if (recent.data.cards.length > 0) return recent.data.cards.map((card) => ({ id: card.id, name: card.name }));
    return recent.owners.map((owner) => ({
      id: owner.navigationId,
      name: owner.name ?? '未命名作品',
    }));
  }, [recent.data.cards, recent.owners]);

  if (bindings.data.detail.load === 'loading') return <p className="wt-overview__state">正在载入主题…</p>;
  if (bindings.data.detail.load === 'error') {
    return (
      <p className="wt-overview__state" role="alert">
        {bindings.data.detail.error || '主题载入失败'}
      </p>
    );
  }
  if (!detail) return <p className="wt-overview__state">未找到该工作主题。</p>;

  return (
    <main className="wt-overview" aria-label={`工作主题 ${detail.title}`}>
      <header>
        <h1>{detail.title}</h1>
        {detail.objective ? <p>{detail.objective}</p> : null}
        <p className="wt-overview__meta">
          {detail.archived ? '已归档（只读）' : '进行中'} · 会话 {detail.threadIds.length} · 目录{' '}
          {detail.directories.length}
        </p>
        <p className="wt-overview__meta">私有落点：{detail.privateDirectory.reason || '尚未创建'}</p>
      </header>

      <section aria-label="会话">
        <h2>会话</h2>
        {detail.threadIds.length === 0 ? <p className="wt-overview__state">还没有会话。</p> : null}
        <ul>
          {detail.threadIds.map((threadId) => (
            <li key={threadId}>
              <a href={`/thread/${encodeURIComponent(threadId)}`}>{threadId}</a>
            </li>
          ))}
        </ul>
        {detail.archived ? null : (
          <button type="button" onClick={() => void bindings.action('wtCreateThread', { topicId })}>
            在此开会话
          </button>
        )}
      </section>

      <section aria-label="目录">
        <h2>目录</h2>
        {detail.directories.length === 0 ? <p className="wt-overview__state">还没有绑定目录。</p> : null}
        <ul>
          {detail.directories.map((directory) => (
            <li key={directory.bindingId}>
              <span>{directory.label}</span>
              <span className="wt-overview__meta"> · {directory.availabilityLabel}</span>
              {directory.isDefault ? <span className="wt-overview__meta"> · 默认</span> : null}
            </li>
          ))}
        </ul>
      </section>

      <section aria-label="作品">
        <h2>作品</h2>
        {works.length === 0 ? <p className="wt-overview__state">还没有作品。</p> : null}
        <ul>
          {works.map((work) => (
            <li key={work.id}>{work.name}</li>
          ))}
        </ul>
        {recent.data.cursor ? (
          <button type="button" onClick={() => void recent.action('cafeRwMore')}>
            加载更多
          </button>
        ) : null}
      </section>
    </main>
  );
}
