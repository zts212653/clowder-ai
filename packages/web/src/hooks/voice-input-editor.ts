type TextField = HTMLTextAreaElement | HTMLInputElement;
interface ManagedEditorCapture {
  insert: (text: string) => boolean;
  release: () => void;
}

const editorCaptures = new WeakMap<HTMLElement, () => ManagedEditorCapture>();

/** An editor with its own document model can capture and edit a model position. */
export function registerVoiceInputEditor(editor: HTMLElement, capture: () => ManagedEditorCapture): () => void {
  editorCaptures.set(editor, capture);
  return () => {
    editorCaptures.delete(editor);
  };
}

const INPUT_TYPES = new Set(['text', 'search', 'tel', 'url', 'email', 'number']);

function voiceInputEditor(element: Element | null): HTMLElement | null {
  if (!(element instanceof HTMLElement) || element.closest('[inert], [data-voice-input-disabled]')) return null;
  if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
    if (element instanceof HTMLInputElement && !INPUT_TYPES.has(element.type)) return null;
    return element.readOnly || element.matches(':disabled') ? null : element;
  }
  return element.isContentEditable ? element.closest<HTMLElement>('[contenteditable]') : null;
}

interface LocatedEditor {
  editor: HTMLElement;
  scope: string | null;
}

type TextFieldTarget = LocatedEditor & {
  kind: 'field';
  editor: TextField;
  value: string;
  offset: number | null;
  prose: boolean;
};

export type VoiceInputTarget =
  | TextFieldTarget
  | (LocatedEditor & { kind: 'editable'; caret: Range; anchor: Node })
  | (LocatedEditor & { kind: 'managed'; capture: ManagedEditorCapture });

export function captureVoiceInputTarget(element: Element | null): VoiceInputTarget | null {
  const editor = voiceInputEditor(element);
  if (!editor?.isConnected) return null;
  const scope = editor.getAttribute('data-voice-input-scope');
  const capture = editorCaptures.get(editor);
  if (capture) return { kind: 'managed', editor, scope, capture: capture() };
  if (editor instanceof HTMLTextAreaElement || editor instanceof HTMLInputElement) {
    return {
      kind: 'field',
      editor,
      scope,
      value: editor.value,
      offset: editor.selectionEnd,
      prose: editor.hasAttribute('data-voice-input-prose'),
    };
  }
  const selection = editor.ownerDocument.getSelection();
  const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
  if (!range || !editor.contains(range.endContainer)) return null;
  const caret = range.cloneRange();
  caret.collapse(false);
  return { kind: 'editable', editor, scope, caret, anchor: caret.endContainer };
}

export function voiceInputTargetExists({ editor, scope }: VoiceInputTarget): boolean {
  return editor.isConnected && editor.getAttribute('data-voice-input-scope') === scope;
}

function spaceDictatedWords(value: string, offset: number, text: string): string {
  const startsWord = /^[a-z0-9]/i;
  const endsWord = /[a-z0-9][.!?,:;]?$/i;
  const before = endsWord.test(value.slice(0, offset)) && startsWord.test(text) ? ' ' : '';
  const after = endsWord.test(text) && startsWord.test(value.slice(offset)) ? ' ' : '';
  return before + text + after;
}

function insertIntoField(target: TextFieldTarget, text: string): boolean {
  const { editor } = target;
  const before = editor.value;
  // If the user edited the same draft while speaking, use that edit's caret.
  const offset = before === target.value ? target.offset : editor.selectionEnd;
  // Email and number controls keep their own caret without exposing selectionEnd.
  if (offset !== null) editor.setSelectionRange(offset, offset);
  const insertion = target.prose && offset !== null ? spaceDictatedWords(before, offset, text) : text;
  editor.ownerDocument.execCommand('insertText', false, insertion);
  return editor.value !== before;
}

export function insertVoiceTranscript(target: VoiceInputTarget, text: string): boolean {
  const { editor } = target;
  if (!voiceInputTargetExists(target) || voiceInputEditor(editor) !== editor) return false;
  const document = editor.ownerDocument;
  const previousFocus = document.activeElement;

  try {
    if (target.kind === 'managed') return target.capture.insert(text);
    if (previousFocus !== editor) editor.focus({ preventScroll: true });
    if (document.activeElement !== editor || !voiceInputTargetExists(target) || voiceInputEditor(editor) !== editor) {
      return false;
    }
    // Use the browser's edit path so controlled fields receive input and editors retain undo.
    if (target.kind === 'field') return insertIntoField(target, text);
    const selection = document.getSelection();
    // A live DOM Range can move to an ancestor when its original node is removed.
    if (!selection || target.caret.endContainer !== target.anchor || !editor.contains(target.anchor)) return false;
    selection.removeAllRanges();
    selection.addRange(target.caret);
    return document.execCommand('insertText', false, text);
  } catch {
    return false;
  } finally {
    if (previousFocus !== editor && document.activeElement === editor) {
      if (previousFocus instanceof HTMLElement && previousFocus !== document.body && previousFocus.isConnected) {
        previousFocus.focus({ preventScroll: true });
      } else {
        editor.blur();
      }
    }
  }
}
