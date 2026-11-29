import {
  type ApprovalMaterialization,
  type ApprovalProducerId,
  isWatcherMemoryApproval,
  type RichBlock,
} from '@cat-cafe/shared';

function redactWatcherCatId(value: unknown, rawCatId: string): string | undefined {
  return typeof value === 'string' && rawCatId && value.includes(rawCatId)
    ? value.replaceAll(rawCatId, 'watcher-panel')
    : undefined;
}

function maskWatcherMaterialization(
  materialization: ApprovalMaterialization | undefined,
  rawCatId: string,
): ApprovalMaterialization | undefined {
  if (!materialization || !rawCatId) return materialization;
  if (materialization.state === 'succeeded') {
    const nextEffectProofRef = redactWatcherCatId(materialization.effectProofRef, rawCatId);
    return nextEffectProofRef !== undefined
      ? { ...materialization, effectProofRef: nextEffectProofRef }
      : materialization;
  }
  if (materialization.state === 'in_progress') {
    const nextAttemptRef = redactWatcherCatId(materialization.attemptRef, rawCatId);
    return nextAttemptRef !== undefined ? { ...materialization, attemptRef: nextAttemptRef } : materialization;
  }
  if (materialization.state === 'failed') {
    const nextFailureRef = redactWatcherCatId(materialization.failureRef, rawCatId);
    return nextFailureRef !== undefined ? { ...materialization, failureRef: nextFailureRef } : materialization;
  }
  return materialization;
}

/**
 * Single non-owner / cat-facing projection for watcher F221/F231 approvals.
 * Shared by HTTP approval-hub reads and in-process live companion recovery.
 */
export function maskWatcherApprovalForNonOwner<
  T extends {
    sourceFeatureId: ApprovalProducerId;
    requesterCatId: string;
    detail?: Record<string, unknown>;
    materialization?: ApprovalMaterialization;
  },
>(item: T): T {
  if (!isWatcherMemoryApproval(item)) return item;
  const rawCatId = item.requesterCatId;
  const detail = item.detail;
  let sanitizedDetail = detail;
  if (detail && rawCatId) {
    const nextTargetPath = redactWatcherCatId(detail.targetPath, rawCatId);
    const nextProofRef = redactWatcherCatId(detail.canonicalEffectProofRef, rawCatId);
    if (nextTargetPath !== undefined || nextProofRef !== undefined) {
      sanitizedDetail = {
        ...detail,
        ...(nextTargetPath !== undefined ? { targetPath: nextTargetPath } : {}),
        ...(nextProofRef !== undefined ? { canonicalEffectProofRef: nextProofRef } : {}),
      };
    }
  }
  const sanitizedMaterialization = maskWatcherMaterialization(item.materialization, rawCatId);
  return {
    ...item,
    requesterCatId: 'watcher-panel',
    ...(sanitizedDetail !== detail ? { detail: sanitizedDetail } : {}),
    ...(sanitizedMaterialization !== item.materialization ? { materialization: sanitizedMaterialization } : {}),
  };
}

export const WATCHER_PRIMER_CARD_CONTENT = '提议更新关系档案（primer）';
export const WATCHER_PRIMER_CARD_TITLE = '守望猫提议更新关系档案（primer）';
export const WATCHER_PRIMER_TARGET_LABEL = '关系档案（primer）';

const LEGACY_PRIMER_CONTENT_PATTERN = /^提议更新 .+ persona 的关系档案（primer）$/;
const LEGACY_PRIMER_TITLE_PATTERN = /^提议更新 .+ 的关系档案（primer）$/;
const LEGACY_PRIMER_PATH_PATTERN = /^relationship\/[^/]+-primer\.md$/;
const LEGACY_PRIMER_CONTENT_GLOBAL = /提议更新 [^\n]+? persona 的关系档案（primer）/g;
const LEGACY_PRIMER_TITLE_GLOBAL = /提议更新 [^\n]+? 的关系档案（primer）/g;
const LEGACY_PRIMER_PREFIX = '提议更新 ';
const LEGACY_PRIMER_CONTENT_TAIL = 'persona 的关系档案（primer）';
const LEGACY_PRIMER_TITLE_TAIL = '的关系档案（primer）';
const SUMMARY_TURN_HEADER_PATTERN = /^(\[([^\]]+)\] )/;
const PASSAGE_MATCH_SPEAKER_PREFIX = /^(\[passage match\] (?:(user|watcher-panel|[^\s:]+):\s)?)/;

function hasF231ApprovalMeta(meta: Record<string, unknown> | undefined): boolean {
  const approval = meta?.approval;
  return (
    typeof approval === 'object' &&
    approval !== null &&
    'producerId' in approval &&
    (approval as { producerId?: unknown }).producerId === 'F231'
  );
}

function isProfileUpdateCardBlock(block: RichBlock): block is Extract<RichBlock, { kind: 'card' }> {
  return block.kind === 'card' && (block.id.startsWith('profile-update-') || hasF231ApprovalMeta(block.meta));
}

/**
 * Strip member-keyed relationship primer paths from legacy persisted watcher F231
 * card blocks before returning them on non-owner / working-cat read paths.
 */
export function sanitizeWatcherProfileCardBlock(block: RichBlock): RichBlock {
  if (!isProfileUpdateCardBlock(block)) return block;
  let changed = false;
  let nextTitle = block.title;
  if (typeof block.title === 'string' && LEGACY_PRIMER_TITLE_PATTERN.test(block.title)) {
    changed = true;
    nextTitle = WATCHER_PRIMER_CARD_TITLE;
  }
  const nextFields = block.fields?.map((field) => {
    if (field.label === '目标' && LEGACY_PRIMER_PATH_PATTERN.test(field.value.trim())) {
      changed = true;
      return { ...field, value: WATCHER_PRIMER_TARGET_LABEL };
    }
    return field;
  });
  if (!changed) return block;
  return {
    ...block,
    title: nextTitle,
    ...(nextFields ? { fields: nextFields } : {}),
  };
}

export interface WatcherProfileCardMessageLike {
  content: string;
  from?: { kind?: string; service?: string } | null;
  source?: { connector?: string } | null;
  extra?: { rich?: { blocks?: readonly RichBlock[] } };
}

/**
 * Identify whether a persisted message is a watcher-originated F231 profile card.
 */
export function isWatcherProfileCardMessage(message: WatcherProfileCardMessageLike): boolean {
  const richBlocks = message.extra?.rich?.blocks;
  if (!richBlocks || richBlocks.length === 0) return false;
  const isWatcherSender =
    (message.from?.kind === 'system' && message.from.service === 'watcher-panel') ||
    message.source?.connector === 'watcher-panel';
  return isWatcherSender && richBlocks.some(isProfileUpdateCardBlock);
}

/**
 * Sanitize legacy persisted watcher F231 primer cards on working-cat read paths
 * (thread-context, get-message, pending-mentions, prompt history) without mutating
 * stored records or owner-only projections.
 */
export function sanitizeWatcherProfileCardMessage(message: WatcherProfileCardMessageLike): {
  content: string;
  richBlocks?: readonly RichBlock[];
} {
  const richBlocks = message.extra?.rich?.blocks;
  if (!isWatcherProfileCardMessage(message)) {
    return {
      content: message.content,
      ...(richBlocks?.length ? { richBlocks } : {}),
    };
  }
  const content = LEGACY_PRIMER_CONTENT_PATTERN.test(message.content.trim())
    ? WATCHER_PRIMER_CARD_CONTENT
    : message.content;
  const sanitizedBlocks = richBlocks?.map(sanitizeWatcherProfileCardBlock);
  return {
    content,
    ...(sanitizedBlocks?.length ? { richBlocks: sanitizedBlocks } : {}),
  };
}

function redactWatcherPrimerLineBody(lineBody: string, allowTruncated: boolean): string {
  let next = lineBody
    .replace(LEGACY_PRIMER_CONTENT_GLOBAL, WATCHER_PRIMER_CARD_CONTENT)
    .replace(LEGACY_PRIMER_TITLE_GLOBAL, WATCHER_PRIMER_CARD_TITLE);
  if (!allowTruncated) return next;
  const hadEllipsis = next.endsWith('...');
  const raw = hadEllipsis ? next.slice(0, -3) : next;
  if (!raw.startsWith(LEGACY_PRIMER_PREFIX)) return next;
  const rest = raw.slice(LEGACY_PRIMER_PREFIX.length);
  if (!rest) return next;
  const spaceIdx = rest.indexOf(' ');
  const tail = spaceIdx === -1 ? '' : rest.slice(spaceIdx + 1);
  if (tail === '' || LEGACY_PRIMER_CONTENT_TAIL.startsWith(tail) || LEGACY_PRIMER_TITLE_TAIL.startsWith(tail)) {
    next = hadEllipsis ? `${WATCHER_PRIMER_CARD_CONTENT}...` : WATCHER_PRIMER_CARD_CONTENT;
  }
  return next;
}

function isAnonymousWatcherEvidenceSpeaker(speaker: string | null | undefined): boolean {
  return !speaker || speaker === 'user' || speaker === 'watcher-panel';
}

/**
 * Check whether indexed text carries a legacy or sanitized watcher-primer phrase
 * that warrants canonical source verification when a message store is available.
 */
export function mayContainLegacyWatcherPrimerText(text: string | undefined): boolean {
  if (!text) return false;
  return (
    text.includes(LEGACY_PRIMER_PREFIX) ||
    text.includes(WATCHER_PRIMER_CARD_CONTENT) ||
    text.includes(WATCHER_PRIMER_CARD_TITLE)
  );
}

/**
 * Redact legacy watcher primer identity from already-indexed thread passages
 * (e.g. pre-existing SQLite indexes loaded before rebuild) while leaving ordinary
 * working-cat primer proposals and human prose referencing primer paths untouched.
 */
export function sanitizeWatcherPrimerPassageText(text: string, speaker?: string | null): string {
  if (!text || !text.includes(LEGACY_PRIMER_PREFIX)) return text;
  if (!isAnonymousWatcherEvidenceSpeaker(speaker) && !text.includes(WATCHER_PRIMER_CARD_TITLE)) return text;
  const lines = text.split('\n');
  let changed = false;
  const nextLines = lines.map((line, index) => {
    const isLast = index === lines.length - 1;
    const sanitized = redactWatcherPrimerLineBody(line, isLast && line.endsWith('...'));
    if (sanitized !== line) changed = true;
    return sanitized;
  });
  return changed ? nextLines.join('\n') : text;
}

/**
 * Redact legacy watcher primer identity (including 3,000-char truncated tails) from
 * pre-existing indexed thread summaries without altering ordinary human prose or
 * working-cat primer turns (`[catId] ...`).
 */
export function sanitizeWatcherPrimerEvidenceSummary(summary: string): string {
  if (!summary || !summary.includes(LEGACY_PRIMER_PREFIX)) return summary;
  const lines = summary.split('\n');
  let anonymousTurn = true;
  let changed = false;
  const nextLines = lines.map((line, index) => {
    const isLast = index === lines.length - 1;
    let prefix = '';
    let body = line;
    let isPassageMatch = false;
    const passageMatch = PASSAGE_MATCH_SPEAKER_PREFIX.exec(line);
    if (passageMatch) {
      isPassageMatch = true;
      prefix = passageMatch[1];
      body = line.slice(prefix.length);
      const speaker = passageMatch[2];
      anonymousTurn = isAnonymousWatcherEvidenceSpeaker(speaker);
    } else {
      const headerMatch = SUMMARY_TURN_HEADER_PATTERN.exec(line);
      if (headerMatch) {
        prefix = headerMatch[1];
        body = line.slice(prefix.length);
        const tag = headerMatch[2];
        anonymousTurn = tag === 'user' || tag === 'watcher-panel';
      }
    }
    if (!anonymousTurn && !line.includes(WATCHER_PRIMER_CARD_TITLE)) return line;
    const allowTruncated = isPassageMatch || (isLast && line.endsWith('...'));
    const sanitizedBody = redactWatcherPrimerLineBody(body, allowTruncated);
    const sanitizedLine = prefix + sanitizedBody;
    if (sanitizedLine !== line) changed = true;
    return sanitizedLine;
  });
  return changed ? nextLines.join('\n') : summary;
}

export interface WatcherEvidencePassageLike {
  docAnchor?: string;
  content: string;
  speaker?: string;
  context?: Array<{ docAnchor?: string; content: string; speaker?: string }>;
}

export interface WatcherEvidenceItemLike {
  anchor?: string;
  kind?: string;
  summary?: string;
  passages?: WatcherEvidencePassageLike[];
}

/**
 * Shared read-side boundary for thread evidence items returned from SQLite or
 * route search exits, ensuring pre-existing indexes cannot leak watcher primer identity.
 */
export function sanitizeWatcherPrimerEvidenceItem<T extends WatcherEvidenceItemLike>(item: T): T {
  const isThread = item.kind === 'thread' || Boolean(item.anchor?.startsWith('thread-'));
  if (!isThread) return item;
  const nextSummary =
    typeof item.summary === 'string' ? sanitizeWatcherPrimerEvidenceSummary(item.summary) : item.summary;
  let passagesChanged = false;
  const nextPassages = item.passages?.map((passage) => {
    const nextContent = sanitizeWatcherPrimerPassageText(passage.content, passage.speaker);
    let contextChanged = false;
    const nextContext = passage.context?.map((ctx) => {
      const nextCtxContent = sanitizeWatcherPrimerPassageText(ctx.content, ctx.speaker);
      if (nextCtxContent !== ctx.content) {
        contextChanged = true;
        return { ...ctx, content: nextCtxContent };
      }
      return ctx;
    });
    if (nextContent !== passage.content || contextChanged) {
      passagesChanged = true;
      return {
        ...passage,
        content: nextContent,
        ...(nextContext ? { context: nextContext } : {}),
      };
    }
    return passage;
  });
  if (nextSummary === item.summary && !passagesChanged) return item;
  return {
    ...item,
    ...(nextSummary !== item.summary ? { summary: nextSummary } : {}),
    ...(passagesChanged && nextPassages ? { passages: nextPassages } : {}),
  };
}
