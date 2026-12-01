'use client';
import { useState } from 'react';
import { useWorkTopicBindings } from '@/pdl/useWorkTopicBindings';
import { workTopicPageLink } from '@/pdl/work-topic-models';

/**
 * Default-UI entry for work topics: the owner's topic list plus a create form.
 * It consumes only the PDL bindings, so it works with no appearance theme.
 */
export function WorkTopicList() {
  const bindings = useWorkTopicBindings(true);
  const [title, setTitle] = useState('');
  const [objective, setObjective] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const create = async () => {
    const name = title.trim();
    if (!name || busy) return;
    setBusy(true);
    setError('');
    const result = await bindings.action('wtCreate', { title: name, objective: objective.trim() });
    setBusy(false);
    if (!result.ok) {
      setError(result.message ?? '创建失败');
      return;
    }
    const createdId = typeof result.details?.topicId === 'string' ? result.details.topicId : '';
    setTitle('');
    setObjective('');
    if (createdId) window.location.assign(`/topics/${encodeURIComponent(createdId)}`);
  };

  const { list } = bindings.data;
  return (
    <main className="wt-overview" aria-label="工作主题">
      <header>
        <h1>工作主题</h1>
        <p className="wt-overview__meta">按一件事组织目录、会话与交付；卸载外观主题后这里仍可用。</p>
      </header>

      <section aria-label="新建主题">
        <h2>新建主题</h2>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void create();
          }}
        >
          <input
            aria-label="主题名称"
            placeholder="主题名称"
            value={title}
            onChange={(event) => setTitle(event.target.value)}
          />
          <input
            aria-label="目标"
            placeholder="目标（可选）"
            value={objective}
            onChange={(event) => setObjective(event.target.value)}
          />
          <button type="submit" disabled={busy || !title.trim()}>
            {busy ? '创建中…' : '创建工作主题'}
          </button>
        </form>
        {error ? (
          <p className="wt-overview__state" role="alert">
            {error}
          </p>
        ) : null}
      </section>

      <section aria-label="主题列表">
        <h2>全部主题</h2>
        {list.load === 'loading' ? <p className="wt-overview__state">正在载入…</p> : null}
        {list.load === 'error' ? (
          <p className="wt-overview__state" role="alert">
            {list.error || '主题列表载入失败'}
          </p>
        ) : null}
        {list.load === 'ready' && list.topics.length === 0 ? (
          <p className="wt-overview__state">还没有主题，先建一个。</p>
        ) : null}
        <ul>
          {list.topics.map((topic) => (
            <li key={topic.id}>
              <a href={workTopicPageLink(topic.id)}>{topic.title}</a>
              {topic.archived ? <span className="wt-overview__meta"> · 已归档</span> : null}
              <span className="wt-overview__meta">
                {' '}
                · 会话 {topic.memberCount} · 目录 {topic.directoryCount}
              </span>
            </li>
          ))}
        </ul>
      </section>
    </main>
  );
}
