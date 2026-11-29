'use client';

import {
  createContext,
  type ReactNode,
  type RefObject,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import { voiceInputShortcutFromEvent } from '@/config/voice-input-shortcut';
import { useVoiceInput, type VoiceState } from '@/hooks/useVoiceInput';
import {
  captureVoiceInputTarget,
  insertVoiceTranscript,
  type VoiceInputTarget,
  voiceInputTargetExists,
} from '@/hooks/voice-input-editor';
import { useToastStore } from '@/stores/toastStore';
import { useVoiceSettingsStore, VOICE_SETTINGS_STORAGE_KEY } from '@/stores/voiceSettingsStore';
import { microphoneCopy } from './microphone.shell-copy';
import { useShellCopy } from './shell/shell-copy';
import { VoiceInputStatus } from './VoiceInputControl';

export interface VoiceInputTargetControls {
  state: VoiceState;
  recordingElsewhere: boolean;
  startRecording: () => void;
  stopRecording: () => void;
}

const VoiceInputContext = createContext<{
  target: VoiceInputTarget | null;
  state: VoiceState;
  start: (element: Element | null) => boolean;
  stop: () => void;
} | null>(null);

export function VoiceInputProvider({ children }: { children: ReactNode }) {
  const t = useShellCopy(microphoneCopy);
  const [target, setTarget] = useState<VoiceInputTarget | null>(null);
  const active = useRef<VoiceInputTarget | null>(null);
  const deliver = useCallback(
    (text: string) => {
      const captured = active.current;
      // Deliver from the async recording completion. Doing this in a React
      // effect lets React's controlled-input restore erase the native edit.
      if (captured && !insertVoiceTranscript(captured, text)) {
        useToastStore.getState().addToast({ type: 'error', title: t.insertFailed, message: text, duration: 0 });
      }
    },
    [t.insertFailed],
  );
  const { state, duration, partialTranscript, error, microphoneIssue, startRecording, stopRecording, cancelRecording } =
    useVoiceInput(deliver);

  const start = useCallback(
    (element: Element | null) => {
      if (active.current || state !== 'idle') return false;
      const next = captureVoiceInputTarget(element);
      if (!next) {
        useToastStore.getState().addToast({ type: 'info', title: t.focusEditor, message: '', duration: 3000 });
        return false;
      }
      // Claim the field immediately, including while the permission prompt is open.
      active.current = next;
      setTarget(next);
      void startRecording();
      return true;
    },
    [startRecording, state, t.focusEditor],
  );

  useEffect(() => {
    if (!target || active.current !== target) return;
    if (state === 'idle') {
      active.current = null;
      if (target.kind === 'managed') target.capture.release();
      if (!error && !microphoneIssue) setTarget(null);
      return;
    }
    const check = () => {
      if (active.current !== target || voiceInputTargetExists(target)) return;
      active.current = null;
      setTarget(null);
      cancelRecording();
    };
    const observer = new MutationObserver(check);
    observer.observe(target.editor.ownerDocument.body, {
      childList: true,
      subtree: true,
      attributes: true,
      // A temporarily read-only draft still owns its recording. Check whether
      // it can receive text at delivery, when we can retain the transcript on failure.
      attributeFilter: ['data-voice-input-scope'],
    });
    check();
    return () => observer.disconnect();
  }, [cancelRecording, error, microphoneIssue, state, target]);

  const recordingEditor = state === 'idle' ? null : target?.editor;
  useEffect(() => {
    if (!recordingEditor) return;
    recordingEditor.setAttribute('data-voice-input-active', '');
    return () => recordingEditor.removeAttribute('data-voice-input-active');
  }, [recordingEditor]);

  useEffect(() => {
    if (target?.kind === 'managed') return () => target.capture.release();
  }, [target]);

  useEffect(() => {
    const syncSettings = (event: StorageEvent) => {
      if (event.key === VOICE_SETTINGS_STORAGE_KEY || event.key === null) {
        useVoiceSettingsStore.getState().loadSettings();
      }
    };
    window.addEventListener('storage', syncSettings);
    return () => window.removeEventListener('storage', syncSettings);
  }, []);

  useEffect(() => {
    function toggle(event: KeyboardEvent) {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.getModifierState('AltGraph') ||
        voiceInputShortcutFromEvent(event) !== useVoiceSettingsStore.getState().settings.shortcut
      )
        return;

      event.preventDefault();
      if (event.repeat) return;
      if (active.current) stopRecording();
      else start(document.activeElement);
    }
    document.addEventListener('keydown', toggle);
    return () => document.removeEventListener('keydown', toggle);
  }, [start, stopRecording]);

  const feedback = target && (
    <VoiceInputStatus
      state={state}
      duration={duration}
      partialTranscript={partialTranscript}
      error={error}
      microphoneIssue={microphoneIssue}
      onDismiss={() => setTarget(null)}
    />
  );
  const dialog = target?.editor.closest('dialog[open]');
  const controller = useMemo(
    () => ({ target, state, start, stop: stopRecording }),
    [target, state, start, stopRecording],
  );
  return (
    <VoiceInputContext.Provider value={controller}>
      {children}
      {dialog ? createPortal(feedback, dialog) : feedback}
    </VoiceInputContext.Provider>
  );
}

export function useVoiceInputTarget(ref: RefObject<HTMLElement | null>): VoiceInputTargetControls {
  const controller = useContext(VoiceInputContext);
  const ownTarget = controller !== null && controller.target?.editor === ref.current;
  return {
    state: ownTarget && controller ? controller.state : 'idle',
    recordingElsewhere: !controller || (!ownTarget && controller.state !== 'idle'),
    startRecording: () => {
      const editor = ref.current;
      if (controller?.start(editor)) editor?.focus({ preventScroll: true });
    },
    stopRecording: () => {
      if (!ownTarget) return;
      ref.current?.focus({ preventScroll: true });
      controller?.stop();
    },
  };
}
