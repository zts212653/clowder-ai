'use client';

import { type KeyboardEvent, useId, useState } from 'react';
import {
  DEFAULT_VOICE_INPUT_SHORTCUT,
  voiceInputShortcutFromEvent,
  voiceInputShortcutLabel,
  voiceInputShortcutProblem,
} from '@/config/voice-input-shortcut';
import { useVoiceSettingsStore } from '@/stores/voiceSettingsStore';
import { microphoneCopy } from './microphone.shell-copy';
import { useShellCopy } from './shell/shell-copy';

export function VoiceShortcutSetting() {
  const t = useShellCopy(microphoneCopy);
  const shortcut = useVoiceSettingsStore((s) => s.settings.shortcut);
  const setShortcut = useVoiceSettingsStore((s) => s.setShortcut);
  const [capturing, setCapturing] = useState(false);
  const [problem, setProblem] = useState<ReturnType<typeof voiceInputShortcutProblem>>(null);
  const messageId = useId();

  function endCapture() {
    setCapturing(false);
    setProblem(null);
  }

  function recordShortcut(event: KeyboardEvent<HTMLButtonElement>) {
    if (!capturing || event.key === 'Tab') return;
    event.preventDefault();
    event.stopPropagation();
    if (event.key === 'Escape') {
      endCapture();
      return;
    }
    if (
      event.repeat ||
      event.nativeEvent.isComposing ||
      event.getModifierState('AltGraph') ||
      ['Alt', 'Control', 'Meta', 'Shift'].includes(event.key)
    )
      return;
    const next = voiceInputShortcutFromEvent(event.nativeEvent);
    const nextProblem = voiceInputShortcutProblem(next);
    if (nextProblem) {
      setProblem(nextProblem);
      return;
    }
    setShortcut(next);
    endCapture();
  }

  return (
    <section className="console-list-card rounded-xl p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold text-cafe-secondary">{t.shortcutTitle}</h3>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            aria-pressed={capturing}
            aria-describedby={capturing ? messageId : undefined}
            onClick={() => (capturing ? endCapture() : setCapturing(true))}
            onKeyDown={recordShortcut}
            onBlur={endCapture}
            className="shell-focusable min-h-8 rounded-lg border border-cafe px-2.5 text-sm text-cafe-primary hover:bg-cafe-surface-sunken"
          >
            <span className="sr-only">{t.changeShortcut}</span>
            {capturing ? t.pressShortcut : <kbd className="font-mono">{voiceInputShortcutLabel(shortcut)}</kbd>}
          </button>
          <button
            type="button"
            disabled={!capturing && shortcut === DEFAULT_VOICE_INPUT_SHORTCUT}
            onClick={() => {
              setShortcut(DEFAULT_VOICE_INPUT_SHORTCUT);
              endCapture();
            }}
            className="shell-focusable min-h-8 rounded-lg px-2.5 text-xs text-cafe-secondary hover:bg-cafe-surface-sunken disabled:opacity-40"
          >
            {t.resetShortcut}
          </button>
        </div>
      </div>
      {capturing && (
        <p id={messageId} role={problem ? 'alert' : undefined} className="mt-2 text-xs text-cafe-secondary">
          {problem === 'conflict' ? t.shortcutConflict : t.shortcutInstructions}
        </p>
      )}
    </section>
  );
}
