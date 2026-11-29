'use client';

import { VoiceInputButton } from '@cat-cafe/ui';
import { voiceInputShortcutLabel } from '@/config/voice-input-shortcut';
import type { MicrophoneIssue } from '@/hooks/microphone-errors';
import type { VoiceState } from '@/hooks/useVoiceInput';
import { useVoiceSettingsStore } from '@/stores/voiceSettingsStore';
import { AppTooltip } from './AppTooltip';
import { chatComposerCopy } from './chat-composer.shell-copy';
import { ExpandableProse } from './content-overflow';
import { MicIcon } from './icons/MicIcon';
import { microphoneCopy } from './microphone.shell-copy';
import { useShellCopy } from './shell/shell-copy';
import { useShellLanguage } from './shell/shell-language';
import type { VoiceInputTargetControls } from './VoiceInputProvider';

export function VoiceInputControl({ voice, disabled }: { voice: VoiceInputTargetControls; disabled?: boolean }) {
  const t = useShellCopy(chatComposerCopy);
  const language = useShellLanguage();
  const shortcut = useVoiceSettingsStore((s) => s.settings.shortcut);
  const state = voice.state === 'opening' ? 'recording' : voice.state;
  const label = state === 'recording' ? t.stopRecording : state === 'transcribing' ? t.transcribing : t.voice;
  return (
    <AppTooltip
      label={label}
      side="top"
      shortcut={state !== 'transcribing' ? voiceInputShortcutLabel(shortcut) : undefined}
    >
      <VoiceInputButton
        language={language}
        state={state}
        disabled={disabled || voice.recordingElsewhere}
        onStart={voice.startRecording}
        onStop={voice.stopRecording}
        className="shell-focusable"
      />
    </AppTooltip>
  );
}

export function VoiceInputStatus({
  state,
  duration,
  partialTranscript,
  error,
  microphoneIssue: issue,
  onDismiss,
}: {
  state: VoiceState;
  duration: number;
  partialTranscript: string;
  error: string | null;
  microphoneIssue: MicrophoneIssue | null;
  onDismiss: () => void;
}) {
  const t = useShellCopy(microphoneCopy);
  const chat = useShellCopy(chatComposerCopy);
  const shortcut = voiceInputShortcutLabel(useVoiceSettingsStore((s) => s.settings.shortcut));
  const messages = {
    'no-signal': t.noSignal,
    'no-transcript': t.noTranscript,
    'permission-denied': t.permissionDenied,
    'device-unavailable': t.unavailable,
    unsupported: t.unsupported,
  };
  if (state === 'idle' && !issue && !error) return null;
  const label = state === 'opening' ? t.opening : state === 'recording' ? t.recording : chat.transcribing;
  const elapsed = `${Math.floor(duration / 60)}:${String(duration % 60).padStart(2, '0')}`;
  return (
    <div className="pointer-events-none fixed inset-x-0 top-3 z-[100] flex justify-center px-3">
      {state !== 'idle' ? (
        <div
          data-testid="voice-input-status"
          className="flex max-w-full min-w-0 items-center gap-2 rounded-full border border-cafe bg-cafe-surface-elevated px-3 py-1.5 text-xs text-cafe-primary shadow-sm"
        >
          <span aria-hidden="true">
            <MicIcon className="h-3.5 w-3.5" />
          </span>
          <span role="status" className="shrink-0 font-medium">
            {label}
          </span>
          {state === 'recording' && (
            <span aria-hidden="true" className="shrink-0 tabular-nums text-cafe-muted">
              {elapsed}
            </span>
          )}
          {(state === 'recording' || state === 'opening') && (
            <span className="shrink-0 text-cafe-muted">
              <kbd>{shortcut}</kbd> {t.stopHint}
            </span>
          )}
          {state === 'recording' && partialTranscript && (
            <ExpandableProse
              text={partialTranscript}
              lines={2}
              className="pointer-events-auto min-w-0 max-w-60"
              contentClassName="text-xs leading-4 text-cafe-muted"
            />
          )}
        </div>
      ) : (
        <div className="pointer-events-auto flex max-w-full items-start gap-2 rounded-lg border border-cafe bg-cafe-surface-elevated px-3 py-2 text-xs leading-5 text-cafe-primary shadow-sm">
          <div role="alert" className="min-w-0 [overflow-wrap:anywhere]">
            <strong className="font-medium">{issue ? messages[issue.kind] : error}</strong>
            {issue && 'deviceLabel' in issue && (
              <span className="block text-cafe-muted">
                {issue.deviceLabel ? `${t.inputDevice} · ${issue.deviceLabel}` : t.unnamedInput} {t.switchInput}
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={onDismiss}
            className="shell-focusable shrink-0 rounded-md px-2 text-cafe-muted hover:bg-cafe-surface-sunken"
          >
            {t.dismiss}
          </button>
        </div>
      )}
    </div>
  );
}
