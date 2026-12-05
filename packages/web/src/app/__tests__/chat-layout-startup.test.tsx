// @vitest-environment node
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import ChatLayout from '../(chat)/layout';

vi.mock('@/components/AppShell', () => ({
  AppShell: () => {
    throw new Promise(() => {});
  },
}));
vi.mock('@/components/SessionBootstrap', () => ({ SessionBootstrap: () => null }));

Object.assign(globalThis, { React });

it('offers a way to reload the current page while the chat shell suspends', () => {
  const html = renderToStaticMarkup(
    <ChatLayout>
      <div />
    </ChatLayout>,
  );

  expect(html).toContain('正在打开工作区');
  expect(html).toContain('正在加载会话界面…');
  expect(html).toMatch(/<button[^>]*>重新加载界面<\/button>/);
  const themeBootstrap = html.indexOf('<script id="pdl-startup-theme">');
  expect(themeBootstrap).toBeGreaterThanOrEqual(0);
  expect(themeBootstrap).toBeLessThan(html.indexOf('正在打开工作区'));
});
