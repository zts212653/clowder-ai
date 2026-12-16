// @vitest-environment node
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Script } from 'node:vm';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { pdlScriptSources, pdlStyleSources } from '@/pdl/pdl-assets';
import ChatLayout from '../(chat)/layout';

vi.mock('@/components/AppShell', () => ({
  AppShell: () => {
    throw new Promise(() => {});
  },
}));
vi.mock('@/components/SessionBootstrap', () => ({ SessionBootstrap: () => null }));

Object.assign(globalThis, { React });

it('preloads one classic script and one stylesheet from the same ordered PDL sources in production', async () => {
  vi.stubEnv('NODE_ENV', 'production');
  vi.resetModules();
  try {
    const assets = await import('@/pdl/pdl-assets');
    expect(assets.pdlScriptSources).toEqual(['/vendor/pdl/console.js']);
    expect(assets.pdlStyleSources).toEqual(['/vendor/pdl/console.css']);
    const read = (path: string) => readFileSync(join('public', path), 'utf8');
    const script = pdlScriptSources.map(read).join('\n;\n');
    expect(() => new Script(script)).not.toThrow();
    expect(pdlStyleSources.map(read).join('\n')).not.toMatch(/@import|url\(\s*["']?\.\.?\//iu);
  } finally {
    vi.unstubAllEnvs();
    vi.resetModules();
  }
});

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

it('preloads the PDL engine after the splash so the browser fetches it during hydration', () => {
  const html = renderToStaticMarkup(
    <ChatLayout>
      <div />
    </ChatLayout>,
  );

  // The splash must be the first paint; the engine links follow it and must not precede it.
  expect(html.indexOf('正在打开工作区')).toBeLessThan(html.indexOf('data-pdl-asset="style"'));
  expect(html.match(/data-pdl-asset="style"/g) ?? []).toHaveLength(pdlStyleSources.length);

  const preloads = html.match(/<link[^>]*data-pdl-asset="script"[^>]*>/g) ?? [];
  expect(preloads).toHaveLength(pdlScriptSources.length);
  for (const tag of preloads) {
    expect(tag).toContain('rel="preload"');
    expect(tag).toContain('as="script"');
  }
  // The preloads are real fetch hints, never executable tags: React can render a defer <script>
  // before it has downloaded and run, which is exactly what made mountChat resolve too early.
  expect(html).not.toMatch(/<script[^>]*data-pdl-asset="script"/);
  expect(preloads.every((tag) => !tag.includes('<script'))).toBe(true);
  // The built-in theme is the largest boot asset; it must start downloading with the document too.
  expect(html).toMatch(/<link[^>]*rel="preload"[^>]*as="fetch"[^>]*data-pdl-asset="theme"/);
});
