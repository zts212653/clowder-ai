import { createHash } from 'node:crypto';
import { storedMessageSource } from '../message-source.js';
import type { StoredMessage } from '../ports/MessageStore.js';
import { isSystemUserMessage } from '../visibility.js';

/** Canonical sender chooses the actor class; stored presentation only supplies display metadata. */
export function projectPublicMessageAttribution(message: StoredMessage & { type?: string }): {
  speaker: string;
  speakerLabel?: string;
} {
  const from = message.from;
  if (from?.kind === 'user') return { speaker: 'user' };
  if (from?.kind === 'agent') return { speaker: from.catId };
  if (
    from?.kind === 'system' ||
    isSystemUserMessage(message) ||
    message.sourceParseFailure ||
    message.type === 'system'
  )
    return { speaker: 'system' };
  const source = storedMessageSource(message);
  if (from?.kind === 'plugin' || from?.kind === 'external' || source?.connector || message.type === 'connector') {
    const label = (
      source?.label?.trim() ||
      source?.connector ||
      (from?.kind === 'plugin' ? '插件' : from?.kind === 'external' ? from.connectorId : '外部来源')
    ).slice(0, 80);
    const sender = (
      source?.sender?.name?.trim() || (from?.kind === 'plugin' ? undefined : source?.sender?.id?.trim())
    )?.slice(0, 80);
    return { speaker: 'connector', speakerLabel: sender ? `${label} · ${sender}` : label };
  }
  return { speaker: message.catId ?? 'user' };
}

export function canonicalMessageValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalMessageValue);
  if (value !== null && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => [k, canonicalMessageValue(v)]),
    );
  return value;
}

/** Text-only search revisions do not cover a changed quote source, publisher or paired comment. */
export function publishedMessageSourceDigest(message: StoredMessage): string {
  return createHash('sha256')
    .update(
      JSON.stringify(
        canonicalMessageValue({
          content: message.content,
          blocks: message.contentBlocks,
          from: message.from,
          catId: message.catId,
          source: storedMessageSource(message),
          attribution: projectPublicMessageAttribution(message),
          timestamp: message.timestamp,
        }),
      ),
    )
    .digest('hex');
}
