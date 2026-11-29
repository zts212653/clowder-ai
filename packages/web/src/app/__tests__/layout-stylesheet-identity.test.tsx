// @vitest-environment node
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import RootLayout from '../layout';

Object.assign(globalThis, { React });
afterEach(() => vi.unstubAllEnvs());

it('leaves the console document styling to its loaded PDL assets', () => {
  vi.stubEnv('CAT_CAFE_DEPLOYMENT_ID', 'alpha');
  const html = renderToStaticMarkup(RootLayout({ children: <div id="console" /> }));
  expect(html).toContain('data-cat-cafe-web-shell="pdl"');
  expect(html).not.toContain('rel="stylesheet"');
  expect(html).not.toContain('style=');
  expect(html).not.toContain('data-shell=');
  expect(html).toContain('id="console"');
});
