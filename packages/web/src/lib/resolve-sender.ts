/**
 * Unified sender resolution — co-creator is a first-class member.
 *
 * Replaces the repeated `senderCatId === null ? coCreator : getCatById(...)` branching
 * scattered across ReplyPill, ReplyPreviewBar, SummaryCard, MessageNavigator, etc.
 *
 * Usage:
 *   const sender = resolveSender(senderCatId, getCatById, coCreator);
 *   // sender.label  → "宪宪" | "始皇帝" | "unknown-cat"
 *   // sender.color  → resolved primary color (the identity fill), always non-null
 *   // sender.textColor → the colour to write text in: the readable name role for the co-creator, else the cat colour
 *   //                    (a cat's name role too, when the caller asks for it: `{ nameRole: true }`, new shell only)
 */

import {
  type ConnectorIconSpec,
  type ConnectorSource,
  getConnectorDefinition,
  isStaticConnectorId,
  type MessageFrom,
} from '@cat-cafe/shared';
import type { CoCreatorConfig } from '@/components/config-viewer-types';
import type { CatData } from '@/hooks/useCatData';
import { formatCatDisplayName } from '@/lib/cat-display-name';
import { catColorVar, catSlug } from '@/lib/cat-slug';
import { CO_CREATOR_COLOR, UNKNOWN_CAT_COLOR } from '@/lib/color-defaults';

export interface SenderMeta {
  /** Display name only; routing @handles belong to message content, not this label. */
  label: string;
  /** Resolved primary color — always a valid hex string. An identity fill, which may be dark in a dark theme. */
  color: string;
  /**
   * The colour to write text in, as a CSS colour. A cat's identity colour doubles as its text colour unless the caller asks
   * for the name role (see `ResolveSenderOptions`); the co-creator's is configurable (and cocoa by default), so their text
   * always uses the shared name role, which the theme keeps readable.
   */
  textColor: string;
  /** true when the canonical sender is the co-creator */
  isCoCreator: boolean;
  avatar?: string;
  /** Initial used when an external person has no projected avatar. */
  initial?: string;
  icon?: ConnectorIconSpec;
  fallbackIcon?: string;
  /** Current display lookup uses the canonical plugin instance, never its mutable alias. */
  pluginInstanceId?: string;
  /** Owner-only avatar lookup by immutable round, never by today's watcher configuration. */
  watcherRoundId?: string;
  /** Owner-only underlying cat for watcher memory submissions; never persisted on thread messages. */
  watcherCatId?: string;
  /** Optional already-resolved cat visual fields to reuse with WatcherAuthorAvatar. */
  watcherCat?: { avatar?: string; color?: { primary?: string } };
}

export interface MessageSenderIdentity {
  from?: MessageFrom;
  source?: ConnectorSource;
}

function resolveRegisteredConnectorIcon(
  connectorId: string | undefined,
  source: ConnectorSource | undefined,
  definitionIcon: ConnectorIconSpec | undefined,
): ConnectorIconSpec | undefined {
  if (
    connectorId === 'restart-recovery' &&
    (source?.label === '睡眠接续' || source?.icon === 'moon' || source?.icon === '💤')
  ) {
    return { type: 'svg', iconId: 'moon' };
  }
  return definitionIcon;
}

/** Display projection only. Source labels describe transport, never grant actor identity or authority. */
export function resolveMessageSender(
  message: MessageSenderIdentity,
  getCatById: (id: string) => CatData | undefined,
  coCreator: CoCreatorConfig,
  options: ResolveSenderOptions = {},
): SenderMeta {
  const from = message.from;
  if (from?.kind === 'user')
    return { ...resolveSender(null, getCatById, coCreator, options), avatar: coCreator.avatar };
  const catId = from?.kind === 'agent' ? from.catId : undefined;
  if (catId) return { ...resolveSender(catId, getCatById, coCreator, options), avatar: getCatById(catId)?.avatar };
  const source =
    from && (from.kind !== 'external' || message.source?.connector === from.connectorId) ? message.source : undefined;
  const connectorId = from?.kind === 'external' ? from.connectorId : source?.connector;
  const definition = connectorId ? getConnectorDefinition(connectorId) : undefined;
  const resolvedDefinitionIcon = resolveRegisteredConnectorIcon(connectorId, source, definition?.icon);
  const sourceName = source?.label || definition?.displayName || connectorId;
  const externalActorName =
    from?.kind === 'external' && !isStaticConnectorId(from.connectorId)
      ? (from.sender?.name ?? from.sender?.id)
      : undefined;
  const pluginActorName = from?.kind === 'plugin' ? source?.sender?.name : undefined;
  const label = externalActorName
    ? externalActorName
    : sourceName
      ? pluginActorName
        ? `${sourceName} · ${pluginActorName}`
        : sourceName
      : from?.kind === 'plugin'
        ? '插件'
        : from?.kind === 'system'
          ? from.service
          : '未知来源';
  const color = source?.themeColor ?? definition?.themeColor ?? '#64748B';
  return {
    label,
    color,
    textColor: color,
    isCoCreator: false,
    ...(from?.kind === 'plugin' ? { pluginInstanceId: from.instanceId } : {}),
    ...(externalActorName ? { initial: externalActorName.charAt(0) } : {}),
    icon:
      externalActorName || (from?.kind === 'plugin' && source?.icon)
        ? undefined
        : (resolvedDefinitionIcon ?? (source?.icon ? undefined : { type: 'svg', iconId: 'robot' })),
    ...(!externalActorName && source?.icon ? { fallbackIcon: source.icon } : {}),
    ...(from?.kind === 'system' &&
    from.service === 'watcher-panel' &&
    source?.connector === 'watcher-panel' &&
    typeof source.meta?.roundId === 'string'
      ? { watcherRoundId: source.meta.roundId }
      : {}),
  };
}

export interface ResolveSenderOptions {
  /**
   * Write a known cat in its readable name role (`--color-{cat}-text`, the token the message name uses) instead of in its
   * identity hex. The identity colour stays `color`, the fill that says who; only the text changes, so it reads on the
   * surface the theme draws. For the new shell only: classic is frozen, so the default is off and a caller that does not ask
   * gets the hex it always got. An unknown id has no token to point at and keeps its fallback hex.
   */
  nameRole?: boolean;
}

/** Identity marks follow the sender's current theme, like the classic message navigator. */
export function messageSenderThemeColor(
  message: MessageSenderIdentity,
  sender: SenderMeta,
  getCatById: (id: string) => CatData | undefined,
): string {
  if (sender.isCoCreator) return `var(--color-cocreator-primary, ${sender.color})`;
  const catId = message.from?.kind === 'agent' ? message.from.catId : undefined;
  const cat = catId ? getCatById(catId) : undefined;
  return cat && catSlug(cat.id) === cat.id ? `var(--color-${cat.id}-primary, ${sender.color})` : sender.color;
}

/**
 * Resolve any senderCatId to display metadata.
 *
 * - `null` → co-creator (co-creator is a member too)
 * - known catId → cat display name + cat color
 * - unknown catId → raw ID + fallback color
 */
export function resolveSender(
  senderCatId: string | null,
  getCatById: (id: string) => CatData | undefined,
  coCreator: CoCreatorConfig,
  options: ResolveSenderOptions = {},
): SenderMeta {
  // Co-creator — first-class member, not a "null fallback"
  if (senderCatId === null) {
    return {
      label: coCreator.name,
      color: coCreator.color?.primary ?? CO_CREATOR_COLOR.primary,
      textColor: 'var(--color-cocreator-text)',
      isCoCreator: true,
    };
  }

  // Known cat
  const cat = getCatById(senderCatId);
  if (cat) {
    return {
      label: formatCatDisplayName(cat),
      color: cat.color.primary,
      textColor: options.nameRole ? catColorVar(cat.id, 'text') : cat.color.primary,
      isCoCreator: false,
    };
  }

  // Unknown cat ID
  return {
    label: senderCatId,
    color: UNKNOWN_CAT_COLOR.primary,
    textColor: UNKNOWN_CAT_COLOR.primary,
    isCoCreator: false,
  };
}
