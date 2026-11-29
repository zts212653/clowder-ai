'use client';

import { voiceInputShortcutLabel } from '@/config/voice-input-shortcut';
import { useVoiceSettingsStore } from '@/stores/voiceSettingsStore';
import { ChatComposerActions } from './ChatComposerActions';
import { ComposerMicrophonePicker } from './ComposerMicrophonePicker';
import { LoadingIcon } from './icons/LoadingIcon';
import { MicIcon } from './icons/MicIcon';
import { SendIcon } from './icons/SendIcon';
import { StopRecordingIcon } from './icons/StopRecordingIcon';
import type { VoiceInputTargetControls } from './VoiceInputProvider';

interface ChatInputActionButtonProps {
  voice: VoiceInputTargetControls;
  onSend: () => void;
  /** F39: Queue-mode send (content will be queued behind running invocation) */
  onQueueSend?: () => void;
  onStop?: () => void;
  stopState?: 'available' | 'pending' | 'unavailable' | 'hidden';
  disabled?: boolean;
  sendDisabled?: boolean;
  /** Whether the thread has an active invocation (broader than disabled/isLoading) */
  hasActiveInvocation?: boolean;
  hasText: boolean;
  /** Which shell draws this. Only the new shell (v2) changes where the stop button sits; classic is the default. */
  presentation?: 'classic' | 'v2';
}

/** Renders the action button states:
 *  1. Stop generation (disabled + active invocation)
 *  2. Stop recording
 *  3. Transcribing
 *  4. Queue send (F39: active invocation + has text)
 *  5. Normal send (has text)
 *  6. Mic (default) */
export function ChatInputActionButton({
  voice,
  onSend,
  onQueueSend,
  onStop,
  stopState,
  disabled,
  sendDisabled,
  hasActiveInvocation,
  hasText,
  presentation = 'classic',
}: ChatInputActionButtonProps) {
  const shortcut = voiceInputShortcutLabel(useVoiceSettingsStore((s) => s.settings.shortcut));
  const voiceBusy = voice.state !== 'idle' || voice.recordingElsewhere;

  const isSendDisabled = Boolean(disabled || sendDisabled);
  const resolvedStopState = stopState ?? (onStop ? 'available' : 'hidden');
  const showStop = Boolean(hasActiveInvocation && resolvedStopState !== 'hidden');
  const stopDisabled = resolvedStopState !== 'available' || !onStop;
  const stopTitle =
    resolvedStopState === 'pending'
      ? '正在停止'
      : resolvedStopState === 'unavailable'
        ? '正在确认可停止的运行状态'
        : '停止当前对话全部回复';

  // F39: Whether we're in queue mode (cat running + user has typed)
  const isQueueMode = Boolean(hasActiveInvocation && hasText && !disabled);

  // Stop button: visible alongside queue send (primary stop covers disabled state).
  // New shell (v2) only: with an empty draft it is the last control (the design's "send key becomes ■"); with text, an
  // attachment or a quote the send controls own that spot and stopping lives on the one execution row. The classic
  // interface keeps the button beside the send controls, exactly as it always was.
  const isV2 = presentation === 'v2';
  const sideStop =
    showStop && !disabled && !(isV2 && hasText) ? (
      <button
        type="button"
        onClick={() => onStop?.()}
        disabled={stopDisabled}
        className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-conn-red-text text-[var(--cafe-surface)] transition-colors hover:bg-conn-red-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-conn-red-text/40 disabled:cursor-wait disabled:opacity-50"
        title={stopTitle}
        aria-label="Stop generation"
      >
        <svg className="w-4 h-4" viewBox="0 0 20 20" fill="currentColor">
          <rect x="4" y="4" width="12" height="12" rx="2" />
        </svg>
      </button>
    ) : null;

  return (
    <>
      {!isV2 && sideStop}
      {!isV2 && !disabled && (hasText || hasActiveInvocation) && (
        <ComposerMicrophonePicker presentation="classic" standalone disabled={voiceBusy} />
      )}

      {/* Primary action button priority chain */}
      {isV2 ? (
        <ChatComposerActions
          voice={voice}
          hasText={hasText}
          disabled={disabled}
          sendDisabled={sendDisabled}
          showStop={showStop}
          stopState={resolvedStopState}
          onStop={onStop}
          onSend={onSend}
        />
      ) : disabled && showStop && voice.state === 'idle' ? (
        /* Backward compat: when explicitly disabled during active invocation, Stop is the only primary action */
        <button
          type="button"
          onClick={() => onStop?.()}
          disabled={stopDisabled}
          className="p-3 rounded-xl bg-conn-red-text text-[var(--cafe-surface)] hover:bg-conn-red-hover transition-colors disabled:cursor-wait disabled:opacity-50"
          title={stopTitle}
          aria-label="Stop generation"
        >
          <svg className="w-5 h-5" viewBox="0 0 20 20" fill="currentColor">
            <rect x="4" y="4" width="12" height="12" rx="2" />
          </svg>
        </button>
      ) : voice.state === 'opening' || voice.state === 'recording' ? (
        <button
          onClick={voice.stopRecording}
          className="p-3 rounded-xl bg-conn-red-text text-[var(--cafe-surface)] hover:bg-conn-red-hover transition-colors animate-pulse"
          title={`停止录音 (${shortcut})`}
          aria-label="Stop recording"
        >
          <StopRecordingIcon className="w-5 h-5" />
        </button>
      ) : voice.state === 'transcribing' ? (
        <button
          disabled
          className="p-3 rounded-xl bg-cafe-surface-sunken text-cafe-muted cursor-wait"
          title="转写中"
          aria-label="Transcribing"
        >
          <LoadingIcon className="w-5 h-5" />
        </button>
      ) : isQueueMode && onQueueSend ? (
        /* Every authored message takes the same send path. Queue admission
           applies the strategy selected from the + menu after the click. */
        <button
          onClick={onQueueSend}
          disabled={isSendDisabled}
          className="p-3 rounded-xl bg-cafe-accent text-[var(--cafe-surface)] hover:bg-cafe-interactive disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
          title="发送消息"
          aria-label="Send message"
        >
          <SendIcon className="w-5 h-5" />
        </button>
      ) : hasText ? (
        <button
          onClick={onSend}
          disabled={isSendDisabled}
          className="p-3 rounded-xl bg-cafe-accent text-[var(--cafe-surface)] hover:bg-cafe-interactive disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
          title="发送消息"
          aria-label="Send message"
        >
          <SendIcon className="w-5 h-5" />
        </button>
      ) : hasActiveInvocation ? null : (
        <div className="flex shrink-0 items-center">
          <button
            type="button"
            onClick={voice.startRecording}
            disabled={disabled || voiceBusy}
            className="p-3 rounded-xl text-cafe-muted hover:text-cafe-accent hover:bg-cafe-surface disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
            aria-label={`Start voice input (${shortcut})`}
            title={`语音输入 (${shortcut})`}
          >
            <MicIcon className="w-5 h-5" />
          </button>
          <ComposerMicrophonePicker disabled={disabled || voiceBusy} presentation="classic" />
        </div>
      )}
    </>
  );
}
