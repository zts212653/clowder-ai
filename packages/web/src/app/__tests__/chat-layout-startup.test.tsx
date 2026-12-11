// @vitest-environment node
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import ChatLayout from '../(chat)/layout';
import { pdlScriptSources, pdlStyleSources } from '@/pdl/pdl-assets';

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

it('renders the PDL engine tags after the splash so the browser fetches them during hydration', () => {
  const html = renderToStaticMarkup(
    <ChatLayout>
      <div />
    </ChatLayout>,
  );

  // The splash must be the first paint; the engine tags follow it and must not precede it.
  expect(html.indexOf('正在打开工作区')).toBeLessThan(html.indexOf('data-pdl-asset="style"'));
  expect(html.match(/data-pdl-asset="style"/g) ?? []).toHaveLength(pdlStyleSources.length);
  expect(html.match(/data-pdl-asset="script"/g) ?? []).toHaveLength(pdlScriptSources.length);
  expect(html).toMatch(/<script[^>]*defer=""[^>]*data-pdl-asset="script"/);
});
