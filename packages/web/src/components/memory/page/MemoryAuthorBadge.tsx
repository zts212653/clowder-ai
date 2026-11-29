'use client';

import { useState } from 'react';
import { PawIcon } from '@/components/icons/PawIcon';
import { WatcherEyeIcon } from '@/components/watcher/WatcherEyeIcon';
import { useCatData } from '@/hooks/useCatData';
import { isCanonicalAvatarUrl, resolveAvatarUrl } from '@/lib/avatar-url';

export function watcherAuthorLabel(catName: string, language: 'zh' | 'en' = 'zh'): string {
  return language === 'en' ? `Watcher (${catName})` : `守望猫（${catName}）`;
}

/** Inline member avatar with the F335 watcher eye badge anchored at the bottom-right corner. */
export function WatcherAuthorAvatar({
  catId,
  cat: providedCat,
  size = 20,
  watcher = false,
  title,
  ring = 'cat',
  fetchCats = true,
}: {
  catId: string;
  cat?: { avatar?: string; color?: { primary?: string } };
  size?: number;
  watcher?: boolean;
  title?: string;
  ring?: 'cat' | 'none';
  fetchCats?: boolean;
}) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const { getCatById } = useCatData({ fetch: fetchCats });
  const cat = providedCat ?? getCatById(catId);
  const avatarSrc = resolveAvatarUrl(cat?.avatar || '/avatars/default.png');
  const imgError = failedSrc === avatarSrc;
  const ringColor = cat?.color?.primary ?? 'var(--console-cat-fallback)';
  const badgeSize = size <= 16 ? 12 : size <= 20 ? 13 : 14;
  return (
    <span
      className="relative inline-flex shrink-0 align-middle"
      style={{ width: size, height: size }}
      title={title}
      data-watcher={watcher ? 'true' : undefined}
    >
      <span
        className={`inline-flex items-center justify-center overflow-hidden rounded-full bg-cafe-surface-elevated ${ring === 'cat' ? 'ring-2' : ''}`}
        style={{
          width: size,
          height: size,
          ...(ring === 'cat' ? { ['--tw-ring-color' as string]: ringColor } : {}),
        }}
      >
        {imgError ? (
          isCanonicalAvatarUrl(avatarSrc) ? (
            <span role="img" aria-label="这张图打不开了" title="这张图打不开了">
              —
            </span>
          ) : (
            <PawIcon className="text-micro" />
          )
        ) : (
          // biome-ignore lint/performance/noImgElement: inline member avatar, same source as CatAvatar/SuggestionAvatar
          <img
            src={avatarSrc}
            alt=""
            width={size}
            height={size}
            className="h-full w-full object-cover"
            onError={() => setFailedSrc(avatarSrc)}
          />
        )}
      </span>
      {watcher ? (
        <span
          data-testid="watcher-avatar-badge"
          aria-hidden="true"
          className="pointer-events-none absolute -bottom-0.5 -right-0.5 flex items-center justify-center rounded-full bg-[var(--shell-paper,var(--cafe-surface))] text-[var(--semantic-success)] shadow-[0_0_0_1.5px_var(--shell-paper,var(--cafe-surface))]"
          style={{ width: badgeSize, height: badgeSize }}
        >
          <WatcherEyeIcon className="h-[80%] w-[80%]" />
        </span>
      ) : null}
    </span>
  );
}

/** Inline watcher author chip used across Memory and approval surfaces: avatar + eye badge + 「守望猫（某某）」. */
export function MemoryWatcherAuthor({
  catId,
  catName,
  size = 18,
  suffix = '',
  ring = 'none',
  language = 'zh',
  fetchCats = true,
}: {
  catId: string;
  catName: string;
  size?: number;
  suffix?: string;
  ring?: 'cat' | 'none';
  language?: 'zh' | 'en';
  fetchCats?: boolean;
}) {
  const label = watcherAuthorLabel(catName, language);
  return (
    <span className="inline-flex items-center gap-1.5 align-middle" title={label}>
      <WatcherAuthorAvatar catId={catId} size={size} watcher title={label} ring={ring} fetchCats={fetchCats} />
      <span>
        {label}
        {suffix}
      </span>
    </span>
  );
}
