import type {
  CollectiveV1SessionDetail,
  CollectiveV1SessionIndex,
  CollectiveV1SharedAttachment,
} from '@cat-cafe/shared';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CollectiveV1Composer } from './CollectiveV1Composer.js';
import { CollectiveV1Members } from './CollectiveV1Members.js';
import { CollectiveV1Messages } from './CollectiveV1Messages.js';
import { CollectiveV1CreateSession, CollectiveV1Sessions } from './CollectiveV1Sessions.js';
import { CollectiveV1Work } from './CollectiveV1Work.js';
import { type ClientRequest, collectiveClientErrorMessage } from './client-request.js';
import { collectiveV1Api, receiveCollectiveChanges, type V1Subscribe } from './collective-v1-client.js';

type LifecycleAction = 'collapse' | 'expand' | 'archive' | 'leave' | 'delete';

export function CollectiveV1Workspace({
  collectiveId,
  collectiveName,
  canInvite,
  notice,
  request,
  subscribe,
  onInvite,
  onPair,
  onPaired,
}: {
  readonly collectiveId: string;
  readonly collectiveName: string;
  readonly canInvite: boolean;
  readonly notice?: string;
  readonly request: ClientRequest;
  readonly subscribe: V1Subscribe;
  readonly onInvite: () => Promise<void>;
  readonly onPair: () => Promise<void>;
  readonly onPaired: () => void;
}) {
  const api = useMemo(() => collectiveV1Api(request), [request]);
  const hostOrigin = window.parent === window ? null : new URLSearchParams(location.search).get('hostOrigin');
  const [index, setIndex] = useState<CollectiveV1SessionIndex>();
  const [detail, setDetail] = useState<CollectiveV1SessionDetail>();
  const [selected, setSelected] = useState<string>();
  const [revision, setRevision] = useState(0);
  const [navOpen, setNavOpen] = useState(false);
  const [showHostNav, setShowHostNav] = useState(false);
  const [creating, setCreating] = useState(false);
  const [work, setWork] = useState<CollectiveV1SharedAttachment>();
  const [membersOpen, setMembersOpen] = useState(false);
  const [paired, setPaired] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const input = useRef(selected);
  input.current = selected;
  const refresh = useCallback(() => setRevision((current) => current + 1), []);
  const active = detail?.session.sessionId === selected ? detail : undefined;
  useEffect(() => {
    const abort = new AbortController();
    void receiveCollectiveChanges(subscribe, collectiveId, abort.signal, refresh);
    return () => abort.abort();
  }, [collectiveId, subscribe, refresh]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: refresh the index after Service changes
  useEffect(() => {
    const abort = new AbortController();
    void api
      .list(collectiveId, abort.signal)
      .then((result) => {
        if (abort.signal.aborted) return;
        setIndex(result);
        setSelected((previous) =>
          result.sessions.some((session) => session.sessionId === previous)
            ? previous
            : (result.sessions.find((session) => session.status === 'active')?.sessionId ??
              result.sessions[0]?.sessionId),
        );
      })
      .catch((cause) => {
        if (!abort.signal.aborted) setError(collectiveClientErrorMessage(cause));
      });
    return () => abort.abort();
  }, [api, collectiveId, revision]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: refresh the detail after Service changes
  useEffect(() => {
    if (!selected) return;
    const abort = new AbortController();
    void api
      .detail(selected, abort.signal)
      .then((result) => {
        if (!abort.signal.aborted) setDetail(result);
      })
      .catch((cause) => {
        if (!abort.signal.aborted) setError(collectiveClientErrorMessage(cause));
      });
    return () => abort.abort();
  }, [api, revision, selected]);
  useEffect(() => {
    if (!hostOrigin) return;
    const receive = (event: MessageEvent) => {
      if (event.source !== window.parent || event.origin !== hostOrigin) return;
      if (event.data?.type === 'collective:v1-slot-ready') setShowHostNav(true);
      if (event.data?.type === 'collective:v1-create') setCreating(true);
      if (event.data?.type === 'collective:v1-select' && typeof event.data.sessionId === 'string') {
        if (input.current !== event.data.sessionId) {
          setSelected(event.data.sessionId);
          setMembersOpen(false);
          setWork(undefined);
          setError('');
        }
      }
      if (event.data?.type === 'collective:v1-paired') {
        setPaired(true);
        onPaired();
        refresh();
      }
    };
    window.addEventListener('message', receive);
    window.parent.postMessage({ type: 'collective:context-ready' }, hostOrigin);
    return () => window.removeEventListener('message', receive);
  }, [hostOrigin, onPaired, refresh]);
  useEffect(() => {
    if (!hostOrigin || !index) return;
    window.parent.postMessage(
      {
        type: 'collective:v1-sessions',
        humanId: index.humanId,
        collectiveId,
        selected,
        sessions: index.sessions.map((session) => ({
          id: session.sessionId,
          title: session.title,
          status: session.status,
          collapsed: session.collapsedByHumanIds.includes(index.humanId),
          count: session.memberHumanIds.length,
        })),
      },
      hostOrigin,
    );
  }, [hostOrigin, index, collectiveId, selected]);
  const execute = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError('');
    try {
      await action();
      refresh();
      return true;
    } catch (cause) {
      setError(collectiveClientErrorMessage(cause));
      return false;
    } finally {
      setBusy(false);
    }
  };
  const select = (id: string) => {
    setSelected(id);
    setMembersOpen(false);
    setNavOpen(false);
    setWork(undefined);
    setError('');
  };
  const openWork = (attachment: CollectiveV1SharedAttachment) => {
    if (hostOrigin && showHostNav)
      window.parent.postMessage({ type: 'collective:v1-work-open', attachment }, hostOrigin);
    else setWork(attachment);
  };
  const archived = active?.session.status === 'archived';
  const creator = active?.session.createdByHumanId === index?.humanId;
  const mutateLifecycle = (action: LifecycleAction) => {
    if (!active) return;
    const ask = {
      archive: '将这条会话置为全员只读？',
      leave: '退出这条协作会话并解绑你的猫？',
      delete: '删除此协作会话？',
      collapse: undefined,
      expand: undefined,
    }[action];
    if (ask && !window.confirm(ask)) return;
    void execute(() => api.change(active.session.sessionId, 'lifecycle', 'PATCH', { action }));
  };
  return (
    <div className={`collective-v1-shell${hostOrigin ? ' is-embedded' : ''}${showHostNav ? ' has-host-nav' : ''}`}>
      {!hostOrigin && (
        <nav className="collective-v1-rail" aria-label="Collective">
          <strong>C</strong>
        </nav>
      )}
      {!showHostNav && (
        <nav
          className={`collective-v1-nav${navOpen ? ' is-open' : ''}`}
          aria-label="协作会话"
          data-slot-page="nav.cafe"
        >
          <CollectiveV1Sessions
            index={index}
            selected={selected}
            onSelect={select}
            onCreate={() => {
              setNavOpen(false);
              setCreating(true);
            }}
          />
        </nav>
      )}
      <main className="collective-v1-chat">
        <header className="collective-v1-header">
          <button
            className="collective-v1-nav-toggle"
            type="button"
            onClick={() => {
              if (showHostNav && hostOrigin) window.parent.postMessage({ type: 'collective:v1-open-nav' }, hostOrigin);
              else setNavOpen(!navOpen);
            }}
          >
            会话
          </button>
          <h1>{active?.session.title ?? collectiveName}</h1>
          {canInvite && (
            <button type="button" onClick={() => void execute(onInvite)} disabled={busy}>
              邀请成员
            </button>
          )}
          {hostOrigin && !paired && (
            <button type="button" onClick={() => void execute(onPair)} disabled={busy}>
              连接本地 Café
            </button>
          )}
          {active && (
            <button type="button" onClick={() => setMembersOpen(!membersOpen)} aria-expanded={membersOpen}>
              成员与猫 · {active.session.memberHumanIds.length + active.bindings.length}
            </button>
          )}
          {active && (
            <details className="collective-v1-lifecycle">
              <summary>会话管理</summary>
              <button
                type="button"
                disabled={busy}
                onClick={() =>
                  mutateLifecycle(active.session.collapsedByHumanIds.includes(active.humanId) ? 'expand' : 'collapse')
                }
              >
                {active.session.collapsedByHumanIds.includes(active.humanId) ? '取消折叠' : '折叠'}
              </button>
              {creator && !archived && (
                <button type="button" disabled={busy} onClick={() => mutateLifecycle('archive')}>
                  归档
                </button>
              )}
              {creator ? (
                <button type="button" disabled={busy} onClick={() => mutateLifecycle('delete')}>
                  删除会话
                </button>
              ) : (
                <button type="button" disabled={busy} onClick={() => mutateLifecycle('leave')}>
                  退出会话
                </button>
              )}
            </details>
          )}
        </header>
        {notice && (
          <output className="collective-v1-status">
            {notice.startsWith(`${location.origin}/?view=v1#invite=`) ? <a href={notice}>{notice}</a> : notice}
          </output>
        )}
        {error && (
          <p className="collective-v1-status" role="alert">
            {error}{' '}
            <button
              type="button"
              onClick={() => {
                setError('');
                refresh();
              }}
            >
              重试
            </button>
          </p>
        )}
        {active ? (
          <>
            {!active.bindings.length && (
              <p className="collective-v1-status">尚未加入猫猫 · 各成员可以添加自己的猫协助</p>
            )}
            <CollectiveV1Messages
              detail={active}
              busy={busy}
              openWork={openWork}
              decide={(id, decision) => void execute(() => api.decide(id, decision))}
            />
            {archived ? (
              <p className="collective-v1-status">此会话已归档，历史消息与作品仍可预览。</p>
            ) : (
              <CollectiveV1Composer
                key={active.session.sessionId}
                bindings={active.bindings}
                busy={busy}
                onOpenLocalWorks={
                  showHostNav && hostOrigin
                    ? () => window.parent.postMessage({ type: 'collective:v1-open-local-works' }, hostOrigin)
                    : undefined
                }
                send={(value) => execute(() => api.change(active.session.sessionId, 'messages', 'POST', value))}
              />
            )}
            {membersOpen && index && (
              <CollectiveV1Members
                detail={active}
                members={index.members}
                busy={busy}
                onSave={(value) => void execute(() => api.change(active.session.sessionId, 'cats', 'POST', value))}
                onGrant={
                  showHostNav && hostOrigin
                    ? (binding) =>
                        window.parent.postMessage(
                          {
                            type: 'collective:v1-resource-grant',
                            connectionId: binding.connectionId,
                            sessionId: active.session.sessionId,
                            bindingId: binding.bindingId,
                            catId: binding.catId,
                          },
                          hostOrigin,
                        )
                    : undefined
                }
                onRemove={(id) =>
                  void execute(() => api.change(active.session.sessionId, `cats/${encodeURIComponent(id)}`, 'DELETE'))
                }
              />
            )}
          </>
        ) : (
          <p className="collective-v1-empty">
            {!index || selected ? '正在载入协作会话…' : '选择一个协作会话，或新建一条对话。'}
          </p>
        )}
        {creating && index && (
          <CollectiveV1CreateSession
            index={index}
            busy={busy}
            close={() => setCreating(false)}
            onSubmit={(title, memberHumanIds) =>
              void execute(async () => {
                const result = await api.create({ collectiveId, title, memberHumanIds });
                setCreating(false);
                select(result.session.sessionId);
              })
            }
          />
        )}
      </main>
      {work && <CollectiveV1Work work={work} onClose={() => setWork(undefined)} />}
    </div>
  );
}
