'use client';

import {
  type CliDiagnostics,
  mergeCodexStartupRecovery,
  preserveInteractiveBlockStates,
  type ReplyPreview,
  timelineMessageKind,
} from '@cat-cafe/shared';
import { type MouseEvent, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { readShellPresentation } from '@/components/shell/shell-presentation';
import { useThreadChatHistoryAdmission } from '@/components/thread-chat/ThreadChatRuntimeProvider';
import { recordDebugEvent } from '@/debug/invocationEventDebug';
import { selectThreadMessagesRaw } from '@/hooks/useThreadScopedSelectors';
import { resolveProviderSemanticMessage } from '@/lib/provider-semantic-registry';
import type { QueueEntry, TaskProgressItem, TimeoutDiagnostics } from '@/stores/chat-types';
import {
  type ChatMessage as ChatMessageData,
  captureThreadWorkspaceState,
  hydrateThreadWorkspaceState,
  useChatStore,
} from '@/stores/chatStore';
import { currentLocalWriteSeq } from '@/stores/local-write-clock';
import { withoutUnprovenOutputLayout } from '@/stores/message-output-layout';
import {
  findEarliestMessageByCursor,
  getMessageTimelineCursorTime,
  getMessageTimelineOrderTime,
} from '@/stores/message-timeline';
import { withQueuedInputPreviews } from '@/stores/queued-input-preview';
import { withSendAttempts } from '@/stores/send-attempt-projection';
import { ownsStreamedBody, withStreamedBodyOf } from '@/stores/streamed-body';
import type { TaskItem } from '@/stores/taskStore';
import { useTaskStore } from '@/stores/taskStore';
import { currentRecoveryGeneration, isDecidedByRead } from '@/stores/thread-recovery';
import { apiFetch } from '@/utils/api-client';
import { apiSessionIdentity } from '@/utils/api-session-identity';
import {
  CHAT_LAYOUT_CHANGED_EVENT,
  isChatReadingCaptureRequest,
  readChatLayoutViewportAnchor,
  readChatReadingInputTime,
} from '@/utils/chat-layout-change';
import { type ChatReadingInputFence, requestChatReadingInputFence } from '@/utils/chat-reading-input-fence';
import { ChatRestoreWriteCheckpoint, chatReadingClock } from '@/utils/chat-restore-write-checkpoint';
import {
  type CapturedChatReadingRef,
  type ChatReadingRef,
  type ChatReadingSnapshot,
  captureChatReadingRef,
  describeChatReadingAnchor,
  findChatReadingSuccessor,
  readChatReadingRef,
  readChatScrollState,
  releaseChatReadingRef,
  resolveChatReadingAnchor,
  type SavedScrollState,
  saveChatScrollState,
} from '@/utils/chat-scroll-memory';
import { type ChatUserScrollGesture, registerChatScrollOwner } from '@/utils/chat-scroll-owner';
import {
  findCrossPostTargetMessageId,
  peekPendingCrossPostScroll,
  resolveCrossPostScrollTarget,
} from '@/utils/crosspost-scroll-target';
import { completeMessageSource, retireMessageSource, sourceMessageElement } from '@/utils/entrusted-message-source';
import {
  loadThreadMessages as loadCachedMessages,
  loadThreadActiveState,
  loadThreadWorkspaceState,
  saveThreadMessages as saveMessagesSnapshot,
  saveThreadActiveState,
} from '@/utils/offline-store';
import {
  observeReadingRestore,
  type ReadingCancelSource,
  type ReadingDiagnosticContext,
  type ReadingDiagnosticRequest,
  type ReadingDiagnosticState,
  type ReadingInputDiagnostic,
  readingDiagnosticId,
  recordReadingCancellation,
} from '@/utils/reading-restore-diagnostics';
import {
  captureMessageScrollAnchor,
  captureMessageScrollAnchorForElement,
  captureMessageScrollAnchorForMessage,
  captureMessageScrollAnchorForRichBlock,
  highlightMessage,
  MESSAGE_VIEWPORT_MOUNTED_EVENT,
  type MessageScrollAnchor,
  matchesMessageScrollAnchor,
  resolveMessageElements,
  restoreMessageScrollAnchor,
  restoreTimelineScrollAnchor,
  scrollToMessage,
  type TimelineScrollAnchor,
} from '@/utils/scrollToMessage';
import {
  consumePendingTeleport,
  kickTeleportResolve,
  type PendingTeleport,
  peekPendingTeleport,
  resolvePendingTeleport,
  setPendingTeleport,
  shouldLoadOlderForTeleport,
  TELEPORT_RESOLVE_EVENT,
} from '@/utils/teleport';
import { type HistoryPageRange, historyRangeAfterRead } from './history-page-range';
import { hydrateQueueActiveInvocationSlots, type QueueActiveInvocationSlot } from './queue-active-invocation-hydration';
import { settleOwnedSendNotices } from './send-error-notice';
import { acknowledgeThreadHistoryWatermark, readThreadHistoryWatermark } from './thread-history-watermark';
import { useSendAttempts } from './useSendAttempts';
import { useViewportMessageTimeline } from './useViewportMessageTimeline';

type RestoreFrameKind = 'restore' | 'navigation' | 'correction';
type ReadingInterruption = { status: 'interrupted'; reason?: 'user-input' };
type ReadingRefreshResult = { status: 'ready' } | { status: 'unavailable' } | ReadingInterruption;
// These existing cancellation paths represent explicit reading actions. Lifecycle,
// replacement and abort failures stay distinguishable from the user taking over.
const USER_READING_CANCELLATIONS: ReadonlySet<ReadingCancelSource> = new Set([
  'native_input',
  'rail_input',
  'jump_latest',
  'reading_disclosure',
  'reading_capture',
  'viewport_anchor',
]);
type NavigationSettleSample = {
  top: number;
  messageAnchor: MessageScrollAnchor;
  fullyOffscreen: boolean;
  clippedStart: boolean;
  clippedFittingEnd: boolean;
};
type NavigationSettleState = {
  expiresAt: number;
  stableFrames: number;
  previousSample?: NavigationSettleSample;
};
type NavigationSettleResult =
  | { kind: 'retry' }
  | { kind: 'settled'; sample: NavigationSettleSample }
  | { kind: 'expired' };
type NativeScrollInput = {
  startTop: number;
  upward: boolean;
  pointerHeld: boolean;
  observationFrame: number | null;
  bottomTarget?: number;
};

export type { CapturedChatReadingRef, ChatReadingRef, ChatReadingSnapshot } from '@/utils/chat-scroll-memory';

export type ChatReadingRestoreReceipt =
  | { status: 'settled'; exact: boolean; position: SavedScrollState }
  | { status: 'unavailable' }
  | ReadingInterruption;

export type ChatMessageNavigationReceipt =
  | { status: 'settled'; threadId: string; messageId: string; position: SavedScrollState }
  | { status: 'interrupted' | 'unavailable' };

function bindReadingAbort<T>(receipt: Promise<T>, signal: AbortSignal | undefined, cancel: () => void): Promise<T> {
  if (!signal) return receipt;
  signal.addEventListener('abort', cancel, { once: true });
  if (signal.aborted) cancel();
  return receipt.finally(() => signal.removeEventListener('abort', cancel));
}

export type { ChatUserScrollGesture } from '@/utils/chat-scroll-owner';

const taskCacheByThread = new Map<string, TaskItem[]>();
// Only this History owner writes connected page coverage, cursor and exhaustion together.
const historyPageRangeByThread = new Map<string, HistoryPageRange>();
const SCROLL_BOTTOM_THRESHOLD_PX = 24;
const MAX_RESTORE_FRAMES = 90;
// Native smooth scroll can exceed 90 frames on high-refresh displays; bound elapsed time instead.
const MAX_NAVIGATION_SETTLE_MS = 3000;
const NAVIGATION_STABLE_FRAMES = 2;

export function __resetTaskCacheForTest() {
  taskCacheByThread.clear();
}

export function deriveQueueHydrationTargetCats({
  intentMode,
  previousTargetCats,
  activeCatIds,
}: {
  intentMode: 'execute' | 'ideate' | null | undefined;
  previousTargetCats: string[];
  activeCatIds: string[];
}): string[] {
  if (intentMode === 'ideate' && previousTargetCats.length > 0 && activeCatIds.length > 0) {
    return Array.from(new Set([...previousTargetCats, ...activeCatIds]));
  }
  return activeCatIds;
}

function isNearBottom(el: { scrollTop: number; scrollHeight: number; clientHeight: number }): boolean {
  return el.scrollHeight - el.clientHeight - el.scrollTop <= SCROLL_BOTTOM_THRESHOLD_PX;
}

function hasNativeScrollMovement(
  el: { scrollTop: number; scrollHeight: number; clientHeight: number },
  startTop: number,
  upward: boolean,
): boolean {
  // A shrinking card can clamp the old bottom upward before wheel pixels arrive.
  // Only movement beyond that now-valid starting position consumes the input.
  const clampedStartTop = Math.min(startTop, Math.max(0, el.scrollHeight - el.clientHeight));
  return upward ? el.scrollTop < clampedStartTop : el.scrollTop > clampedStartTop;
}

/**
 * Decide the bottom-follow anchor from a scroll observation. Geometry alone cannot distinguish
 * user scrolling from smooth-follow or layout corrections, so leaving bottom follow requires an
 * explicit upward-input signal. Intentional message jumps set the saved anchor to offset directly.
 *
 * Exported for unit testing — see __tests__/resolveScrollAnchor.test.ts.
 */
export function resolveScrollAnchor(
  el: { scrollTop: number; scrollHeight: number; clientHeight: number },
  prev: SavedScrollState | null,
  userScrolledUp = false,
): SavedScrollState['anchor'] {
  if (prev && userScrolledUp && hasNativeScrollMovement(el, prev.top, true)) return 'offset';
  // A small upward gesture can stop inside the bottom proximity band. Keep its
  // reading intent until movement toward the bottom, rather than treating a
  // later same-position layout observation as a request to follow again.
  if (
    prev?.anchor === 'offset' &&
    el.scrollTop <= prev.top &&
    el.scrollTop < Math.max(0, el.scrollHeight - el.clientHeight)
  )
    return 'offset';
  if (isNearBottom(el)) return 'bottom';
  return prev?.anchor === 'bottom' ? 'bottom' : 'offset';
}

function hasUserScrollInProgress(
  el: HTMLElement,
  saved: SavedScrollState,
  userScrolling: boolean,
  input: NativeScrollInput | null,
): boolean {
  const recordedTop = Math.min(saved.top, Math.max(0, el.scrollHeight - el.clientHeight));
  const inputStartTop = input ? Math.min(input.startTop, Math.max(0, el.scrollHeight - el.clientHeight)) : recordedTop;
  // Saving one native frame does not finish its animation. A passive geometry
  // correction between recorded frames would also cancel End/PageDown/wheel.
  // A click with no native movement still permits ordinary reading reflow.
  return userScrolling && (el.scrollTop !== recordedTop || el.scrollTop !== inputStartTop);
}

function rememberScrollState(threadId: string, el: HTMLElement, userScrolledUp = false, preserveOffsetAnchor = false) {
  const previous = readChatScrollState(threadId) ?? null;
  // Layout/clamping can put an explicit target at the bottom. Only new
  // reading input can replace that target with bottom-follow intent.
  const anchor =
    preserveOffsetAnchor && previous?.anchor === 'offset' && previous.messageAnchor
      ? 'offset'
      : resolveScrollAnchor(el, previous, userScrolledUp);
  if (anchor === 'bottom') {
    saveChatScrollState(threadId, { top: el.scrollTop, anchor });
    return;
  }
  const messageAnchor =
    preserveOffsetAnchor && previous?.anchor === 'offset'
      ? (previous.messageAnchor ?? captureMessageScrollAnchor(el))
      : captureMessageScrollAnchor(el);
  const messages = useChatStore.getState().getThreadState(threadId).messages;
  saveChatScrollState(threadId, {
    top: el.scrollTop,
    anchor,
    messageAnchor: messageAnchor ? describeChatReadingAnchor(messageAnchor, messages) : undefined,
  });
}

function tryRestoreSavedScrollState(el: HTMLElement, saved: SavedScrollState): boolean {
  const messageAnchorRestored =
    saved.anchor === 'offset' && saved.messageAnchor ? restoreMessageScrollAnchor(el, saved.messageAnchor) : false;
  if (messageAnchorRestored) return true;
  if (saved.anchor === 'offset' && saved.messageAnchor) return false;

  const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
  const targetTop = saved.anchor === 'bottom' ? maxTop : Math.min(saved.top, maxTop);
  el.scrollTop = targetTop;
  // A measured short page is already at bottom even when it cannot scroll.
  const canSettle = saved.anchor === 'bottom' ? el.clientHeight > 0 : maxTop >= saved.top;
  return canSettle && Math.abs(el.scrollTop - targetTop) <= 1;
}

function captureRestoreWritePosition(el: HTMLElement, messages: ChatMessageData[]): SavedScrollState {
  const anchor = captureMessageScrollAnchor(el);
  return {
    top: el.scrollTop,
    anchor: 'offset',
    ...(anchor ? { messageAnchor: describeChatReadingAnchor(anchor, messages) } : {}),
  };
}

function readingSettlementStillMatches(el: HTMLElement, position: SavedScrollState): boolean {
  if (el.scrollTop !== position.top) return false;
  if (position.anchor === 'bottom')
    return el.clientHeight > 0 && el.scrollTop === Math.max(0, el.scrollHeight - el.clientHeight);
  if (!position.messageAnchor) return true;
  return matchesMessageScrollAnchor(el, position.messageAnchor);
}

function captureNavigationSettleSample(
  el: HTMLElement,
  messageId: string,
  blockId?: string,
): NavigationSettleSample | undefined {
  const target = blockId ? sourceMessageElement(el, messageId, blockId) : resolveMessageElements([messageId], el)[0];
  const messageAnchor =
    blockId && target
      ? captureMessageScrollAnchorForRichBlock(el, target)
      : captureMessageScrollAnchorForMessage(el, messageId);
  if (!messageAnchor || !target) return undefined;
  const rect = (
    blockId ? target : (target.closest<HTMLElement>('[data-message-viewport-id]') ?? target)
  ).getBoundingClientRect();
  const targetRect = target.getBoundingClientRect();
  const viewport = el.getBoundingClientRect();
  if (blockId && (targetRect.height <= 0 || viewport.bottom <= viewport.top)) return undefined;
  return {
    top: el.scrollTop,
    messageAnchor,
    fullyOffscreen: rect.bottom <= viewport.top || rect.top >= viewport.bottom,
    clippedStart: targetRect.height > 0 && targetRect.top < viewport.top - 1,
    clippedFittingEnd:
      targetRect.height > 0 &&
      targetRect.height <= viewport.bottom - viewport.top &&
      targetRect.bottom > viewport.bottom + 1,
  };
}

function isStableNavigationSample(previous: NavigationSettleSample, current: NavigationSettleSample): boolean {
  // Smooth scrolling still moves by one pixel near its end. Treating those
  // frames as stationary saves an obsolete offset that later scrolls preserve.
  return (
    current.top === previous.top &&
    current.messageAnchor.viewportOffsetPx === previous.messageAnchor.viewportOffsetPx &&
    current.messageAnchor.richBlockViewportOffsetPx === previous.messageAnchor.richBlockViewportOffsetPx
  );
}

function advanceNavigationSettle(
  state: NavigationSettleState,
  el: HTMLElement | null,
  messageId: string,
  stale: boolean,
  blockId?: string,
): NavigationSettleResult {
  if (stale) return { kind: 'expired' };

  if (performance.now() >= state.expiresAt) return { kind: 'expired' };
  let sample = el ? captureNavigationSettleSample(el, messageId, blockId) : undefined;
  // Deferred messages/images can shift the target after the first smooth scroll.
  // A stationary offscreen offset is not a completed navigation. Every reply
  // needs its header: earlier rows can shrink after native start/center alignment
  // while leaving only the middle of that reply visible. A reply that fits in
  // this history viewport also needs its end; settling a clipped tail would
  // preserve the wrong offset through later passive layout corrections.
  if (
    el &&
    sample &&
    state.previousSample &&
    isStableNavigationSample(state.previousSample, sample) &&
    (sample.fullyOffscreen || sample.clippedStart || sample.clippedFittingEnd)
  ) {
    if (blockId) sourceMessageElement(el, messageId, blockId)?.scrollIntoView({ behavior: 'instant', block: 'center' });
    else restoreMessageScrollAnchor(el, { ...sample.messageAnchor, viewportOffsetPx: 0 });
    sample = captureNavigationSettleSample(el, messageId, blockId);
  }
  if (!sample) return { kind: 'retry' };

  state.stableFrames =
    state.previousSample && isStableNavigationSample(state.previousSample, sample) ? state.stableFrames + 1 : 0;
  state.previousSample = sample;
  return state.stableFrames >= NAVIGATION_STABLE_FRAMES ? { kind: 'settled', sample } : { kind: 'retry' };
}

const HISTORY_PAGE_SIZE = 50;
// In export mode (?export=true), load all messages in one request for screenshot capture.
// Normal browsing still uses 50-per-page pagination.
const EXPORT_LIMIT = 10000;
/** Stream output was live when it was cached, so the cache may trail the server: reload the thread whole. */
function cacheHoldsStreamOutput(messages: readonly ChatMessageData[]): boolean {
  return messages.some(
    (message) => message.type === 'assistant' && (message.origin === 'stream' || message.isStreaming === true),
  );
}

function isAbortError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'name' in err && (err as { name?: string }).name === 'AbortError';
}

type ReplaceHydrationMergeStats = {
  preservedLocalCount: number;
  mergedByIdCount: number;
};

type ReplaceHydrationMergeResult = {
  messages: ChatMessageData[];
  stats: ReplaceHydrationMergeStats;
};

type MessageExtra = NonNullable<ChatMessageData['extra']>;
type MessageRichPayload = MessageExtra['rich'];

function getMessageRichness(msg: ChatMessageData): [number, number, number, number] {
  return [
    msg.content.length,
    msg.thinking?.length ?? 0,
    msg.toolEvents?.length ?? 0,
    msg.extra?.rich?.blocks.length ?? 0,
  ];
}

function getMessagePhasePriority(msg: ChatMessageData): number {
  if (msg.origin === 'callback') return 2;
  if (msg.origin === 'stream') return 1;
  return 0;
}

function pickLongerText(a: string | undefined, b: string | undefined): string | undefined {
  if (!a) return b;
  if (!b) return a;
  return a.length >= b.length ? a : b;
}

function pickRicherToolEvents(
  a: ChatMessageData['toolEvents'],
  b: ChatMessageData['toolEvents'],
): ChatMessageData['toolEvents'] {
  if (!a?.length) return b;
  if (!b?.length) return a;
  return a.length >= b.length ? a : b;
}

function mergeRichPayload(
  preferred: MessageRichPayload | undefined,
  fallback: MessageRichPayload | undefined,
): MessageRichPayload | undefined {
  if (!preferred && !fallback) return undefined;
  const blocks = [...(preferred?.blocks ?? [])];
  const seen = new Set(blocks.map((block) => block.id));
  for (const block of fallback?.blocks ?? []) {
    if (seen.has(block.id)) continue;
    seen.add(block.id);
    blocks.push(block);
  }
  return { v: 1 as const, blocks: preserveInteractiveBlockStates(blocks, fallback?.blocks ?? []) };
}

type RequiredMessageExtraFields = {
  [Key in Exclude<keyof MessageExtra, 'rich'>]-?: MessageExtra[Key] | undefined;
};

function pickMessageExtraField<Key extends keyof MessageExtra>(
  preferred: ChatMessageData['extra'],
  fallback: ChatMessageData['extra'],
  key: Key,
): MessageExtra[Key] | undefined {
  return preferred?.[key] ?? fallback?.[key];
}

function mergeMessageExtra(
  preferred: ChatMessageData['extra'],
  fallback: ChatMessageData['extra'],
): ChatMessageData['extra'] | undefined {
  const rich = mergeRichPayload(preferred?.rich, fallback?.rich);
  const pick = <Key extends keyof MessageExtra>(key: Key) => pickMessageExtraField(preferred, fallback, key);
  // This object is intentionally exhaustive and fail-closed: adding a typed
  // ChatMessage.extra carrier makes TypeScript require an explicit merge rule,
  // while unknown runtime properties are still discarded. Most carriers are
  // immutable/additive projections, so the selected message wins and the other
  // side only fills a missing field. `rich` merges structurally; startupRecovery
  // chooses its own monotonic version independently of body preference.
  const fields: RequiredMessageExtraFields = {
    pluginAddressedReceipt: pick('pluginAddressedReceipt'),
    targetResponse:
      preferred?.targetResponse && fallback?.targetResponse
        ? preferred.targetResponse.revision >= fallback.targetResponse.revision
          ? preferred.targetResponse
          : fallback.targetResponse
        : pick('targetResponse'),
    targetResponseResult: pick('targetResponseResult'),
    // No fallback inheritance: this layout belongs to the selected full body.
    outputLayout: preferred?.outputLayout,
    providerSummary: pick('providerSummary'),
    liveCompanion: pick('liveCompanion'),
    watcher: pick('watcher'),
    custodyOfferV1: pick('custodyOfferV1'),
    evolutionUseSourceV1: pick('evolutionUseSourceV1'),
    runtimeInteractionCard: pick('runtimeInteractionCard'),
    contentModificationRequestV1: pick('contentModificationRequestV1'),
    contentModificationReceiptV1: pick('contentModificationReceiptV1'),
    semanticEvent: pick('semanticEvent'),
    routingWarnings: pick('routingWarnings'),
    crossPost: pick('crossPost'),
    stream: pick('stream'),
    turnExecution: pick('turnExecution'),
    auxiliaryTurnExecutions: pick('auxiliaryTurnExecutions'),
    targetCats: pick('targetCats'),
    messageBundle: pick('messageBundle'),
    isExplicitPost: pick('isExplicitPost'),
    scheduler: pick('scheduler'),
    timeoutDiagnostics: pick('timeoutDiagnostics'),
    // F212 Phase B: diagnostics outlive one live event and must survive hydration.
    cliDiagnostics: pick('cliDiagnostics'),
    governanceBlocked: pick('governanceBlocked'),
    freshness: pick('freshness'),
    cloudBridgeRetry: pick('cloudBridgeRetry'),
    cloudBridgeReturn: pick('cloudBridgeReturn'),
    recall: pick('recall'),
    coordination: pick('coordination'),
    localReviewVerdict: pick('localReviewVerdict'),
    systemKind: pick('systemKind'),
    a2aRouting: pick('a2aRouting'),
    recovery: pick('recovery'),
    systemInfo: pick('systemInfo'),
    providerRecovery: pick('providerRecovery'),
    startupRecovery: mergeCodexStartupRecovery(preferred?.startupRecovery, fallback?.startupRecovery),
  };
  const definedFields = Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as Omit<
    MessageExtra,
    'rich'
  >;
  if (!rich && Object.keys(definedFields).length === 0) return undefined;

  return {
    ...(rich ? { rich } : {}),
    ...definedFields,
  };
}

function getMessageOrderTimestamp(msg: ChatMessageData): number {
  return getMessageTimelineOrderTime(msg);
}

function shouldPreferCurrentMessage(current: ChatMessageData, history: ChatMessageData): boolean {
  const currentPhasePriority = getMessagePhasePriority(current);
  const historyPhasePriority = getMessagePhasePriority(history);
  if (currentPhasePriority !== historyPhasePriority) {
    return currentPhasePriority > historyPhasePriority;
  }

  // Once both sides are already at callback phase, authoritative server history
  // should win unless the local callback is strictly newer. This prevents a stale
  // cached callback bubble from surviving thread-switch hydration until the next F5.
  if (currentPhasePriority === 2) {
    return getMessageOrderTimestamp(current) > getMessageOrderTimestamp(history);
  }

  const currentRichness = getMessageRichness(current);
  const historyRichness = getMessageRichness(history);
  for (let i = 0; i < currentRichness.length; i++) {
    if (currentRichness[i] === historyRichness[i]) continue;
    return currentRichness[i]! > historyRichness[i]!;
  }
  return false;
}

function isProcessingResponse(message: ChatMessageData): boolean {
  return message.lifecycle?.kind === 'response' && message.lifecycle.status === 'processing';
}

function isCommittedResponse(message: ChatMessageData): boolean {
  return message.lifecycle?.kind === 'response' && message.lifecycle.status !== 'processing';
}

function mergeSameIdHydrationMessage(
  history: ChatMessageData,
  current: ChatMessageData,
  currentIsNewer = false,
): ChatMessageData {
  const merged = mergeSameIdHydrationFields(history, current, currentIsNewer);
  // A committed response is the server's final truth: its body and lifecycle win outright;
  // fields only this client holds (custody offers, blob URLs) still merge as usual.
  if (isCommittedResponse(history)) {
    return {
      ...merged,
      content: history.content,
      toolEvents: history.toolEvents,
      thinking: history.thinking,
      thinkingChunks: history.thinkingChunks,
      ...(history.metadata ? { metadata: history.metadata } : {}),
      lifecycle: history.lifecycle,
      isStreaming: false,
    };
  }
  // PR-3a2: and a read taken while it was still processing never takes the terminal back.
  if (isCommittedResponse(current) && isProcessingResponse(history)) return current;
  // #6727 R4: the page holds the whole stream up to `streamNextIndex`, and the draft has no stream
  // position: it neither fills nor extends that body (an empty text or tool list included), whether
  // or not the page wrote after the read was issued. Only the lifecycle can be the read's.
  if (isProcessingResponse(history) && ownsStreamedBody(current)) {
    const lifecycle = currentIsNewer && current.lifecycle ? current.lifecycle : history.lifecycle;
    return {
      ...withStreamedBodyOf(merged, current),
      lifecycle,
      streamPrefix: 'complete',
      streamNextIndex: current.streamNextIndex,
    };
  }
  // PR-3a2: what the page wrote after this read was issued is newer than the read; the read only
  // fills what the page lacks.
  if (currentIsNewer)
    return current.lifecycle || !history.lifecycle ? merged : { ...merged, lifecycle: history.lifecycle };
  if (isProcessingResponse(history) && current.streamPrefix === 'incomplete') {
    // The page lacks its start: the draft is what it can show until the terminal snapshot.
    return { ...withStreamedBodyOf(merged, history), lifecycle: history.lifecycle, streamPrefix: 'incomplete' };
  }
  return history.lifecycle ? { ...merged, lifecycle: history.lifecycle } : merged;
}

function mergeSameIdHydrationFields(
  history: ChatMessageData,
  current: ChatMessageData,
  currentIsNewer = false,
): ChatMessageData {
  const preferCurrent = currentIsNewer || shouldPreferCurrentMessage(current, history);
  const preferred = preferCurrent ? current : history;
  const fallback = preferCurrent ? history : current;
  const toolEvents = pickRicherToolEvents(preferred.toolEvents, fallback.toolEvents);
  const thinking = pickLongerText(preferred.thinking, fallback.thinking);
  const getConsistentThinkingChunks = (message: ChatMessageData): string[] | undefined => {
    if (!message.thinkingChunks || message.thinkingChunks.length === 0) return undefined;
    const rendered = message.thinkingChunks.join('\n\n---\n\n');
    if (!message.thinking || rendered === message.thinking) {
      return message.thinkingChunks;
    }
    return undefined;
  };
  const preferredThinkingChunks = getConsistentThinkingChunks(preferred);
  const fallbackThinkingChunks = getConsistentThinkingChunks(fallback);
  const thinkingChunks =
    (thinking && thinking === preferred.thinking ? preferredThinkingChunks : undefined) ??
    (thinking && thinking === fallback.thinking ? fallbackThinkingChunks : undefined);
  const extra = mergeMessageExtra(preferred.extra, fallback.extra);

  const merged: ChatMessageData = {
    ...fallback,
    ...preferred,
    content: preferred.content || fallback.content,
    ...((preferred.contentBlocks ?? fallback.contentBlocks)
      ? { contentBlocks: preferred.contentBlocks ?? fallback.contentBlocks }
      : {}),
    ...(toolEvents ? { toolEvents } : {}),
    ...((preferred.metadata ?? fallback.metadata) ? { metadata: preferred.metadata ?? fallback.metadata } : {}),
    ...(thinking ? { thinking } : {}),
    ...(thinkingChunks ? { thinkingChunks } : {}),
    ...(extra ? { extra } : {}),
    ...((preferred.summary ?? fallback.summary) ? { summary: preferred.summary ?? fallback.summary } : {}),
    ...((preferred.source ?? fallback.source) ? { source: preferred.source ?? fallback.source } : {}),
    ...((preferred.visibility ?? fallback.visibility)
      ? { visibility: preferred.visibility ?? fallback.visibility }
      : {}),
    ...((preferred.whisperTo ?? fallback.whisperTo) ? { whisperTo: preferred.whisperTo ?? fallback.whisperTo } : {}),
    ...((preferred.revealedAt ?? fallback.revealedAt)
      ? { revealedAt: preferred.revealedAt ?? fallback.revealedAt }
      : {}),
    ...((preferred.deliveredAt ?? fallback.deliveredAt)
      ? { deliveredAt: preferred.deliveredAt ?? fallback.deliveredAt }
      : {}),
    ...((preferred.timelineOrderAt ?? fallback.timelineOrderAt) !== undefined
      ? { timelineOrderAt: preferred.timelineOrderAt ?? fallback.timelineOrderAt }
      : {}),
    ...((preferred.replyTo ?? fallback.replyTo) ? { replyTo: preferred.replyTo ?? fallback.replyTo } : {}),
    ...((preferred.replyPreview ?? fallback.replyPreview)
      ? { replyPreview: preferred.replyPreview ?? fallback.replyPreview }
      : {}),
    ...(preferred.mentionsUser || fallback.mentionsUser ? { mentionsUser: true } : {}),
    ...(preferred.isStreaming !== undefined ? { isStreaming: preferred.isStreaming } : {}),
  };
  if (extra) return merged;

  // The top-level spreads above may contain a runtime-only `extra`. When the
  // typed fail-closed merge accepted no carrier, remove that raw object instead
  // of accidentally preserving it through the preferred message.
  const withoutExtra = { ...merged };
  delete withoutExtra.extra;
  return withoutExtra;
}

/** What a replace read records when it is issued (PR-3a2): the recovery round and the write count. */
export interface ReplaceReadIssue {
  recoveryGeneration: number;
  localWriteSeq: number;
}

export function issueReplaceRead(threadId: string): ReplaceReadIssue {
  return { recoveryGeneration: currentRecoveryGeneration(threadId), localWriteSeq: currentLocalWriteSeq() };
}

export interface ReplaceReadTiming {
  /** Recovery round of the thread when the read was issued. */
  recoveryGeneration?: number;
  /** Recovery round of the thread when the read landed (defaults to the issuing round). */
  landedInGeneration?: number;
  /** `local-write-clock` count when the read was issued. */
  localWriteSeq?: number;
}

/**
 * A pending copy decided by this read: the read's version. The page keeps what the read cannot know —
 * that it lacks the start of a running reply (so live deltas still do not splice in) and metadata it
 * wrote after the read was issued. A terminal the page holds is durable, so a read issued in the
 * deciding round returns it too.
 */
function decidedVersion(history: ChatMessageData, current: ChatMessageData, metadataIsNewer: boolean): ChatMessageData {
  return {
    ...history,
    ...(current.streamPrefix === 'incomplete' ? { streamPrefix: 'incomplete' as const } : {}),
    ...(metadataIsNewer && current.metadata ? { metadata: current.metadata } : {}),
  };
}

function withoutPendingMark(message: ChatMessageData): ChatMessageData {
  if (message.cachedFrom !== 'unsubscribed') return message;
  const kept = { ...message };
  delete kept.cachedFrom;
  delete kept.recoveryGeneration;
  return kept;
}

/**
 * Fetched history and local records share one identity: the message id. A record the page
 * returns is merged with its local copy by id; a local record the page does not contain is
 * kept (optimistic sends, live rows, older pages), except copies the server decides: IndexedDB
 * copies, and copies pending since a recovery round this read was issued in or after (PR-3a2,
 * contract §3.11.2) — for those the read's version wins (keeping the page's stream-prefix verdict
 * and a terminal), and a copy it lacks is unloaded (older pages are fetched again on scroll).
 *
 * PR-3a2 (#6727 R1/R2) adds the read's timing, per part of a message (`local-write-clock`):
 * - a copy whose body the page wrote after the read was issued is newer than the read: the read
 *   fills what it lacks and never takes it back; written after the round began, it is also proof the
 *   message is alive, which decides a pending copy;
 * - metadata the page wrote after the read was issued stays, whatever happens to the body; activity
 *   clocks and streaming flags are bookkeeping and prove nothing;
 * - a pending copy from a newer round than the read keeps its mark either way;
 * - a read issued before the round it lands in brings back pending versions: records it adds are
 *   marked for that round, so the read that decides the round can still unload them.
 * Exported for unit testing.
 */
export function mergeReplaceHydrationMessages(
  historyMsgs: ChatMessageData[],
  currentMsgs: ChatMessageData[],
  options?: ReplaceReadTiming,
): ReplaceHydrationMergeResult {
  const historyIndexById = new Map(historyMsgs.map((message, index) => [message.id, index]));
  const mergedMsgs = [...historyMsgs];
  const matched = new Set<number>();
  let preservedLocalCount = 0;
  let mergedByIdCount = 0;
  const issued = options?.recoveryGeneration;
  const landed = options?.landedInGeneration ?? issued;
  const issuedAt = options?.localWriteSeq;
  const bodyIsNewer = (message: ChatMessageData) =>
    issuedAt !== undefined && (message.localBodyWriteSeq ?? 0) > issuedAt;
  const metadataIsNewer = (message: ChatMessageData) =>
    issuedAt !== undefined && (message.localMetadataWriteSeq ?? 0) > issuedAt;
  const keepNewerMetadata = (merged: ChatMessageData, current: ChatMessageData) =>
    metadataIsNewer(current) && current.metadata ? { ...merged, metadata: current.metadata } : merged;

  for (const currentMsg of currentMsgs) {
    const historyIndex = historyIndexById.get(currentMsg.id);
    if (historyIndex !== undefined) matched.add(historyIndex);
    if (bodyIsNewer(currentMsg)) {
      const kept = isDecidedByRead(currentMsg, issued) ? withoutPendingMark(currentMsg) : currentMsg;
      if (historyIndex === undefined) {
        mergedMsgs.push(kept);
        preservedLocalCount++;
      } else {
        mergedMsgs[historyIndex] = mergeSameIdHydrationMessage(mergedMsgs[historyIndex]!, kept, true);
        mergedByIdCount++;
      }
      continue;
    }
    if (isDecidedByRead(currentMsg, issued)) {
      if (historyIndex !== undefined) {
        mergedMsgs[historyIndex] = decidedVersion(mergedMsgs[historyIndex]!, currentMsg, metadataIsNewer(currentMsg));
      }
      continue;
    }
    const msg = currentMsg;
    if (historyIndex !== undefined) {
      const merged = keepNewerMetadata(mergeSameIdHydrationMessage(mergedMsgs[historyIndex]!, msg), msg);
      mergedMsgs[historyIndex] =
        msg.cachedFrom === 'unsubscribed'
          ? { ...merged, cachedFrom: 'unsubscribed', recoveryGeneration: msg.recoveryGeneration }
          : merged;
      mergedByIdCount++;
      continue;
    }
    mergedMsgs.push(msg);
    preservedLocalCount++;
  }
  if (issued !== undefined && landed !== undefined && issued < landed) {
    for (let index = 0; index < historyMsgs.length; index++) {
      if (matched.has(index)) continue;
      mergedMsgs[index] = { ...mergedMsgs[index]!, cachedFrom: 'unsubscribed', recoveryGeneration: landed };
    }
  }

  return { messages: mergedMsgs.map(withoutUnprovenOutputLayout), stats: { preservedLocalCount, mergedByIdCount } };
}

/**
 * Hook for managing chat history: fetching, pagination, scroll handling.
 * Extracted from ChatContainer to reduce component size.
 *
 * @param threadId - The active thread ID (from URL route param).
 */
export function useChatHistory(
  threadId: string,
  { tasks: tasksNeeded = true, needed = true }: { tasks?: boolean; needed?: boolean | number } = {},
) {
  const historyAdmission = useThreadChatHistoryAdmission();
  const historyConsumerIdRef = useRef<symbol | null>(null);
  historyConsumerIdRef.current ??= Symbol('thread-chat-history-consumer');
  const historyConsumerId = historyConsumerIdRef.current;
  const {
    rawMessages,
    pendingQueue,
    currentThreadId: storeCurrentThreadId,
    isLoadingHistory,
    hasMore,
    replaceThreadMessages,
    hydrateThread,
    setThreadLoadingHistory,
    setCatInvocation,
    replaceThreadTargetCats,
    updateThreadCatStatus,
    setQueue,
    isOfflineSnapshot,
  } = useChatStore(
    useShallow((s) => ({
      rawMessages: selectThreadMessagesRaw(s, threadId),
      pendingQueue: s.currentThreadId === threadId ? s.queue : s.threadStates[threadId]?.queue,
      currentThreadId: s.currentThreadId,
      isLoadingHistory: s.isLoadingHistory,
      hasMore: s.hasMore,
      replaceThreadMessages: s.replaceThreadMessages,
      hydrateThread: s.hydrateThread,
      setThreadLoadingHistory: s.setThreadLoadingHistory,
      setCatInvocation: s.setCatInvocation,
      replaceThreadTargetCats: s.replaceThreadTargetCats,
      updateThreadCatStatus: s.updateThreadCatStatus,
      setQueue: s.setQueue,
      isOfflineSnapshot: s.isOfflineSnapshot,
    })),
  );
  const { setTasks } = useTaskStore(useShallow((state) => ({ setTasks: state.setTasks })));

  const messagesEndRef = useRef<HTMLDivElement>(null);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const sendAttempts = useSendAttempts(threadId, rawMessages, pendingQueue, !!needed);
  const presentedMessages = useMemo(
    () =>
      withSendAttempts(
        withQueuedInputPreviews(rawMessages, pendingQueue, threadId),
        sendAttempts,
        threadId,
        pendingQueue,
      ),
    [rawMessages, pendingQueue, threadId, sendAttempts],
  );
  const messages = useViewportMessageTimeline(threadId, presentedMessages);

  // Scroll state for prepend handling
  const prevFirstIdRef = useRef<string | null>(null);
  const prevCountRef = useRef(0);
  const scrollSnapshotRef = useRef<number | null>(null);
  const restoreFrameRef = useRef<number | null>(null);
  const restoreFrameKindRef = useRef<RestoreFrameKind | null>(null);
  const restoreGenerationRef = useRef(0);
  const restoreWritesRef = useRef(new ChatRestoreWriteCheckpoint());
  const readingSettlementRef = useRef<ChatReadingInputFence | null>(null);
  const navigationHighlightRef = useRef<(() => void) | undefined>(undefined);
  const readingOwnerIdRef = useRef<string | undefined>(undefined);
  readingOwnerIdRef.current ??= readingDiagnosticId();
  const readingOwnerMountedRef = useRef<string | null>(null);
  const readingRefreshRef = useRef<{
    resolve: (result: ReadingRefreshResult) => void;
    diagnostic?: ReadingDiagnosticContext;
  } | null>(null);
  const readingReceiptRef = useRef<{
    snapshot: ChatReadingSnapshot;
    diagnostic?: ReadingDiagnosticContext;
    resolve: (receipt: ChatReadingRestoreReceipt) => void;
  } | null>(null);
  const navigationReceiptRef = useRef<{
    threadId: string;
    messageId: string;
    source?: PendingTeleport;
    teleport?: PendingTeleport;
    resolve: (receipt: ChatMessageNavigationReceipt) => void;
  } | null>(null);
  const finishMessageNavigation = useCallback((forThread: string, messageId: string, position?: SavedScrollState) => {
    const pending = navigationReceiptRef.current;
    if (!pending || pending.threadId !== forThread || pending.messageId !== messageId) return;
    navigationReceiptRef.current = null;
    const el = scrollContainerRef.current;
    if (
      position &&
      pending.source &&
      el &&
      threadIdRef.current === forThread &&
      useChatStore.getState().currentThreadId === forThread
    )
      completeMessageSource(pending.source, el);
    else if (!position && pending.source) retireMessageSource(pending.source);
    pending.resolve(
      position ? { status: 'settled', threadId: forThread, messageId, position } : { status: 'unavailable' },
    );
  }, []);
  const finishReadingRestore = useCallback((position?: SavedScrollState) => {
    const pending = readingReceiptRef.current;
    if (!pending) return;
    readingReceiptRef.current = null;
    const original = pending.snapshot.position;
    const exact =
      position?.anchor === original.anchor &&
      (original.anchor === 'bottom' ||
        (position.anchor === 'offset' &&
          original.messageAnchor !== undefined &&
          position.messageAnchor !== undefined &&
          position.messageAnchor.messageId === original.messageAnchor.messageId &&
          position.messageAnchor?.viewportOffsetPx === original.messageAnchor?.viewportOffsetPx));
    pending.resolve(position ? { status: 'settled', exact, position } : { status: 'unavailable' });
  }, []);
  const readingRestoreRef = useRef<{ threadId: string; saved: SavedScrollState; cursor?: string } | null>(null);
  const [readingRestoreRequest, setReadingRestoreRequest] = useState(0);
  const historyPhaseRef = useRef({ hasMore, isOfflineSnapshot, isLoadingHistory });
  historyPhaseRef.current = { hasMore, isOfflineSnapshot, isLoadingHistory };
  const userScrollUpRef = useRef(false);
  const userScrollIntentRef = useRef(false);
  const userScrollInputRef = useRef<NativeScrollInput | null>(null);
  const previousTimelineIdsRef = useRef<string[]>([]);
  const previousTimelineThreadRef = useRef(threadId);
  const userScrollGestureRef = useRef<symbol | null>(null);

  // Track loading guard per-thread to prevent double-fetch
  const loadingRef = useRef(false);

  // P1 fix: AbortController to cancel in-flight requests on thread switch
  const abortRef = useRef<AbortController | null>(null);
  // Always-current threadId for stale response checks
  const threadIdRef = useRef(threadId);
  threadIdRef.current = threadId;

  const isStaleThreadRequest = useCallback((controller: AbortController, capturedThreadId: string) => {
    return controller.signal.aborted || abortRef.current !== controller || threadIdRef.current !== capturedThreadId;
  }, []);

  const cancelPendingFrame = useCallback(() => {
    readingSettlementRef.current?.cancel();
    readingSettlementRef.current = null;
    restoreGenerationRef.current += 1;
    restoreFrameKindRef.current = null;
    if (restoreFrameRef.current !== null) {
      cancelAnimationFrame(restoreFrameRef.current);
      restoreFrameRef.current = null;
    }
  }, []);

  const clearUserScrollIntent = useCallback(() => {
    const input = userScrollInputRef.current;
    if (input && input.observationFrame !== null) {
      cancelAnimationFrame(input.observationFrame);
    }
    userScrollInputRef.current = null;
    userScrollIntentRef.current = false;
    userScrollUpRef.current = false;
  }, []);

  const readingDiagnosticState = useCallback(
    (context: ReadingDiagnosticContext): ReadingDiagnosticState => {
      const restorePending = readingReceiptRef.current?.diagnostic === context;
      return {
        readerMounted: readingOwnerMountedRef.current === threadId,
        refreshPending: readingRefreshRef.current?.diagnostic === context,
        restorePending,
        settlementPending: restorePending && readingSettlementRef.current !== null,
      };
    },
    [threadId],
  );

  const cancelPendingRestore = useCallback(
    (
      cancelSource: ReadingCancelSource,
      preserveUserGesture = false,
      preserveReadingReceipt = false,
      preserveNavigationReceipt = false,
      preserveRestoreWrites = false,
      input?: ReadingInputDiagnostic,
    ) => {
      recordReadingCancellation(
        [
          readingRefreshRef.current?.diagnostic,
          preserveReadingReceipt ? undefined : readingReceiptRef.current?.diagnostic,
        ],
        readingDiagnosticState,
        cancelSource,
        input,
      );
      const interruption: ReadingInterruption = USER_READING_CANCELLATIONS.has(cancelSource)
        ? { status: 'interrupted', reason: 'user-input' }
        : { status: 'interrupted' };
      readingRefreshRef.current?.resolve(interruption);
      readingRefreshRef.current = null;
      if (!preserveRestoreWrites) restoreWritesRef.current.invalidate();
      navigationHighlightRef.current?.();
      navigationHighlightRef.current = undefined;
      if (!preserveReadingReceipt && readingReceiptRef.current) {
        readingReceiptRef.current.resolve(interruption);
        readingReceiptRef.current = null;
      }
      if (!preserveNavigationReceipt && navigationReceiptRef.current) {
        const pending = navigationReceiptRef.current;
        if (pending.source) retireMessageSource(pending.source);
        if (pending.teleport && peekPendingTeleport(pending.threadId) === pending.teleport)
          consumePendingTeleport(pending.threadId);
        pending.resolve({ status: 'interrupted' });
        navigationReceiptRef.current = null;
      }
      const pendingSource = peekPendingTeleport(threadId);
      if (USER_READING_CANCELLATIONS.has(cancelSource) && pendingSource?.sourceAction) {
        retireMessageSource(pendingSource);
        consumePendingTeleport(threadId);
      }
      if (!preserveUserGesture) {
        userScrollGestureRef.current = null;
        clearUserScrollIntent();
      }
      cancelPendingFrame();
    },
    [cancelPendingFrame, clearUserScrollIntent, readingDiagnosticState, threadId],
  );

  const followBottomAnchor = useCallback((behavior: ScrollBehavior = 'auto') => {
    const currentThread = threadIdRef.current;
    const el = scrollContainerRef.current;
    if (!el || useChatStore.getState().currentThreadId !== currentThread) return;

    // Wheel intent precedes the browser's scroll event. Do not let passive
    // reflow pull toward the bottom before that upward movement is observed.
    if (userScrollIntentRef.current && userScrollUpRef.current) return;

    const saved = readChatScrollState(currentThread);
    if (saved?.anchor !== 'bottom') return;

    messagesEndRef.current?.scrollIntoView({ behavior });
    saveChatScrollState(currentThread, {
      top: Math.max(0, el.scrollHeight - el.clientHeight),
      anchor: 'bottom',
    });
  }, []);

  const markScrollIntent = useCallback(
    (upward: boolean, pointerHeld = false, diagnosticInput?: ReadingInputDiagnostic) => {
      readingRestoreRef.current = null;
      cancelPendingRestore(
        diagnosticInput ? 'native_input' : 'rail_input',
        false,
        false,
        false,
        false,
        diagnosticInput,
      );
      // The gesture revokes the old restore, but subsequent layout changes still
      // follow what is visible now. Refresh the existing anchor before a late
      // history response can reuse the canceled position.
      const el = scrollContainerRef.current;
      if (!el) return;
      const forThread = threadIdRef.current;
      if (useChatStore.getState().currentThreadId === forThread) {
        rememberScrollState(forThread, el, upward);
      }
      userScrollIntentRef.current = true;
      userScrollUpRef.current = upward && el.scrollTop > 0;
      const input: NativeScrollInput = { startTop: el.scrollTop, upward, pointerHeld, observationFrame: null };
      userScrollInputRef.current = input;
      // Pressing a scrollbar is a held gesture: the first drag can be delayed
      // by the reader, and native scrollbars need not send pointermove to us.
      if (pointerHeld) return;

      // Observe through the next paint: an earlier layout end must not consume
      // compositor movement, but input consumed elsewhere cannot pin this owner.
      let framesRemaining = 2;
      const observeMovement = () => {
        if (userScrollInputRef.current !== input) return;
        input.observationFrame = null;
        if (
          scrollContainerRef.current !== el ||
          threadIdRef.current !== forThread ||
          useChatStore.getState().currentThreadId !== forThread
        ) {
          clearUserScrollIntent();
          return;
        }
        if (hasNativeScrollMovement(el, input.startTop, input.upward)) return;
        if (--framesRemaining > 0) {
          input.observationFrame = requestAnimationFrame(observeMovement);
          return;
        }
        clearUserScrollIntent();
        if (!isNearBottom(el)) followBottomAnchor('auto');
      };
      input.observationFrame = requestAnimationFrame(observeMovement);
    },
    [cancelPendingRestore, clearUserScrollIntent, followBottomAnchor],
  );

  const jumpToLatest = useCallback(() => {
    const currentThread = threadIdRef.current;
    const el = scrollContainerRef.current;
    if (!el || useChatStore.getState().currentThreadId !== currentThread) return;

    cancelPendingRestore('jump_latest');
    readingRestoreRef.current = null;
    userScrollUpRef.current = false;
    saveChatScrollState(currentThread, {
      top: Math.max(0, el.scrollHeight - el.clientHeight),
      anchor: 'bottom',
    });
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [cancelPendingRestore]);

  const scheduleRestore = useCallback(
    (initialSaved: SavedScrollState, options?: { beforePaint: boolean }) => {
      let saved = initialSaved;
      cancelPendingRestore('restore_schedule', false, true, false, true);
      restoreFrameKindRef.current = 'restore';
      const generation = restoreGenerationRef.current;
      let framesRemaining = MAX_RESTORE_FRAMES;
      // Capture threadId at schedule time so a stale callback can't mutate
      // the next thread's scroll state if it fires before effect cleanup.
      const scheduledForThread = threadIdRef.current;

      const apply = () => {
        // Stale guard: if thread switched before cleanup cancelled us, no-op.
        if (generation !== restoreGenerationRef.current) return;
        if (threadIdRef.current !== scheduledForThread) {
          cancelPendingRestore('restore_thread_change');
          return;
        }

        const el = scrollContainerRef.current;
        if (!el) {
          restoreFrameRef.current = null;
          restoreFrameKindRef.current = null;
          finishReadingRestore();
          return;
        }

        // Formalization can change the DOM id while this intent is pending.
        // Only the existing bubble owner may resolve that identity, uniquely.
        if (saved.anchor === 'offset' && saved.messageAnchor) {
          const resolved = resolveChatReadingAnchor(
            saved.messageAnchor,
            useChatStore.getState().getThreadState(scheduledForThread).messages,
          );
          if (resolved && resolved.messageId !== saved.messageAnchor.messageId) {
            saved = { ...saved, messageAnchor: resolved };
            if (readingRestoreRef.current?.threadId === scheduledForThread) readingRestoreRef.current.saved = saved;
          }
        }

        const phase = historyPhaseRef.current;
        const savedAnchor = saved.anchor === 'offset' ? saved.messageAnchor : undefined;
        const missingAnchor =
          savedAnchor &&
          !useChatStore
            .getState()
            .getThreadState(scheduledForThread)
            .messages.some((m) => m.id === savedAnchor.messageId);
        const waitingForHistory = missingAnchor && (phase.hasMore || phase.isOfflineSnapshot || phase.isLoadingHistory);
        if (waitingForHistory) {
          // Missing messages wait for the history owner, without spending the
          // layout budget. Available cached anchors can already restore visually.
          restoreFrameRef.current = null;
          return;
        }
        const beforeRestore = captureRestoreWritePosition(
          el,
          useChatStore.getState().getThreadState(scheduledForThread).messages,
        );
        let restored = tryRestoreSavedScrollState(el, saved);
        // Ordinary revisits retain the surviving message when a former source
        // card no longer renders. Explicit source/return receipts remain exact.
        if (
          !restored &&
          framesRemaining === 1 &&
          savedAnchor?.richBlockId &&
          !readingReceiptRef.current &&
          !peekPendingTeleport(scheduledForThread)?.sourceAction &&
          !phase.isLoadingHistory &&
          !phase.isOfflineSnapshot
        ) {
          // Only looks: a revisit never opens a fold the owner closed.
          const card = sourceMessageElement(el, savedAnchor.messageId, savedAnchor.richBlockId, false);
          if (!card || card.getBoundingClientRect().height <= 0) {
            saved = {
              top: saved.top,
              anchor: 'offset',
              messageAnchor: describeChatReadingAnchor(
                { messageId: savedAnchor.messageId, viewportOffsetPx: savedAnchor.viewportOffsetPx },
                useChatStore.getState().getThreadState(scheduledForThread).messages,
              ),
            };
            if (readingRestoreRef.current?.threadId === scheduledForThread) readingRestoreRef.current.saved = saved;
            restored = tryRestoreSavedScrollState(el, saved);
          }
        }
        restoreWritesRef.current.record(el, beforeRestore, el.scrollTop, chatReadingClock());
        if (restored) {
          const settledPosition = { ...saved, top: el.scrollTop };
          saveChatScrollState(scheduledForThread, settledPosition);
          restoreFrameRef.current = null;
          // Cache/IDB geometry is useful immediately, but cannot certify a
          // return. Keep this intent (and its layout ownership) until the
          // history effect revalidates the anchor against the fresh page.
          if (phase.isLoadingHistory || phase.isOfflineSnapshot) return;
          const inputFence = readingReceiptRef.current ? requestChatReadingInputFence(el) : null;
          if (inputFence) {
            const receipt = readingReceiptRef.current;
            readingSettlementRef.current = inputFence;
            const ownsSettlement = () =>
              generation === restoreGenerationRef.current &&
              readingSettlementRef.current === inputFence &&
              readingReceiptRef.current === receipt;
            const authoritativeHistory = () =>
              threadIdRef.current === scheduledForThread &&
              useChatStore.getState().currentThreadId === scheduledForThread &&
              !historyPhaseRef.current.isLoadingHistory &&
              !historyPhaseRef.current.isOfflineSnapshot;
            const finish = (confirmed: boolean) => {
              if (!ownsSettlement()) return;
              readingSettlementRef.current = null;
              inputFence.cancel();
              if (restoreFrameRef.current !== null) cancelAnimationFrame(restoreFrameRef.current);
              restoreFrameRef.current = null;
              restoreFrameKindRef.current = null;
              readingRestoreRef.current = null;
              finishReadingRestore(
                confirmed && authoritativeHistory() && readingSettlementStillMatches(el, settledPosition)
                  ? settledPosition
                  : undefined,
              );
              window.dispatchEvent(new Event(CHAT_LAYOUT_CHANGED_EVENT));
            };
            // Keep the original restore budget. No additional writer or arbitrary
            // timeout may convert an unacknowledged child's queue into exact success.
            const waitForInputQueue = () => {
              if (generation !== restoreGenerationRef.current || readingSettlementRef.current !== inputFence) return;
              if (--framesRemaining <= 0) finish(false);
              else restoreFrameRef.current = requestAnimationFrame(waitForInputQueue);
            };
            void inputFence.result.then(finish);
            restoreFrameRef.current = requestAnimationFrame(waitForInputQueue);
            return;
          }
          readingRestoreRef.current = null;
          finishReadingRestore(settledPosition);
          restoreFrameKindRef.current = null;
          window.dispatchEvent(new Event(CHAT_LAYOUT_CHANGED_EVENT));
          return;
        }

        framesRemaining -= 1;
        if (framesRemaining <= 0) {
          restoreFrameRef.current = null;
          // Even a layout miss cannot certify absence from a tentative page.
          // The authoritative history transition retries with a fresh budget.
          if (phase.isLoadingHistory || phase.isOfflineSnapshot) return;
          restoreFrameKindRef.current = null;
          finishReadingRestore();
          return;
        }
        restoreFrameRef.current = requestAnimationFrame(apply);
      };

      if (options?.beforePaint) apply();
      else restoreFrameRef.current = requestAnimationFrame(apply);
    },
    [cancelPendingRestore, finishReadingRestore],
  );

  // Product navigation captures this surface; it never reads another container's pixels.
  const captureReadingPosition = useCallback((): ChatReadingSnapshot | null => {
    const currentThread = threadIdRef.current;
    const el = scrollContainerRef.current;
    if (!el || currentThread !== threadId || useChatStore.getState().currentThreadId !== currentThread) return null;
    rememberScrollState(currentThread, el, userScrollUpRef.current);
    const saved = readChatScrollState(currentThread);
    return saved ? { threadId: currentThread, position: structuredClone(saved) } : null;
  }, [threadId]);

  const restoreReadingPosition = useCallback(
    (snapshot: ChatReadingSnapshot, diagnostic?: ReadingDiagnosticContext): Promise<ChatReadingRestoreReceipt> => {
      if (
        snapshot.threadId !== threadIdRef.current ||
        snapshot.threadId !== threadId ||
        !scrollContainerRef.current ||
        useChatStore.getState().currentThreadId !== snapshot.threadId
      ) {
        return Promise.resolve({ status: 'unavailable' });
      }
      cancelPendingRestore('restore_request');
      const saved = structuredClone(snapshot.position);
      userScrollUpRef.current = saved.anchor === 'offset';
      userScrollIntentRef.current = false;
      readingRestoreRef.current = { threadId, saved };
      setReadingRestoreRequest((request) => request + 1);
      saveChatScrollState(threadId, saved);
      return new Promise((resolve) => {
        readingReceiptRef.current = { snapshot: { threadId, position: saved }, resolve, diagnostic };
        scheduleRestore(saved);
      });
    },
    [threadId, cancelPendingRestore, scheduleRestore],
  );

  const captureReadingRef = useCallback((): CapturedChatReadingRef | null => {
    const snapshot = captureReadingPosition();
    return snapshot ? captureChatReadingRef(snapshot) : null;
  }, [captureReadingPosition]);

  const restoreCapturedReadingRef = useCallback(
    (
      ref: ChatReadingRef,
      signal?: AbortSignal,
      diagnostic?: ReadingDiagnosticContext,
    ): Promise<ChatReadingRestoreReceipt> => {
      if (signal?.aborted) return Promise.resolve({ status: 'interrupted' });
      const snapshot = readChatReadingRef(ref);
      if (!snapshot) return Promise.resolve({ status: 'unavailable' });
      const receipt = restoreReadingPosition(snapshot, diagnostic);
      const owned = readingReceiptRef.current;
      return bindReadingAbort(receipt, signal, () => {
        if (!owned || readingReceiptRef.current !== owned) return;
        readingRestoreRef.current = null;
        cancelPendingRestore('restore_signal_abort');
        const el = scrollContainerRef.current;
        if (el && useChatStore.getState().currentThreadId === threadId)
          rememberScrollState(threadId, el, userScrollUpRef.current);
      });
    },
    [restoreReadingPosition, cancelPendingRestore, threadId],
  );

  const releaseReadingRef = useCallback(
    (ref: ChatReadingRef): boolean =>
      useChatStore.getState().currentThreadId === threadId && releaseChatReadingRef(ref, threadId),
    [threadId],
  );

  const scheduleCurrentAnchorCorrection = useCallback(
    (beforePaint = false) => {
      if (restoreFrameKindRef.current === 'restore' || restoreFrameKindRef.current === 'navigation') return;
      // Passive reflow replaces scheduled pixels, not the user's navigation
      // intent or its already-started hint. User input still cancels both.
      cancelPendingFrame();
      const scheduledForThread = threadIdRef.current;
      if (!readChatScrollState(scheduledForThread)) return;

      restoreFrameKindRef.current = 'correction';
      const generation = restoreGenerationRef.current;
      const correct = () => {
        if (generation !== restoreGenerationRef.current) return;
        if (threadIdRef.current !== scheduledForThread) {
          cancelPendingRestore('correction_thread_change');
          return;
        }
        restoreFrameRef.current = null;
        restoreFrameKindRef.current = null;

        const el = scrollContainerRef.current;
        // Native scroll frames can advance reading memory after this correction
        // was queued. Reflow must align the current position, not rewind it.
        const saved = readChatScrollState(scheduledForThread);
        if (!el || !saved || useChatStore.getState().currentThreadId !== scheduledForThread) return;
        // The browser owns the moving viewport until its native gesture ends,
        // including the interval after a scroll event has saved the last frame.
        if (hasUserScrollInProgress(el, saved, userScrollIntentRef.current, userScrollInputRef.current)) return;
        const beforeCorrection = captureRestoreWritePosition(
          el,
          useChatStore.getState().getThreadState(scheduledForThread).messages,
        );
        if (saved.anchor === 'bottom') {
          if (Math.abs(el.scrollTop - Math.max(0, el.scrollHeight - el.clientHeight)) <= 1) return;
          followBottomAnchor('auto');
          restoreWritesRef.current.record(el, beforeCorrection, el.scrollTop, chatReadingClock());
          return;
        }
        if (saved.messageAnchor && matchesMessageScrollAnchor(el, saved.messageAnchor)) return;
        if (saved.messageAnchor && restoreMessageScrollAnchor(el, saved.messageAnchor)) {
          saveChatScrollState(scheduledForThread, { ...saved, top: el.scrollTop });
        }
        restoreWritesRef.current.record(el, beforeCorrection, el.scrollTop, chatReadingClock());
      };
      // ResizeObserver runs after layout and before paint. Deferring it to rAF
      // paints the new viewport with the old scroll position for one frame.
      if (beforePaint) correct();
      else restoreFrameRef.current = requestAnimationFrame(correct);
    },
    [cancelPendingFrame, cancelPendingRestore, followBottomAnchor],
  );

  // F052: after a cross-post jump, retry scrolling to the source bubble until the message
  // DOM has rendered (thread switch remounts + paginates async). Gives up after
  // MAX_RESTORE_FRAMES so a paged-out source can't spin forever — the caller already fell
  // back to default scroll-restore in that case. Stale-guarded by threadIdRef like scheduleRestore.
  const scheduleScrollToMessage = useCallback(
    (messageId: string, preserveMessageReceipt = false, behavior: ScrollBehavior = 'smooth') => {
      // A cross-post jump preempts the default scroll-restore so the two raf loops don't fight
      // over scrollTop (restore pulls to cached offset, this pulls to the target bubble).
      const pending = navigationReceiptRef.current;
      const preserve =
        preserveMessageReceipt && pending?.threadId === threadIdRef.current && pending.messageId === messageId;
      const blockId = preserve ? pending.source?.sourceAction?.blockId : undefined;
      cancelPendingRestore('message_navigation', false, false, preserve);
      restoreFrameKindRef.current = 'navigation';
      readingRestoreRef.current = null;
      const generation = restoreGenerationRef.current;
      const scheduledForThread = threadIdRef.current;
      let framesRemaining = MAX_RESTORE_FRAMES;
      const highlightOnArrival = readShellPresentation() === 'v2';
      const finishNavigation = (position?: SavedScrollState) => {
        restoreFrameKindRef.current = null;
        restoreFrameRef.current = null;
        finishMessageNavigation(scheduledForThread, messageId, position);
      };
      const tick = () => {
        if (generation !== restoreGenerationRef.current) return;
        if (threadIdRef.current !== scheduledForThread) {
          cancelPendingRestore('navigation_thread_change');
          return;
        }
        const el = scrollContainerRef.current;
        if (!el || useChatStore.getState().currentThreadId !== scheduledForThread) {
          finishNavigation();
          return;
        }
        // An explicit reading receipt must describe the final position, not a
        // paused intermediate frame of native smooth scrolling.
        const located = blockId ? sourceMessageElement(el, messageId, blockId) : undefined;
        if (located) located.scrollIntoView({ behavior: 'instant', block: 'center' });
        if (blockId ? located : scrollToMessage(messageId, el, preserve ? 'instant' : behavior, !highlightOnArrival)) {
          const settleState: NavigationSettleState = {
            expiresAt: performance.now() + MAX_NAVIGATION_SETTLE_MS,
            stableFrames: 0,
          };
          const settle = () => {
            if (generation !== restoreGenerationRef.current) return;
            if (threadIdRef.current !== scheduledForThread) {
              cancelPendingRestore('navigation_thread_change');
              return;
            }
            const result = advanceNavigationSettle(
              settleState,
              scrollContainerRef.current,
              messageId,
              threadIdRef.current !== scheduledForThread,
              blockId,
            );
            if (result.kind === 'retry') {
              restoreFrameRef.current = requestAnimationFrame(settle);
              return;
            }
            if (result.kind === 'settled') {
              if (preserve && pending.source && result.sample.fullyOffscreen) {
                finishNavigation();
                return;
              }
              if (highlightOnArrival && !result.sample.fullyOffscreen && scrollContainerRef.current) {
                navigationHighlightRef.current = highlightMessage(messageId, scrollContainerRef.current);
              }
              const position: SavedScrollState = {
                top: result.sample.top,
                anchor: 'offset',
                messageAnchor: describeChatReadingAnchor(
                  result.sample.messageAnchor,
                  useChatStore.getState().getThreadState(scheduledForThread).messages,
                ),
              };
              saveChatScrollState(scheduledForThread, position);
              finishNavigation(position);
              return;
            }
            finishNavigation();
          };
          restoreFrameRef.current = requestAnimationFrame(settle);
          return;
        }
        framesRemaining -= 1;
        if (framesRemaining <= 0) {
          finishNavigation();
          return;
        }
        restoreFrameRef.current = requestAnimationFrame(tick);
      };
      restoreFrameRef.current = requestAnimationFrame(tick);
    },
    [cancelPendingRestore, finishMessageNavigation],
  );

  // Foreground controls use the same reading owner as cross-posts/teleports.
  // An independent surface can still navigate its own DOM without writing memory.
  const jumpToMessage = useCallback(
    (messageId: string): boolean => {
      if (
        threadIdRef.current !== threadId ||
        !scrollContainerRef.current ||
        !useChatStore
          .getState()
          .getThreadState(threadId)
          .messages.some((message) => message.id === messageId)
      ) {
        return false;
      }
      // V2 keys can span hundreds of deferred rows. Move directly to the
      // loaded target instead of animating through/mounting the whole history.
      // Settlement, hints and memory still belong to this reading owner.
      const behavior = readShellPresentation() === 'v2' ? 'instant' : 'smooth';
      if (useChatStore.getState().currentThreadId === threadId) {
        scheduleScrollToMessage(messageId, false, behavior);
        return true;
      }
      cancelPendingRestore('inactive_jump');
      return scrollToMessage(messageId, scrollContainerRef.current, behavior);
    },
    [threadId, scheduleScrollToMessage, cancelPendingRestore],
  );

  /** Exact arrival receipt; unloaded targets use the existing teleport/history resolver. */
  const beginMessageNavigation = useCallback(
    (messageId: string, signal?: AbortSignal, source?: PendingTeleport): Promise<ChatMessageNavigationReceipt> => {
      if (signal?.aborted) return Promise.resolve({ status: 'interrupted' });
      if (
        !messageId ||
        !scrollContainerRef.current ||
        threadIdRef.current !== threadId ||
        useChatStore.getState().currentThreadId !== threadId
      )
        return Promise.resolve({ status: 'unavailable' });
      cancelPendingRestore('navigation_request');
      const receipt = new Promise<ChatMessageNavigationReceipt>((resolve) => {
        const loaded = useChatStore
          .getState()
          .getThreadState(threadId)
          .messages.some((message) => message.id === messageId);
        const teleport = { threadId, messageId };
        navigationReceiptRef.current = {
          threadId,
          messageId,
          source,
          teleport: loaded ? undefined : teleport,
          resolve,
        };
        if (loaded) {
          scheduleScrollToMessage(messageId, true);
          return;
        }
        setPendingTeleport(teleport);
        restoreFrameKindRef.current = 'navigation';
        readingRestoreRef.current = null;
        kickTeleportResolve();
      });
      const owned = navigationReceiptRef.current;
      return bindReadingAbort(receipt, signal, () => {
        if (owned && navigationReceiptRef.current === owned) cancelPendingRestore('navigation_signal_abort');
      });
    },
    [threadId, cancelPendingRestore, scheduleScrollToMessage],
  );

  // Fix: /queue returns before /messages. If /queue says idle it clears
  // hasActiveInvocation. When /messages then returns draft messages (isDraft=true,
  // meaning a cat is still streaming), we must restore the active invocation state
  // so the cancel button stays visible.
  const restoreActiveFromDrafts = useCallback(
    (forThread: string, rawMessages: Array<{ isDraft?: boolean; catId?: string }>) => {
      const draftCatIds = [...new Set(rawMessages.filter((m) => m.isDraft && m.catId).map((m) => m.catId!))];
      if (draftCatIds.length === 0) return;

      const store = useChatStore.getState();
      const isCurrentThread = store.currentThreadId === forThread;
      const threadState = store.threadStates[forThread];
      const alreadyActive = isCurrentThread ? store.hasActiveInvocation : threadState?.hasActiveInvocation === true;
      // A draft is a causally newer active edge even when the coarse bit is
      // already true. Re-enter the proof-aware writer so a terminal-correlated
      // cached slot cannot suppress this invocationless evidence.
      store.setThreadHasActiveInvocation(forThread, true);
      if (alreadyActive) return;

      for (const catId of draftCatIds) {
        const syntheticId = `hydrated-${forThread}-${catId}`;
        if (isCurrentThread) {
          store.addActiveInvocation(syntheticId, catId, 'execute');
        } else {
          store.addThreadActiveInvocation(forThread, syntheticId, catId, 'execute');
        }
      }
    },
    [],
  );

  // Fetch history page from API
  // When replace=true, clears existing messages before setting (used for force-refresh).
  const performFetchHistory = useCallback(
    async (cursor?: string, options?: { replace?: boolean; afterCurrentGet?: boolean }) => {
      if (loadingRef.current) return;
      const controller = abortRef.current;
      if (!controller) return;
      const fetchForThread = threadId; // capture at call time
      const fetchSession = apiSessionIdentity.getSnapshot();

      loadingRef.current = true;
      setThreadLoadingHistory(fetchForThread, true);
      try {
        const isExport =
          typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('export') === 'true';
        const limit = isExport ? EXPORT_LIMIT : HISTORY_PAGE_SIZE;
        const params = new URLSearchParams({ limit: String(limit) });
        if (cursor) params.set('before', cursor);
        const appliedWatermark = readThreadHistoryWatermark(fetchForThread);
        if (!cursor && appliedWatermark !== undefined) params.set('afterVisibility', appliedWatermark ?? '');
        params.set('threadId', fetchForThread);
        // PR-3a2: the recovery round and write count this read is issued at decide what it may change.
        const issue = issueReplaceRead(fetchForThread);
        const hasDeletions = (useChatStore.getState().deletedMessageIds[fetchForThread]?.size ?? 0) > 0;
        // A catch-up must be a read issued now: joining a same-URL GET already in flight would
        // reuse a snapshot taken before the room join it is meant to cover (PR-3a, contract 3.2).
        const res = await apiFetch(
          `/api/messages?${params}`,
          { signal: controller.signal, ...(hasDeletions ? { cache: 'no-store' as const } : {}) },
          options?.afterCurrentGet || hasDeletions ? { afterCurrentGet: true } : undefined,
        );
        if (!res.ok) return;
        // Stale check: discard if the request was superseded while the response body was in flight.
        if (isStaleThreadRequest(controller, fetchForThread)) return;
        const data = await res.json();
        if (isStaleThreadRequest(controller, fetchForThread)) return false;
        const historyMsgs = (data.messages ?? [])
          .map(
            (m: {
              id: string;
              clientMessageId?: string;
              type: string;
              from?: import('@cat-cafe/shared').MessageFrom;
              catId?: string;
              content: string;
              lifecycle?: import('@cat-cafe/shared').LifecycleStoredMessageMetadata;
              contentBlocks?: unknown[];
              toolEvents?: unknown[];
              metadata?: {
                provider: string;
                model: string;
                sessionId?: string;
                subexecutionEvents?: NonNullable<ChatMessageData['metadata']>['subexecutionEvents'];
                /** F212 Phase B (云端 codex P2 2026-05-27): stored CLI diagnostics on error events;
                 *  copied into extra.cliDiagnostics below so the folded panel survives cold hydration. */
                cliDiagnostics?: CliDiagnostics;
                /** F118 AC-C3 / F117: timeout diagnostics persisted with a failed response;
                 *  copied into extra.timeoutDiagnostics below like cliDiagnostics. */
                timeoutDiagnostics?: TimeoutDiagnostics;
              };
              origin?: 'stream' | 'callback' | 'briefing';
              thinking?: string;
              extra?: ChatMessageData['extra'];
              timestamp: number;
              summary?: {
                id: string;
                topic: string;
                conclusions: string[];
                openQuestions: string[];
                createdBy: string;
              };
              visibility?: 'public' | 'whisper';
              whisperTo?: string[];
              revealedAt?: number;
              isDraft?: boolean;
              source?: { connector: string; label: string; icon: string };
              mentionsUser?: boolean;
              deliveredAt?: number;
              timelineOrderAt?: number;
              replyTo?: string;
              replyPreview?: ReplyPreview;
            }) =>
              ({
                id: m.id,
                // Shared rule when the envelope names its sender; the chain below only covers an
                // absent `from` (legacy rows and summaries), which the shared rule leaves undecided.
                type: (timelineMessageKind(m.from, Boolean(m.source)) ??
                  (m.type === 'system'
                    ? 'system'
                    : m.summary
                      ? 'summary'
                      : m.source
                        ? 'connector'
                        : m.catId
                          ? 'assistant'
                          : 'user')) as 'user' | 'assistant' | 'system' | 'summary' | 'connector',
                ...(m.from ? { from: m.from } : {}),
                ...(m.clientMessageId ? { clientMessageId: m.clientMessageId } : {}),
                catId: m.catId,
                content: (() => {
                  if (!m.extra?.semanticEvent) return m.content;
                  const semantic = resolveProviderSemanticMessage(m.extra.semanticEvent);
                  return semantic.action === 'replace' ? semantic.projection.content : m.content;
                })(),
                ...(m.lifecycle ? { lifecycle: m.lifecycle } : {}),
                ...(m.contentBlocks ? { contentBlocks: m.contentBlocks } : {}),
                ...(m.toolEvents ? { toolEvents: m.toolEvents as import('../stores/chat-types').ToolEvent[] } : {}),
                ...(m.metadata ? { metadata: m.metadata } : {}),
                ...(m.origin ? { origin: m.origin } : {}),
                ...(m.thinking ? { thinking: m.thinking } : {}),
                // F212 Phase B (云端 codex P2 2026-05-27): cliDiagnostics rides on stored
                // message metadata (Phase A providers stamp __cliError/__cliTimeout payload
                // there). Cold hydration / F5 / re-fetch must copy it into `extra.cliDiagnostics`
                // so ChatMessage's folded panel renders — otherwise the diagnostic panel disappears
                // on page reload even though the stored payload still has the data.
                // Precedence: prefer extra.cliDiagnostics (active-path may write here) over
                // metadata.cliDiagnostics (api-persisted authoritative copy).
                ...(() => {
                  const extra = mergeMessageExtra(m.extra, {
                    ...(m.metadata?.cliDiagnostics ? { cliDiagnostics: m.metadata.cliDiagnostics } : {}),
                    ...(m.metadata?.timeoutDiagnostics ? { timeoutDiagnostics: m.metadata.timeoutDiagnostics } : {}),
                  });
                  return extra ? { extra } : {};
                })(),
                ...(m.summary ? { summary: m.summary } : {}),
                ...(m.visibility ? { visibility: m.visibility } : {}),
                ...(m.whisperTo ? { whisperTo: m.whisperTo } : {}),
                ...(m.revealedAt ? { revealedAt: m.revealedAt } : {}),
                ...(m.deliveredAt ? { deliveredAt: m.deliveredAt } : {}),
                ...(m.timelineOrderAt !== undefined ? { timelineOrderAt: m.timelineOrderAt } : {}),
                ...(m.source ? { source: m.source } : {}),
                ...(m.mentionsUser ? { mentionsUser: true } : {}),
                ...(m.replyTo ? { replyTo: m.replyTo } : {}),
                ...(m.replyPreview ? { replyPreview: m.replyPreview } : {}),
                // #80: Restore streaming indicator for draft messages recovered from Redis
                ...(m.isDraft ? { isStreaming: true } : {}),
                timestamp: m.timestamp,
              }) as ChatMessageData,
          )
          .filter(
            (message: ChatMessageData) =>
              !message.extra?.semanticEvent ||
              resolveProviderSemanticMessage(message.extra.semanticEvent).action !== 'suppress',
          );
        const store = useChatStore.getState();
        const activeConversation =
          store.currentThreadId === fetchForThread ||
          (store.viewMode === 'split' && store.splitPaneThreadIds.includes(fetchForThread));
        if (
          activeConversation &&
          (fetchSession.ownerUserId === null || fetchSession === apiSessionIdentity.getSnapshot()) &&
          (!data.threadId || data.threadId === fetchForThread)
        ) {
          settleOwnedSendNotices(
            fetchForThread,
            historyMsgs.filter((message: ChatMessageData) => message.type === 'user'),
          );
        }
        if (options?.replace) {
          // Merge only against the captured Thread's projection, then replace that
          // projection atomically. The flat compatibility view may already point at
          // another Thread by the time this async callback commits.
          const currentState = useChatStore.getState();
          const targetProjection =
            currentState.currentThreadId === fetchForThread ? currentState : currentState.threadStates[fetchForThread];
          const localMessages = targetProjection?.messages ?? [];
          const mergeResult = mergeReplaceHydrationMessages(historyMsgs, localMessages, {
            ...issue,
            landedInGeneration: currentRecoveryGeneration(fetchForThread),
          });
          const mergedMsgs = mergeResult.messages;
          recordDebugEvent({
            event: 'history_replace',
            threadId: fetchForThread,
            action: mergeResult.stats.preservedLocalCount > 0 ? 'merge_local' : 'replace_exact',
            queueLength: mergedMsgs.length,
            reason: [
              `history=${historyMsgs.length}`,
              `targetLocal=${targetProjection?.messages.length ?? 0}`,
              `preservedLocal=${mergeResult.stats.preservedLocalCount}`,
              `mergedById=${mergeResult.stats.mergedByIdCount}`,
            ].join(','),
          });
          // F173 Phase C Task 5+6+7 — single hydration entry. Atomic
          // server-authoritative replace + IDB overwrite via writer
          // (instead of bare replaceMessages + saveMessagesSnapshot pair).
          // AC-C10: server GET 是 authoritative，IDB snapshot 必须被 GET
          // 响应覆盖而不是合并。
          const range = historyRangeAfterRead(
            historyPageRangeByThread.get(fetchForThread),
            localMessages,
            mergedMsgs,
            historyMsgs,
            {
              cursor: typeof data.historyPageCursor === 'string' ? data.historyPageCursor : undefined,
              hasMore: data.hasMore ?? false,
              before: cursor,
            },
          );
          hydrateThread(fetchForThread, mergedMsgs, range?.hasMore ?? data.hasMore ?? false, issue.localWriteSeq);
          restoreActiveFromDrafts(fetchForThread, data.messages ?? []);
          if (range) historyPageRangeByThread.set(fetchForThread, range);
          else historyPageRangeByThread.delete(fetchForThread);
          if (!cursor) acknowledgeThreadHistoryWatermark(fetchForThread, data.historyWatermark);
          return true;
        }
        // An older page joins the loaded records by id; a record already loaded is newer.
        const currentState = useChatStore.getState();
        const beforePrepend =
          currentState.currentThreadId === fetchForThread
            ? currentState.messages
            : (currentState.threadStates[fetchForThread]?.messages ?? []);
        const loadedIds = new Set(beforePrepend.map((message) => message.id));
        const union = [
          ...historyMsgs.filter((message: ChatMessageData) => !loadedIds.has(message.id)),
          ...beforePrepend,
        ];
        const range = historyRangeAfterRead(
          historyPageRangeByThread.get(fetchForThread),
          beforePrepend,
          union,
          historyMsgs,
          {
            cursor: typeof data.historyPageCursor === 'string' ? data.historyPageCursor : undefined,
            hasMore: data.hasMore ?? false,
            before: cursor,
          },
        );
        const boundaryHasMore = range?.hasMore ?? data.hasMore ?? false;
        replaceThreadMessages(fetchForThread, union, boundaryHasMore, issue.localWriteSeq);
        restoreActiveFromDrafts(fetchForThread, data.messages ?? []);
        if (range) historyPageRangeByThread.set(fetchForThread, range);
        else historyPageRangeByThread.delete(fetchForThread);
        // F164: Snapshot fetched messages to IndexedDB (fire-and-forget)
        const snapshotState = useChatStore.getState();
        if (snapshotState.currentThreadId === fetchForThread) {
          void saveMessagesSnapshot(fetchForThread, snapshotState.messages, boundaryHasMore).catch(() => {});
        }
        if (!cursor) acknowledgeThreadHistoryWatermark(fetchForThread, data.historyWatermark);
        return true;
      } catch (err) {
        // AbortError is expected during thread switch — ignore silently
        if (isAbortError(err)) return false;
        // Preserve the bounded transport failure until the navigation owner can
        // decide whether its still-current refresh may issue one more read.
        if (err instanceof Error && err.name === 'TimeoutError') return 'timeout' as const;
        return false;
      } finally {
        // Do not let stale/aborted request clear loading state for a newer thread request.
        if (abortRef.current === controller && threadIdRef.current === fetchForThread) {
          loadingRef.current = false;
          setThreadLoadingHistory(fetchForThread, false);
        }
      }
    },
    [
      setThreadLoadingHistory,
      replaceThreadMessages,
      hydrateThread,
      restoreActiveFromDrafts,
      isStaleThreadRequest,
      threadId,
    ],
  );

  const fetchHistory = useCallback(
    async (
      cursor?: string,
      options?: {
        replace?: boolean;
        freshnessToken?: number;
        afterCurrentGet?: boolean;
        retryTimeoutWhile?: () => boolean;
      },
    ) => {
      const freshnessKey = typeof options?.freshnessToken === 'number' ? `:fresh:${options.freshnessToken}` : '';
      const requestKey = `messages:${cursor ?? 'latest'}:${options?.replace ? 'replace' : 'prepend'}${freshnessKey}`;
      let timeoutRetried = false;
      while (true) {
        const result = await historyAdmission.runRequest({
          threadId,
          consumerId: historyConsumerId,
          requestKey,
          task: () => performFetchHistory(cursor, options),
          // A read issued after the current one also waits for every surface's running read of
          // this thread, instead of being turned away by this surface's `loadingRef` (contract 3.2).
          startWhenIdle: options?.afterCurrentGet === true,
        });
        if (result.status === 'completed') {
          if (result.value !== 'timeout') return result.value;
          if (timeoutRetried || !options?.retryTimeoutWhile?.()) return false;
          timeoutRetried = true;
          continue;
        }

        // The shared request originated from a consumer that unmounted. Its
        // controller and stale guards belong to that departed surface, so the
        // result cannot satisfy this still-live consumer. Re-enter admission;
        // equal-key survivors will coalesce onto the replacement request.
        const controller = abortRef.current;
        if (!controller || isStaleThreadRequest(controller, threadId)) return;
      }
    },
    [historyAdmission, historyConsumerId, isStaleThreadRequest, performFetchHistory, threadId],
  );

  // A search admission checks authority; this original reader still refreshes the
  // actual transcript before choosing a DOM target from its cache.
  const refreshReadingHistory = useCallback(
    async (signal?: AbortSignal, diagnostic?: ReadingDiagnosticContext): Promise<ReadingRefreshResult> => {
      if (signal?.aborted) return { status: 'interrupted' };
      if (threadIdRef.current !== threadId || useChatStore.getState().currentThreadId !== threadId)
        return { status: 'unavailable' };
      cancelPendingRestore('refresh_request');
      readingRestoreRef.current = null;
      restoreFrameKindRef.current = 'navigation';
      const generation = restoreGenerationRef.current;
      const receipt = new Promise<ReadingRefreshResult>((resolve) => {
        const operation = { resolve, diagnostic };
        readingRefreshRef.current = operation;
        const finish = (refreshed: boolean | undefined) => {
          if (readingRefreshRef.current !== operation) return;
          readingRefreshRef.current = null;
          if (generation !== restoreGenerationRef.current || threadIdRef.current !== threadId || signal?.aborted) {
            resolve({ status: 'interrupted' });
            return;
          }
          restoreFrameKindRef.current = null;
          resolve({ status: refreshed === true ? 'ready' : 'unavailable' });
        };
        // History can be shared with another reader. Retire this navigation's
        // wait immediately without cancelling that shared fetch or its hydration.
        void fetchHistory(undefined, {
          replace: true,
          afterCurrentGet: true,
          retryTimeoutWhile: () =>
            readingRefreshRef.current === operation &&
            generation === restoreGenerationRef.current &&
            threadIdRef.current === threadId &&
            useChatStore.getState().currentThreadId === threadId &&
            !signal?.aborted,
        }).then(finish, () => finish(false));
      });
      const owned = readingRefreshRef.current;
      return bindReadingAbort(receipt, signal, () => {
        if (owned && readingRefreshRef.current === owned) cancelPendingRestore('refresh_signal_abort');
      });
    },
    [cancelPendingRestore, fetchHistory, threadId],
  );

  const navigateToMessage = useCallback(
    async (
      messageId: string,
      signal?: AbortSignal,
      options?: { refresh?: boolean },
    ): Promise<ChatMessageNavigationReceipt> => {
      if (options?.refresh) {
        const result = await refreshReadingHistory(signal);
        if (result.status !== 'ready') return { status: result.status };
      }
      return beginMessageNavigation(messageId, signal);
    },
    [beginMessageNavigation, refreshReadingHistory],
  );
  const restoreReadingRef = useCallback(
    async (
      ref: ChatReadingRef,
      signal?: AbortSignal,
      options?: { refresh?: boolean; diagnostic?: ReadingDiagnosticRequest },
    ): Promise<ChatReadingRestoreReceipt> => {
      const readerId = readingOwnerIdRef.current;
      const diagnostic =
        options?.diagnostic && readerId
          ? { bridgeId: options.diagnostic.bridgeId, operationId: options.diagnostic.operationId, readerId }
          : undefined;
      return observeReadingRestore(diagnostic, readingDiagnosticState, async () => {
        if (options?.refresh) {
          const result = await refreshReadingHistory(signal, diagnostic);
          if (result.status !== 'ready') return result;
        }
        return restoreCapturedReadingRef(ref, signal, diagnostic);
      });
    },
    [restoreCapturedReadingRef, refreshReadingHistory, readingDiagnosticState],
  );

  const fetchTasks = useCallback(async () => {
    const fetchForThread = threadId;
    const controller = abortRef.current;
    if (!controller) return false;

    try {
      const res = await apiFetch(`/api/tasks?threadId=${encodeURIComponent(fetchForThread)}&kind=work`, {
        signal: controller.signal,
      });
      if (!res.ok) return false;
      if (abortRef.current !== controller) return false;
      if (threadIdRef.current !== fetchForThread) return false;
      const data = await res.json();
      const tasks = data.tasks ?? [];
      taskCacheByThread.set(fetchForThread, tasks);
      setTasks(tasks, fetchForThread);
      return true;
    } catch {
      return false;
    }
  }, [threadId, setTasks]);

  // F045: Fetch cached task progress on mount to restore Plan Checklist after page refresh
  const fetchTaskProgress = useCallback(async () => {
    const fetchForThread = threadId;
    const controller = abortRef.current;
    if (!controller) return false;

    try {
      const res = await apiFetch(`/api/threads/${encodeURIComponent(fetchForThread)}/task-progress`, {
        signal: controller.signal,
      });
      if (!res.ok) return false;
      if (abortRef.current !== controller) return false;
      if (threadIdRef.current !== fetchForThread) return false;
      const data = (await res.json()) as {
        taskProgress?: Record<
          string,
          {
            tasks: Array<{ id: string; subject: string; status: string; activeForm?: string }>;
            status?: 'running' | 'completed' | 'interrupted';
            updatedAt?: number;
            lastInvocationId?: string;
            interruptReason?: string;
          }
        >;
      };
      if (data.taskProgress) {
        const restoredCats: string[] = [];
        for (const [catId, progress] of Object.entries(data.taskProgress)) {
          setCatInvocation(catId, {
            taskProgress: {
              tasks: progress.tasks.map(
                (t): TaskProgressItem => ({
                  id: t.id,
                  subject: t.subject,
                  status:
                    t.status === 'in_progress' ? 'in_progress' : t.status === 'completed' ? 'completed' : 'pending',
                  ...(t.activeForm ? { activeForm: t.activeForm } : {}),
                }),
              ),
              lastUpdate: progress.updatedAt ?? Date.now(),
              ...(progress.status ? { snapshotStatus: progress.status } : {}),
              ...(progress.lastInvocationId ? { lastInvocationId: progress.lastInvocationId } : {}),
              ...(progress.interruptReason ? { interruptReason: progress.interruptReason } : {}),
            },
          });
          // Only restore cats that still look active.
          // Completed snapshots should remain in history, not current targetCats.
          const hasTasks = progress.tasks.length > 0;
          const isCompletedSnapshot = progress.status === 'completed';
          if (hasTasks && !isCompletedSnapshot) {
            restoredCats.push(catId);
          }
        }
        // Restore targetCats so RightStatusPanel shows the Plan Checklist.
        // Only restore if no live targetCats exist — avoids overwriting fresh
        // intent_mode socket events when the HTTP response arrives late.
        const currentTargets = useChatStore.getState().targetCats;
        if (restoredCats.length > 0 && currentTargets.length === 0) {
          replaceThreadTargetCats(fetchForThread, restoredCats);
        }
      }
      return true;
    } catch {
      return false;
    }
  }, [threadId, setCatInvocation, replaceThreadTargetCats]);

  // F194 Phase Z10 (砚砚 R1 P1): track which AbortController has had a successful
  // fetchQueue completion (active OR idle). IDB restore checks this set — if
  // fetchQueue already wrote server truth, IDB restore must NOT overwrite
  // (otherwise stale IDB "active" resurrects after server confirmed idle).
  // WeakSet keys on controller so cleanup happens when controller is GC'd.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const queueFetchedControllers = useRef(new WeakSet<AbortController>()).current;

  // F39 Bug 1: Fetch queue state on mount/thread-switch to survive F5 refresh
  const fetchQueue = useCallback(async () => {
    const fetchForThread = threadId;
    const controller = abortRef.current;
    if (!controller) return false;

    try {
      const res = await apiFetch(`/api/threads/${encodeURIComponent(fetchForThread)}/queue`, {
        signal: controller.signal,
      });
      if (!res.ok) return false;
      if (abortRef.current !== controller) return false;
      if (threadIdRef.current !== fetchForThread) return false;
      const data = (await res.json()) as {
        queue: QueueEntry[];
        activeInvocations?: QueueActiveInvocationSlot[];
      };
      // Always sync server state — clears stale local data when server queue is empty
      setQueue(fetchForThread, data.queue);
      // Issue #83: Reconcile processing state from server-side InvocationTracker.
      // Uses thread-scoped APIs so it works correctly for both active and background threads,
      // and always overwrites stale snapshots restored by setCurrentThread().
      const store = useChatStore.getState();
      // F194 Phase Z10 AC-Z28: write-through to IDB so F5 first paint
      // restores last-known active state (avoids R14 fake-idle gap).
      const activeStateSnapshot: Record<string, { catId: string; mode: string; startedAt?: number }> = {};
      if (data.activeInvocations && data.activeInvocations.length > 0) {
        const activeCatIds = data.activeInvocations.map((s) => s.catId);
        const activeByCatId = new Map(data.activeInvocations.map((slot) => [slot.catId, slot]));
        const livenessSnapshot =
          fetchForThread === store.currentThreadId
            ? { intentMode: store.intentMode, targetCats: store.targetCats, catStatuses: store.catStatuses }
            : store.threadStates[fetchForThread];
        const hydratedTargetCats = deriveQueueHydrationTargetCats({
          intentMode: livenessSnapshot?.intentMode,
          previousTargetCats: livenessSnapshot?.targetCats ?? [],
          activeCatIds,
        });
        const previousStatuses = livenessSnapshot?.catStatuses ?? {};
        Object.assign(
          activeStateSnapshot,
          hydrateQueueActiveInvocationSlots({
            threadId: fetchForThread,
            slots: data.activeInvocations,
            targetCatIds: hydratedTargetCats,
          }),
        );
        for (const catId of hydratedTargetCats) {
          if (!activeByCatId.has(catId) && previousStatuses[catId]) {
            updateThreadCatStatus(fetchForThread, catId, previousStatuses[catId]);
          }
        }
        // F194 Phase Z10 AC-Z28: persist for next F5.
        void saveThreadActiveState(fetchForThread, {
          hasActiveInvocation: true,
          activeInvocations: activeStateSnapshot,
        }).catch(() => {});
      } else {
        // Server says no active invocations — clear any stale processing state
        // that may have been restored from a threadStates snapshot.
        // clearThreadActiveInvocation clears BOTH hasActiveInvocation boolean
        // AND the activeInvocations slot map, preventing re-derivation bugs.
        store.clearThreadActiveInvocation(fetchForThread);
        replaceThreadTargetCats(fetchForThread, []);
        // F194 Phase Z10 AC-Z28: persist idle snapshot so F5 doesn't show
        // stale "active" — server truth wins.
        void saveThreadActiveState(fetchForThread, {
          hasActiveInvocation: false,
          activeInvocations: {},
        }).catch(() => {});
      }
      // F194 Phase Z10 (砚砚 R1 P1): mark controller as fetched after server
      // truth (active OR idle) has been applied. IDB restore skips overwriting
      // if this controller is marked — prevents stale-active resurrection.
      queueFetchedControllers.add(controller);
      return true;
    } catch {
      return false;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [threadId, setQueue, updateThreadCatStatus]);

  // Restore per-thread tasks before paint so revisiting a thread does not show
  // an empty secondary panel while revalidation is still in flight.
  useLayoutEffect(() => {
    const cached = taskCacheByThread.get(threadId);
    setTasks(cached ?? [], cached ? threadId : undefined);
  }, [threadId, setTasks]);

  // This observer precedes bootstrap cleanup. Dependency-only re-registration
  // leaves it mounted; thread exit/unmount retires it before that same cleanup.
  // It does not cancel, restart or own any restore.
  useLayoutEffect(() => {
    readingOwnerMountedRef.current = threadId;
    return () => {
      readingOwnerMountedRef.current = null;
    };
  }, [threadId]);

  // Admit the incoming history before its initial layout restore. The asynchronous
  // fetch stays nonblocking; outgoing restore cleanup must precede incoming paint.
  useLayoutEffect(() => {
    if (!needed) return;
    // The surface already projects the incoming thread before this layout effect.
    // Its geometry cannot update the departing thread; handleScroll owns that save.
    // Reset retained refs so the incoming messages take the initial restore path.
    prevCountRef.current = 0;
    prevFirstIdRef.current = null;
    readingRestoreRef.current = null;

    // Abort any in-flight requests from previous thread
    abortRef.current?.abort();
    abortRef.current = new AbortController();
    loadingRef.current = false;
    const controller = abortRef.current;

    const startBootstrap = async (registrationGeneration: symbol) => {
      // Check if this thread has cached messages in the threadStates map.
      // If so, the store's setCurrentThread already restored them — skip API fetch.
      const state = useChatStore.getState();
      const workspaceStateAtLoadStart = captureThreadWorkspaceState(state, threadId);
      const cached = state.threadStates[threadId];
      const hasCachedMessages = cached && cached.messages.length > 0;

      // F120 durable workspace restore: the server remains authoritative for
      // thread/messages, while this user-visible local view (surface, exact
      // preview target, worktree and panel visibility) is restored from IDB.
      // A live event or manual navigation that wins the race invalidates the
      // captured expectation, so stale disk state cannot overwrite newer UI.
      void (async () => {
        try {
          const snapshot = await loadThreadWorkspaceState(threadId);
          if (isStaleThreadRequest(controller, threadId) || !snapshot) return;
          hydrateThreadWorkspaceState(threadId, snapshot, workspaceStateAtLoadStart);
        } catch {
          // Best-effort local view restore; normal workspace navigation remains available.
        }
      })();
      // #80 fix-A: If the thread has an active invocation, force-refresh from API
      // so that DraftStore drafts are merged into the response. Without this,
      // switching away and back shows stale cached messages (no streaming draft).
      const hasActiveInvocation = cached?.hasActiveInvocation === true;
      const hasCachedStreamOutput = cached ? cacheHoldsStreamOutput(cached.messages) : false;
      const pendingTeleport = peekPendingTeleport(threadId);
      const pendingCrossPost = peekPendingCrossPostScroll(threadId);
      const hasMissingTeleportTarget = Boolean(
        cached && pendingTeleport && !cached.messages.some((message) => message.id === pendingTeleport.messageId),
      );
      const hasMissingCrossPostTarget = Boolean(
        cached &&
          pendingCrossPost &&
          !findCrossPostTargetMessageId(
            cached.messages,
            pendingCrossPost.sourceInvocationId,
            pendingCrossPost.senderCatId,
          ),
      );
      let secondaryHydrationStarted = false;
      const hydrateSecondaryPanels = async () => {
        if (secondaryHydrationStarted) return false;
        secondaryHydrationStarted = true;
        if (isStaleThreadRequest(controller, threadId)) return false;
        const outcomes = await Promise.all([...(tasksNeeded ? [fetchTasks()] : []), fetchTaskProgress(), fetchQueue()]);
        return outcomes.every((succeeded) => succeeded);
      };

      // F164: Reset offline badge on every thread switch so stale state from
      // a previous thread's aborted fetch never leaks to the new thread.
      if (useChatStore.getState().currentThreadId === threadId) {
        useChatStore.getState().setOfflineSnapshot(false);
      }

      // F194 Phase Z10 AC-Z28 (R14): restore IDB active state snapshot for F5
      // first paint so UI doesn't show fake "idle" gap while fetchQueue is
      // pending. fetchQueue (running in parallel via hydrateSecondaryPanels)
      // overwrites with server truth ~100ms later. If fetchQueue completes
      // before IDB load (unlikely — IDB faster than network), the IDB restore
      // skips so it doesn't regress fresh server truth.
      void (async () => {
        try {
          const snapshot = await loadThreadActiveState(threadId);
          if (isStaleThreadRequest(controller, threadId)) return;
          if (!snapshot) return;
          // F194 Phase Z10 (砚砚 R1 P1): if fetchQueue already wrote server truth
          // (active OR idle), IDB restore must NOT overwrite. The previous
          // `currentState.hasActiveInvocation === true` check only handled the
          // server-active case; server-idle case let stale IDB active resurrect.
          if (queueFetchedControllers.has(controller)) return;
          if (snapshot.hasActiveInvocation) {
            const store = useChatStore.getState();
            store.clearThreadActiveInvocation(threadId);
            store.setThreadHasActiveInvocation(threadId, true);
            for (const [invId, slot] of Object.entries(snapshot.activeInvocations)) {
              store.addThreadActiveInvocation(threadId, invId, slot.catId, slot.mode, slot.startedAt);
            }
          }
        } catch {
          // best-effort restore; fetchQueue is the authoritative source.
        }
      })();

      const bootstrap = async (): Promise<boolean> => {
        if (!hasCachedMessages) {
          // An unread local snapshot is not an exhausted transcript. Preserve
          // pending source jumps while IDB and the first API page are loading.
          replaceThreadMessages(threadId, [], true);
          // F164: Try IndexedDB snapshot before API fetch
          let restoredFromIdb = false;
          try {
            const idbSnapshot = await loadCachedMessages(threadId);
            if (isStaleThreadRequest(controller, threadId)) return false;
            if (idbSnapshot && idbSnapshot.messages.length > 0) {
              replaceThreadMessages(threadId, idbSnapshot.messages, idbSnapshot.hasMore);
              if (useChatStore.getState().currentThreadId === threadId) {
                useChatStore.getState().setOfflineSnapshot(true);
              }
              restoredFromIdb = true;
            }
          } catch {
            if (isStaleThreadRequest(controller, threadId)) return false;
          }
          if (isStaleThreadRequest(controller, threadId)) return false;
          // Always fetch fresh data from API (replace snapshot)
          const fetchOk = await fetchHistory(undefined, { replace: true });
          // F164: Clear offline badge only after successful API fetch
          if (restoredFromIdb && fetchOk && useChatStore.getState().currentThreadId === threadId) {
            useChatStore.getState().setOfflineSnapshot(false);
          }
          return fetchOk === true;
        } else if (
          hasActiveInvocation ||
          (cached && cached.unreadCount > 0) ||
          hasCachedStreamOutput ||
          hasMissingTeleportTarget ||
          hasMissingCrossPostTarget
        ) {
          // #80 fix-A P1: Force-refresh with replace mode — the async response handler
          // will clear stale cache after setCurrentThread has run, then set fresh data
          // including DraftStore drafts in correct timestamp order.
          // F069-R4: Also force-refresh when the thread has unread messages. Without this,
          // the cached message list may lack the server's latest real messages, causing
          // the read-ack in ChatContainer to send an old sortable ID — the server still
          // counts messages after that ID as unread, and the badge reappears.
          // F123: If the cached snapshot already contains unstable bubble identity
          // (duplicate same-invocation bubbles or local-only draft/stream state),
          // thread switch must reconcile against authoritative history instead of
          // trusting the cached timeline until a later F5.
          return (await fetchHistory(undefined, { replace: true })) === true;
        }
        return true;
      };

      // AC-4: secondary panels hydrate in parallel with message history. The
      // admission stays running until both paths settle so owner loss can
      // promote a survivor instead of preserving a partial ready state.
      let outcome: 'succeeded' | 'failed' = 'failed';
      try {
        const [secondaryReady, historyReady] = await Promise.all([hydrateSecondaryPanels(), bootstrap()]);
        if (secondaryReady && historyReady) {
          // A freshly-created thread can complete its first History request before
          // Queue moves from queued -> processing. If the route transition also
          // misses the one-shot queue_updated event, the durable HTTP hydration is
          // the only remaining proof that delivery has started. Decide only after
          // both initial requests settle: checking inside fetchQueue would mistake
          // a still-pending History request for an empty authoritative timeline and
          // issue an unnecessary second fetch on every active thread open.
          const store = useChatStore.getState();
          const hydratedThread = store.getThreadState(threadId);
          if (
            !isStaleThreadRequest(controller, threadId) &&
            hydratedThread.hasActiveInvocation &&
            hydratedThread.messages.length === 0
          ) {
            store.requestStreamCatchUp(threadId);
          }
          outcome = 'succeeded';
        }
      } finally {
        historyAdmission.completeBootstrap(threadId, historyConsumerId, registrationGeneration, outcome);
      }
    };

    const unregisterHistoryConsumer = historyAdmission.register({
      threadId,
      consumerId: historyConsumerId,
      startBootstrap,
    });

    return () => {
      // Reading state is saved continuously while this surface owns the thread.
      cancelPendingRestore('bootstrap_cleanup');
      controller.abort();
      unregisterHistoryConsumer();
    };
  }, [
    threadId,
    cancelPendingRestore,
    fetchHistory,
    fetchQueue,
    fetchTaskProgress,
    fetchTasks,
    tasksNeeded,
    needed,
    isStaleThreadRequest,
    queueFetchedControllers,
    replaceThreadMessages,
    historyAdmission,
    historyConsumerId,
  ]); // eslint-disable-line react-hooks/exhaustive-deps

  // Bug C safety net: when useAgentMessages detects done(isFinal) with no
  // streaming bubble, or processThreadSeq detects gap/epoch-change, it bumps
  // `streamCatchUpVersionByThread[threadId]`.
  //
  // F183 Phase C cloud P2 fix (2026-05-02): subscribe to per-thread version
  // slot (not the previous single-slot global `streamCatchUpVersion +
  // streamCatchUpThreadId`). Per-thread counter ensures bg gap on thread B
  // can't overwrite active thread A's pending signal — both threads
  // independently trigger their own fetchHistory.
  const catchUpVersion = useChatStore((s) => s.streamCatchUpVersionByThread[threadId] ?? 0);
  const consumedCatchUpVersion = useChatStore((s) => s.lastConsumedCatchUpVersionByThread[threadId] ?? 0);
  useEffect(() => {
    if (!needed || catchUpVersion === 0) return; // Skip initial render
    // Cloud R3 P2 fix (2026-05-02): only fire if version has advanced beyond
    // last consumed. Without this, thread-switch re-mounts re-fire fetchHistory
    // on stale catchUpVersion (already-handled trigger) → unnecessary full-history
    // reload + state churn on routine navigation.
    if (catchUpVersion <= consumedCatchUpVersion) return;
    // Cloud R3 P1 fix (2026-05-02): retry on a failed fetch with exponential
    // backoff; without it the pending gap hangs if no future event bumps the
    // version (e.g. dropped tail packet on quiet thread). 3 retries, 1s/2s/4s.
    // A read already in flight is not a failure: `afterCurrentGet` makes the
    // admission start this read only once every surface's running read of the
    // thread has settled (PR-3a, Astra P1-4: a 9s bootstrap used to spend all
    // three retries on "busy" and drop the post-join read).
    //
    // Cloud R4 P1 fix (2026-05-02): retry exhaustion does NOT mark consumed.
    // Marking consumed on exhaustion permanently gates the effect on quiet
    // threads (no future events to bump version), so pending gap never retries
    // on remount/thread revisit — must manually F5. Instead: leave consumed
    // unchanged on exhaustion. Next remount (thread switch back / page nav)
    // re-runs effect → version > consumed (consumed didn't move) → fresh
    // retry cycle. Consumed only advances on actual fetch success.
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cancelled = false;
    let retries = 0;
    const MAX_RETRIES = 3;

    const tryFetch = async () => {
      if (cancelled) return;
      // F183 Phase C 砚砚 R6 P1 race fix: capture pending target at fetch start,
      // NOT at ack time. If a newer gap arrives during fetch flight, we only
      // advance lastSeq to capturedTarget and keep newer pending for next ack.
      const targetAtStart = useChatStore.getState().pendingCatchUpTargetSeqByThread[threadId];
      try {
        const result = await fetchHistory(undefined, {
          replace: true,
          freshnessToken: catchUpVersion,
          afterCurrentGet: true,
        });
        if (cancelled) return;
        if (result === true) {
          // Success: ack catchup target + mark consumed (gates remount re-fire)
          useChatStore.getState().setLastConsumedCatchUpVersion(threadId, catchUpVersion);
          if (typeof targetAtStart === 'number' && targetAtStart > 0) {
            useChatStore.getState().acknowledgeCatchUp(threadId, targetAtStart);
          }
          return;
        }
        // Failed or discarded (!res.ok / stale thread / abort) — retry
        if (retries < MAX_RETRIES) {
          retries++;
          const backoff = 1000 * 2 ** (retries - 1); // 1s, 2s, 4s
          timer = setTimeout(tryFetch, backoff);
        }
        // Cloud R4 P1 fix (2026-05-02): exhausted retries — DO NOT mark consumed.
        // Marking consumed here permanently gates the effect on quiet threads
        // (no future events to bump version), so the pending gap never retries
        // on remount/thread revisit. Leave consumed unchanged — next remount
        // (e.g. thread switch back, page navigation) re-runs the effect with
        // fresh retry cycle. New gap event bumps version → still triggers normally.
      } catch {
        if (cancelled) return;
        if (retries < MAX_RETRIES) {
          retries++;
          const backoff = 1000 * 2 ** (retries - 1);
          timer = setTimeout(tryFetch, backoff);
        }
        // Cloud R4 P1: same — no setLastConsumedCatchUpVersion on exhaustion.
      }
    };

    // Initial 600ms debounce: collapses bursts of catch-up requests (e.g. multiple
    // gap events during a stream) into one fetchHistory call via timer cancel-restart.
    timer = setTimeout(tryFetch, 600);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [needed, catchUpVersion, consumedCatchUpVersion, threadId, fetchHistory]);

  useLayoutEffect(() => {
    if (useChatStore.getState().currentThreadId !== threadId) return;
    const saved = readChatScrollState(threadId);
    if (saved?.anchor !== 'offset' || !saved.messageAnchor) return;
    const resolved = resolveChatReadingAnchor(saved.messageAnchor, messages);
    if (!resolved) return;
    if (
      resolved.messageId === saved.messageAnchor.messageId &&
      resolved.timelineOrderAt === saved.messageAnchor.timelineOrderAt
    )
      return;
    const next = { ...saved, messageAnchor: resolved };
    saveChatScrollState(threadId, next);
    const pending = readingRestoreRef.current;
    if (pending?.threadId === threadId) {
      pending.saved = next;
      scheduleRestore(next);
    } else if (resolved.messageId !== saved.messageAnchor.messageId) {
      scheduleCurrentAnchorCorrection();
    }
  }, [messages, threadId, scheduleRestore, scheduleCurrentAnchorCorrection]);

  // Snapshot scroll height before history load
  useEffect(() => {
    const el = scrollContainerRef.current;
    if (el && isLoadingHistory) {
      scrollSnapshotRef.current = el.scrollHeight;
    }
  }, [isLoadingHistory]);

  const timelineMessageIds = useMemo(() => messages.map((message) => message.id), [messages]);

  // The same messages can change presentation order or rendered height while
  // streaming. Reapply the user's saved anchor before paint; browser-native
  // anchoring is disabled on the container so these two systems cannot fight.
  useLayoutEffect(() => {
    if (previousTimelineThreadRef.current !== threadId) {
      previousTimelineThreadRef.current = threadId;
      previousTimelineIdsRef.current = timelineMessageIds;
      return;
    }
    const previousIds = previousTimelineIdsRef.current;
    previousTimelineIdsRef.current = timelineMessageIds;
    if (previousIds.length === 0) return;
    // Explicit navigation and pending restores retain their own writer. A user
    // gesture has already replaced the cached anchor with the current view.
    if (readingRestoreRef.current || restoreFrameKindRef.current) return;

    const el = scrollContainerRef.current;
    const saved = readChatScrollState(threadId);
    if (!el || !saved || useChatStore.getState().currentThreadId !== threadId) return;
    // Wheel/touch/key intent arrives before the browser's scroll event can
    // replace bottom-follow with a reading anchor. Streaming must not reclaim
    // that pending movement through this synchronous timeline writer.
    if (saved.anchor === 'bottom' && userScrollIntentRef.current && userScrollUpRef.current) return;
    if (hasUserScrollInProgress(el, saved, userScrollIntentRef.current, userScrollInputRef.current)) return;

    const anchor: TimelineScrollAnchor | undefined =
      saved.anchor === 'bottom'
        ? { kind: 'bottom' }
        : saved.messageAnchor
          ? { kind: 'message', messageAnchor: saved.messageAnchor }
          : undefined;
    if (!anchor) return;
    const alreadyAligned =
      anchor.kind === 'bottom'
        ? Math.abs(el.scrollTop - Math.max(0, el.scrollHeight - el.clientHeight)) <= 1
        : matchesMessageScrollAnchor(el, anchor.messageAnchor);
    if (!alreadyAligned && !restoreTimelineScrollAnchor(el, anchor)) return;
    // Admission, prepend, and reorder all use this one correction. Do not
    // apply the older height-delta prepend correction on top of it.
    scrollSnapshotRef.current = null;
    saveChatScrollState(threadId, { ...saved, top: el.scrollTop });
  }, [threadId, timelineMessageIds]);

  // Position the incoming timeline before paint, while its retained viewport
  // still carries the departing thread's offset into deferred placeholders.
  // biome-ignore lint/correctness/useExhaustiveDependencies: store sync must retry initial restore even when the scoped message reference is unchanged.
  useLayoutEffect(() => {
    const el = scrollContainerRef.current;

    if (messages.length === 0) return;

    // clowder-ai#27: wait for store to sync before acting on scroll.
    // On remount, threadId (prop) updates immediately but store.currentThreadId
    // is still the OLD thread until ChatContainer syncs setCurrentThread().
    // If we act now, we'd restore scroll on the wrong DOM content, then the store
    // swap re-render would trigger append-case scrollIntoView → position lost.
    // By returning early (without updating tracking refs), we ensure the NEXT
    // effect run (after store sync) still sees prevCount=0 and does the restore.
    const storeThreadId = useChatStore.getState().currentThreadId;
    if (storeThreadId !== threadId) return;
    if (restoreFrameKindRef.current === 'navigation' && !navigationReceiptRef.current) return;

    const prevCount = prevCountRef.current;
    const prevFirstId = prevFirstIdRef.current;
    const currentFirstId = messages[0].id;

    prevCountRef.current = messages.length;
    prevFirstIdRef.current = currentFirstId;

    // An explicit cold-source jump can own a receipt before the first page
    // commits. That owner must settle it; default initial restoration must not
    // cancel it or replace its target with the bottom of the new transcript.
    if (navigationReceiptRef.current) return;

    // Initial load (includes remount after thread switch — prevCountRef resets to 0).
    // clowder-ai#27: check module-level Map for a saved position before scrolling to bottom.
    if (prevCount === 0) {
      // Default scroll-restore. A pending cross-post jump is handled by the dedicated effect
      // below (it runs after this one and cancels this restore on a hit) — kept separate so the
      // jump survives the IDB-snapshot → fresh-API two-phase load (砚砚 R1 P1).
      const saved = readChatScrollState(threadId) ?? { top: 0, anchor: 'bottom' };
      readingRestoreRef.current = { threadId, saved };
      scheduleRestore(saved, { beforePaint: true });
      return;
    }

    // Prepend case - maintain scroll position
    if (prevFirstId && currentFirstId !== prevFirstId && el && scrollSnapshotRef.current !== null) {
      const heightDelta = el.scrollHeight - scrollSnapshotRef.current;
      el.scrollTop += heightDelta;
      scrollSnapshotRef.current = null;
      rememberScrollState(threadId, el, false, true);
      return;
    }

    // Append case: only auto-follow when the user intentionally stayed at bottom.
    if (messages.length > prevCount) {
      followBottomAnchor('smooth');
    }
  }, [messages, scheduleRestore, followBottomAnchor, storeCurrentThreadId, threadId]);

  // F052 + 砚砚 R1 P1: resolve a pending cross-post scroll across BOTH the tentative IDB-snapshot
  // phase and the authoritative fresh-API phase. Kept independent of the scroll-restore effect
  // above so it re-runs when isOfflineSnapshot flips true→false (fresh page replaces the stale
  // snapshot). A hit scrolls + consumes; a miss only gives up once authoritative
  // (isOfflineSnapshot=false), so a stale-snapshot miss keeps the jump alive for the fresh page.
  useEffect(() => {
    if (messages.length === 0) return;
    if (useChatStore.getState().currentThreadId !== threadId) return;
    const targetId = resolveCrossPostScrollTarget(threadId, messages, {
      authoritative: !isOfflineSnapshot && !isLoadingHistory && !loadingRef.current,
    });
    if (targetId) scheduleScrollToMessage(targetId);
  }, [messages, threadId, isOfflineSnapshot, isLoadingHistory, scheduleScrollToMessage]);

  // F227: resolve a pending teleport (from cat_cafe_teleport → Event Memory) the
  // same way as cross-post — across the tentative IDB snapshot + the authoritative
  // fresh page. Takes a real messageId directly (no invocationId lookup).
  // P1-1/P1 (砚砚): resolve a pending teleport — scroll if the target is loaded, else
  // auto-load older pages (full-corpus events can be older than the loaded 50-msg window).
  // Only finalize a miss (consume + give up) when this is the authoritative fresh page AND
  // no older history remains. Reused by the messages-effect (cross-thread nav + the
  // auto-load chain) and an explicit kick (same-thread teleport, where no route changes).
  const resolveTeleport = useCallback(() => {
    const state = useChatStore.getState();
    if (state.currentThreadId !== threadId) return;
    if (loadingRef.current || isLoadingHistory || state.isLoadingHistory) return;
    // Bootstrap can publish history during layout before an older render's
    // passive resolver runs. Only consume against the rendered page's phase.
    if (state.messages !== rawMessages || state.hasMore !== hasMore || state.isOfflineSnapshot !== isOfflineSnapshot)
      return;
    if (restoreFrameKindRef.current === 'navigation' && !navigationReceiptRef.current) return;
    const pending = peekPendingTeleport(threadId);
    if (pending?.sourceAction) {
      if (isOfflineSnapshot) return;
      consumePendingTeleport(threadId);
      void beginMessageNavigation(pending.messageId, undefined, pending);
      return;
    }
    const targetId = resolvePendingTeleport(
      threadId,
      messages.map((m) => m.id),
      { authoritative: !isOfflineSnapshot && !hasMore },
    );
    if (targetId) {
      scheduleScrollToMessage(targetId, true);
      return;
    }
    if (pending && navigationReceiptRef.current?.teleport === pending && !peekPendingTeleport(threadId)) {
      restoreFrameKindRef.current = null;
      finishMessageNavigation(threadId, pending.messageId);
      return;
    }
    if (
      shouldLoadOlderForTeleport({
        hasPending: peekPendingTeleport(threadId) !== null,
        found: false,
        isStale: isOfflineSnapshot,
        hasMore,
        isLoading: isLoadingHistory,
      })
    ) {
      const oldest = findEarliestMessageByCursor(messages);
      if (oldest)
        void fetchHistory(
          historyPageRangeByThread.get(threadId)?.cursor ?? `${getMessageTimelineCursorTime(oldest)}:${oldest.id}`,
        );
    }
  }, [
    messages,
    rawMessages,
    threadId,
    // Store-only routing eligibility must wake this resolver; its callback reads the freshest state.
    storeCurrentThreadId,
    isOfflineSnapshot,
    hasMore,
    isLoadingHistory,
    scheduleScrollToMessage,
    fetchHistory,
    finishMessageNavigation,
    beginMessageNavigation,
  ]);

  useEffect(() => {
    resolveTeleport();
  }, [resolveTeleport]);

  // A cold page has only the latest history window. Recover the exact reading
  // message through the existing history owner rather than accepting a pixel
  // offset over different messages. Explicit navigation and input end recovery.
  useEffect(() => {
    const pending = readingRestoreRef.current;
    if (!pending || pending.threadId !== threadId || messages.length === 0) return;
    if (useChatStore.getState().currentThreadId !== threadId || loadingRef.current || isLoadingHistory) return;
    if (
      peekPendingTeleport(threadId) ||
      peekPendingCrossPostScroll(threadId) ||
      restoreFrameKindRef.current === 'navigation'
    )
      return;
    if (isOfflineSnapshot) return;
    const anchor = pending.saved.anchor === 'offset' ? pending.saved.messageAnchor : undefined;
    if (anchor && !resolveChatReadingAnchor(anchor, messages)) {
      const oldest = messages.find((message) => !message.id.startsWith('draft-'));
      const pageCursor = historyPageRangeByThread.get(threadId)?.cursor;
      const oldestOrderAt = pageCursor
        ? Number(pageCursor.slice(0, pageCursor.indexOf(':')))
        : oldest
          ? getMessageTimelineOrderTime(oldest)
          : undefined;
      // Match the history owner's (timeline score, id) cursor, including score ties.
      const needsOlder =
        hasMore &&
        oldest &&
        anchor.timelineOrderAt !== undefined &&
        oldestOrderAt !== undefined &&
        (oldestOrderAt > anchor.timelineOrderAt ||
          (oldestOrderAt === anchor.timelineOrderAt && oldest.id > anchor.messageId));
      if (needsOlder) {
        const cursor = pageCursor ?? `${getMessageTimelineOrderTime(oldest)}:${oldest.id}`;
        if (pending.cursor === cursor) {
          // A completed page did not advance the authoritative cursor. Do not
          // loop, or manufacture an exact return over the newest page.
          readingRestoreRef.current = null;
          cancelPendingRestore('history_no_progress', false, true);
          finishReadingRestore();
          return;
        }
        pending.cursor = cursor;
        void fetchHistory(cursor).then((fetched) => {
          if (fetched !== false || readingRestoreRef.current !== pending) return;
          readingRestoreRef.current = null;
          cancelPendingRestore('history_failed', false, true);
          finishReadingRestore();
        });
        return;
      }
      // The viewport is newly mounted, so its current top is not a reading
      // location. Use the next surviving timeline point, or default bottom.
      const successor = findChatReadingSuccessor(anchor, messages);
      const next: SavedScrollState = successor
        ? { top: 0, anchor: 'offset', messageAnchor: successor }
        : { top: 0, anchor: 'bottom' };
      pending.saved = next;
      // Retire the invalid identity even when a short/deferred layout cannot
      // yet settle. Restore completion writes the measured top for this intent.
      saveChatScrollState(threadId, next);
      scheduleRestore(next);
      return;
    }
    scheduleRestore(pending.saved);
  }, [
    messages,
    threadId,
    storeCurrentThreadId,
    hasMore,
    isOfflineSnapshot,
    isLoadingHistory,
    fetchHistory,
    scheduleRestore,
    readingRestoreRequest,
    cancelPendingRestore,
    finishReadingRestore,
  ]);

  // Same-thread teleport doesn't change the route, so the effect above never re-fires;
  // the kick (cat_cafe_teleport / timeline same-thread click) re-runs the SAME resolver.
  useEffect(() => {
    const handler = () => resolveTeleport();
    window.addEventListener(TELEPORT_RESOLVE_EVENT, handler);
    return () => window.removeEventListener(TELEPORT_RESOLVE_EVENT, handler);
  }, [resolveTeleport]);

  useEffect(() => {
    const handler = (event: Event, beforePaint = false) => {
      if (isChatReadingCaptureRequest(event)) {
        const inputAt = readChatReadingInputTime(event);
        const el = scrollContainerRef.current;
        if (inputAt === null || (inputAt !== undefined && !restoreWritesRef.current.acceptsInput(inputAt))) return;
        if (!el || threadIdRef.current !== threadId || useChatStore.getState().currentThreadId !== threadId) return;
        const recovery = inputAt === undefined ? undefined : restoreWritesRef.current.recoveryPosition(el, inputAt);
        if (recovery && !tryRestoreSavedScrollState(el, recovery)) return;
        if (captureReadingPosition()) {
          cancelPendingRestore('reading_capture', false, false, false, inputAt !== undefined);
          readingRestoreRef.current = null;
          if (inputAt !== undefined) restoreWritesRef.current.consumeInput(inputAt);
        }
        return;
      }
      const viewportAnchor = readChatLayoutViewportAnchor(event);
      if (!viewportAnchor) {
        const pending = readingRestoreRef.current;
        // Automatic measurement/mounting keeps the saved intent. A widget's
        // user-click viewport hint instead takes the interrupting path below.
        // ResizeObserver reports layout right before paint; a pending restore that
        // waits for RAF would paint the incoming thread at the stale offset once.
        if (pending && restoreFrameKindRef.current === 'restore') scheduleRestore(pending.saved, { beforePaint });
        else scheduleCurrentAnchorCorrection(beforePaint);
        return;
      }

      const currentThread = threadIdRef.current;
      const el = scrollContainerRef.current;
      if (!el || useChatStore.getState().currentThreadId !== currentThread) return;
      if (
        viewportAnchor.inputOccurredAt !== undefined &&
        !restoreWritesRef.current.ownsMeasurement(viewportAnchor.inputOccurredAt)
      )
        return;
      cancelPendingRestore('viewport_anchor', false, false, false, viewportAnchor.inputOccurredAt !== undefined);
      readingRestoreRef.current = null;

      if (el.contains(viewportAnchor.element)) {
        el.scrollTop += viewportAnchor.element.getBoundingClientRect().top - viewportAnchor.viewportTop;
      } else {
        el.scrollTop = viewportAnchor.fallbackScrollTop;
      }
      const messageAnchor = captureMessageScrollAnchor(el);
      saveChatScrollState(currentThread, {
        top: el.scrollTop,
        anchor: 'offset',
        messageAnchor: messageAnchor
          ? describeChatReadingAnchor(messageAnchor, useChatStore.getState().getThreadState(currentThread).messages)
          : undefined,
      });
    };
    // Native content-visibility and responsive reflow can settle after the
    // mounted-message event. Reuse this reading owner's correction when the
    // actual viewport or content geometry changes, without recapturing intent.
    const viewport = scrollContainerRef.current;
    const content = messagesEndRef.current?.parentElement;
    const resizeObserver =
      typeof window.ResizeObserver === 'function'
        ? new window.ResizeObserver(() => handler(new Event(CHAT_LAYOUT_CHANGED_EVENT), true))
        : null;
    if (viewport) resizeObserver?.observe(viewport);
    if (content && content !== viewport) resizeObserver?.observe(content);
    window.addEventListener(CHAT_LAYOUT_CHANGED_EVENT, handler);
    window.addEventListener(MESSAGE_VIEWPORT_MOUNTED_EVENT, handler);
    return () => {
      resizeObserver?.disconnect();
      window.removeEventListener(CHAT_LAYOUT_CHANGED_EVENT, handler);
      window.removeEventListener(MESSAGE_VIEWPORT_MOUNTED_EVENT, handler);
    };
  }, [cancelPendingRestore, captureReadingPosition, scheduleCurrentAnchorCorrection, scheduleRestore, threadId]);

  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el) return;

    let touchY: number | null = null;
    let pointerY: number | null = null;
    const handleWheel = (event: WheelEvent) => {
      markScrollIntent(event.deltaY < 0, false, { inputKind: 'wheel', inputTrusted: event.isTrusted });
    };
    const handleTouchStart = (event: TouchEvent) => {
      touchY = event.touches[0]?.clientY ?? null;
    };
    const handleTouchMove = (event: TouchEvent) => {
      const nextY = event.touches[0]?.clientY ?? null;
      if (touchY !== null && nextY !== null && nextY !== touchY)
        markScrollIntent(nextY > touchY, false, { inputKind: 'touch', inputTrusted: event.isTrusted });
      touchY = nextY;
    };
    const handlePointerDown = (event: PointerEvent) => {
      // Direction is not known until native movement; conservatively suspend
      // bottom follow while held. resolveScrollAnchor still measures direction.
      markScrollIntent(true, true, { inputKind: 'pointer', inputTrusted: event.isTrusted });
      pointerY = event.clientY;
    };
    const handlePointerMove = (event: PointerEvent) => {
      // Hover is observation, not reading input. A release outside this viewport
      // also ends the drag even when this owner did not receive pointerup.
      if (event.buttons === 0) {
        releasePointer();
        return;
      }
      if (pointerY === null) return;
      if (event.clientY !== pointerY)
        markScrollIntent(event.clientY < pointerY, true, { inputKind: 'pointer', inputTrusted: event.isTrusted });
      pointerY = event.clientY;
    };
    const finishNativeScroll = () => {
      // A queued layout scrollend can precede the new wheel's compositor scroll.
      // Keep either direction until its movement or the bounded no-movement
      // observation. Clicks and input consumed elsewhere still expire.
      const input = userScrollInputRef.current;
      if (!input) return;
      // A queued completion before the first pixels must leave the existing
      // observer in charge. A round trip to startTop after movement has no
      // observer left, so it must proceed to settlement rather than stay pinned.
      if (
        !input.pointerHeld &&
        input.observationFrame !== null &&
        !hasNativeScrollMovement(el, input.startTop, input.upward)
      )
        return;
      if (input.bottomTarget !== undefined) {
        // Native End uses the bottom measured at keydown. Deferred rows may grow
        // while it moves, so reaching that old target completes the native leg,
        // then the existing bottom owner follows the actual destination.
        const target = Math.min(input.bottomTarget, Math.max(0, el.scrollHeight - el.clientHeight));
        if (el.scrollTop < target - 1) return;
        jumpToLatest();
        return;
      }
      // Native pixels can arrive before React's scroll observation. Commit the
      // input's final reading position before retiring its intent, or the later
      // scroll/reflow would preserve the old message anchor and snap back to it.
      const currentThread = threadIdRef.current;
      const saved = readChatScrollState(currentThread);
      if (saved && el.scrollTop !== saved.top && useChatStore.getState().currentThreadId === currentThread) {
        rememberScrollState(currentThread, el, userScrollUpRef.current);
      }
      // A pause can emit scrollend before the native thumb is released. Keep
      // recording later drag segments, even without page pointermove events.
      if (input.pointerHeld) return;
      // A stale end can also fall between native animation frames. Retire this
      // input only after two quiet frames; a new input cancels the same observer.
      if (input.observationFrame !== null) cancelAnimationFrame(input.observationFrame);
      let previousTop = el.scrollTop;
      let quietFrames = 0;
      const settle = () => {
        if (userScrollInputRef.current !== input) return;
        input.observationFrame = null;
        if (
          scrollContainerRef.current !== el ||
          threadIdRef.current !== currentThread ||
          useChatStore.getState().currentThreadId !== currentThread
        ) {
          clearUserScrollIntent();
          return;
        }
        quietFrames = el.scrollTop === previousTop ? quietFrames + 1 : 0;
        previousTop = el.scrollTop;
        if (quietFrames < 2) {
          input.observationFrame = requestAnimationFrame(settle);
          return;
        }
        const latest = readChatScrollState(currentThread);
        if (latest && el.scrollTop !== latest.top) rememberScrollState(currentThread, el, userScrollUpRef.current);
        clearUserScrollIntent();
        scheduleCurrentAnchorCorrection(true);
      };
      input.observationFrame = requestAnimationFrame(settle);
    };
    const releasePointer = () => {
      pointerY = null;
      const input = userScrollInputRef.current;
      if (!input?.pointerHeld) return;
      // Native dragging can settle skipped row geometry without changing the
      // last recorded pixels. The released reading point is the current view,
      // rather than the anchor captured by an earlier scroll observation.
      const currentThread = threadIdRef.current;
      if (useChatStore.getState().currentThreadId === currentThread) {
        rememberScrollState(currentThread, el, userScrollUpRef.current);
      }
      input.pointerHeld = false;
      finishNativeScroll();
    };
    const releaseUnpressedPointer = (event: PointerEvent) => {
      if (event.buttons === 0) releasePointer();
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      const target = event.target;
      if (
        event.defaultPrevented ||
        (target instanceof HTMLElement &&
          (target.isContentEditable || target.matches('input, textarea, select, [role="textbox"]')))
      ) {
        return;
      }
      const upward =
        event.key === 'ArrowUp' ||
        event.key === 'PageUp' ||
        event.key === 'Home' ||
        (event.key === ' ' && event.shiftKey);
      const downward =
        event.key === 'ArrowDown' ||
        event.key === 'PageDown' ||
        event.key === 'End' ||
        (event.key === ' ' && !event.shiftKey);
      if (upward || downward) {
        markScrollIntent(upward, false, { inputKind: 'key', inputTrusted: event.isTrusted });
        const input = userScrollInputRef.current;
        const targetsChat =
          target instanceof Node &&
          (el.contains(target) || target === document.body || target === document.documentElement);
        if (event.key === 'End' && targetsChat && input) {
          // The same input lifetime is revoked by newer input, navigation and
          // thread changes; ordinary PageDown/wheel keep offset-reading intent.
          input.bottomTarget = Math.max(0, el.scrollHeight - el.clientHeight);
          if (el.scrollTop >= input.bottomTarget - 1) jumpToLatest();
        }
      }
    };

    el.addEventListener('wheel', handleWheel, { passive: true });
    el.addEventListener('touchstart', handleTouchStart, { passive: true });
    el.addEventListener('touchmove', handleTouchMove, { passive: true });
    el.addEventListener('pointerdown', handlePointerDown, { passive: true });
    el.addEventListener('pointermove', handlePointerMove, { passive: true });
    el.addEventListener('lostpointercapture', releasePointer, { passive: true });
    window.addEventListener('pointerup', releasePointer, { passive: true, capture: true });
    window.addEventListener('pointercancel', releasePointer, { passive: true, capture: true });
    window.addEventListener('pointermove', releaseUnpressedPointer, { passive: true });
    window.addEventListener('blur', releasePointer);
    el.addEventListener('scrollend', finishNativeScroll, { passive: true });
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      el.removeEventListener('wheel', handleWheel);
      el.removeEventListener('touchstart', handleTouchStart);
      el.removeEventListener('touchmove', handleTouchMove);
      el.removeEventListener('pointerdown', handlePointerDown);
      el.removeEventListener('pointermove', handlePointerMove);
      el.removeEventListener('lostpointercapture', releasePointer);
      window.removeEventListener('pointerup', releasePointer, true);
      window.removeEventListener('pointercancel', releasePointer, true);
      window.removeEventListener('pointermove', releaseUnpressedPointer);
      window.removeEventListener('blur', releasePointer);
      el.removeEventListener('scrollend', finishNativeScroll);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [markScrollIntent, clearUserScrollIntent, jumpToLatest, scheduleCurrentAnchorCorrection]);

  // Load more when scrolled to top + clowder-ai#27 continuous scroll save
  const handleScroll = useCallback(() => {
    const el = scrollContainerRef.current;
    if (!el) return;

    // clowder-ai#27: continuously save scroll position for this thread.
    // Guard: don't save during store swap (DOM content may not match threadId,
    // and browser may fire scroll events with scrollTop=0 during content swap).
    if (useChatStore.getState().currentThreadId !== threadIdRef.current) return;
    const restoring = restoreFrameKindRef.current === 'restore' || restoreFrameKindRef.current === 'navigation';
    if (!restoring) {
      rememberScrollState(threadIdRef.current, el, userScrollUpRef.current, !userScrollIntentRef.current);
    }

    if (!hasMore || isLoadingHistory || restoreFrameKindRef.current === 'navigation') return;
    if (readingRestoreRef.current?.saved.anchor === 'offset') return;
    if (el.scrollTop < 80 && messages.length > 0) {
      // #80 cloud R8 P2: skip draft rows — their synthetic IDs break cursor semantics
      const oldest = findEarliestMessageByCursor(messages);
      if (oldest) {
        void fetchHistory(
          historyPageRangeByThread.get(threadId)?.cursor ?? `${getMessageTimelineCursorTime(oldest)}:${oldest.id}`,
        );
      }
    }
  }, [hasMore, isLoadingHistory, messages, fetchHistory]);

  const handleReadingIntent = useCallback(
    (event: MouseEvent<HTMLDivElement>) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      const disclosure = target.closest<HTMLElement>('[data-reading-disclosure]');
      const el = scrollContainerRef.current;
      if (!disclosure || !el || !el.contains(disclosure)) return;
      if (useChatStore.getState().currentThreadId !== threadIdRef.current) return;
      const messageAnchor = captureMessageScrollAnchorForElement(el, disclosure);
      if (!messageAnchor) return;
      cancelPendingRestore('reading_disclosure', false, false, false, false, {
        inputKind: 'click',
        inputTrusted: event.isTrusted,
      });
      saveChatScrollState(threadIdRef.current, { top: el.scrollTop, anchor: 'offset', messageAnchor });
    },
    [cancelPendingRestore],
  );
  const handleScrollRef = useRef(handleScroll);
  handleScrollRef.current = handleScroll;

  // A rail gesture is user input even though its control lives outside <main>.
  // The owner retires this input lifetime on navigation, restore, native input,
  // thread transition or end. Layout-only corrections keep the same gesture.
  const beginUserScroll = useCallback((): ChatUserScrollGesture | null => {
    const el = scrollContainerRef.current;
    if (!el || threadIdRef.current !== threadId) return null;
    const ownsReadingState = useChatStore.getState().currentThreadId === threadId;
    if (ownsReadingState) markScrollIntent(false);
    else cancelPendingRestore('rail_input');
    const gesture = Symbol('chat-user-scroll');
    userScrollGestureRef.current = gesture;
    return {
      scrollTo(top: number): boolean {
        if (
          !Number.isFinite(top) ||
          userScrollGestureRef.current !== gesture ||
          threadIdRef.current !== threadId ||
          (useChatStore.getState().currentThreadId === threadId) !== ownsReadingState ||
          scrollContainerRef.current !== el
        ) {
          return false;
        }
        const boundedTop = Math.max(0, Math.min(top, Math.max(0, el.scrollHeight - el.clientHeight)));
        cancelPendingRestore('rail_owner_change', true);
        if (ownsReadingState) {
          userScrollUpRef.current = boundedTop < el.scrollTop;
          userScrollIntentRef.current = true;
        }
        el.scrollTop = boundedTop;
        // Save the resulting geometry even when no browser scroll event fires.
        // Read the current handler so paging during a drag uses the current page.
        if (ownsReadingState) handleScrollRef.current();
        return true;
      },
      end() {
        if (userScrollGestureRef.current !== gesture) return;
        userScrollGestureRef.current = null;
        clearUserScrollIntent();
      },
    };
  }, [threadId, markScrollIntent, cancelPendingRestore, clearUserScrollIntent]);

  useLayoutEffect(() => {
    const viewport = scrollContainerRef.current;
    return viewport ? registerChatScrollOwner(viewport, beginUserScroll) : undefined;
  }, [beginUserScroll]);

  const loadEarlier = useCallback(() => {
    const latest = useChatStore.getState().getThreadState(threadId);
    const oldest = findEarliestMessageByCursor(latest.messages);
    return oldest && latest.hasMore
      ? fetchHistory(`${getMessageTimelineCursorTime(oldest)}:${oldest.id}`)
      : Promise.resolve();
  }, [threadId, fetchHistory]);

  return {
    captureReadingPosition,
    loadEarlier,
    navigateToMessage,
    restoreReadingPosition,
    captureReadingRef,
    restoreReadingRef,
    releaseReadingRef,
    messages,
    handleScroll,
    handleReadingIntent,
    beginUserScroll,
    jumpToMessage,
    jumpToLatest,
    scrollContainerRef,
    messagesEndRef,
    isLoadingHistory,
    hasMore,
  };
}
