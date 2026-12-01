'use client';
import { useMemo, useState } from 'react';
import type { ChatData } from '@/pdl/chat-models';
import type { RecentWorksCard } from '@/pdl/useRecentWorks';
import { useRecentWorks } from '@/pdl/useRecentWorks';
import { useWorkTopicBindings } from '@/pdl/useWorkTopicBindings';
import type { WorkTopicActionResult, WorkTopicDetailModel, WorkTopicDirectoryRow } from '@/pdl/work-topic-models';

const readBase64 = (file: File): Promise<string> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error('文件读取失败'));
    reader.onload = () => {
      const result = String(reader.result ?? '');
      resolve(result.slice(result.indexOf(',') + 1));
    };
    reader.readAsDataURL(file);
  });

type RunAction = (name: string, args?: Record<string, unknown>) => Promise<WorkTopicActionResult>;

function Notice({ notice }: { notice: WorkTopicActionResult | null }) {
  if (!notice) return null;
  return (
    <output className="wt-overview__state">
      {notice.ok ? '已完成' : `${notice.code ?? ''} ${notice.message ?? '操作失败'}`.trim()}
    </output>
  );
}

function HeaderSection({
  detail,
  busy,
  notice,
  run,
}: {
  detail: WorkTopicDetailModel;
  busy: boolean;
  notice: WorkTopicActionResult | null;
  run: RunAction;
}) {
  return (
    <header>
      <h1>{detail.title}</h1>
      {detail.objective ? <p>{detail.objective}</p> : null}
      <p className="wt-overview__meta">
        {detail.archived ? '已归档（只读）' : '进行中'} · 会话 {detail.threadIds.length} · 目录{' '}
        {detail.directories.length}
      </p>
      <p className="wt-overview__meta">私有落点：{detail.privateDirectory.reason || '尚未创建'}</p>
      <Notice notice={notice} />
      <button type="button" disabled={busy} onClick={() => void run(detail.archived ? 'wtRestore' : 'wtArchive')}>
        {detail.archived ? '恢复主题' : '归档主题'}
      </button>
    </header>
  );
}

function ConversationsSection({ detail, busy, run }: { detail: WorkTopicDetailModel; busy: boolean; run: RunAction }) {
  const [threadId, setThreadId] = useState('');
  const [needsConfirm, setNeedsConfirm] = useState(false);
  const attach = async (confirmTransfer: boolean) => {
    const result = await run('wtAttachThread', {
      threadId: threadId.trim(),
      ...(confirmTransfer ? { confirmTransfer } : {}),
    });
    setNeedsConfirm(result.code === 'TRANSFER_CONFIRMATION_REQUIRED');
  };
  return (
    <section aria-label="会话">
      <h2>会话</h2>
      {detail.threadIds.length === 0 ? <p className="wt-overview__state">还没有会话。</p> : null}
      <ul>
        {detail.threadIds.map((id) => (
          <li key={id}>
            <a href={`/thread/${encodeURIComponent(id)}`}>{id}</a>
            {detail.archived ? null : (
              <button type="button" disabled={busy} onClick={() => void run('wtDetachThread', { threadId: id })}>
                移出
              </button>
            )}
          </li>
        ))}
      </ul>
      {detail.archived ? null : (
        <>
          <button type="button" disabled={busy} onClick={() => void run('wtCreateThread')}>
            用默认目录开会话
          </button>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void attach(false);
            }}
          >
            <input
              aria-label="要加入的会话 ID"
              placeholder="加入已有会话 ID"
              value={threadId}
              onChange={(event) => setThreadId(event.target.value)}
            />
            <button type="submit" disabled={busy || !threadId.trim()}>
              加入会话
            </button>
            {needsConfirm ? (
              <button type="button" onClick={() => void attach(true)}>
                确认转移
              </button>
            ) : null}
          </form>
        </>
      )}
    </section>
  );
}

function DirectoryRow({
  directory,
  archived,
  busy,
  run,
}: {
  directory: WorkTopicDirectoryRow;
  archived: boolean;
  busy: boolean;
  run: RunAction;
}) {
  const [reconnectPath, setReconnectPath] = useState('');
  const [reconnecting, setReconnecting] = useState(false);
  return (
    <li>
      <span>{directory.label}</span>
      <span className="wt-overview__meta"> · {directory.canonicalPath}</span>
      {directory.subPath ? <span className="wt-overview__meta"> / {directory.subPath}</span> : null}
      <span className="wt-overview__meta"> · {directory.availabilityLabel}</span>
      {directory.isDefault ? <span className="wt-overview__meta"> · 默认</span> : null}
      {archived ? null : (
        <>
          {directory.canStartThread ? (
            <>
              <button
                type="button"
                disabled={busy}
                onClick={() => void run('wtCreateThread', { directoryBindingId: directory.bindingId })}
              >
                在此开会话
              </button>
              {directory.isDefault ? null : (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void run('wtSetDefaultDir', { bindingId: directory.bindingId })}
                >
                  设为默认
                </button>
              )}
            </>
          ) : (
            <button type="button" disabled={busy} onClick={() => setReconnecting(!reconnecting)}>
              重连目录
            </button>
          )}
          {reconnecting ? (
            <form
              onSubmit={(event) => {
                event.preventDefault();
                void run('wtReconnectDir', {
                  bindingId: directory.bindingId,
                  path: reconnectPath.trim(),
                  subPath: null,
                });
                setReconnecting(false);
              }}
            >
              <input
                aria-label="重新连接的新路径"
                placeholder="新的绝对路径"
                value={reconnectPath}
                onChange={(event) => setReconnectPath(event.target.value)}
              />
              <button type="submit" disabled={busy || !reconnectPath.trim()}>
                确认重连
              </button>
            </form>
          ) : null}
          <button
            type="button"
            disabled={busy}
            onClick={() => void run('wtUnbindDir', { bindingId: directory.bindingId })}
          >
            解绑
          </button>
        </>
      )}
    </li>
  );
}

function DirectoriesSection({ detail, busy, run }: { detail: WorkTopicDetailModel; busy: boolean; run: RunAction }) {
  const [path, setPath] = useState('');
  const [label, setLabel] = useState('');
  return (
    <section aria-label="目录">
      <h2>目录</h2>
      {detail.directories.length === 0 ? <p className="wt-overview__state">还没有绑定目录。</p> : null}
      <ul>
        {detail.directories.map((directory) => (
          <DirectoryRow
            key={directory.bindingId}
            directory={directory}
            archived={detail.archived}
            busy={busy}
            run={run}
          />
        ))}
      </ul>
      {detail.archived ? null : (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void run('wtBindDir', { path: path.trim(), label: label.trim() });
          }}
        >
          <input
            aria-label="目录路径"
            placeholder="绝对路径"
            value={path}
            onChange={(event) => setPath(event.target.value)}
          />
          <input
            aria-label="目录标签"
            placeholder="标签（可选）"
            value={label}
            onChange={(event) => setLabel(event.target.value)}
          />
          <button type="submit" disabled={busy || !path.trim()}>
            绑定目录
          </button>
        </form>
      )}
    </section>
  );
}

function workSourceHref(card: RecentWorksCard): string {
  if (!card.threadId) return '';
  const base = `/thread/${encodeURIComponent(card.threadId)}`;
  return card.sourceMessageId ? `${base}?message=${encodeURIComponent(card.sourceMessageId)}` : base;
}

function WorkCardRow({ card, topicId }: { card: RecentWorksCard; topicId: string }) {
  const source = workSourceHref(card);
  return (
    <li>
      <span>{card.name}</span>
      <span className="wt-overview__meta"> · {card.kind === 'delivery' ? '已保存交付' : '作品'}</span>
      {card.threadTitle ? <span className="wt-overview__meta"> · {card.threadTitle}</span> : null}
      {card.sourceProjectPath ? <span className="wt-overview__meta"> · {card.sourceProjectPath}</span> : null}
      {card.deliveryPath ? <span className="wt-overview__meta"> · {card.deliveryPath}</span> : null}
      {card.ref && card.ref !== card.deliveryPath ? <span className="wt-overview__meta"> · {card.ref}</span> : null}
      {card.deliveryPath ? (
        <a
          href={`/api/work-topics/${encodeURIComponent(topicId)}/files/content?path=${encodeURIComponent(card.deliveryPath)}`}
        >
          打开保存版本
        </a>
      ) : card.url ? (
        <a href={card.url}>打开原件</a>
      ) : null}
      {source ? <a href={source}>来源</a> : null}
    </li>
  );
}

function DeliveryForm({ busy, run, cards }: { busy: boolean; run: RunAction; cards: readonly RecentWorksCard[] }) {
  const [deliveryPath, setDeliveryPath] = useState('');
  const [sourceId, setSourceId] = useState('');
  const [missingFile, setMissingFile] = useState(false);
  return (
    <>
      <form
        onSubmit={async (event) => {
          event.preventDefault();
          const form = event.currentTarget;
          const file = new FormData(form).get('file');
          if (!(file instanceof File) || file.size === 0) {
            setMissingFile(true);
            return;
          }
          setMissingFile(false);
          const source = cards.find((card) => card.id === sourceId);
          const result = await run('wtSaveDelivery', {
            contentBase64: await readBase64(file),
            relativePath: deliveryPath.trim() || `files/${file.name}`,
            title: file.name,
            mime: file.type || 'application/octet-stream',
            ...(source?.sourceWorkContentRef ? { sourceWorkContentRef: source.sourceWorkContentRef } : {}),
            ...(source?.threadId ? { sourceThreadId: source.threadId } : {}),
            ...(source?.sourceMessageId ? { sourceMessageId: source.sourceMessageId } : {}),
          });
          if (result.ok) form.reset();
        }}
      >
        <input
          aria-label="保存到主题的路径"
          placeholder="files/report.html（可选）"
          value={deliveryPath}
          onChange={(event) => setDeliveryPath(event.target.value)}
        />
        <select aria-label="来源作品" value={sourceId} onChange={(event) => setSourceId(event.target.value)}>
          <option value="">选择来源作品（可选）</option>
          {cards
            .filter((card) => card.kind === 'work' && card.sourceMessageId)
            .map((card) => (
              <option value={card.id} key={card.id}>
                {card.name} · {card.sourceProjectPath ?? card.threadTitle ?? card.threadId}
              </option>
            ))}
        </select>
        <input name="file" type="file" aria-label="要保存的文件" />
        <button type="submit" disabled={busy}>
          保存到主题
        </button>
      </form>
      {missingFile ? <output className="wt-overview__state">请选择要保存的文件</output> : null}
    </>
  );
}

function WorksSection({
  detail,
  busy,
  run,
  topicId,
  cards,
  cursor,
  notice,
  more,
}: {
  detail: WorkTopicDetailModel;
  busy: boolean;
  run: RunAction;
  topicId: string;
  cards: readonly RecentWorksCard[];
  cursor?: string;
  notice?: string;
  more: () => void;
}) {
  return (
    <section aria-label="作品">
      <h2>作品</h2>
      {cards.length === 0 ? <p className="wt-overview__state">还没有作品。</p> : null}
      <ul>
        {cards.map((card) => (
          <WorkCardRow key={card.id} card={card} topicId={topicId} />
        ))}
      </ul>
      {cursor ? (
        <button type="button" onClick={more}>
          加载更多
        </button>
      ) : null}
      {notice ? <output className="wt-overview__state">{notice}</output> : null}
      {detail.archived ? null : <DeliveryForm busy={busy} run={run} cards={cards} />}
    </section>
  );
}

/**
 * Default-UI console for one work topic: conversations, directories and works,
 * with the actions a user needs to finish the loop without any appearance theme.
 * It consumes ONLY the PDL public bindings and never reads business state itself.
 */
export function WorkTopicOverview({ topicId, data = null }: { topicId: string; data?: ChatData | null }) {
  const bindings = useWorkTopicBindings(true, { activeTopicId: topicId });
  const detail = bindings.data.detail.detail;
  const recent = useRecentWorks(data, true, { workTopicId: topicId });
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<WorkTopicActionResult | null>(null);
  const [pending, setPending] = useState<{
    name: 'wtCreateThread' | 'wtSaveDelivery';
    args: NonNullable<WorkTopicActionResult['retry']>;
  } | null>(null);

  // The Host returns saved deliveries as cards; `artifacts` alone would show an
  // empty section for a topic whose only cards are deliveries.
  const cards = useMemo(() => {
    if (recent.data.cards.length > 0) return recent.data.cards;
    return recent.owners.map((owner) => ({
      id: owner.navigationId,
      name: owner.name ?? '未命名作品',
      kind: 'work' as const,
      ...(owner.threadId ? { threadId: owner.threadId } : {}),
      ...(owner.threadTitle ? { threadTitle: owner.threadTitle } : {}),
      ...(owner.sourceMessageId ? { sourceMessageId: owner.sourceMessageId } : {}),
    }));
  }, [recent.data.cards, recent.owners]);

  const run: RunAction = async (name, args = {}) => {
    setBusy(true);
    setNotice(null);
    const result = await bindings.action(name, { workTopicId: topicId, ...args });
    setBusy(false);
    setNotice(result);
    if (name === 'wtCreateThread' || name === 'wtSaveDelivery') {
      setPending(result.retry ? { name, args: result.retry } : null);
    }
    if (result.ok && name === 'wtSaveDelivery') void recent.action('cafeRwRetry');
    if (result.ok && name === 'wtCreateThread' && typeof result.details?.threadId === 'string') {
      window.location.assign(`/thread/${encodeURIComponent(result.details.threadId)}`);
    }
    return result;
  };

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
      <HeaderSection detail={detail} busy={busy} notice={notice} run={run} />
      {pending ? (
        <button type="button" disabled={busy} onClick={() => void run(pending.name, pending.args)}>
          {pending.name === 'wtCreateThread' ? '重试开会话' : '重试保存作品'}
        </button>
      ) : null}
      <ConversationsSection detail={detail} busy={busy} run={run} />
      <DirectoriesSection detail={detail} busy={busy} run={run} />
      <WorksSection
        detail={detail}
        busy={busy}
        run={run}
        topicId={topicId}
        cards={cards}
        {...(recent.data.cursor ? { cursor: recent.data.cursor } : {})}
        {...(recent.data.notice ? { notice: recent.data.notice } : {})}
        more={() => void recent.action('cafeRwMore')}
      />
    </main>
  );
}
