// @vitest-environment node
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

/* Replay streams (theater) window their rendered units: `rpOlder` keeps prepending
   history to the model, but only the newest bounded slice reaches `unitsHtml`/the DOM.
   The rest stays in the model and appears when the replay seeks back to it. */
function streamContext() {
  const drawn: number[][] = [];
  const sandbox = createContext({
    PDL_BLOCKS: {
      stream(b: { from: unknown }, sc: { items?: number[] }) {
        drawn.push((Array.isArray(b.from) ? b.from : sc.items ?? []) as number[]);
        return '<div class="stream-list" data-stream="x" data-own="stream"></div>';
      },
    },
    PV: { units: {} },
    OWN: {},
    KEY_FNS: [],
    PAINT_SYNC: [],
    ENGINE_PARTS: {},
    pdlTrack: (value: unknown) => value,
    treeMatch: () => {},
    render: () => {},
    loadingDots: () => '',
    requestAnimationFrame: (fn: () => void) => {
      fn();
      return 1;
    },
    document: { querySelectorAll: () => [] },
    window: {},
    CSS: { escape: (value: string) => value },
    pv: (value: unknown) => value,
    pvList: (value: unknown, sc: { items?: number[] }) =>
      Array.isArray(value) ? value : ((sc.items ?? []) as number[]),
    tc: (key: string) => key,
    h: (value: unknown) => String(value),
  });
  runInContext(readFileSync('public/pdl/library/stream.js', 'utf8'), sandbox);
  const ctx = sandbox as unknown as {
    PDL_BLOCKS: { stream(b: Record<string, unknown>, sc: object, root?: object): string };
  };
  return { ctx, drawn };
}

const replayModel = (items: number[]) => ({ items, player: { playing: false }, rp: { source: 'thread' } });
const chatModel = (items: number[]) => ({ items });

describe('bounded replay stream window', () => {
  it('renders every unit for an ordinary message stream', () => {
    const { ctx, drawn } = streamContext();
    const items = Array.from({ length: 40 }, (_, i) => i);
    ctx.PDL_BLOCKS.stream({ type: 'stream', from: '$.items' }, chatModel(items));
    expect(drawn).toEqual([items]);
  });

  it('keeps only the newest window for a replay stream and marks the window', () => {
    const { ctx, drawn } = streamContext();
    const items = Array.from({ length: 40 }, (_, i) => i);
    const html = ctx.PDL_BLOCKS.stream({ type: 'stream', from: '$.items' }, replayModel(items));
    expect(drawn).toHaveLength(1);
    expect(drawn[0]).toEqual(items.slice(-12));
    expect(drawn[0].at(-1)).toBe(39);
    expect(html).toContain('data-window="12"');
    expect(html).toContain('data-window-start="28"');
  });

  it('stays bounded after many "load earlier" prepends and preserves the newest content', () => {
    const { ctx, drawn } = streamContext();
    let items = Array.from({ length: 10 }, (_, i) => i);
    for (let load = 0; load < 8; load++) {
      items = Array.from({ length: 20 }, (_, i) => -20 * (load + 1) + i).concat(items);
      ctx.PDL_BLOCKS.stream({ type: 'stream', from: '$.items' }, replayModel(items));
    }
    expect(items).toHaveLength(170);
    expect(drawn).toHaveLength(8);
    expect(drawn.every((rows) => rows.length <= 12)).toBe(true);
    expect(drawn.every((rows) => rows.length === 12)).toBe(true);
    // Same newest row and order the unwindowed model would show at the bottom.
    expect(drawn.at(-1)).toEqual(items.slice(-12));
    expect(drawn.at(-1)?.at(-1)).toBe(items.at(-1));
  });

  it('honours an explicit window on any stream without changing the model', () => {
    const { ctx, drawn } = streamContext();
    const items = Array.from({ length: 30 }, (_, i) => i);
    ctx.PDL_BLOCKS.stream({ type: 'stream', from: '$.items', window: 5 }, chatModel(items));
    expect(drawn[0]).toEqual(items.slice(-5));
    expect(items).toHaveLength(30);
  });

  it('does not wrap streams shorter than the window', () => {
    const { ctx, drawn } = streamContext();
    const items = [1, 2, 3];
    const html = ctx.PDL_BLOCKS.stream({ type: 'stream', from: '$.items' }, replayModel(items));
    expect(drawn[0]).toEqual(items);
    expect(html).not.toContain('data-window=');
  });
});
