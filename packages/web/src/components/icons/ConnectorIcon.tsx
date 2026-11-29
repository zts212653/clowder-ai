import type { ConnectorIconSpec } from '@cat-cafe/shared';
import type { ComponentType } from 'react';
import { HubIcon } from '../hub-icons';
import { WatcherMessageAvatar } from '../watcher/WatcherMessageAvatar';
import {
  AuthKeyIcon,
  ConnectorImage,
  GitHubIcon,
  HoldBallIcon,
  MoonIcon,
  RefreshCwIcon,
  ReturnArrowIcon,
  RobotIcon,
  SchedulerIcon,
  SearchIcon,
  SettingsIcon,
  UsersIcon,
} from './ConnectorIcons';
import { BallotIcon } from './VoteIcons';

const SVG_ICON_MAP: Record<string, ComponentType<{ className?: string }>> = {
  github: GitHubIcon,
  ballot: BallotIcon,
  users: UsersIcon,
  scheduler: SchedulerIcon,
  settings: SettingsIcon,
  'hold-ball': HoldBallIcon,
  'auth-key': AuthKeyIcon,
  search: SearchIcon,
  robot: RobotIcon,
  'return-arrow': ReturnArrowIcon,
  'refresh-cw': RefreshCwIcon,
  moon: MoonIcon,
};

/** One registry icon renderer for body, Queue and reference surfaces. */
export function ConnectorIcon({
  iconSpec,
  fallbackIcon,
  watcherRoundId,
  className = 'w-4 h-4',
}: {
  iconSpec?: ConnectorIconSpec;
  fallbackIcon?: string;
  watcherRoundId?: string;
  className?: string;
}) {
  if (iconSpec && 'src' in iconSpec && iconSpec.src) {
    return <ConnectorImage src={iconSpec.src} alt="connector" className={className} />;
  }
  if (iconSpec?.type === 'svg') {
    if (iconSpec.iconId === 'watcher') return <WatcherMessageAvatar roundId={watcherRoundId} />;
    const Icon = SVG_ICON_MAP[iconSpec.iconId];
    if (Icon) return <Icon className={className} />;
  }
  if (fallbackIcon?.startsWith('/') || fallbackIcon?.startsWith('http')) {
    return <ConnectorImage src={fallbackIcon} alt="connector" className={className} />;
  }
  if (fallbackIcon === 'message') return <HubIcon name="message-circle" className={className} />;
  if (fallbackIcon) return <span className={className}>{fallbackIcon}</span>;
  return <RobotIcon className={className} />;
}
