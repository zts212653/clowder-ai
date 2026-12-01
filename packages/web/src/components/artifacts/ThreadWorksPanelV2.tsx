'use client';

import {
  type GlobalArtifactDTO,
  isMaterialShelfArtifact,
  matchesWorkType,
  projectThreadWorks,
  type ThreadArtifactDTO,
} from '@cat-cafe/shared';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useArtifactLightbox } from '@/components/content-review/useArtifactLightbox';
import { messageFindReturnHref, requestMessageFindReturn } from '@/components/message-search/message-find-events';
import { useShellCopy } from '@/components/shell/shell-copy';
import { pushThreadRouteWithHistory } from '@/components/ThreadSidebar/thread-navigation';
import { artifactObjectId } from '@/components/workbench/real-surface-adapters';
import { useWorkspaceSurfaceVisibility } from '@/components/workbench/WorkspaceSurfaceVisibility';
import type { WorkspaceSurfaceDescriptor } from '@/components/workbench/workbench-contract';
import { artifactCardMetadata } from '@/components/workspace-home/artifact-card-metadata';
import { workspaceV3Copy } from '@/components/workspace-home/workspace-v3.shell-copy';
import { useCatData } from '@/hooks/useCatData';
import { useGlobalArtifacts } from '@/hooks/useGlobalArtifacts';
import { useThreadArtifacts } from '@/hooks/useThreadArtifacts';
import { resolveCatNameplateName } from '@/lib/cat-display-name';
import { useChatStore } from '@/stores/chatStore';
import { scrollToMessage } from '@/utils/scrollToMessage';
import { kickTeleportResolve, planTeleport } from '@/utils/teleport';
import { ArtifactShelfTabs } from './ArtifactShelfTabs';
import { ArtifactTypeSelect } from './ArtifactTypeSelect';
import type { GroupingMode } from './artifact-grouping';
import type { ArtifactListOrigin, ArtifactListView } from './artifact-list-state';
import { useProgressiveWorks } from './useProgressiveWorks';
import { useWorksViewportReturn } from './useWorksViewportReturn';
import { WorkGalleryCard } from './WorkGalleryCard';
import { worksPanelCopy } from './works-panel.shell-copy';
import '../workspace-home/workspace-v3.css';

export type WorksPanelProps = {
  threadId: string;
  width?: number;
  onClose?: () => void;
  onSelectArtifact?: (
    artifact: ThreadArtifactDTO | GlobalArtifactDTO,
    origin: ArtifactListOrigin,
    surface: WorkspaceSurfaceDescriptor,
  ) => void;
  initialView?: ArtifactListView;
};
type Work = ThreadArtifactDTO | GlobalArtifactDTO;
type Filter = ArtifactListView['filter'];
const sourceThread = (artifact: Work, host: string) => ('threadId' in artifact ? artifact.threadId : host);

/** The existing artifact-list owner and origin schema, with the original content open callback. */
export function ThreadWorksPanelV2({ threadId, width, onClose, onSelectArtifact, initialView }: WorksPanelProps) {
  const t = useShellCopy(worksPanelCopy);
  const findSessionId = initialView?.findSessionId;
  const canReturnToFind = messageFindReturnHref(findSessionId, threadId) !== null;
  const floating = useArtifactLightbox(threadId, onSelectArtifact);
  const cardCopy = useShellCopy(workspaceV3Copy);
  const { getCatById } = useCatData();
  const [scope, setScope] = useState(initialView?.scope ?? (threadId === 'default' ? 'global' : 'thread'));
  const [shelf, setShelf] = useState(initialView?.shelf ?? 'work');
  const listCopy = shelf === 'material' ? t.material : t;
  const [filter, setFilter] = useState<Filter>(initialView?.filter ?? 'all');
  const [query, setQuery] = useState(initialView?.query ?? '');
  const grouping: GroupingMode = initialView?.grouping ?? 'time';
  const [catFilter, setCatFilter] = useState<string | null>(initialView?.catFilter ?? null);
  const collapsed = initialView?.collapsed ?? [];
  const [notice, setNotice] = useState<string | undefined>();
  const previewOrigin = useRef<HTMLButtonElement | null>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const surfaceVisible = useWorkspaceSurfaceVisibility();
  const thread = useThreadArtifacts(threadId, 'works', surfaceVisible && scope === 'thread');
  const global = useGlobalArtifacts(scope === 'global', { view: 'works', type: filter, shelf }, undefined, {
    paused: !surfaceVisible,
  });
  const active = scope === 'global' ? global : thread;
  const globalWorks = useMemo(
    () => projectThreadWorks(global.artifacts, global.workLineage === 'resolved'),
    [global.artifacts, global.workLineage],
  );
  const workShelf: Work[] = scope === 'global' ? globalWorks : thread.works;
  const materials = (scope === 'global' ? global.artifacts : thread.artifacts).filter((item) =>
    isMaterialShelfArtifact(item),
  );
  const works: Work[] = shelf === 'material' ? materials : workShelf;
  const catalogueComplete = scope === 'global' ? global.complete && !global.incompleteSources : thread.materialComplete;
  const workComplete =
    active.complete && (scope !== 'global' || (global.workLineage === 'resolved' && !global.incompleteSources));
  const complete = shelf === 'material' ? catalogueComplete : workComplete;
  const allTypesRead = scope !== 'global' || filter === 'all';
  const author = (id: string | null) => {
    const cat = id ? getCatById(id) : undefined;
    return id && cat ? resolveCatNameplateName(id, getCatById) : cardCopy.unknownAuthor;
  };
  const meta = (artifact: Work) => artifactCardMetadata(artifact, author(artifact.catId), cardCopy);
  const workKey = (artifact: ThreadArtifactDTO) =>
    JSON.stringify(['threadId' in artifact ? artifact.threadId : threadId, artifactObjectId(artifact)]);
  const byAuthor =
    scope === 'global' && catFilter !== null ? works.filter((item) => (item.catId ?? '—') === catFilter) : works;
  useEffect(() => {
    if (
      surfaceVisible &&
      scope === 'thread' &&
      !active.loading &&
      !active.error &&
      filter !== 'all' &&
      !byAuthor.some((item) => matchesWorkType(item, filter))
    ) {
      setFilter('all');
    }
  }, [surfaceVisible, scope, active.loading, active.error, filter, byAuthor]);
  const visible = byAuthor.filter(
    (item) => matchesWorkType(item, filter) && item.name.toLowerCase().includes(query.trim().toLowerCase()),
  );
  const required = initialView?.viewport?.anchor
    ? visible.findIndex((artifact) => workKey(artifact) === initialView.viewport?.anchor?.key) + 1
    : initialView?.viewport
      ? visible.length
      : 0;
  const progressive = useProgressiveWorks(
    visible.length,
    JSON.stringify([threadId, scope, shelf, query, filter, catFilter]),
    scroll,
    required,
  );
  useWorksViewportReturn(
    scroll,
    initialView?.viewport,
    surfaceVisible && !active.loading && !active.error && shelf === (initialView?.shelf ?? 'work'),
  );
  useEffect(() => {
    setNotice(undefined);
  }, [threadId, scope]);
  const open = (artifact: Work) => {
    const list = scroll.current;
    const card =
      list &&
      [...list.querySelectorAll<HTMLElement>('[data-work-anchor]')].find(
        (node) => node.dataset.workAnchor === workKey(artifact),
      );
    const origin: ArtifactListOrigin = {
      kind: 'artifact-list',
      threadId,
      view: {
        scope,
        shelf,
        filter,
        query,
        grouping,
        catFilter,
        collapsed: [...collapsed],
        ...(findSessionId ? { findSessionId } : {}),
        ...(list
          ? {
              viewport: {
                scrollTop: Math.max(0, list.scrollTop),
                ...(card
                  ? {
                      anchor: {
                        key: workKey(artifact),
                        offset: card.getBoundingClientRect().top - list.getBoundingClientRect().top,
                      },
                    }
                  : {}),
              },
            }
          : {}),
      },
    };
    floating.open(artifact, origin, visible);
  };
  const jump = (artifact: Work) => {
    if (!artifact.sourceMessageId) {
      setNotice(cardCopy.unavailable);
      return;
    }
    const chat = useChatStore.getState();
    const plan = planTeleport({
      threadId: sourceThread(artifact, threadId),
      messageId: artifact.sourceMessageId,
      currentThreadId: chat.currentThreadId,
    });
    if (plan.navigateTo) pushThreadRouteWithHistory(plan.navigateTo, window);
    else if (plan.scrollNow) {
      scrollToMessage(plan.scrollNow);
      kickTeleportResolve();
    }
    chat.closeRightPanel();
  };
  const select = (artifact: Work) => {
    setNotice(undefined);
    if (artifact.type === 'widget' && !artifact.work && !(artifact.sourceMessageId && artifact.widgetBlockId))
      jump(artifact);
    else open(artifact);
  };

  return (
    <section
      className="v2-works-panel"
      data-testid="v2-works-panel"
      style={width ? { width, flexShrink: 0 } : undefined}
    >
      <header className="v2-works-header">
        {canReturnToFind && findSessionId && (
          <button
            type="button"
            className="shell-focusable mb-2 justify-self-start text-left text-xs text-cafe-secondary"
            onClick={() => requestMessageFindReturn(findSessionId)}
          >
            ‹ 回到查找
          </button>
        )}
        <div className="v2-works-topline">
          <ArtifactShelfTabs
            shelf={shelf}
            workCount={workComplete && allTypesRead ? workShelf.length : null}
            materialCount={catalogueComplete && allTypesRead ? materials.length : null}
            showMaterials={materials.length > 0 || shelf === 'material' || !catalogueComplete || !allTypesRead}
            labels={{ work: t.title, material: t.material.title, count: t.itemCount }}
            onChange={(value) => {
              if (value === shelf) return;
              setShelf(value);
              setFilter('all');
              setQuery('');
              setCatFilter(null);
              if (scroll.current) scroll.current.scrollTop = 0;
            }}
          />
          <span className="v2-works-count text-xs text-cafe-muted">
            {active.loading && !complete
              ? cardCopy.worksLoading
              : active.error && works.length === 0
                ? cardCopy.worksUnavailable
                : complete
                  ? t.latest
                  : scope === 'global'
                    ? listCopy.loaded(works.length)
                    : listCopy.incomplete}
          </span>
          <div className="v2-works-scope" role="group" aria-label={t.title}>
            {(['thread', 'global'] as const).map((value) => (
              <button
                key={value}
                type="button"
                className="shell-focusable"
                aria-pressed={scope === value}
                disabled={value === 'thread' && threadId === 'default'}
                onClick={() => {
                  if (value === scope) return;
                  setScope(value);
                  setFilter('all');
                  setQuery('');
                  setCatFilter(null);
                }}
              >
                {value === 'thread' ? t.thread : t.global}
              </button>
            ))}
          </div>
          {onClose && (
            <button type="button" className="shell-focusable" aria-label={t.close} onClick={onClose}>
              ×
            </button>
          )}
        </div>
        <div className="v2-works-tools">
          <input
            value={query}
            aria-label={listCopy.search}
            placeholder={listCopy.search}
            onChange={(event) => setQuery(event.target.value)}
            className="v2-works-search shell-focusable"
          />
          <ArtifactTypeSelect
            value={filter}
            artifacts={byAuthor}
            onChange={setFilter}
            label={listCopy.type}
            allTypes={t.allTypes}
            labels={t.filters}
          />
        </div>
        {scope === 'global' && (
          <div className="flex items-center gap-2 text-xs text-cafe-muted">
            {!active.loading && !active.error && !complete && (
              <span>
                {visible.length === 0 && global.hasMore ? listCopy.noneLoaded : listCopy.loadedMatches(visible.length)}
              </span>
            )}
            {global.stale && <span>{t.updates}</span>}
            {global.incompleteSources && <span role="status">{listCopy.incomplete}</span>}
            <button type="button" className="shell-focusable" disabled={global.loadingMore} onClick={global.restart}>
              {t.refresh}
            </button>
          </div>
        )}
        {active.error && !global.hasMore && (
          <button className="home-btn shell-focusable" type="button" onClick={active.refetch}>
            {t.retry}
          </button>
        )}
        {notice && <output className="text-xs">{notice}</output>}
      </header>
      <div ref={scroll} className="v2-works-scroll">
        {floating.error && <p role="alert">{floating.error}</p>}
        {!active.loading &&
          !active.error &&
          complete &&
          !visible.length &&
          !(scope === 'global' && global.incompleteSources) && <p className="text-xs">{listCopy.empty}</p>}
        {(works.length > 0 || (!active.loading && !active.error)) && (
          <>
            <div className="v2-works-grid">
              {visible.slice(0, progressive.limit).map((artifact) => (
                <div key={workKey(artifact)} data-work-anchor={workKey(artifact)}>
                  <WorkGalleryCard
                    artifact={artifact}
                    metadata={meta(artifact)}
                    onSelect={(card) => {
                      previewOrigin.current = card;
                      select(artifact);
                    }}
                    onOpenSource={artifact.sourceMessageId ? () => jump(artifact) : undefined}
                    sourceLabel={t.original}
                  />
                </div>
              ))}
            </div>
            {progressive.more && (
              <button
                ref={progressive.sentinel}
                type="button"
                className="work-gallery-more shell-focusable"
                onClick={progressive.loadMore}
              >
                {t.loadMore}
              </button>
            )}
          </>
        )}
        {scope === 'global' && !progressive.more && global.hasMore && (
          <button
            type="button"
            className="work-gallery-more shell-focusable"
            disabled={global.loadingMore}
            onClick={global.error ? global.refetch : global.loadMore}
          >
            {global.loadingMore ? t.reading : global.error ? t.retry : t.continueReading}
          </button>
        )}
        {scope === 'global' && !global.loading && !global.error && !global.hasMore && !complete && (
          <button type="button" className="work-gallery-more shell-focusable" onClick={global.restart}>
            {t.retry}
          </button>
        )}
      </div>
      {floating.lightbox}
    </section>
  );
}
