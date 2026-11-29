'use client';

import { type RefObject, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { resolveAvatarUrl } from '@/lib/avatar-url';
import type { MentionPickerItem, MentionPickerView } from '@/lib/mention-picker-model';
import type { CatOption } from './chat-input-options';
import { PluginTargetIcon } from './PluginTargetIcon';

interface ChatInputMenusProps {
  mentionView?: MentionPickerView;
  /** Backwards-compatible flat list input used by legacy/fixture callers. */
  catOptions?: CatOption[];
  showMentions: boolean;
  selectedIdx: number;
  onSelectIdx: (i: number) => void;
  onInsertMention: (opt: MentionPickerItem) => void;
  menuRef: RefObject<HTMLDivElement>;
}

function legacyOptionsToMentionView(catOptions: readonly CatOption[]): MentionPickerView {
  const flatItems: MentionPickerItem[] = catOptions.map((opt, flatIndex) => ({
    selectionKey: `legacy:${opt.id}`,
    id: opt.id,
    kind: opt.isGroup ? 'group' : opt.isPlugin ? 'plugin' : 'member',
    section: opt.isGroup ? 'group' : opt.isPlugin ? 'plugin' : 'family',
    flatIndex,
    label: opt.label,
    shortName: opt.label.replace(/^@/, ''),
    fullName: opt.label,
    subtitle: '',
    desc: opt.desc,
    insert: opt.insert,
    color: opt.color,
    avatar: opt.avatar,
    isGroup: opt.isGroup,
    isPlugin: opt.isPlugin,
    pluginIcon: opt.pluginIcon,
    isCloud: opt.isCloud,
    providerLabel: opt.providerLabel,
    inThreadRank: null,
    routePreferred: false,
    isLead: false,
    familyKey: 'legacy',
    breedShortLabel: '',
    matchReason: null,
  }));
  return {
    mode: 'browse',
    layout: 'compact',
    query: '',
    inThreadBar: [],
    groups: [],
    pluginItems: flatItems.filter((item) => item.kind === 'plugin'),
    groupItems: flatItems.filter((item) => item.kind === 'group'),
    flatItems,
  };
}

function GroupIcon({ size = 28 }: { size?: number }) {
  const iconSize = size <= 20 ? 'w-3 h-3' : 'w-4 h-4';
  return (
    <div
      className="rounded-full bg-cafe-surface flex items-center justify-center shrink-0"
      style={{ width: size, height: size }}
    >
      <svg className={`${iconSize} text-cafe-muted`} viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
        <path d="M7 8a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm7.5 1a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5ZM1.615 16.428a1.224 1.224 0 0 1-.569-1.175 6.002 6.002 0 0 1 11.908 0c.058.467-.172.92-.57 1.174A9.953 9.953 0 0 1 7 18a9.953 9.953 0 0 1-5.385-1.572ZM14.5 16h-.106c.07-.297.088-.611.048-.933a7.47 7.47 0 0 0-1.588-3.755 4.502 4.502 0 0 1 5.874 2.636.818.818 0 0 1-.36.98A7.465 7.465 0 0 1 14.5 16Z" />
      </svg>
    </div>
  );
}

function MentionAvatar({ item, size }: { item: MentionPickerItem; size: number }) {
  if (item.isGroup) return <GroupIcon size={size} />;
  if (item.isPlugin) return <PluginTargetIcon icon={item.pluginIcon} size={size} />;
  return (
    /* eslint-disable-next-line @next/next/no-img-element */
    <img
      src={resolveAvatarUrl(item.avatar)}
      alt={item.fullName}
      width={size}
      height={size}
      className="rounded-full object-cover shrink-0"
      style={{ width: size, height: size }}
      onError={(e) => {
        (e.target as HTMLImageElement).style.display = 'none';
      }}
    />
  );
}

function MatrixBrowseBody({
  mentionView,
  selectedIdx,
  selectedRef,
  onSelectIdx,
  onInsertMention,
}: {
  mentionView: MentionPickerView;
  selectedIdx: number;
  selectedRef: (node: HTMLButtonElement | null) => void;
  onSelectIdx: (i: number) => void;
  onInsertMention: (opt: MentionPickerItem) => void;
}) {
  const hasFooterChips = mentionView.pluginItems.length > 0 || mentionView.groupItems.length > 0;

  return (
    <>
      {mentionView.inThreadBar.length > 0 && (
        <div
          data-testid="mention-in-thread-bar"
          className="flex items-center gap-2 px-3 py-2 border-b border-cafe-subtle bg-cafe-surface-elevated/40 shrink-0"
        >
          <span className="text-label font-medium text-cafe-muted shrink-0 tracking-wide">本对话</span>
          <div className="flex flex-wrap items-center gap-1.5 min-w-0">
            {mentionView.inThreadBar.map((item) => {
              const active = item.flatIndex === selectedIdx;
              return (
                <button
                  key={item.selectionKey}
                  type="button"
                  ref={active ? selectedRef : undefined}
                  data-testid={`mention-in-thread-${item.id}`}
                  data-selected={active ? 'true' : undefined}
                  className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-1 text-left transition-colors ${
                    active
                      ? 'border-[var(--cafe-accent)] bg-cafe-surface-sunken shadow-xs'
                      : 'border-cafe-subtle bg-cafe-surface-canvas hover:bg-cafe-surface-elevated hover:border-cafe'
                  }`}
                  onMouseEnter={() => onSelectIdx(item.flatIndex)}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    onInsertMention(item);
                  }}
                >
                  <MentionAvatar item={item} size={20} />
                  <span className="text-xs font-semibold text-cafe-primary leading-none">{item.shortName}</span>
                  {item.subtitle && (
                    <span className="text-label text-cafe-muted leading-none max-w-[84px] truncate">
                      {item.subtitle}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </div>
      )}

      <div className="px-3 py-2 space-y-2.5">
        {mentionView.groups.map((group) => (
          <div key={group.familyKey} className="flex flex-col gap-1 sm:flex-row sm:items-start sm:gap-2.5">
            <div className="sm:w-11 shrink-0 sm:pt-2 flex items-center gap-1.5">
              <span
                className="w-0.5 h-3.5 rounded-full shrink-0"
                style={{ backgroundColor: group.accentColor }}
                aria-hidden="true"
              />
              <span className="text-label font-medium text-cafe-muted truncate">{group.shortLabel}</span>
            </div>
            <div className="flex-1 min-w-0 grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-1.5">
              {group.members.map((item) => {
                const active = item.flatIndex === selectedIdx;
                return (
                  <button
                    key={item.selectionKey}
                    type="button"
                    ref={active ? selectedRef : undefined}
                    data-testid={`mention-card-${item.id}`}
                    data-selected={active ? 'true' : undefined}
                    className={`w-full text-left px-2 py-1.5 rounded-xl border flex items-center gap-2 transition-colors min-w-0 ${
                      active
                        ? 'border-[var(--cafe-accent)] bg-cafe-surface-sunken shadow-xs'
                        : 'border-cafe-subtle bg-cafe-surface-elevated/45 hover:bg-cafe-surface-elevated hover:border-cafe'
                    }`}
                    onMouseEnter={() => onSelectIdx(item.flatIndex)}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      onInsertMention(item);
                    }}
                  >
                    <MentionAvatar item={item} size={26} />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1 min-w-0">
                        <span className="text-compact font-semibold text-cafe-primary leading-tight truncate">
                          {item.shortName}
                        </span>
                        {(item.isLead || item.routePreferred) && (
                          <span className="text-micro leading-none text-cafe-accent shrink-0" aria-hidden="true">
                            ★
                          </span>
                        )}
                        {item.isCloud && (
                          <span className="text-micro leading-none shrink-0" title={item.providerLabel}>
                            ☁️
                          </span>
                        )}
                      </div>
                      {item.subtitle && (
                        <div className="text-label text-cafe-muted leading-tight truncate mt-0.5">{item.subtitle}</div>
                      )}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        ))}
      </div>

      {hasFooterChips && (
        <div className="px-3 py-1.5 border-t border-cafe-subtle flex flex-wrap items-center gap-1.5">
          <span className="text-label text-cafe-muted mr-0.5">快捷</span>
          {[...mentionView.pluginItems, ...mentionView.groupItems].map((item) => {
            const active = item.flatIndex === selectedIdx;
            return (
              <button
                key={item.selectionKey}
                type="button"
                ref={active ? selectedRef : undefined}
                data-selected={active ? 'true' : undefined}
                className={`inline-flex items-center gap-1 rounded-lg border px-2 py-0.5 text-label transition-colors ${
                  active
                    ? 'border-[var(--cafe-accent)] bg-cafe-surface-sunken text-cafe-primary font-medium'
                    : 'border-cafe-subtle bg-cafe-surface-elevated/40 text-cafe-secondary hover:bg-cafe-surface-elevated'
                }`}
                onMouseEnter={() => onSelectIdx(item.flatIndex)}
                onMouseDown={(e) => {
                  e.preventDefault();
                  onInsertMention(item);
                }}
              >
                {item.isPlugin && <PluginTargetIcon icon={item.pluginIcon} size={14} />}
                <span>{item.shortName}</span>
                {item.subtitle && item.isGroup && <span className="text-cafe-muted">· {item.subtitle}</span>}
              </button>
            );
          })}
        </div>
      )}
    </>
  );
}

function RankedListBody({
  mentionView,
  selectedIdx,
  selectedRef,
  onSelectIdx,
  onInsertMention,
}: {
  mentionView: MentionPickerView;
  selectedIdx: number;
  selectedRef: (node: HTMLButtonElement | null) => void;
  onSelectIdx: (i: number) => void;
  onInsertMention: (opt: MentionPickerItem) => void;
}) {
  return (
    <div className="p-1.5 space-y-0.5">
      {mentionView.flatItems.map((item) => {
        const active = item.flatIndex === selectedIdx;
        return (
          <button
            key={item.selectionKey}
            type="button"
            ref={active ? selectedRef : undefined}
            data-testid={`mention-row-${item.id}`}
            data-selected={active ? 'true' : undefined}
            className={`w-full text-left px-2.5 py-2 rounded-xl flex items-center gap-2.5 transition-colors ${
              active ? 'bg-cafe-surface-sunken' : 'hover:bg-cafe-surface-elevated'
            }`}
            onMouseEnter={() => onSelectIdx(item.flatIndex)}
            onMouseDown={(e) => {
              e.preventDefault();
              onInsertMention(item);
            }}
          >
            <MentionAvatar item={item} size={28} />
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5 min-w-0 flex-wrap">
                <span className="text-sm font-semibold truncate" style={{ color: item.color }}>
                  {item.kind === 'member' ? item.fullName : item.label}
                </span>
                {item.kind === 'member' && item.subtitle && (
                  <span className="text-xs text-cafe-muted truncate">{item.subtitle}</span>
                )}
                {item.matchBadge && (
                  <span className="shrink-0 text-micro leading-tight px-1.5 py-0.5 rounded-md bg-cafe-surface border border-cafe-subtle text-cafe-secondary font-medium">
                    {item.matchBadge}
                  </span>
                )}
                {item.inThreadRank !== null && (
                  <span className="shrink-0 text-micro leading-tight px-1.5 py-0.5 rounded-md bg-cafe-surface text-cafe-accent font-medium">
                    本对话
                  </span>
                )}
                {item.isCloud && item.providerLabel && (
                  <span className="shrink-0 text-micro leading-tight px-1.5 py-0.5 rounded-full bg-cafe-surface border border-cafe-subtle text-[var(--semantic-info)]">
                    {'☁️ '}
                    {item.providerLabel}
                  </span>
                )}
              </div>
              <div className="text-xs text-cafe-muted truncate mt-0.5">{item.desc}</div>
            </div>
            {active && (
              <span className="shrink-0 text-micro font-medium px-1.5 py-0.5 rounded-md border border-cafe-subtle bg-cafe-surface-canvas text-cafe-muted">
                Enter
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}

export function ChatInputMenus({
  mentionView,
  catOptions,
  showMentions,
  selectedIdx,
  onSelectIdx,
  onInsertMention,
  menuRef,
}: ChatInputMenusProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [canScrollDown, setCanScrollDown] = useState(false);

  const resolvedView = useMemo(
    () => mentionView ?? legacyOptionsToMentionView(catOptions ?? []),
    [catOptions, mentionView],
  );

  const selectedRef = useCallback((node: HTMLButtonElement | null) => {
    if (node && typeof node.scrollIntoView === 'function') {
      node.scrollIntoView({ block: 'nearest' });
    }
  }, []);

  const isMatrixBrowse = resolvedView.mode === 'browse' && resolvedView.layout === 'matrix';
  const activeItem = resolvedView.flatItems[selectedIdx] ?? resolvedView.flatItems[0] ?? null;

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !showMentions) {
      setCanScrollDown(false);
      return;
    }
    const check = () => setCanScrollDown(el.scrollHeight > el.clientHeight + el.scrollTop + 4);
    check();
    el.addEventListener('scroll', check);
    return () => el.removeEventListener('scroll', check);
  }, [showMentions]);

  if (!showMentions) return null;

  const widthClass = isMatrixBrowse
    ? 'w-[min(640px,calc(100%-1rem))] max-w-[calc(100vw-1.5rem)]'
    : 'w-[min(420px,calc(100%-1rem))] max-w-[calc(100vw-1.5rem)]';

  return (
    <div
      ref={menuRef}
      data-testid="chat-mention-menu"
      data-mode={resolvedView.mode}
      data-layout={resolvedView.layout}
      className={`absolute bottom-full left-2 sm:left-4 mb-2 bg-cafe-surface-canvas rounded-2xl shadow-xl border border-cafe overflow-hidden ${widthClass} z-20 max-h-[min(460px,68vh)] flex flex-col`}
    >
      {resolvedView.mode === 'search' && (
        <div className="px-3 py-1.5 border-b border-cafe-subtle flex items-center justify-between gap-2 text-xs text-cafe-muted shrink-0">
          <span className="font-medium text-cafe-secondary truncate">匹配 @{resolvedView.query}</span>
          <span className="text-label shrink-0">小名 · 拼音首字母 · 型号</span>
        </div>
      )}

      <div ref={scrollRef} className="overflow-y-auto flex-1">
        {resolvedView.flatItems.length === 0 ? (
          <div className="px-4 py-3 text-xs text-cafe-muted">
            <div>没有匹配的成员或插件</div>
            <div className="text-label mt-0.5 opacity-80">试试小名、拼音首字母（如 ng / xty）或型号数字</div>
          </div>
        ) : isMatrixBrowse ? (
          <MatrixBrowseBody
            mentionView={resolvedView}
            selectedIdx={selectedIdx}
            selectedRef={selectedRef}
            onSelectIdx={onSelectIdx}
            onInsertMention={onInsertMention}
          />
        ) : (
          <RankedListBody
            mentionView={resolvedView}
            selectedIdx={selectedIdx}
            selectedRef={selectedRef}
            onSelectIdx={onSelectIdx}
            onInsertMention={onInsertMention}
          />
        )}
      </div>

      {canScrollDown && (
        <div className="px-4 py-1 text-micro text-cafe-muted text-center border-t border-cafe-subtle bg-gradient-to-t from-[var(--cafe-surface-elevated)] shrink-0">
          ↓ 还有更多
        </div>
      )}

      {isMatrixBrowse && activeItem ? (
        <div
          data-testid="mention-active-nameplate"
          className="px-3 py-1.5 text-xs border-t border-cafe-subtle bg-cafe-surface-elevated/40 flex items-center justify-between gap-3 shrink-0"
        >
          <div className="flex items-center gap-1.5 min-w-0 flex-1">
            <span
              className="w-2 h-2 rounded-full shrink-0"
              style={{ backgroundColor: activeItem.color }}
              aria-hidden="true"
            />
            <span className="font-medium text-cafe-primary shrink-0">{activeItem.fullName}</span>
            {activeItem.isCloud && activeItem.providerLabel && (
              <span className="shrink-0 text-micro leading-tight px-1.5 py-0.5 rounded-full bg-cafe-surface border border-cafe-subtle text-[var(--semantic-info)]">
                {'☁️ '}
                {activeItem.providerLabel}
              </span>
            )}
            <span className="text-cafe-muted truncate">· {activeItem.desc}</span>
          </div>
          <span className="text-label text-cafe-muted shrink-0 hidden sm:inline">
            ↑↓←→ 移动 · Enter 插入 · Esc 关闭
          </span>
        </div>
      ) : (
        <div className="px-3 py-1.5 text-label text-cafe-muted border-t border-cafe-subtle shrink-0">
          {'\u2191\u2193 \u9009\u62E9 \u00B7 Enter \u786E\u8BA4 \u00B7 Esc \u5173\u95ED'}
        </div>
      )}
    </div>
  );
}
