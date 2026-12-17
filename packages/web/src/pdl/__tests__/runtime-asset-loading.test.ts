import { expect, it, vi } from 'vitest';
import loadOrder from '../../../public/pdl/load-order.json';
import { mountChat, scriptSources } from '../runtime';
import type { ChatPort } from '../types';

it('requests styles together, preserves classic script order, and waits for every asset before starting', async () => {
  const start = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('clowderChat', { start });
  try {
    const mounted = mountChat({} as ChatPort);
    document.dispatchEvent(new Event('DOMContentLoaded'));
    await Promise.resolve();
    const styles = [...document.querySelectorAll<HTMLLinkElement>('link[href^="/pdl/"]')];
    expect(styles.map((link) => new URL(link.href).pathname)).toEqual(loadOrder.styles.map((path) => '/pdl/' + path));
    styles.forEach((link) => link.dispatchEvent(new Event('load')));
    await vi.waitFor(() => expect(document.querySelectorAll('script[src^="/pdl"]').length).toBe(scriptSources.length));
    const scripts = [...document.querySelectorAll<HTMLScriptElement>('script[src^="/pdl"]')];
    expect(scripts.map((script) => new URL(script.src).pathname)).toEqual(scriptSources);
    expect(scripts.every((script) => script.async === false)).toBe(true);
    scripts.slice(1).forEach((script) => script.dispatchEvent(new Event('load')));
    expect(start).not.toHaveBeenCalled();
    scripts[0].dispatchEvent(new Event('load'));
    await mounted;
    expect(start).toHaveBeenCalledTimes(1);
  } finally {
    vi.unstubAllGlobals();
  }
});
