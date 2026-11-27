import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import GlobalError from '../global-error';

let page: Document;
let root: Root;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  page = document.implementation.createHTMLDocument();
  root = createRoot(page);
});

afterEach(() => {
  act(() => root.unmount());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each([undefined, ''])('shows and logs one stable reference for a React error with digest %j', (digest) => {
  const report = vi.spyOn(console, 'error').mockImplementation(() => {});
  const error = Object.assign(new Error('client render failed'), { digest });
  const render = () =>
    act(() =>
      root.render(
        <StrictMode>
          <GlobalError error={error} />
        </StrictMode>,
      ),
    );

  render();
  const reference = page.querySelector('main p:last-child')?.textContent?.replace('错误编号 ', '') ?? '';
  expect(reference).toMatch(/^REACT-[\da-f-]{36}$/);
  expect(report).toHaveBeenCalledExactlyOnceWith(`[clowder:renderer-fatal] ${reference} ${error.stack}`);
  render();
  expect(page.querySelector('main p:last-child')?.textContent).toBe(`错误编号 ${reference}`);
  expect(report).toHaveBeenCalledTimes(1);
});

it('uses the existing digest in both the error page and support log', () => {
  const report = vi.spyOn(console, 'error').mockImplementation(() => {});
  const error = Object.assign(new Error('server render failed'), { digest: '1234567890' });

  act(() => root.render(<GlobalError error={error} />));

  expect(page.querySelector('main p:last-child')?.textContent).toBe('错误编号 1234567890');
  expect(report).toHaveBeenCalledExactlyOnceWith(`[clowder:renderer-fatal] 1234567890 ${error.stack}`);
});
