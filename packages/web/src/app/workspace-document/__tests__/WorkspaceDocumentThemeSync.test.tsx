import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readHostThemeSnapshot, subscribeHostTheme } from '@/components/workbench/host-theme-tokens';
import { applyWorkspaceDocumentTheme, WorkspaceDocumentThemeSync } from '../WorkspaceDocumentThemeSync';

const LIGHT_TOKENS = {
  '--bg-page': '#f5f1ea',
  '--fg-strong': '#1f1a16',
  '--accent': '#a9624a',
};
const DARK_TOKENS = {
  '--bg-page': '#151517',
  '--fg-strong': '#f5f1ea',
  '--accent': '#d08a6a',
};

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let systemDark = false;
let systemTokens: Record<string, string> = LIGHT_TOKENS;
let mediaListeners = new Set<() => void>();
let restoreComputedStyle: (() => void) | undefined;

function rootComputedStyle(): CSSStyleDeclaration {
  const values = systemTokens;
  return {
    getPropertyValue: (name: string) => values[name] ?? '',
  } as unknown as CSSStyleDeclaration;
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  systemDark = false;
  systemTokens = LIGHT_TOKENS;
  mediaListeners = new Set();
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query === '(prefers-color-scheme: dark)' && systemDark,
    media: query,
    onchange: null,
    addEventListener: (_type: string, listener: () => void) => mediaListeners.add(listener),
    removeEventListener: (_type: string, listener: () => void) => mediaListeners.delete(listener),
    addListener: (listener: () => void) => mediaListeners.add(listener),
    removeListener: (listener: () => void) => mediaListeners.delete(listener),
    dispatchEvent: () => false,
  }));
  const nativeGetComputedStyle = window.getComputedStyle.bind(window);
  const getComputedStyleSpy = vi
    .spyOn(window, 'getComputedStyle')
    .mockImplementation((element: Element, pseudoElement?: string | null) =>
      element === document.documentElement ? rootComputedStyle() : nativeGetComputedStyle(element, pseudoElement),
    );
  restoreComputedStyle = () => getComputedStyleSpy.mockRestore();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  restoreComputedStyle?.();
  vi.unstubAllGlobals();
  delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  delete document.documentElement.dataset.theme;
  delete document.documentElement.dataset.skin;
  document.documentElement.removeAttribute('style');
});

describe('WorkspaceDocumentThemeSync', () => {
  it('follows repeated system light/dark switches in a standalone tab without poisoning its own theme source', async () => {
    await act(async () => root.render(<WorkspaceDocumentThemeSync />));

    expect(document.documentElement.dataset.theme).toBeUndefined();
    expect(document.documentElement.style.getPropertyValue('--bg-page')).toBe('');
    expect(readHostThemeSnapshot()).toMatchObject({ mode: 'light', tokens: { '--bg-page': '#f5f1ea' } });

    for (const dark of [true, false, true]) {
      await act(async () => {
        systemDark = dark;
        systemTokens = dark ? DARK_TOKENS : LIGHT_TOKENS;
        for (const listener of mediaListeners) listener();
      });

      const snapshot = readHostThemeSnapshot();
      expect(snapshot.mode).toBe(dark ? 'dark' : 'light');
      expect(snapshot.tokens['--bg-page']).toBe(dark ? '#151517' : '#f5f1ea');
      expect(document.documentElement.dataset.theme).toBeUndefined();
      expect(document.documentElement.style.getPropertyValue('--bg-page')).toBe('');
    }
  });

  it('keeps an explicit standalone theme instead of overriding it with the system preference', async () => {
    document.documentElement.dataset.theme = 'dark';
    systemTokens = DARK_TOKENS;
    await act(async () => root.render(<WorkspaceDocumentThemeSync />));

    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(document.documentElement.style.getPropertyValue('--bg-page')).toBe('');
    expect(readHostThemeSnapshot().mode).toBe('dark');

    await act(async () => {
      systemDark = false;
      systemTokens = LIGHT_TOKENS;
      for (const listener of mediaListeners) listener();
    });

    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(readHostThemeSnapshot().mode).toBe('dark');
  });

  it('keeps the existing live theme bridge for a nested same-origin iframe', async () => {
    const frame = document.createElement('iframe');
    document.body.appendChild(frame);
    try {
      const childDoc = frame.contentDocument;
      if (!childDoc) throw new Error('iframe document missing');
      document.documentElement.dataset.theme = 'light';
      const unsubscribe = subscribeHostTheme((snapshot) => applyWorkspaceDocumentTheme(snapshot, childDoc), childDoc);
      try {
        expect(childDoc.documentElement.dataset.theme).toBe('light');
        expect(childDoc.documentElement.style.getPropertyValue('--bg-page')).toBe('#f5f1ea');
        expect(childDoc.documentElement.style.getPropertyValue('--cafe-surface')).toBe('#f5f1ea');

        systemTokens = { ...LIGHT_TOKENS, '--bg-page': '#ffffff', '--accent': '#0f1115' };
        act(() => {
          document.documentElement.style.setProperty('--bg-page', '#ffffff');
          document.documentElement.style.setProperty('--accent', '#0f1115');
        });
        await vi.waitFor(() => {
          expect(childDoc.documentElement.style.getPropertyValue('--bg-page')).toBe('#ffffff');
          expect(childDoc.documentElement.style.getPropertyValue('--accent')).toBe('#0f1115');
        });
      } finally {
        unsubscribe();
      }
    } finally {
      frame.remove();
    }
  });
});
