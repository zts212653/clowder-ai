'use client';
import { useCatData } from '@/hooks/useCatData';
import { resolveAvatarUrl } from '@/lib/avatar-url';
import { WatcherEyeIcon } from '../watcher/WatcherEyeIcon';

/** Who is speaking on the row: the cat's avatar; the watcher carries the eye badge (F335 4a 标识). */
export function SuggestionAvatar({ catId, watcher }: { catId?: string; watcher: boolean }) {
  const { getCatById } = useCatData();
  const src = resolveAvatarUrl((catId ? getCatById(catId)?.avatar : undefined) || '/avatars/default.png');
  return (
    <span className="w-av" data-watcher={watcher ? 'true' : undefined}>
      {/* biome-ignore lint/performance/noImgElement: 16px member avatar, same source as CatAvatar */}
      <img src={src} width={16} height={16} alt="" />
      {watcher ? (
        <span className="eye">
          <WatcherEyeIcon />
        </span>
      ) : null}
    </span>
  );
}
