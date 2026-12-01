'use client';

import {
  isLifecycleStoredMessageMetadata,
  isMessageFrom,
  type MessageFrom,
  type ProviderSemanticEvent,
  type ReplyPreview,
  type SuggestionView,
  timelineMessageKind,
} from '@cat-cafe/shared';
import { useCallback, useEffect, useRef, useState } from 'react';
import { io, Socket } from 'socket.io-client';
import {
  bootstrapDebugFromStorage,
  ensureWindowDebugApi,
  isDebugEnabled,
  recordDebugEvent,
} from '@/debug/invocationEventDebug';
import { previewVisiblePageAdmissionController } from '@/lib/preview-visible-page-admission-controller';
import { resolveProviderSemanticMessage } from '@/lib/provider-semantic-registry';
import { useActiveExecutionStore } from '@/stores/activeExecutionStore';
import { useBrakeStore } from '@/stores/brakeStore';
import { useChatStore } from '@/stores/chatStore';
import { findLatestMessageByTimeline } from '@/stores/message-timeline';
import {
  observeCanceledSendAttempts,
  observeDeliveredSendAttempts,
  observeQueuedSendAttempts,
  recoverSendAttempts,
} from '@/stores/send-attempt-store';
import { useSidebarProjectionStore } from '@/stores/sidebarProjectionStore';
import { beginThreadRecovery } from '@/stores/thread-recovery';
import { useToastStore } from '@/stores/toastStore';
import { API_URL, refreshApiSession } from '@/utils/api-client';
import { invalidateSidebarProjection } from '@/utils/sidebar-thread-snapshot';
import { getUserId } from '@/utils/userId';
import { dispatchMatterMemoryChanged, notifyAllMattersChanged } from './matter-memory-events';
import { MEMORY_CHANGED } from './memory-changed';
import { writeStoredSnapshot } from './named-message-writer';
import {
  deliverPreviewAutoOpenEvent,
  type PreviewAutoOpenEvent,
  type PreviewAutoOpenReceipt,
  type PreviewOpenCommand,
} from './preview-auto-open-delivery';
import { hasStaleActiveThreadPresentation } from './queue-active-invocation-reconciliation';
import { bumpLiveQueueHydrateEpoch, getLiveQueueHydrateEpoch, reconcileThreadWithServer } from './queue-reconciliation';
import { settleOwnedSendNotices } from './send-error-notice';
import { useThreadHistoryReconciliation } from './thread-history-watermark';

export { reconcileThreadWithServer } from './queue-reconciliation';

import { useSuggestionStore } from '../components/suggestions/suggestion-store';
import { notifySocketTargetStopping } from '../lib/target-stop-event';
import { lifecycleCommitOf, observeLifecycleSnapshot } from './agent-messages/lifecycle-terminal';
import { isThreadMessageAppendedHint, observeThreadMessageAppended } from './agent-messages/thread-message-appended';
import { isRunningResponse } from './response-stream-replay';
import { STREAM_GAP_EVENT } from './stream-position';
import { refreshActiveExecutionProjection } from './useActiveExecutionProjection';
// F173 Phase E: isInvocationReplaced 检查已下沉到 useAgentMessages.handleAgentMessage
// dispatch entry，useSocket 不再做 active path drop guard。
import { type ExplicitStopIntent, emitExplicitCancel, newCancelIdentity } from './useSocket-cancel-provenance';
import { useHubSocketOutlet } from './useSocket-hub';
// F173 Phase E (KD-1): bg refs + background message processing moved into
// useAgentMessages — useSocket no longer dispatches active vs background.
import { type AgentMessageCoalescer, createAgentMessageCoalescer } from './useSocket-message-coalescer';
import { type RoomConfirmation, useRoomMembershipReconciler } from './useSocket-room-membership';
import { createStreamReplayRelay, dispatchAgentQueueItem } from './useSocket-stream-replay';
import { handleVoiceChunk, handleVoiceStreamEnd, handleVoiceStreamStart } from './useVoiceStream';

function refreshActiveExecutionForThread(threadId: string): void {
  const executionState = useActiveExecutionStore.getState();
  const anchorThreadId = executionState.anchorThreadId ?? threadId;
  const canonicalProjectPath = useSidebarProjectionStore
    .getState()
    .rows.find((row) => row.id === anchorThreadId)?.projectPath;
  const compatibilityProjectPath = useChatStore
    .getState()
    .threads?.find((thread) => thread.id === anchorThreadId)?.projectPath;
  const projectPath = canonicalProjectPath ?? compatibilityProjectPath ?? executionState.projectPath;
  // The all-project read also includes conversations with no project.
  void refreshActiveExecutionProjection(anchorThreadId, projectPath);
}

function handleCancelStatusMessage(msg: AgentMessage): void {
  if (!msg.threadId || !msg.catId) return;
  const parentExecutionId = msg.invocationId;
  const turnInvocationId = msg.turnInvocationId;
  if (!parentExecutionId && !turnInvocationId) {
    refreshActiveExecutionForThread(msg.threadId);
    return;
  }
  const executionStore = useActiveExecutionStore.getState();
  let matched = false;
  for (const execution of Object.values(executionStore.executionsByKey)) {
    if (execution.kind !== 'live_invocation') continue;
    if (execution.threadId !== msg.threadId) continue;
    if (execution.catId !== msg.catId) continue;
    const matchesTurn = turnInvocationId
      ? execution.turnInvocationId === turnInvocationId || execution.executionId === turnInvocationId
      : false;
    const matchesParent = parentExecutionId
      ? execution.executionId === parentExecutionId || execution.turnInvocationId === parentExecutionId
      : false;
    if (matchesTurn || matchesParent) {
      executionStore.beginCancellation(execution);
      matched = true;
    }
  }
  if (!matched) {
    refreshActiveExecutionForThread(msg.threadId);
  }
}

interface AgentMessage {
  type: string;
  semanticEvent?: ProviderSemanticEvent;
  catId: string;
  threadId?: string;
  content?: string;
  sessionId?: string;
  toolName?: string;
  toolInput?: Record<string, unknown>;
  error?: string;
  errorCode?: string;
  isFinal?: boolean;
  metadata?: { provider: string; model: string; sessionId?: string; usage?: import('../stores/chat-types').TokenUsage };
  /** Message origin: stream = CLI stdout (thinking), callback = MCP post_message (speech) */
  origin?: 'stream' | 'callback';
  /** F121: ID of the message this message is replying to */
  replyTo?: string;
  /** F121: Hydrated preview of the replied-to message */
  replyPreview?: ReplyPreview;
  /** F108: Invocation ID — distinguishes messages from concurrent invocations */
  invocationId?: string;
  turnInvocationId?: string;
  /** The stored message this event writes to: the turn's response, or a post's own record. */
  messageId?: string;
  lifecycleResponseMessageId?: string;
  activeRun?: import('@cat-cafe/shared').LifecycleActiveRun;
  /**
   * F183 Phase C — thread-scoped monotonic sequence number (KD-9).
   * Set by `SocketManager.broadcastAgentMessage` from `ThreadSequencer.next()`
   * before WebSocket emit. Forwarded to `useAgentMessages.handleAgentMessage`
   * → `processThreadSeq` for gap detection. Optional for bw-compat with legacy
   * direct emit paths that bypass SocketManager.
   */
  seq?: number;
  /**
   * F183 Phase C (砚砚 R1 P1 fix) — server seq epoch (sequencer instance UUID).
   * Generated at API boot, stable for sequencer lifetime. Client compares to
   * `lastSeqEpochByThread[threadId]`; mismatch = server restart → reset lastSeq
   * + trigger catch-up.
   */
  seqEpoch?: string;
  timestamp: number;
}

interface ConnectorMessageEvent {
  threadId: string;
  message: {
    id: string;
    type: 'connector';
    from?: MessageFrom;
    content: string;
    replyTo?: string;
    contentBlocks?: import('../stores/chat-types').ChatMessage['contentBlocks'];
    source?: import('../stores/chat-types').ConnectorSourceData;
    extra?: import('../stores/chat-types').ChatMessage['extra'];
    timestamp: number;
  };
}

interface SocketIoTransportLike {
  name?: string;
  ws?: WebSocket;
}

interface SocketIoEngineLike {
  transport?: SocketIoTransportLike;
  on: (event: string, listener: (...args: unknown[]) => void) => void;
}

type DebugWebSocket = WebSocket & { __catCafeCloseLoggerAttached?: boolean };

export interface SocketCallbacks {
  onMessage: (msg: AgentMessage) => void;
  onThreadUpdated?: (data: {
    threadId: string;
    title?: string;
    participants?: string[];
    bootcampState?: Record<string, unknown>;
  }) => void;
  onIntentMode?: (data: { threadId: string; mode: string; targetCats: string[] }) => void;
  /** F118 D2: Earliest signal that cats are being spawned (before intent_mode) */
  onSpawnStarted?: (data: { threadId: string; targetCats: string[]; invocationId: string }) => void;
  onTaskCreated?: (task: Record<string, unknown>) => void;
  onTaskUpdated?: (task: Record<string, unknown>) => void;
  onHeartbeat?: (data: { threadId: string; timestamp: number }) => void;
  onMessageDeleted?: (data: { messageId: string; threadId: string; deletedBy: string }) => void;
  onMessageRestored?: (data: { messageId: string; threadId: string }) => void;
  onMessageRecalled?: (data: { messageId: string; threadId: string; verdict: 'zero_exposure' | 'exposed' }) => void;
  onMessageReceiptUpdated?: (data: { messageId: string; threadId: string }) => void;
  onCustodyOfferUpdated?: (data: { messageId: string; threadId: string }) => void;
  onThreadBranched?: (data: { sourceThreadId: string; newThreadId: string; fromMessageId: string }) => void;
  /** #80 fix-C: Clear the done-timeout guard (called when background thread completes) */
  /** F39: Queue updated */
  onQueueUpdated?: (data: {
    threadId: string;
    queue: import('../stores/chat-types').QueueEntry[];
    action: string;
  }) => void;
  /** F39: Queue paused */
  onQueuePaused?: (data: {
    threadId: string;
    reason: 'canceled' | 'failed';
    queue: import('../stores/chat-types').QueueEntry[];
  }) => void;
  /** F152 Phase B: Memory bootstrap index events */
  onIndexEvent?: (event: string, data: Record<string, unknown>) => void;
}

const RECONNECT_RECONCILE_DELAY_MS = 2000;
/** Watchdog: how often to scan threadStates for silent active invocations. */
const STALE_WATCHDOG_INTERVAL_MS = 30_000;
const SOCKET_RECONCILE_INTERVAL_MS = 5_000;
/** A thread is suspect if hasActiveInvocation but lastActivity is older than this. */
const STALE_IDLE_THRESHOLD_MS = 3 * 60_000;
/** Don't re-probe the same thread more often than this (protects server + avoids loop). */
const STALE_PROBE_COOLDOWN_MS = 60_000;
/** Direction-2 gate: only probe current thread for missed slots if user engaged within this window. */
const STALE_RECENT_ENGAGEMENT_MS = 5 * 60_000;
/** Generation counter: each reconnect increments, stale callbacks discard themselves. */
let reconcileGeneration = 0;
/** Per-thread last-probe timestamp used by the watchdog cooldown. */
const staleProbeCooldown = new Map<string, number>();

/**
 * After socket reconnect, bidirectionally reconcile invocation state with server.
 * Socket disconnect can lose done(isFinal) events (UI stuck in "replying") or
 * cause local state to drift from server truth. Fetches the queue endpoint and:
 * - Server has active cats → re-hydrate local slots to match (fixes ID mismatches)
 * - Server has no active cats → clear stale local invocation state
 */
function reconcileInvocationStateOnReconnect(activeThreadId: string | null): void {
  const generation = ++reconcileGeneration;
  const state = useChatStore.getState();

  // Collect threads to reconcile: always check the active thread (server might
  // still be processing even if local cleared state during disconnect), plus
  // any background threads that think they have active invocations.
  const threadsToCheck: string[] = [];
  if (activeThreadId) {
    threadsToCheck.push(activeThreadId);
  }
  for (const [threadId, ts] of Object.entries(state.threadStates ?? {})) {
    if (ts.hasActiveInvocation && threadId !== activeThreadId) {
      threadsToCheck.push(threadId);
    }
  }
  if (threadsToCheck.length === 0) return;

  // Small delay: let any buffered socket events arrive first
  setTimeout(async () => {
    if (generation !== reconcileGeneration) return;
    for (const threadId of threadsToCheck) {
      if (generation !== reconcileGeneration) return;
      await reconcileThreadWithServer(threadId, () => generation !== reconcileGeneration, 'Reconnect');
      staleProbeCooldown.set(threadId, Date.now());
    }
  }, RECONNECT_RECONCILE_DELAY_MS);
}

/**
 * Watchdog for two failure modes of the done/intent_mode pipeline on a live socket:
 *  Direction 1 — done(isFinal) dropped: hasActiveInvocation=true but the slot went quiet.
 *  Direction 2 — intent_mode dropped: server has a live slot but UI shows idle (no cancel button).
 *  Direction 3 — local stream/cat-status UI lingered after server already finished.
 *
 * Active-thread truth lives in flat state (`state.hasActiveInvocation`, `state.activeInvocations`,
 * `state.messages`), not in `state.threadStates[currentThreadId]` — `setCurrentThread` only saves
 * the outgoing thread's snapshot, and `snapshotActive` returns `lastActivity=Date.now()` while
 * streaming, so neither source is reliable for stale detection. Background threads are still
 * correctly reflected in `threadStates` since background updates write through to the map.
 */
function checkForStaleActiveInvocations(): void {
  const now = Date.now();
  const state = useChatStore.getState();
  const currentThreadId = state.currentThreadId;
  const toProbe = new Set<string>();

  const canProbe = (threadId: string): boolean =>
    now - (staleProbeCooldown.get(threadId) ?? 0) >= STALE_PROBE_COOLDOWN_MS;

  // Background threads: iterate threadStates (skip current — flat state is the truth there).
  for (const [threadId, ts] of Object.entries(state.threadStates ?? {})) {
    if (threadId === currentThreadId) continue;
    if (!ts.hasActiveInvocation) continue;
    if (now - (ts.lastActivity ?? 0) < STALE_IDLE_THRESHOLD_MS) continue;
    if (!canProbe(threadId)) continue;
    toProbe.add(threadId);
  }

  if (currentThreadId && canProbe(currentThreadId)) {
    // Active thread: read directly from flat state.
    if (state.hasActiveInvocation) {
      // Direction 1 on active: derive staleness from oldest invocation.startedAt, since
      // snapshotActive.lastActivity is always Date.now() while streaming.
      const starts = Object.values(state.activeInvocations ?? {})
        .map((inv) => inv?.startedAt)
        .filter((n): n is number => typeof n === 'number');
      // A processing hint can arrive before its /queue read fails. Without a
      // slot there is no startedAt to age; let the existing queue reconcile retry.
      if (starts.length === 0 || now - Math.min(...starts) >= STALE_IDLE_THRESHOLD_MS) {
        toProbe.add(currentThreadId);
      }
    } else {
      // Direction 2 on active: probe only when user is waiting — last message
      // is a user message. A completed assistant round-trip means there's
      // nothing to reconcile, and keying off "any recent activity" probes
      // healthy threads for 5 minutes after normal completion.
      const lastMsg = findLatestMessageByTimeline(state.messages);
      if (hasStaleActiveThreadPresentation(state, currentThreadId)) {
        toProbe.add(currentThreadId);
      } else if (lastMsg?.type === 'user') {
        const lastActivity = lastMsg.deliveredAt ?? lastMsg.timestamp ?? 0;
        if (now - lastActivity < STALE_RECENT_ENGAGEMENT_MS) {
          toProbe.add(currentThreadId);
        }
      }
    }
  }

  if (toProbe.size === 0) return;
  for (const threadId of toProbe) {
    staleProbeCooldown.set(threadId, now);
    void reconcileThreadWithServer(threadId, () => false, 'Watchdog');
  }
}

const THREAD_ROOM_PREFIX = 'thread:';

/**
 * PR-3a contract 3.3: after leaving, the room's sequence restarts from this page's point of view.
 * A stale watermark would turn the first event after a rejoin into a gap and request a second
 * catch-up beside the one the confirmed join already requests.
 */
function forgetThreadRoomSequence(room: string): void {
  if (!room.startsWith(THREAD_ROOM_PREFIX)) return;
  const threadId = room.slice(THREAD_ROOM_PREFIX.length);
  const store = useChatStore.getState();
  store.setLastSeq(threadId, 0);
  store.setPendingCatchUpTargetSeq(threadId, 0);
}

export function useSocket(
  callbacks: SocketCallbacks,
  threadId?: string,
  foregroundThreadIds?: string[],
  sourceNeeded: (source: string, threadId?: string) => boolean = () => true,
) {
  const sourceNeededRef = useRef(sourceNeeded);
  sourceNeededRef.current = sourceNeeded;
  const socketRef = useRef<Socket | null>(null);
  const [socketConnected, setSocketConnected] = useState<boolean | null>(null);
  // Desired membership survives temporary disconnects. Confirmed membership is
  // connection-scoped and is only written after the server acknowledges socket.join().
  const joinedRoomsRef = useRef<Set<string>>(new Set());
  const userIdRef = useRef(getUserId());
  const cancelClientInstanceIdRef = useRef<string | null>(null);
  if (cancelClientInstanceIdRef.current === null) {
    cancelClientInstanceIdRef.current = newCancelIdentity('client');
  }
  const threadIdRef = useRef(threadId);
  threadIdRef.current = threadId;
  const foregroundThreadIdsRef = useRef(foregroundThreadIds);
  foregroundThreadIdsRef.current = foregroundThreadIds;

  // Distinguishes the first connection from a reconnect, which also announces
  // `cat-cafe:socket-reconnected` and refreshes the Sidebar. History catch-up no
  // longer keys on it: every confirmed thread-room join requests one (PR-3a).
  const hasConnectedOnceRef = useRef(false);

  // Use ref to avoid socket disconnect/reconnect on every callbacks change.
  // Without this, thread switches cause socketCallbacks to rebuild (useMemo dep on threadId),
  // which triggers useEffect cleanup → socket disconnect → reconnect. During this gap,
  // events from the old thread can leak into the new thread's state.
  const callbacksRef = useRef(callbacks);
  callbacksRef.current = callbacks;
  const lastPreviewAutoOpenEventIdRef = useRef<string | null>(null);

  // The effect owns its queue, including cancellation of a replay suspended between browser tasks.
  const agentMessageCoalescerRef = useRef<AgentMessageCoalescer | null>(null);

  // PR-3a2: a thread room's stream replay joins the agent-message queue together with the join
  // confirmation it was sent under. PR-3a contract 3.2 still holds: whatever the room broadcast before
  // the confirmation is only in History, so every confirmed join is followed by one History read
  // issued after it, cached thread or not (`afterCurrentGet`: it joins no GET already in flight).
  const streamReplayRelayRef = useRef<ReturnType<typeof createStreamReplayRelay> | null>(null);
  if (streamReplayRelayRef.current === null) {
    streamReplayRelayRef.current = createStreamReplayRelay({
      runningResponses: (roomThreadId) =>
        new Set(
          useChatStore
            .getState()
            .getThreadState(roomThreadId)
            .messages.filter(isRunningResponse)
            .map((message) => message.id),
        ),
      enqueue: (item) => agentMessageCoalescerRef.current?.push(item),
      beginRecovery: (roomThreadId) => beginThreadRecovery(roomThreadId),
      requestCatchUp: (roomThreadId) => useChatStore.getState().requestStreamCatchUp(roomThreadId),
    });
  }
  const confirmRoom = useCallback((room: string, confirmation: RoomConfirmation) => {
    streamReplayRelayRef.current?.confirmed(room, confirmation);
  }, []);

  const {
    forgetRoom,
    reconcileDesiredRoomMembership,
    reconcileNeverAttemptedRoomMembership,
    reconcileUnconfirmedRoomMembership,
    requestRoomJoin,
    resetConfirmedRoomMembership,
  } = useRoomMembershipReconciler(socketRef, joinedRoomsRef, confirmRoom);
  // Features outside the chat runtime share this connection through the hub instead of opening their own.
  const {
    hub,
    attach: attachHub,
    detach: detachHub,
    reconcileOnConnect: reconcileHubRooms,
    resetOnDisconnect: resetHubRooms,
    reconcileNeverAttempted: reconcileNeverAttemptedHubRooms,
    reconcileUnconfirmed: reconcileUnconfirmedHubRooms,
  } = useHubSocketOutlet(socketRef);

  useEffect(() => {
    const coalescer = createAgentMessageCoalescer((item) =>
      dispatchAgentQueueItem<AgentMessage>(item, (msg) => callbacksRef.current.onMessage(msg)),
    );
    agentMessageCoalescerRef.current = coalescer;
    userIdRef.current = getUserId();
    // PR-3b: a page subscribes to its foreground threads only. Background threads learn what
    // happened from the owner room (PR-3a), and a thread that returns to the foreground is read back
    // once its join is confirmed, so no earlier page's rooms are restored.
    joinedRoomsRef.current = new Set();
    if (threadIdRef.current) {
      joinedRoomsRef.current.add(`thread:${threadIdRef.current}`);
    }
    bootstrapDebugFromStorage();
    ensureWindowDebugApi();

    const needs = (source: string, threadId?: string) => sourceNeededRef.current(source, threadId);
    const recordInvocationEvent = (event: Parameters<typeof recordDebugEvent>[0]) => {
      if (!isDebugEnabled()) return;
      const store = useChatStore.getState();
      const traceThreadId = event.threadId;
      const threadState = traceThreadId ? store.getThreadState(traceThreadId) : null;
      recordDebugEvent({
        ...event,
        timestamp: event.timestamp ?? Date.now(),
        routeThreadId: event.routeThreadId ?? threadIdRef.current,
        storeThreadId: event.storeThreadId ?? store.currentThreadId,
        hasActiveInvocation: event.hasActiveInvocation ?? threadState?.hasActiveInvocation,
      });
    };

    const socket = io(API_URL, {
      transports: ['websocket', 'polling'],
      autoConnect: false,
      reconnection: false,
      withCredentials: true,
      auth: { userId: userIdRef.current },
    });
    socketRef.current = socket;
    attachHub(socket);

    const getTransportName = () => {
      const engine = socket.io.engine as unknown as SocketIoEngineLike | undefined;
      return engine?.transport?.name ?? 'unknown';
    };

    const attachNativeCloseLogger = () => {
      const engine = socket.io.engine as unknown as SocketIoEngineLike | undefined;
      const transport = engine?.transport;
      if (!transport || transport.name !== 'websocket' || !transport.ws) return;
      const ws = transport.ws as DebugWebSocket;
      if (ws.__catCafeCloseLoggerAttached) return;
      ws.__catCafeCloseLoggerAttached = true;
      ws.addEventListener('close', (event) => {
        console.warn('[ws] Native close', {
          code: event.code,
          reason: event.reason,
          wasClean: event.wasClean,
        });
      });
    };

    socket.on('connect', () => {
      recoverSendAttempts();
      setSocketConnected(true);
      const tid = threadIdRef.current;
      if (tid) joinedRoomsRef.current.add(`thread:${tid}`);
      console.log('[ws] Connected', {
        socketId: socket.id,
        transport: getTransportName(),
        threadId: tid ?? null,
        rooms: [...joinedRoomsRef.current],
      });
      attachNativeCloseLogger();

      // A reconnect creates a new server-side Socket.IO session. Reconcile every
      // desired room and only mark it confirmed after the server ACKs socket.join().
      const desiredRooms = [...joinedRoomsRef.current];
      reconcileDesiredRoomMembership();
      reconcileHubRooms();
      console.log('[ws] Requested room membership reconciliation', {
        count: desiredRooms.length,
        rooms: desiredRooms,
      });
      recordInvocationEvent({
        event: 'connect',
        threadId: tid ?? undefined,
        action: getTransportName(),
      });
      recordInvocationEvent({
        event: 'rejoin_rooms',
        threadId: tid ?? undefined,
        queueLength: desiredRooms.length,
      });

      // Reconnect reconciliation: verify invocation state against server truth.
      // Socket disconnect can lose done(isFinal) events, leaving stale "replying" UI.
      // Delay slightly so any buffered events arrive first.
      if (needs('chat.executions')) reconcileInvocationStateOnReconnect(tid ?? null);

      // A reconnect is a new server session: every room is rejoined above, and each thread room
      // requests its History catch-up when the server confirms it (PR-3a, contract 3.2/3.4), so a
      // tail broadcast inside the disconnect window is read back without F5. Requesting here, before
      // the joins are confirmed, could read a snapshot older than the join it should cover.
      if (hasConnectedOnceRef.current) {
        const sidebarUnhandled = window.dispatchEvent(new Event('cat-cafe:socket-reconnected', { cancelable: true }));
        notifyAllMattersChanged();
        if (sidebarUnhandled && needs('sidebar')) void invalidateSidebarProjection();
      } else {
        hasConnectedOnceRef.current = true;
      }
    });

    socket.on('response_stream_replay', (payload: unknown) => {
      streamReplayRelayRef.current?.received(payload);
    });

    socket.on('agent_message', (msg: AgentMessage) => {
      // F173 KD-4 — single-pointer routing.
      // store.currentThreadId is the only source of truth. routeThread (URL ref)
      // is removed because it caused the reverse-race ghost bubbles: when store
      // had switched to B but URL ref was still A, events for B were mis-routed
      // to background, creating bg-{ts}-{cat}-{seq} ghost bubbles whose
      // invocationId came from stale thread-state — never matched on F5 hydration.
      recordInvocationEvent({
        event: msg.type === 'done' ? 'done' : 'agent_message',
        threadId: msg.threadId,
        action: msg.type,
        isFinal: msg.isFinal === true,
      });

      // F173 Phase E (KD-1 handler unification): single dispatch.
      // useAgentMessages.handleAgentMessage 现在自己路由 active vs background，并管 bg refs。
      // useSocket 只做 socket-event-level 概念（recordInvocationEvent + 转发 callback）。
      // clowder-ai#789: buffer into microtask coalescer — prevents React "Maximum update
      // depth exceeded" when 200+ events arrive synchronously in one macrotask.
      agentMessageCoalescerRef.current?.push(msg);
      notifySocketTargetStopping(msg);
      if (msg.type === 'status' && msg.content === '正在停止，等待执行状态确认' && needs('chat.executions')) {
        handleCancelStatusMessage(msg);
      }
      if (msg.isFinal === true || msg.type === 'done' || msg.type === 'error') {
        if (needs('sidebar')) void invalidateSidebarProjection();
        if (msg.threadId && needs('chat.executions')) refreshActiveExecutionForThread(msg.threadId);
      }
    });

    // Preview delivery shares the long-lived authenticated chat socket. The
    // previous dedicated socket was recreated on every thread/worktree change,
    // leaving an ack/listener gap exactly while users navigated between threads.
    socket.on(
      'preview:auto-open',
      (data: PreviewAutoOpenEvent, acknowledge?: (receipt: PreviewAutoOpenReceipt) => void) => {
        // A replay carrying an ack must still be answered; fire-and-forget
        // duplicates can be dropped without repeating the UI mutation.
        if (!acknowledge && data.eventId && data.eventId === lastPreviewAutoOpenEventIdRef.current) return;
        if (data.eventId) lastPreviewAutoOpenEventIdRef.current = data.eventId;

        const store = useChatStore.getState();
        const admissionState: {
          resolution: ReturnType<typeof previewVisiblePageAdmissionController.begin> | null;
        } = { resolution: null };
        const receipt = deliverPreviewAutoOpenEvent({
          data,
          activeThreadId: store.currentThreadId,
          clientVisible: typeof document === 'undefined' || document.visibilityState === 'visible',
          presentationLocked: store.presentationLock != null,
          sessionWorktreeId: store.workspaceWorktreeId,
          resolveTargetWorktreeId: (targetThreadId) => {
            const target = useChatStore.getState().threadStates[targetThreadId];
            return target ? (target.workspaceWorktreeId ?? null) : undefined;
          },
          queueForThread: (targetThreadId, preview) =>
            useChatStore.getState().queueThreadPreview(targetThreadId, preview),
          apply: (event) => {
            if (document.visibilityState !== 'visible') return false;
            const command: PreviewOpenCommand = { data: event, ran: false };
            window.dispatchEvent(new CustomEvent('preview:auto-open', { detail: command }));
            if (!command.ran) return false;
            if (event.visiblePageAdmission) {
              admissionState.resolution =
                event.eventId && event.targetOrigin
                  ? previewVisiblePageAdmissionController.begin({
                      eventId: event.eventId,
                      port: event.port,
                      path: event.path ?? '/',
                      targetOrigin: event.targetOrigin,
                      admission: event.visiblePageAdmission,
                    })
                  : Promise.resolve({ status: 'failed' as const, reason: 'visible_page_contract_invalid' as const });
            }
            useChatStore.getState().setWorkspacePreview({ port: event.port, path: event.path ?? '/' });
            return true;
          },
        });
        if (receipt.status !== 'applied' || !data.visiblePageAdmission) {
          acknowledge?.(receipt);
          return;
        }
        const admissionResolution = admissionState.resolution;
        if (!admissionResolution) {
          acknowledge?.({
            status: 'rejected',
            eventId: receipt.eventId,
            reason: 'visible_page_contract_invalid',
          });
          return;
        }
        void admissionResolution.then((resolution) => {
          acknowledge?.(
            resolution.status === 'attested'
              ? { ...receipt, attestation: resolution.attestation }
              : { status: 'rejected', eventId: receipt.eventId, reason: resolution.reason },
          );
        });
      },
    );

    socket.on(
      'thread_updated',
      (data: {
        threadId: string;
        title?: string;
        participants?: string[];
        bootcampState?: Record<string, unknown>;
      }) => {
        callbacksRef.current.onThreadUpdated?.(data);
        if (needs('sidebar')) void invalidateSidebarProjection();
      },
    );

    // Edge payloads are invalidation hints, never Sidebar state truth.
    socket.on('thread:teleport', (data: { threadId: string; messageId: string; blockId?: string }) => {
      window.dispatchEvent(new CustomEvent('thread:teleport', { detail: data }));
    });
    socket.on('thread_created', () => {
      if (needs('sidebar')) void invalidateSidebarProjection();
    });
    for (const event of ['vote_started', 'vote_cast', 'vote_closed']) {
      socket.on(event, (data: { threadId: string }) => {
        window.dispatchEvent(new CustomEvent('cat-cafe:vote-updated', { detail: data }));
      });
    }

    // PR-3a: a stored message the owner may otherwise only hear about through its thread room.
    socket.on('thread_message_appended', (data: unknown) => {
      if (isThreadMessageAppendedHint(data)) observeThreadMessageAppended(data);
    });

    // F128: proposal status changed (approved/rejected/etc) — broadcast to interested cards.
    // ProposalCard listens via CustomEvent('cat-cafe:proposal-updated'); we don't push into a
    // global store because proposal state is card-local and only mounted cards need to react.
    socket.on(
      'proposal_updated',
      (proposal: {
        proposalId: string;
        status: string;
        createdThreadId?: string;
        reportingMode?: 'none' | 'final-only' | 'state-transitions' | 'blocking-ack';
      }) => {
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('cat-cafe:proposal-updated', { detail: proposal }));
        }
      },
    );
    socket.on('proposal_created', (proposal: { proposalId: string; status: string }) => {
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('cat-cafe:proposal-created', { detail: proposal }));
      }
    });
    socket.on('plugin_operation_changed', (data: { pluginId: string }) => {
      window.dispatchEvent(new CustomEvent('cat-cafe:plugin-operation-changed', { detail: data }));
    });
    socket.on('memory_matter_changed', (payload?: { matterId?: unknown }) => {
      window.dispatchEvent(new Event(MEMORY_CHANGED));
      if (typeof payload?.matterId === 'string' && payload.matterId) {
        dispatchMatterMemoryChanged({ scope: 'matter', matterId: payload.matterId });
      }
    });
    socket.on('runtime_interaction_updated', (interaction: { interactionId: string; status: string }) => {
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('cat-cafe:runtime-interaction-updated', { detail: interaction }));
      }
    });
    socket.on(
      'entrusted_work_projection_invalidated',
      (data: { ownerUserId: string; threadId?: string; reason?: 'works_changed' | 'access_revoked' }) => {
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('cat-cafe:entrusted-work-projection-invalidated', { detail: data }));
        }
      },
    );
    const onArtifactReviewChanged = (data: { reviewId: string }) => {
      if (typeof window !== 'undefined')
        window.dispatchEvent(new CustomEvent('cat-cafe:artifact-review-changed', { detail: data }));
    };
    const onContentModificationSourceSaved = (data: { threadId: string; messageId: string }) => {
      if (typeof data.threadId === 'string' && data.threadId && typeof data.messageId === 'string' && data.messageId) {
        if (needs('chat.messages', data.threadId)) useChatStore.getState().requestStreamCatchUp(data.threadId);
        if (typeof window !== 'undefined')
          window.dispatchEvent(
            new CustomEvent('cat-cafe:entrusted-work-projection-invalidated', {
              detail: { threadId: data.threadId, reason: 'works_changed' },
            }),
          );
      }
    };
    socket.on('artifact_review_changed', onArtifactReviewChanged);
    socket.on('content_modification_source_saved', onContentModificationSourceSaved);
    // F335 交付二：回话下面那一排原地换一行（提议 → 回执 → 撤销）。
    socket.on('suggestion_updated', (data: { threadId?: string; suggestion?: SuggestionView }) => {
      if (data?.suggestion?.id) useSuggestionStore.getState().upsert(data.suggestion);
    });
    socket.on('custody_offer_updated', (data: { messageId: string; threadId: string }) => {
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('cat-cafe:custody-offer-updated', { detail: data }));
      }
      callbacksRef.current.onCustodyOfferUpdated?.(data);
    });

    socket.on(
      'intent_mode',
      (data: { threadId: string; mode: string; targetCats: string[]; invocationId?: string }) => {
        if (needs('sidebar')) void invalidateSidebarProjection();
        const storeThread = useChatStore.getState().currentThreadId;
        recordInvocationEvent({
          event: 'intent_mode',
          threadId: data.threadId,
          mode: data.mode,
        });

        // F173 KD-4 — single-pointer routing (store as truth source). See agent_message comment.
        const isActiveThread = Boolean(data.threadId && storeThread && data.threadId === storeThread);

        if (isActiveThread) {
          callbacksRef.current.onIntentMode?.(data);
          // F108: Register invocation slot for ALL targetCats (not just the first)
          if (data.invocationId) {
            const cats = data.targetCats ?? [];
            for (let i = 0; i < cats.length; i++) {
              const invId = i === 0 ? data.invocationId : `${data.invocationId}-${cats[i]}`;
              // #963 fix: preempt stale slot for same cat before registering.
              // Side-dispatch callbacks send their own intent_mode, orphaning the
              // parent's slot (parentInvId-catId). Remove it to match backend
              // tracker.start() preemption behavior.
              const cur = useChatStore.getState().activeInvocations;
              for (const [key, info] of Object.entries(cur)) {
                if (info.catId === cats[i] && key !== invId) {
                  useChatStore.getState().removeActiveInvocation(key);
                }
              }
              // Preserve the first-seen startedAt when re-registering an
              // existing key (spawn_started may have registered it earlier);
              // re-stamping would restart execution timing.
              useChatStore.getState().addActiveInvocation(invId, cats[i]!, data.mode, cur[invId]?.startedAt);
            }
          }
          return;
        }

        // Background thread (split-pane) or switch-window: write directly to thread-scoped state
        if (data.threadId) {
          const store = useChatStore.getState();
          store.setThreadLoading(data.threadId, true);
          // F108: slot-aware — register ALL targetCats (not just the first)
          if (data.invocationId) {
            const cats = data.targetCats ?? [];
            for (let i = 0; i < cats.length; i++) {
              const invId = i === 0 ? data.invocationId : `${data.invocationId}-${cats[i]}`;
              // #963 fix: preempt stale slot (same as active-thread path above)
              const threadState = store.getThreadState(data.threadId);
              for (const [key, info] of Object.entries(threadState.activeInvocations)) {
                if (info.catId === cats[i] && key !== invId) {
                  store.removeThreadActiveInvocation(data.threadId, key);
                }
              }
              // Preserve the first-seen startedAt on same-key re-registration.
              store.addThreadActiveInvocation(
                data.threadId,
                invId,
                cats[i]!,
                data.mode,
                threadState.activeInvocations[invId]?.startedAt,
              );
            }
          } else {
            store.setThreadHasActiveInvocation(data.threadId, true);
          }
          store.setThreadIntentMode(data.threadId, data.mode as 'execute' | 'ideate');
          store.setThreadTargetCats(data.threadId, data.targetCats ?? []);
        }
      },
    );

    // F118 D2: spawn_started — earliest per-cat spawning signal (fires before intent_mode).
    socket.on('spawn_started', (data: { threadId: string; targetCats: string[]; invocationId: string }) => {
      if (needs('sidebar')) void invalidateSidebarProjection();
      if (data.threadId && needs('chat.executions')) refreshActiveExecutionForThread(data.threadId);
      const storeThread = useChatStore.getState().currentThreadId;

      // F173 KD-4 — single-pointer routing (store as truth source). See agent_message comment.
      const isActiveThread = Boolean(data.threadId && storeThread && data.threadId === storeThread);

      if (isActiveThread) {
        callbacksRef.current.onSpawnStarted?.(data);
        // Preserve per-cat spawning liveness for execution controls and diagnostics.
        const cats = data.targetCats ?? [];
        for (const catId of cats) {
          useChatStore.getState().setCatStatus(catId, 'spawning');
        }
        // Register exact invocation slots at spawn time so the pending-bubble
        // projection renders immediately. intent_mode is deferred to the first
        // CLI event (#768), so without this the chat area stays blank while the
        // status bar already shows the cat running (targetCats fallback).
        // Same fan-out key convention as intent_mode. On duplicate
        // spawn_started (or a slot already refined by intent_mode), preserve
        // the existing mode/startedAt — re-stamping startedAt would restart
        // execution timing and shift the stale watchdog.
        if (data.invocationId) {
          const cur = useChatStore.getState().activeInvocations;
          for (let i = 0; i < cats.length; i++) {
            const invId = i === 0 ? data.invocationId : `${data.invocationId}-${cats[i]}`;
            const existing = cur[invId];
            useChatStore
              .getState()
              .addActiveInvocation(invId, cats[i]!, existing?.mode ?? 'execute', existing?.startedAt);
          }
        }
        return;
      }

      // Background thread (split-pane): write thread-scoped state
      if (data.threadId) {
        const store = useChatStore.getState();
        store.setThreadLoading(data.threadId, true);
        store.setThreadHasActiveInvocation(data.threadId, true);
        store.setThreadTargetCats(data.threadId, data.targetCats ?? []);
        // Same reasoning as the active path: exact slots let the background
        // thread project pending bubbles before intent_mode arrives.
        if (data.invocationId) {
          const cats = data.targetCats ?? [];
          const threadActive = store.getThreadState(data.threadId).activeInvocations;
          for (let i = 0; i < cats.length; i++) {
            const invId = i === 0 ? data.invocationId : `${data.invocationId}-${cats[i]}`;
            const existing = threadActive[invId];
            store.addThreadActiveInvocation(
              data.threadId,
              invId,
              cats[i]!,
              existing?.mode ?? 'execute',
              existing?.startedAt,
            );
          }
        }
      }
    });

    socket.on('task_created', (task: Record<string, unknown>) => {
      callbacksRef.current.onTaskCreated?.(task);
    });

    socket.on('task_updated', (task: Record<string, unknown>) => {
      callbacksRef.current.onTaskUpdated?.(task);
    });

    // thread_summary listener removed (clowder-ai#343): summaries no longer injected into chat flow.

    socket.on('heartbeat', (data: { threadId: string; timestamp: number }) => {
      callbacksRef.current.onHeartbeat?.(data);
    });

    socket.on('message_deleted', (data: { messageId: string; threadId: string; deletedBy: string }) => {
      void observeCanceledSendAttempts(data.threadId, [data.messageId]).catch(() => {});
      if (!needs('chat.messages', data.threadId)) return;
      callbacksRef.current.onMessageDeleted?.(data);
    });
    socket.on('message_hard_deleted', (data: { messageId: string; threadId: string; deletedBy: string }) => {
      void observeCanceledSendAttempts(data.threadId, [data.messageId], 'deleted').catch(() => {});
      if (!needs('chat.messages', data.threadId)) return;
      callbacksRef.current.onMessageDeleted?.(data);
    });
    socket.on('message_restored', (data: { messageId: string; threadId: string }) => {
      callbacksRef.current.onMessageRestored?.(data);
    });
    socket.on(
      'message_recalled',
      (data: { messageId: string; threadId: string; verdict: 'zero_exposure' | 'exposed' }) => {
        void observeCanceledSendAttempts(data.threadId, [data.messageId], 'recalled')
          .catch(() => {})
          .then(() => callbacksRef.current.onMessageRecalled?.(data));
      },
    );
    socket.on('message_receipt_updated', (data: { messageId: string; threadId: string }) => {
      callbacksRef.current.onMessageReceiptUpdated?.(data);
    });
    socket.on('thread_branched', (data: { sourceThreadId: string; newThreadId: string; fromMessageId: string }) => {
      callbacksRef.current.onThreadBranched?.(data);
    });

    const normalizeQueueForDebug = (queue: unknown): unknown[] => (Array.isArray(queue) ? queue : []);
    const isQueueEntryObject = (entry: unknown): entry is import('../stores/chat-types').QueueEntry =>
      entry !== null &&
      typeof entry === 'object' &&
      !Array.isArray(entry) &&
      isMessageFrom((entry as { from?: unknown }).from);
    const normalizeQueueEntries = (queue: unknown): import('../stores/chat-types').QueueEntry[] =>
      Array.isArray(queue) ? queue.filter(isQueueEntryObject) : [];
    const getQueueStatusesForDebug = (queue: unknown) =>
      normalizeQueueForDebug(queue).map((entry) => {
        if (!entry || typeof entry !== 'object') return 'unknown';
        const status = (entry as { status?: unknown }).status;
        return typeof status === 'string' ? status : 'unknown';
      });
    // The socket event is committed pending-target truth. Apply it immediately;
    // /queue adds rich previews and fenced actions without delaying retirement.
    socket.on('queue_updated', (data: { threadId: string; queue: unknown[]; action: string }) => {
      if (needs('sidebar')) void invalidateSidebarProjection();
      if (data.threadId && data.action === 'completed' && needs('chat.executions')) {
        refreshActiveExecutionForThread(data.threadId);
      }
      const queue = normalizeQueueEntries(data.queue);
      settleOwnedSendNotices(data.threadId, queue);
      observeQueuedSendAttempts(data.threadId, queue);
      if (!needs('chat.queue', data.threadId)) return;
      const store = useChatStore.getState();
      const epoch = bumpLiveQueueHydrateEpoch(data.threadId);
      const known = data.threadId === store.currentThreadId ? store.queue : store.getThreadState(data.threadId).queue;
      const projected = queue.map((entry) => {
        const previous = known.find((candidate) => candidate.id === entry.id);
        // Retain only presentation and already-fenced controls for the same
        // source/targets. Never carry controls onto a mutated pending target set.
        const sameSource =
          previous &&
          previous.messageId === entry.messageId &&
          previous.content === entry.content &&
          JSON.stringify(previous.from) === JSON.stringify(entry.from) &&
          JSON.stringify(previous.targetCats) === JSON.stringify(entry.targetCats) &&
          JSON.stringify(previous.authorIntentByTarget) === JSON.stringify(entry.authorIntentByTarget);
        return sameSource
          ? {
              ...entry,
              messagePreview: entry.messagePreview ?? previous.messagePreview,
              lifecycleActions: entry.lifecycleActions ?? previous.lifecycleActions,
            }
          : entry;
      });
      store.setQueue(data.threadId, projected);
      void reconcileThreadWithServer(
        data.threadId,
        () => getLiveQueueHydrateEpoch(data.threadId) !== epoch,
        'QueueUpdated',
      );
      // Queue processor started executing an entry: restore the coarse "active"
      // marker immediately, then hydrate current-thread slot truth from /queue.
      // This covers the gap where processing resumes before intent_mode lands:
      // without slot hydration, the top single-cat cancel can stay hidden even
      // though the server is already executing this thread.
      if (data.action === 'processing') {
        // A processing event is causally newer than any identity-matched
        // terminal slot still cached for this thread. Retire only those proven
        // stale slots before raising the coarse marker; preserve uncorrelated
        // slots until canonical `/queue` supplies the new exact identity.
        store.setThreadHasActiveInvocation(data.threadId, true);
        // Actual Queue processing happens after the source entered History. A
        // freshly-created thread can receive `messages_delivered` between its
        // route change and the first live projection render; when that one-shot
        // event is missed, liveness appears over an empty timeline until F5.
        // Reconcile only the contradictory empty projection. Plain `enqueued`
        // work remains Queue-only and therefore must not trigger publication.
        const projectedMessages =
          data.threadId === store.currentThreadId ? store.messages : store.threadStates[data.threadId]?.messages;
        if (!projectedMessages || projectedMessages.length === 0) {
          store.requestStreamCatchUp(data.threadId);
        }
      }
      if (isDebugEnabled()) {
        const stateAfterUpdate = store.getThreadState(data.threadId);
        recordInvocationEvent({
          event: 'queue_updated',
          threadId: data.threadId,
          action: data.action,
          queueLength: normalizeQueueForDebug(data.queue).length,
          queueStatuses: getQueueStatusesForDebug(data.queue),
          hasActiveInvocation: data.action === 'processing' ? true : stateAfterUpdate?.hasActiveInvocation,
        });
      }
    });
    // Queue is not History. Actual admission is projected only by
    // `messages_delivered`; rendering this event creates a split-brain bubble
    // that disappears on the next canonical History hydration.
    socket.on(
      'messages_queued',
      (data: {
        threadId: string;
        messageIds: string[];
        messages: Array<{
          id: string;
          content: string;
          catId: string | null;
          timestamp: number;
          contentBlocks?: readonly unknown[];
          extra?: Record<string, unknown>;
          origin?: 'stream' | 'callback' | 'briefing';
          source?: import('../stores/chat-types').ConnectorSourceData;
          replyTo?: string;
          replyPreview?: ReplyPreview;
          mentionsUser?: boolean;
        }>;
      }) => {
        if (needs('sidebar')) void invalidateSidebarProjection();
        void data;
      },
    );
    // F098-D + F117: Messages delivered — update deliveredAt + insert user bubbles for queue sends
    socket.on(
      'messages_delivered',
      (data: {
        threadId: string;
        messageIds: string[];
        deliveredAt: number;
        messages?: Array<{
          id: string;
          clientMessageId?: string;
          visibility?: import('@/stores/chat-types').ChatMessage['visibility'];
          whisperTo?: string[];
          from?: MessageFrom;
          content: string;
          lifecycle?: import('@cat-cafe/shared').LifecycleStoredMessageMetadata;
          catId: string | null;
          timestamp: number;
          timelineOrderAt?: number;
          mentions: readonly string[];
          userId: string;
          contentBlocks?: readonly unknown[];
          extra?: Record<string, unknown>;
          origin?: 'stream' | 'callback' | 'briefing';
          replyTo?: string;
          replyPreview?: ReplyPreview;
          mentionsUser?: boolean;
          // Connector framing must survive the delivery hop: this envelope may be a connector
          // notice that was admitted as queued work, and delivery is its first live appearance.
          source?: import('../stores/chat-types').ConnectorSourceData;
        }>;
      }) => {
        if (needs('sidebar')) void invalidateSidebarProjection();
        settleOwnedSendNotices(data.threadId, data.messages ?? []);
        observeDeliveredSendAttempts(data.threadId, data.messages ?? []);
        if (needs('chat.messages', data.threadId))
          useChatStore
            .getState()
            .markMessagesDelivered(data.threadId, data.messageIds, data.deliveredAt, data.messages);
      },
    );
    const onStoredMessageSnapshot = (data: {
      threadId: string;
      commit?: unknown;
      message: {
        id: string;
        clientMessageId?: string;
        from?: MessageFrom;
        catId: string | null;
        content: string;
        lifecycle?: unknown;
        timestamp: number;
        timelineOrderAt?: number;
        contentBlocks?: readonly unknown[];
        toolEvents?: import('../stores/chat-types').ToolEvent[];
        thinking?: string;
        metadata?: import('../stores/chat-types').ChatMessageMetadata & {
          cliDiagnostics?: import('@cat-cafe/shared').CliDiagnostics;
          timeoutDiagnostics?: import('../stores/chat-types').TimeoutDiagnostics;
        };
        mentionsUser?: boolean;
        visibility?: 'public' | 'whisper';
        extra?: Record<string, unknown>;
        origin?: 'stream' | 'callback' | 'briefing';
        replyTo?: string;
        source?: import('../stores/chat-types').ConnectorSourceData;
      };
    }) => {
      const lifecycle = isLifecycleStoredMessageMetadata(data.message.lifecycle) ? data.message.lifecycle : undefined;
      if (data.message.lifecycle !== undefined && !lifecycle) return;
      if (lifecycle?.kind === 'response' && lifecycle.status !== 'processing') {
        // any thread's reply reaching its terminal, for flows waiting on a thread that is not open
        window.dispatchEvent(
          new CustomEvent('cat-cafe:response-settled', {
            detail: { threadId: data.threadId, messageId: data.message.id, catId: data.message.catId },
          }),
        );
      }
      const isDeliveryFailure = lifecycle?.kind === 'delivery_failure';
      const snapshot: import('../stores/chat-types').ChatMessage = {
        id: data.message.id,
        type: isDeliveryFailure
          ? 'system'
          : (timelineMessageKind(data.message.from, Boolean(data.message.source)) ??
            (data.message.catId ? 'assistant' : 'user')),
        ...(data.message.from ? { from: data.message.from } : {}),
        ...(data.message.clientMessageId ? { clientMessageId: data.message.clientMessageId } : {}),
        ...(data.message.source ? { source: data.message.source } : {}),
        ...(isDeliveryFailure ? { variant: 'error' as const } : {}),
        ...(data.message.catId && !isDeliveryFailure ? { catId: data.message.catId } : {}),
        content: data.message.content,
        ...(lifecycle ? { lifecycle } : {}),
        timestamp: data.message.timestamp,
        ...(data.message.timelineOrderAt !== undefined ? { timelineOrderAt: data.message.timelineOrderAt } : {}),
        ...(data.message.contentBlocks
          ? {
              contentBlocks: data.message.contentBlocks as import('../stores/chat-types').ChatMessage['contentBlocks'],
            }
          : {}),
        ...(data.message.toolEvents ? { toolEvents: data.message.toolEvents } : {}),
        ...(data.message.thinking ? { thinking: data.message.thinking } : {}),
        ...(data.message.metadata ? { metadata: data.message.metadata } : {}),
        ...(data.message.mentionsUser ? { mentionsUser: true } : {}),
        ...(data.message.visibility ? { visibility: data.message.visibility } : {}),
        ...(data.message.extra || data.message.metadata?.cliDiagnostics || data.message.metadata?.timeoutDiagnostics
          ? {
              extra: {
                ...(data.message.extra as import('../stores/chat-types').ChatMessage['extra']),
                // F212 / F118: same folding as history hydration, so a failed response keeps its panel.
                ...(data.message.metadata?.cliDiagnostics
                  ? { cliDiagnostics: data.message.metadata.cliDiagnostics }
                  : {}),
                ...(data.message.metadata?.timeoutDiagnostics
                  ? { timeoutDiagnostics: data.message.metadata.timeoutDiagnostics }
                  : {}),
              },
            }
          : {}),
        ...(data.message.origin ? { origin: data.message.origin } : {}),
        ...(data.message.replyTo ? { replyTo: data.message.replyTo } : {}),
      };
      // only the stored message waits for the stream; the terminal (sidebar re-read, background slot) and the execution refresh are for every thread
      if (needs('chat.messages', data.threadId)) writeStoredSnapshot(data.threadId, snapshot);
      if (lifecycle)
        observeLifecycleSnapshot({
          threadId: data.threadId,
          message: snapshot,
          commit: lifecycleCommitOf(data.commit),
        });
      if (
        needs('chat.executions') &&
        (lifecycle?.kind === 'response' || (lifecycle?.kind === 'input' && lifecycle.appendFailures?.length))
      ) {
        refreshActiveExecutionForThread(data.threadId);
      }
    };
    socket.on('message_lifecycle_updated', (data: Parameters<typeof onStoredMessageSnapshot>[0]) => {
      if (!isLifecycleStoredMessageMetadata(data.message.lifecycle)) return;
      onStoredMessageSnapshot(data);
    });
    socket.on('message_snapshot_updated', (data: Parameters<typeof onStoredMessageSnapshot>[0]) => {
      if (
        !data?.threadId ||
        !data.message?.id ||
        !isMessageFrom(data.message.from) ||
        typeof data.message.content !== 'string' ||
        !Number.isFinite(data.message.timestamp)
      )
        return;
      onStoredMessageSnapshot(data);
    });

    socket.on('queue_full_warning', (data: { threadId: string; source: 'user' | 'connector'; queue: unknown[] }) => {
      if (needs('chat.queue', data.threadId)) {
        const store = useChatStore.getState();
        store.setQueue(data.threadId, data.queue as import('../stores/chat-types').QueueEntry[]);
        store.setQueueFull(data.threadId, data.source);
      }
      useToastStore.getState().addToast({
        type: 'info',
        title: '队列已满',
        message: '消息队列已达上限，请管理队列后再发送',
        threadId: data.threadId,
        duration: 5000,
      });
    });

    socket.on('connector_message', (data: ConnectorMessageEvent) => {
      if (!data?.threadId || !data?.message?.id) return;
      const toast = data.message.extra?.scheduler?.toast;
      if (data.message.source?.connector === 'scheduler' && toast) {
        useToastStore.getState().addToast({
          type: toast.type,
          title: toast.title,
          message: toast.message,
          threadId: data.threadId,
          duration: toast.duration,
        });
        return;
      }
      if (!needs('chat.messages', data.threadId)) return;
      const store = useChatStore.getState();
      const semanticEvent = data.message.extra?.semanticEvent;
      const semantic = semanticEvent ? resolveProviderSemanticMessage(semanticEvent) : null;
      if (semantic?.action === 'suppress') return;
      store.addMessageToThread(data.threadId, {
        id: data.message.id,
        type: timelineMessageKind(data.message.from, Boolean(data.message.source)) ?? 'connector',
        ...(data.message.from ? { from: data.message.from } : {}),
        ...(data.message.from?.kind === 'agent' ? { catId: data.message.from.catId } : {}),
        content: semantic?.action === 'replace' ? semantic.projection.content : (data.message.content ?? ''),
        ...(data.message.replyTo === undefined ? {} : { replyTo: data.message.replyTo }),
        ...(data.message.contentBlocks === undefined ? {} : { contentBlocks: data.message.contentBlocks }),
        ...(data.message.source ? { source: data.message.source } : {}),
        ...(data.message.extra ? { extra: data.message.extra } : {}),
        timestamp: data.message.timestamp ?? Date.now(),
      });
    });

    // F085 Phase 4: Hyperfocus brake trigger from backend activity tracking
    socket.on(
      'brake:trigger',
      (data: {
        level: 1 | 2 | 3;
        activeMinutes: number;
        nightMode: boolean;
        mode?: 'gentle' | 'hardcore';
        timestamp: number;
      }) => {
        useBrakeStore.getState().show(data);
      },
    );

    // F152 Phase B: Memory bootstrap progress events
    socket.on('index:progress', (data: Record<string, unknown>) => {
      callbacksRef.current.onIndexEvent?.('index:progress', data);
    });
    socket.on('index:complete', (data: Record<string, unknown>) => {
      callbacksRef.current.onIndexEvent?.('index:complete', data);
    });
    socket.on('index:failed', (data: Record<string, unknown>) => {
      callbacksRef.current.onIndexEvent?.('index:failed', data);
    });

    // F111 Phase B + F112 Phase A: Real-time voice stream events
    socket.on('voice_stream_start', handleVoiceStreamStart);
    socket.on('voice_chunk', handleVoiceChunk);
    socket.on('voice_stream_end', handleVoiceStreamEnd);

    socket.on('connect_error', (error: Error & { description?: unknown; context?: unknown }) => {
      setSocketConnected(false);
      console.error('[ws] connect_error', {
        message: error.message,
        name: error.name,
        transport: getTransportName(),
        description: error.description ?? null,
        context: error.context ?? null,
      });
    });

    socket.on('disconnect', (...args: unknown[]) => {
      streamReplayRelayRef.current?.reset();
      setSocketConnected(false);
      resetConfirmedRoomMembership();
      resetHubRooms();
      const [reason, details] = args;
      console.warn('[ws] Disconnected', {
        reason: typeof reason === 'string' ? reason : String(reason),
        transport: getTransportName(),
        details: details ?? null,
      });
      recordInvocationEvent({
        event: 'disconnect',
        threadId: threadIdRef.current,
        reason: typeof reason === 'string' ? reason : String(reason),
      });
    });

    const engine = socket.io.engine as unknown as SocketIoEngineLike | undefined;
    engine?.on('upgrade', () => {
      attachNativeCloseLogger();
      console.log('[ws] Transport upgraded', { transport: getTransportName() });
    });
    engine?.on('close', (...args: unknown[]) => {
      const [reason] = args;
      console.warn('[ws] Engine close', {
        reason: typeof reason === 'string' ? reason : String(reason),
        transport: getTransportName(),
      });
      recordInvocationEvent({
        event: 'engine_close',
        threadId: threadIdRef.current,
        reason: typeof reason === 'string' ? reason : String(reason),
      });
    });

    // Stale-invocation watchdog: periodic probe to catch missed done(isFinal) events
    // on a still-connected socket (won't trigger reconcile-on-reconnect).
    const watchdogTimer = setInterval(() => {
      if (needs('chat.executions') && !document.hidden) checkForStaleActiveInvocations();
    }, STALE_WATCHDOG_INTERVAL_MS);
    // Socket authority is bound at handshake time. Revalidate the shared HTTP
    // cookie before each physical connection, including API restart recovery.
    // The existing watchdog owns retries; the manager must not race ahead with
    // an old cookie. Explicit disconnect/namespace rejection stays closed.
    let disposed = false;
    let hasStartedConnection = socket.connected || socket.active;
    let connectionSessionGate: Promise<void> | null = null;
    const resumeActiveConnection = () => {
      if (disposed || socket.connected || connectionSessionGate || (hasStartedConnection && !socket.active)) return;
      connectionSessionGate = refreshApiSession()
        .then(() => {
          if (disposed || socket.connected || (hasStartedConnection && !socket.active)) return;
          hasStartedConnection = true;
          socket.connect();
        })
        .catch((error) => console.error('[ws] session recovery failed', error))
        .finally(() => {
          connectionSessionGate = null;
        });
    };
    resumeActiveConnection();
    const connectionWatchdogTimer = setInterval(() => {
      resumeActiveConnection();
      // Confirmed rooms and exhausted/rejected joins remain a no-op.
      reconcileNeverAttemptedRoomMembership();
      reconcileNeverAttemptedHubRooms();
    }, SOCKET_RECONCILE_INTERVAL_MS);
    const visibilityHandler =
      typeof document !== 'undefined'
        ? () => {
            if (document.visibilityState === 'visible') {
              if (needs('sidebar')) void invalidateSidebarProjection();
              if (needs('chat.executions')) checkForStaleActiveInvocations();
              resumeActiveConnection();
              reconcileUnconfirmedRoomMembership();
              reconcileUnconfirmedHubRooms();
              // A quiet missed tail has no later event to expose a sequence
              // gap. Recover visible panes even if no reconnect event arrives.
              const visibleThreads = new Set(foregroundThreadIdsRef.current);
              if (threadIdRef.current) visibleThreads.add(threadIdRef.current);
              for (const visibleThreadId of visibleThreads) {
                if (!needs('chat.messages', visibleThreadId)) continue;
                useChatStore.getState().requestStreamCatchUp(visibleThreadId);
              }
            }
          }
        : null;
    if (visibilityHandler) {
      document.addEventListener('visibilitychange', visibilityHandler);
    }

    return () => {
      disposed = true;
      coalescer.dispose();
      if (agentMessageCoalescerRef.current === coalescer) agentMessageCoalescerRef.current = null;
      socket.off('artifact_review_changed', onArtifactReviewChanged);
      socket.off('content_modification_source_saved', onContentModificationSourceSaved);
      clearInterval(watchdogTimer);
      clearInterval(connectionWatchdogTimer);
      if (visibilityHandler) {
        document.removeEventListener('visibilitychange', visibilityHandler);
      }
      resetConfirmedRoomMembership();
      detachHub(socket);
      socket.disconnect();
      if (socketRef.current === socket) socketRef.current = null;
      joinedRoomsRef.current.clear();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- callbacks accessed via callbacksRef
  }, [
    attachHub,
    detachHub,
    reconcileDesiredRoomMembership,
    reconcileHubRooms,
    reconcileNeverAttemptedHubRooms,
    reconcileNeverAttemptedRoomMembership,
    reconcileUnconfirmedHubRooms,
    reconcileUnconfirmedRoomMembership,
    resetConfirmedRoomMembership,
    resetHubRooms,
  ]);

  /** Join a single room (additive — does not leave other rooms) */
  const joinRoom = useCallback(
    (roomThreadId: string) => {
      const room = `thread:${roomThreadId}`;
      joinedRoomsRef.current.add(room);
      requestRoomJoin(room);
    },
    [requestRoomJoin],
  );

  /** Leave a single room */
  const leaveRoom = useCallback(
    (roomThreadId: string) => {
      const socket = socketRef.current;
      const room = `thread:${roomThreadId}`;
      if (!joinedRoomsRef.current.has(room)) return;
      forgetRoom(room);
      forgetThreadRoomSequence(room);
      streamReplayRelayRef.current?.left(room.slice(THREAD_ROOM_PREFIX.length));
      if (socket?.connected) socket.emit('leave_room', room);
    },
    [forgetRoom],
  );

  // A reply whose stream this page lost part of: join its room again; the join's replay rebuilds it.
  useEffect(() => {
    const onGap = (event: Event) => {
      const gapThread = (event as CustomEvent<{ threadId: string }>).detail.threadId;
      if (!joinedRoomsRef.current.has(`${THREAD_ROOM_PREFIX}${gapThread}`)) return;
      leaveRoom(gapThread);
      joinRoom(gapThread);
    };
    window.addEventListener(STREAM_GAP_EVENT, onGap);
    return () => window.removeEventListener(STREAM_GAP_EVENT, onGap);
  }, [joinRoom, leaveRoom]);

  /**
   * Joined thread rooms are exactly the foreground threads. A thread leaves its room the moment it
   * leaves the foreground, even with work still running: its endings reach the owner room, and its
   * stream resumes from a History read once it is back and its join is confirmed (PR-3b).
   */
  const syncRooms = useCallback(
    (threadIds: string[]) => {
      const socket = socketRef.current;
      const targetRooms = new Set(threadIds.map((id) => `thread:${id}`));

      for (const room of joinedRoomsRef.current) {
        if (targetRooms.has(room)) continue;
        forgetRoom(room);
        forgetThreadRoomSequence(room);
        streamReplayRelayRef.current?.left(room.slice('thread:'.length));
        if (socket?.connected) socket.emit('leave_room', room);
      }

      for (const room of targetRooms) {
        joinedRoomsRef.current.add(room);
        requestRoomJoin(room);
      }
    },
    [forgetRoom, requestRoomJoin],
  );

  const foregroundRoomsKey = (foregroundThreadIds ?? (threadId ? [threadId] : [])).join('\u0000');
  useThreadHistoryReconciliation(foregroundRoomsKey);
  const previousForegroundRoomsKeyRef = useRef<string | null>(null);

  // The first render joins the foreground threads; every later change of the foreground set
  // synchronizes rooms to it.
  useEffect(() => {
    const requestedThreadIds = foregroundThreadIdsRef.current ?? (threadId ? [threadId] : []);
    if (previousForegroundRoomsKeyRef.current === null) {
      previousForegroundRoomsKeyRef.current = foregroundRoomsKey;
      for (const requestedThreadId of requestedThreadIds) joinRoom(requestedThreadId);
    } else if (previousForegroundRoomsKeyRef.current !== foregroundRoomsKey) {
      previousForegroundRoomsKeyRef.current = foregroundRoomsKey;
      syncRooms(requestedThreadIds);
    }
  }, [foregroundRoomsKey, threadId, joinRoom, syncRooms]);

  const cancelInvocation = useCallback((tid: string, catId: string | undefined, intent: ExplicitStopIntent) => {
    const clientInstanceId = cancelClientInstanceIdRef.current;
    if (!clientInstanceId) return false;
    return emitExplicitCancel(socketRef.current, {
      threadId: tid,
      ...(catId ? { catId } : {}),
      clientInstanceId,
      actionId: newCancelIdentity('action'),
      intent,
    });
  }, []);

  return { socketRef, joinRoom, leaveRoom, syncRooms, cancelInvocation, socketConnected, hub };
}
