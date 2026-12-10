'use client';

import type { ContextAttachment } from '@cat-cafe/shared';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { type RoutingConfirmation, useSendMessage } from '@/hooks/useSendMessage';
import { useChatStore } from '@/stores/chatStore';
import { apiFetch } from '@/utils/api-client';
import { invalidateSidebarProjection } from '@/utils/sidebar-thread-snapshot';
import {
  getThreadDraft,
  hasPendingThreadDraft,
  syncContextAttachmentDraftToStorage,
  syncDraftToStorage,
  syncReplyDraftToStorage,
  threadImageDrafts,
} from '../thread-drafts';
import {
  type ChatInputDraftSnapshot,
  createFirstMessageAdmissionController,
  type FirstMessageAdmissionPhase,
  type FirstMessagePayload,
  type PendingNewConversationIntent,
} from './first-message-admission';
import { buildNewConversationCreateBody } from './new-conversation-create-request';
import { freshIntent, type HydratedAdmissionState, hydrateAdmissionState } from './new-conversation-hydration';
import {
  canCancelNewConversationIntentSave,
  cancelNewConversationIntentSave,
  clearNewConversationIntent,
  getNewConversationIntentSaveState,
  retryNewConversationIntentSave,
  saveNewConversationIntent,
  subscribeNewConversationIntentSaveState,
} from './new-conversation-intent-store';
import type { SessionImportIntent } from './session-import-admission';
import { useNewConversationAdmissionSend } from './use-new-conversation-admission-send';
import { useNewConversationImport } from './useNewConversationImport';

const DRAFT_THREAD_ID = 'default';
const EMPTY_DRAFT: ChatInputDraftSnapshot = { text: '', files: [], contextAttachments: [] };

function definitivePreCreateRejection(status: number): boolean {
  return status === 400 || status === 403 || status === 422;
}

function restoreAttachments(files: File[], contextAttachments: ContextAttachment[]): void {
  if (files.length > 0) threadImageDrafts.set(DRAFT_THREAD_ID, [...files]);
  else threadImageDrafts.delete(DRAFT_THREAD_ID);
  syncContextAttachmentDraftToStorage(DRAFT_THREAD_ID, contextAttachments);
}

function clearDefaultDraft(): void {
  syncDraftToStorage(DRAFT_THREAD_ID, undefined);
  threadImageDrafts.delete(DRAFT_THREAD_ID);
  syncContextAttachmentDraftToStorage(DRAFT_THREAD_ID, []);
  syncReplyDraftToStorage(DRAFT_THREAD_ID, null);
}

export interface NewConversationAdmission {
  ownerUserId: string | null;
  ready: boolean;
  loadFailed: boolean;
  localSaveFailed: boolean;
  localSaveState: ReturnType<typeof getNewConversationIntentSaveState>;
  canCancelSave: boolean;
  preparingSend: boolean;
  busy: boolean;
  intent: PendingNewConversationIntent | null;
  phase: FirstMessageAdmissionPhase;
  sendError: string | null;
  uploadStatus: ReturnType<typeof useSendMessage>['uploadStatus'];
  uploadError: string | null;
  optionsLocked: boolean;
  updateTitle: (title: string) => void;
  updatePinned: (pinned: boolean) => void;
  updateProject: (projectPath: string | undefined) => void;
  updatePreferredCats: (catIds: string[]) => void;
  onDraftChange: (snapshot: ChatInputDraftSnapshot) => void;
  send: (payload: FirstMessagePayload) => Promise<boolean>;
  resetAdmission: () => Promise<void>;
  importSession: (selection: SessionImportIntent) => Promise<void>;
  cancelImport: () => Promise<void>;
  retryLoad: () => void;
  retrySave: () => void;
  cancelSave: () => void;
}

export function useNewConversationAdmission(
  onNavigate: (threadId: string) => void,
  confirmRouting?: RoutingConfirmation,
): NewConversationAdmission {
  const setCurrentThread = useChatStore((state) => state.setCurrentThread);
  const setThreadHasDraft = useChatStore((state) => state.setThreadHasDraft);
  const { handleSend, uploadStatus, uploadError } = useSendMessage(DRAFT_THREAD_ID, confirmRouting);
  const [intent, setIntent] = useState<PendingNewConversationIntent | null>(null);
  const [ready, setReady] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [localSaveFailed, setLocalSaveFailed] = useState(false);
  const [phase, setPhase] = useState<FirstMessageAdmissionPhase>('idle');
  const [sendError, setSendError] = useState<string | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const ownerRef = useRef<string | null>(null);
  const intentRef = useRef<PendingNewConversationIntent | null>(null);
  const draftRef = useRef<ChatInputDraftSnapshot>(EMPTY_DRAFT);
  const currentOwner = ownerRef.current;
  const subscribeToSave = useCallback(
    (listener: () => void) =>
      currentOwner ? subscribeNewConversationIntentSaveState(currentOwner, listener) : () => {},
    [currentOwner],
  );
  const readSaveState = useCallback(() => getNewConversationIntentSaveState(currentOwner), [currentOwner]);
  const localSaveState = useSyncExternalStore(subscribeToSave, readSaveState, readSaveState);
  const readCanCancelSave = useCallback(() => canCancelNewConversationIntentSave(currentOwner), [currentOwner]);
  const canCancelLocalSave = useSyncExternalStore(subscribeToSave, readCanCancelSave, readCanCancelSave);

  useLayoutEffect(() => setCurrentThread(DRAFT_THREAD_ID), [setCurrentThread]);

  const save = useCallback((nextIntent: PendingNewConversationIntent, snapshot = draftRef.current): Promise<void> => {
    const ownerUserId = ownerRef.current;
    if (!ownerUserId) return Promise.reject(new Error('owner unavailable'));
    setLocalSaveFailed(false);
    return saveNewConversationIntent({
      ownerUserId,
      intent: nextIntent,
      files: snapshot.files,
      contextAttachments: snapshot.contextAttachments,
      updatedAt: Date.now(),
    });
  }, []);

  const applyHydratedAdmission = useCallback(
    async (hydrated: HydratedAdmissionState, signal: AbortSignal) => {
      if (signal.aborted) return;
      ownerRef.current = hydrated.ownerUserId;
      restoreAttachments(hydrated.files, hydrated.contextAttachments);
      draftRef.current = {
        text: getThreadDraft(DRAFT_THREAD_ID),
        files: hydrated.files,
        contextAttachments: hydrated.contextAttachments,
      };
      intentRef.current = hydrated.intent;
      setIntent(hydrated.intent);
      setThreadHasDraft(DRAFT_THREAD_ID, hasPendingThreadDraft(DRAFT_THREAD_ID));

      if (hydrated.intent.importAccepted && hydrated.intent.createdThreadId) {
        await clearNewConversationIntent(hydrated.ownerUserId);
        void invalidateSidebarProjection();
        onNavigate(hydrated.intent.createdThreadId);
        return;
      }
      if (hydrated.intent.messageAccepted && hydrated.intent.createdThreadId) {
        await clearNewConversationIntent(hydrated.ownerUserId);
        clearDefaultDraft();
        setThreadHasDraft(DRAFT_THREAD_ID, false);
        void invalidateSidebarProjection();
        onNavigate(hydrated.intent.createdThreadId);
        return;
      }
      setReady(true);
    },
    [onNavigate, setThreadHasDraft],
  );

  useEffect(() => {
    void loadAttempt;
    const controller = new AbortController();
    setReady(false);
    setLoadFailed(false);
    setPhase('idle');
    setSendError(null);
    void hydrateAdmissionState(controller.signal).then(
      (hydrated) => applyHydratedAdmission(hydrated, controller.signal),
      () => {
        if (!controller.signal.aborted) setLoadFailed(true);
      },
    );
    return () => controller.abort();
  }, [applyHydratedAdmission, loadAttempt]);

  const persistIntent = useCallback(
    async (nextIntent: PendingNewConversationIntent) => {
      intentRef.current = nextIntent;
      setIntent(nextIntent);
      try {
        await save(nextIntent);
        setLocalSaveFailed(false);
      } catch (error) {
        if (!(error instanceof Error && error.name === 'AbortError')) setLocalSaveFailed(true);
        throw error;
      }
    },
    [save],
  );

  const createThread = useCallback(async (current: PendingNewConversationIntent) => {
    const response = await apiFetch('/api/threads', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildNewConversationCreateBody(current)),
    });
    if (!response.ok) {
      const errBody = (await response.json().catch(() => null)) as { detail?: unknown; error?: unknown } | null;
      const detail = errBody?.detail ?? errBody?.error;
      if (typeof detail === 'string' && detail.trim()) setSendError(detail.trim());
      throw Object.assign(new Error(`thread creation failed: ${response.status}`), {
        optionsMayChange: definitivePreCreateRejection(response.status),
      });
    }
    const body = (await response.json()) as { id?: unknown };
    if (typeof body.id !== 'string' || !body.id.trim()) throw new Error('thread creation returned no id');
    return { id: body.id };
  }, []);

  const complete = useCallback(async () => {
    const ownerUserId = ownerRef.current;
    if (!ownerUserId) throw new Error('owner unavailable');
    await clearNewConversationIntent(ownerUserId);
    clearDefaultDraft();
    draftRef.current = EMPTY_DRAFT;
    setSendError(null);
    setThreadHasDraft(DRAFT_THREAD_ID, false);
    await invalidateSidebarProjection();
  }, [setThreadHasDraft]);

  const controller = useMemo(
    () =>
      createFirstMessageAdmissionController({
        readIntent: () => {
          if (!intentRef.current) throw new Error('intent unavailable');
          return intentRef.current;
        },
        persistIntent,
        createThread,
        sendMessage: (payload, threadId, idempotencyKey) =>
          handleSend(
            payload.content,
            payload.images,
            threadId,
            payload.whisper,
            payload.replyToId,
            payload.contextAttachments,
            payload.explicitTargetCats,
            {
              idempotencyKey,
              onSendError: setSendError,
              ...(payload.messageDisposition ? { messageDisposition: payload.messageDisposition } : {}),
            },
          ),
        complete,
        navigate: onNavigate,
        onPhaseChange: setPhase,
      }),
    [complete, createThread, handleSend, onNavigate, persistIntent],
  );

  const resetImportIntent = useCallback(async () => {
    const current = intentRef.current;
    if (!current?.sessionImport) return;
    await persistIntent({ ...freshIntent(current.projectPath), title: current.title, pinned: current.pinned });
  }, [persistIntent]);

  const importController = useNewConversationImport({
    intentRef,
    ownerRef,
    persistIntent,
    createThread,
    onNavigate,
    setPhase,
    resetIntent: resetImportIntent,
  });

  const {
    isAdmissionPending,
    send: rawSend,
    preparing,
    cancelPreparation,
  } = useNewConversationAdmissionSend({
    intentRef,
    draftRef,
    saveSnapshot: save,
    submit: controller.send,
    setPhasePreparing: () => setPhase('creating'),
    setPrepareFailed: () => setPhase('create_failed'),
    setPreparationCancelled: () => setPhase('idle'),
    setLocalSaveFailed,
  });

  const busy = Boolean(preparing || phase === 'creating' || phase === 'sending');
  const optionsLocked = Boolean(busy || (intent?.creationStarted && !intent?.createdThreadId));

  const send = useCallback(
    (payload: FirstMessagePayload) => {
      setSendError(null);
      return rawSend(payload);
    },
    [rawSend],
  );

  const updateIntent = useCallback(
    (patch: Partial<Pick<PendingNewConversationIntent, 'projectPath' | 'preferredCats' | 'title' | 'pinned'>>) => {
      const current = intentRef.current;
      if (!current || isAdmissionPending() || (current.creationStarted && !current.createdThreadId)) return;
      if ('projectPath' in patch && patch.projectPath !== current.projectPath && current.createdThreadId) {
        const next: PendingNewConversationIntent = {
          ...freshIntent(patch.projectPath),
          preferredCats: patch.preferredCats ?? current.preferredCats,
          ...(patch.title !== undefined ? { title: patch.title } : current.title ? { title: current.title } : {}),
          ...(patch.pinned !== undefined
            ? { pinned: patch.pinned }
            : current.pinned !== undefined
              ? { pinned: current.pinned }
              : {}),
        };
        intentRef.current = next;
        setIntent(next);
        setSendError(null);
        setPhase('idle');
        void save(next).catch(() => undefined);
        return;
      }
      const next = { ...current, ...patch };
      intentRef.current = next;
      setIntent(next);
      void save(next).catch(() => undefined);
      if (current.createdThreadId) {
        const serverPatch: Record<string, unknown> = {};
        if ('preferredCats' in patch) serverPatch.preferredCats = patch.preferredCats ?? [];
        if ('title' in patch) serverPatch.title = patch.title ?? '';
        if ('pinned' in patch) serverPatch.pinned = Boolean(patch.pinned);
        if (Object.keys(serverPatch).length > 0) {
          void apiFetch(`/api/threads/${encodeURIComponent(current.createdThreadId)}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(serverPatch),
          }).catch(() => undefined);
        }
      }
    },
    [isAdmissionPending, save],
  );
  const updateProject = useCallback((projectPath: string | undefined) => updateIntent({ projectPath }), [updateIntent]);

  const resetAdmission = useCallback(async () => {
    if (isAdmissionPending()) return;
    const next = freshIntent();
    intentRef.current = next;
    setIntent(next);
    clearDefaultDraft();
    draftRef.current = EMPTY_DRAFT;
    setThreadHasDraft(DRAFT_THREAD_ID, false);
    setSendError(null);
    setPhase('idle');
    if (ownerRef.current) {
      await save(next, EMPTY_DRAFT).catch(() => undefined);
    }
  }, [isAdmissionPending, save, setThreadHasDraft]);

  const onDraftChange = useCallback(
    (snapshot: ChatInputDraftSnapshot) => {
      if (isAdmissionPending()) return;
      draftRef.current = snapshot;
      const current = intentRef.current;
      if (!current || !ownerRef.current) return;
      void save(current, snapshot).catch(() => undefined);
    },
    [isAdmissionPending, save],
  );

  return {
    ownerUserId: ready ? ownerRef.current : null,
    ready,
    loadFailed,
    localSaveFailed: localSaveFailed || localSaveState === 'failed',
    localSaveState,
    canCancelSave: preparing || canCancelLocalSave,
    preparingSend: preparing,
    busy,
    intent,
    phase,
    sendError,
    uploadStatus,
    uploadError,
    optionsLocked,
    updateTitle: (title) => updateIntent({ title }),
    updatePinned: (pinned) => updateIntent({ pinned }),
    updateProject,
    updatePreferredCats: (preferredCats) => updateIntent({ preferredCats }),
    onDraftChange,
    send,
    resetAdmission,
    importSession: importController.importSession,
    cancelImport: importController.cancel,
    retryLoad: () => setLoadAttempt((value) => value + 1),
    retrySave: () => {
      const owner = ownerRef.current;
      if (!owner) return;
      setLocalSaveFailed(false);
      if (!intentRef.current?.creationStarted) setPhase('idle');
      void retryNewConversationIntentSave(owner).catch(() => undefined);
    },
    cancelSave: () => {
      cancelPreparation();
      const owner = ownerRef.current;
      if (owner) cancelNewConversationIntentSave(owner);
    },
  };
}
