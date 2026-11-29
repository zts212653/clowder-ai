import { act, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MicrophoneIssue } from '@/hooks/microphone-errors';
import type { VoiceState } from '@/hooks/useVoiceInput';
import { useToastStore } from '@/stores/toastStore';
import { VoiceInputControl } from '../VoiceInputControl';
import { useVoiceInputTarget, VoiceInputProvider } from '../VoiceInputProvider';

const cancel = vi.hoisted(() => vi.fn());
const result = vi.hoisted(() => ({ preview: '', issue: null as MicrophoneIssue | null }));

vi.mock('@/hooks/useVoiceInput', async () => {
  const { useState } = await import('react');
  return {
    useVoiceInput(deliver: (text: string) => void) {
      const [state, setState] = useState<VoiceState>('idle');
      const [issue, setIssue] = useState<MicrophoneIssue | null>(null);
      return {
        state,
        duration: 0,
        partialTranscript: state === 'recording' ? result.preview : '',
        error: null,
        microphoneIssue: issue,
        startRecording: () => {
          setIssue(null);
          setState('recording');
        },
        stopRecording: () => {
          if (state !== 'recording') return;
          if (result.issue) setIssue(result.issue);
          else deliver('new words');
          setState('idle');
        },
        cancelRecording: () => {
          cancel();
          setState('idle');
        },
      };
    },
  };
});

function Form({ scope }: { scope: string }) {
  const field = useRef<HTMLTextAreaElement>(null);
  const voice = useVoiceInputTarget(field);
  return (
    <>
      <textarea ref={field} data-voice-input-scope={scope} data-voice-input-prose defaultValue="Keep draft" />
      <VoiceInputControl voice={voice} />
    </>
  );
}

let container: HTMLDivElement;
let root: Root;

function render(scope: string) {
  act(() =>
    root.render(
      <VoiceInputProvider>
        <Form scope={scope} />
      </VoiceInputProvider>,
    ),
  );
  return { field: container.querySelector('textarea')!, mic: container.querySelector('button')! };
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  // This test supplies only the native edit operation. Chromium exercises native undo in the journey.
  Object.defineProperty(document, 'execCommand', {
    configurable: true,
    value(command: string, _unused: boolean, text: string) {
      expect(command).toBe('insertText');
      const editor = document.activeElement as HTMLTextAreaElement;
      editor.setRangeText(text, editor.selectionStart, editor.selectionEnd, 'end');
      return true;
    },
  });
  cancel.mockClear();
  result.preview = '';
  result.issue = null;
  useToastStore.setState({ toasts: [] });
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  Reflect.deleteProperty(document, 'execCommand');
  vi.unstubAllGlobals();
});

describe('VoiceInputProvider', () => {
  it('preserves word boundaries and gives the text field focus after the mic button stops', () => {
    const { field, mic } = render('original');
    field.setSelectionRange(4, 4);
    act(() => {
      mic.focus();
      mic.click();
    });
    act(() => {
      mic.focus();
      mic.click();
    });
    expect(field.value).toBe('Keep new words draft');
    expect(document.activeElement).toBe(field);
  });

  it('cancels recording when the same textarea is reused for another conversation', async () => {
    const { field, mic } = render('original');
    act(() => mic.click());
    await act(async () => render('other-conversation'));

    expect(container.querySelector('textarea')).toBe(field);
    expect(cancel).toHaveBeenCalledOnce();
    expect(field.value).toBe('Keep draft');
    expect(mic.getAttribute('data-voice-state')).toBe('idle');
  });

  it('keeps recording when its field becomes disabled and preserves the undelivered transcript', async () => {
    const { field, mic } = render('original');
    act(() => mic.click());
    await act(async () => {
      field.disabled = true;
    });

    expect(cancel).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="voice-input-status"]')?.textContent).toContain('正在听写');
    act(() => document.dispatchEvent(new KeyboardEvent('keydown', { altKey: true, code: 'KeyV', bubbles: true })));

    expect(field.value).toBe('Keep draft');
    expect(useToastStore.getState().toasts).toMatchObject([{ title: '无法插入转写文字', message: 'new words' }]);
  });

  it('keeps a long live preview available in the shared dictation status', () => {
    result.preview = '这是一段很长的实时转写。'.repeat(30);
    const { field, mic } = render('original');
    act(() => mic.click());

    const status = container.querySelector('[data-testid="voice-input-status"]');
    expect(status?.querySelector('[data-overflow-measure="block"]')?.textContent).toBe(result.preview);
    expect(field.value).toBe('Keep draft');
  });

  it.each<{ issue: MicrophoneIssue; warning: string }>([
    { issue: { kind: 'no-signal', deviceLabel: 'BlackHole 2ch' }, warning: '没收到声音' },
    { issue: { kind: 'device-unavailable' }, warning: '无法打开这个麦克风' },
  ])('reports $warning once and keeps the draft', ({ issue, warning }) => {
    result.issue = issue;
    const { field, mic } = render('original');
    act(() => mic.click());
    act(() => mic.click());

    const alerts = container.querySelectorAll('[role="alert"]');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.textContent).toContain(warning);
    if ('deviceLabel' in issue) expect(alerts[0]?.textContent).toContain(issue.deviceLabel);
    expect(field.value).toBe('Keep draft');
  });
});
