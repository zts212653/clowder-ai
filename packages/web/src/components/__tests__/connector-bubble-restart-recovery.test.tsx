import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ChatMessage } from '@/stores/chat-types';
import { ConnectorBubble } from '../ConnectorBubble';
import {
  SHELL_PRESENTATION_STORAGE_KEY,
  ShellPresentationContext,
  writeShellPresentation,
} from '../shell/shell-presentation';

describe('ConnectorBubble restart and sleep continuation SVG avatars', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeAll(() => {
    (globalThis as { React?: typeof React }).React = React;
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  });

  afterAll(() => {
    delete (globalThis as { React?: typeof React }).React;
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  beforeEach(() => {
    writeShellPresentation('v2');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    window.localStorage.removeItem(SHELL_PRESENTATION_STORAGE_KEY);
  });

  it.each([
    {
      caseName: 'historical restart message with emoji source.icon=🔁',
      label: '重启接续',
      persistedIcon: '🔁',
      expectedSvgIcon: 'refresh-cw',
    },
    {
      caseName: 'new restart message with SVG key source.icon=refresh-cw',
      label: '重启接续',
      persistedIcon: 'refresh-cw',
      expectedSvgIcon: 'refresh-cw',
    },
    {
      caseName: 'historical sleep message with emoji source.icon=💤',
      label: '睡眠接续',
      persistedIcon: '💤',
      expectedSvgIcon: 'moon',
    },
    {
      caseName: 'new sleep message with SVG key source.icon=moon',
      label: '睡眠接续',
      persistedIcon: 'moon',
      expectedSvgIcon: 'moon',
    },
  ] as const)('renders dedicated SVG ($expectedSvgIcon) instead of raw icon text for $caseName in v2 and classic shells', ({
    label,
    persistedIcon,
    expectedSvgIcon,
  }) => {
    const message: ChatMessage = {
      id: `continuation-${label}-${persistedIcon}`,
      type: 'connector',
      from: { kind: 'system', service: 'restart-recovery' },
      content: '刚才被打断了，接着把没做完的事做完。',
      timestamp: 1794915803648,
      source: {
        connector: 'restart-recovery',
        label,
        icon: persistedIcon,
        meta: { interruptedInvocationId: 'inv-1' },
      },
    };

    for (const shell of ['v2', 'classic'] as const) {
      act(() =>
        root.render(
          React.createElement(
            ShellPresentationContext.Provider,
            { value: shell },
            React.createElement(ConnectorBubble, { message }),
          ),
        ),
      );

      const avatars = Array.from(container.querySelectorAll('[data-sender-avatar]'));
      expect(avatars.length).toBeGreaterThan(0);
      for (const avatar of avatars) {
        const svg = avatar.querySelector(`svg[data-connector-icon="${expectedSvgIcon}"]`);
        expect(svg).not.toBeNull();
        expect(svg?.getAttribute('viewBox')).toBe('0 0 24 24');
        expect(avatar.textContent).toBe('');
      }
      expect(container.textContent).toContain(label);
      expect(container.textContent).not.toContain('🔁');
      expect(container.textContent).not.toContain('💤');
    }
  });
});
