export const DEFAULT_VOICE_INPUT_SHORTCUT = 'Alt+KeyV';

const CHORD = /^(Control\+)?(Alt\+)?(Shift\+)?(Meta\+)?(Key[A-Z]|Digit[0-9]|Backslash)$/;
const PRIMARY_COMMANDS = new Set('ACDEFGHJKLMNOPQRSTUVWXYZ');
const SHIFTED_PRIMARY_COMMANDS = new Set('ABDEGIJLNOPRSTVWZ');
const ALT_COMMANDS = new Set('DEF');
const OPTION_COMMAND_COMMANDS = new Set('CDHIJLMUV');

export function voiceInputShortcutProblem(shortcut: unknown): 'invalid' | 'conflict' | null {
  const parts = typeof shortcut === 'string' ? CHORD.exec(shortcut) : null;
  if (!parts) return 'invalid';
  const [, control, alt, shift, meta, code] = parts;
  if (!control && !alt && !meta) return 'invalid';
  const key = code.slice(3);

  // Split-pane shortcuts, plus common browser, system and text editing commands.
  if (
    ((control || meta) && (code.startsWith('Digit') || code === 'Backslash')) ||
    ((control || meta) && !alt && (shift ? SHIFTED_PRIMARY_COMMANDS : PRIMARY_COMMANDS).has(key)) ||
    (alt && !control && !meta && !shift && ALT_COMMANDS.has(key)) ||
    (alt && meta && !control && !shift && OPTION_COMMAND_COMMANDS.has(key))
  ) {
    return 'conflict';
  }
  return null;
}

export function voiceInputShortcutFromEvent(event: KeyboardEvent): string {
  return [
    event.ctrlKey && 'Control',
    event.altKey && 'Alt',
    event.shiftKey && 'Shift',
    event.metaKey && 'Meta',
    event.code,
  ]
    .filter(Boolean)
    .join('+');
}

function voiceInputShortcutAria(shortcut: string): string {
  return shortcut.replace(/(?:Key|Digit)([A-Z0-9])$/, '$1').replace(/Backslash$/, '\\');
}

export function voiceInputShortcutLabel(shortcut: string): string {
  return voiceInputShortcutAria(shortcut)
    .replace('Control+', '⌃')
    .replace('Alt+', '⌥')
    .replace('Shift+', '⇧')
    .replace('Meta+', '⌘');
}
