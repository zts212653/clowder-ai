import { expect, it, vi } from 'vitest';
import loadOrder from '../../../public/pdl/load-order.json';
import { mountChat, scriptSources } from '../runtime';
import type { ChatPort } from '../types';

it('requests styles together, preserves classic script order, and waits for every asset before starting', async () => {
  const start = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('clowderChat', { start });
  try {
    const mounted = mountChat({} as ChatPort);
    const styles = await vi.waitFor(() => {
      const links = [...document.querySelectorAll<HTMLLinkElement>('link[href^="/pdl/"]')];
      expect(links.map((link) => new URL(link.href).pathname)).toEqual(
        loadOrder.styles.map((path) => '/pdl/' + path),
      );
      return links;
    });
    // Style bytes are still in flight: the runtime must not consider the styles done yet.
    styles.slice(0, -1).forEach((link) => link.dispatchEvent(new Event('load')));
    await vi.waitFor(() =>
      expect(document.querySelectorAll('script[src^="/pdl"]').length).toBe(scriptSources.length),
    );
    const scripts = [...document.querySelectorAll<HTMLScriptElement>('script[src^="/pdl"]')];
    expect(scripts.map((script) => new URL(script.src).pathname)).toEqual(scriptSources);
    expect(scripts.every((script) => script.async === false)).toBe(true);
    // The injected tags are never server-rendered defer tags; each one really has to load.
    expect(scripts.every((script) => !script.defer)).toBe(true);

    scripts.slice(1).forEach((script) => script.dispatchEvent(new Event('load')));
    expect(start).not.toHaveBeenCalled();
    // Every script has loaded but one stylesheet has not: still not ready for the first screen.
    expect(start).not.toHaveBeenCalled();
    styles.at(-1)!.dispatchEvent(new Event('load'));
    expect(start).not.toHaveBeenCalled();
    scripts[0].dispatchEvent(new Event('load'));
    await mounted;
    expect(start).toHaveBeenCalledTimes(1);
  } finally {
    vi.unstubAllGlobals();
  }
});
