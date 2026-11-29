'use client';

import { usePluginTargets } from '@/hooks/usePluginMentionTargets';
import type { SenderMeta } from '@/lib/resolve-sender';
import { AvatarImageWithFallback } from './AvatarImageWithFallback';
import { ConnectorIcon } from './icons/ConnectorIcon';
import { WatcherAuthorAvatar } from './memory/page/MemoryAuthorBadge';

/** A member's avatar body; callers supply identity and optional interaction, never another frame. */
export function SenderAvatar(props: SenderAvatarProps) {
  return props.sender.pluginInstanceId ? <PluginSenderAvatar {...props} /> : <SenderAvatarBody {...props} />;
}

function PluginSenderAvatar(props: SenderAvatarProps) {
  const { knownTargets } = usePluginTargets();
  const avatar = knownTargets.find((target) => target.id === props.sender.pluginInstanceId)?.addressIcon;
  if (!avatar) return <SenderAvatarBody {...props} />;
  return (
    <SenderAvatarBody
      {...props}
      sender={{
        ...props.sender,
        avatar,
        icon: undefined,
        fallbackIcon: undefined,
      }}
    />
  );
}

type SenderAvatarProps = {
  sender: SenderMeta;
  className?: string;
  presentation?: 'inline' | 'message' | 'nameplate';
  shape?: 'round' | 'rounded-square';
  onClick?: () => void;
  actionLabel?: string;
  streaming?: boolean;
};

function SenderAvatarBody({
  sender,
  className = 'h-5 w-5',
  presentation = 'inline',
  shape = 'round',
  onClick,
  actionLabel,
  streaming = false,
}: SenderAvatarProps) {
  const message = presentation === 'message';
  const fullSize = presentation !== 'inline';
  const hasWatcherCat = Boolean(sender.watcherCatId);
  const image =
    sender.avatar ??
    (sender.icon && 'src' in sender.icon ? sender.icon.src : undefined) ??
    (!sender.icon && (sender.fallbackIcon?.startsWith('/') || sender.fallbackIcon?.startsWith('http'))
      ? sender.fallbackIcon
      : undefined);
  const Frame = onClick ? 'button' : 'span';
  return (
    <Frame
      type={onClick ? 'button' : undefined}
      onClick={onClick}
      aria-label={onClick ? (actionLabel ?? `编辑 ${sender.label}`) : undefined}
      aria-hidden={onClick ? undefined : true}
      data-sender-avatar={presentation}
      data-sender-avatar-shape={shape}
      className={`${fullSize ? `relative w-8 h-8 ${shape === 'rounded-square' ? 'rounded-lg' : 'rounded-full'} ${hasWatcherCat ? '' : 'overflow-hidden'}` : className} inline-flex shrink-0 items-center justify-center ${streaming ? 'animate-pulse' : ''} ${onClick ? 'cursor-pointer hover:opacity-80 transition-opacity' : ''}`}
      style={
        fullSize
          ? {
              backgroundColor: presentation === 'nameplate' ? 'var(--shell-work)' : 'var(--cafe-surface)',
              color: sender.color,
            }
          : undefined
      }
    >
      {sender.watcherCatId ? (
        <WatcherAuthorAvatar
          catId={sender.watcherCatId}
          cat={sender.watcherCat}
          size={fullSize ? 32 : 20}
          watcher
          ring={message ? 'cat' : 'none'}
          fetchCats={false}
        />
      ) : sender.initial && !image && !sender.icon && !sender.fallbackIcon ? (
        <span className="text-sm font-semibold leading-none" aria-hidden="true">
          {sender.initial}
        </span>
      ) : image || (!sender.icon && !sender.fallbackIcon) ? (
        <AvatarImageWithFallback
          src={image}
          alt=""
          className={fullSize ? 'w-full h-full object-cover' : `${className} rounded-full object-cover`}
        />
      ) : (
        <ConnectorIcon
          iconSpec={sender.icon}
          fallbackIcon={sender.fallbackIcon}
          watcherRoundId={sender.watcherRoundId}
          className={fullSize ? 'w-5 h-5' : className}
        />
      )}
      {message && !hasWatcherCat && (
        <span
          data-member-avatar-ring
          aria-hidden="true"
          className={`pointer-events-none absolute inset-0 ${shape === 'rounded-square' ? 'rounded-lg' : 'rounded-full'}`}
          style={{ boxShadow: `inset 0 0 0 1px ${sender.color}` }}
        />
      )}
    </Frame>
  );
}
