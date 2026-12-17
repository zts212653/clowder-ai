import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { expect, it } from 'vitest';

const pluginsSource = readFileSync('public/pdl-app/plugins.js', 'utf8');

type FrameMessage = (
  message: Record<string, unknown>,
  frame: HTMLIFrameElement,
  event: { origin: string; source: { postMessage: (message: Record<string, unknown>, origin: string) => void } },
) => void;

it('broadcasts the live theme to every mounted plugin frame and handshakes late frames', () => {
  const styleValues = new Map<string, string>([
    ['--bg-page', '#f5f1ea'],
    ['--bg-group', '#fefaf3'],
    ['--accent', '#a9624a'],
    ['--font-text', '"Inter", sans-serif'],
    ['--sample-typography', '"Sample Serif", serif'],
  ]);
  const posted: Array<{ frame: string; message: Record<string, unknown>; origin: string }> = [];
  const state = {
    plugins: { 'test-theme-plugin': { installed: true, on: true } },
    tweaks: { theme: 'light' },
    popOn: {},
    plug: {},
  };
  const ctx: Record<string, unknown> = {
    document,
    window,
    CSS,
    Node,
    MutationObserver: class {
      observe() {}
    },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    getComputedStyle: () => ({ getPropertyValue: (name: string) => styleValues.get(name) || '' }),
    S: state,
    stMode: () => state.tweaks.theme,
    A: {},
    VM: {},
    CHANGES: {},
    INPUTS: {},
    ENT: {},
    MODALS: {},
    STATE_ROOTS: {},
    SET_AFTER: {},
    FORMS: {},
    PDL_VIEWS: {
      'test.themed': { plugin: 'test-theme-plugin', type: 'frame' },
      'test.late': { plugin: 'test-theme-plugin', type: 'frame' },
    },
    PDL_PLUGIN_REQ: { 'test-theme-plugin': { frame: { path: 'frame', method: 'GET' } } },
    PDL_SLOT_ITEMS: {},
    PDL_SLOT_REJECTS: {},
    PDL_PLUGINS: [],
    PDL_REPLACES: {},
    PDL_INSERT_SKIPS: {},
    PAGES: {},
    PANELS: {},
    PDL_THEME_SYNC: [],
    LEAVE_ASK: [],
    ENGINE_PARTS: { framePost: () => false },
    PLATFORM: { uuid: () => 'nonce-' + Math.random().toString(16).slice(2), clipboard() {}, download() {} },
    onStart() {},
    onRender() {},
    render() {},
    navStale() {},
    chatDataRender() {},
    settleHold() {},
    placementData: () => ({ plugins: [] }),
    plugOn: () => true,
    tc: (key: string) => key,
    h: (value: unknown) => String(value ?? ''),
    icon: () => '',
    btn: () => '<button></button>',
    toast() {},
    dialog() {},
    actFn: () => () => {},
    api: { get: async () => ({}), post: async () => ({}), on() {} },
    chatPort: { action: async () => undefined },
    pdlView: () => '',
    pdlReads: () => ({}),
    projectData: () => ({ load: '', value: { html: '<p>Hi</p>' } }),
    projectionNeeded: new Set(),
    vmRead: () => undefined,
    pdlEntry: () => null,
    pdlWhen: () => true,
  };
  const context = createContext(ctx);
  runInContext(pluginsSource, context, { filename: 'pdl-app/plugins.js' });
  runInContext('bindPluginSpaces(); bindPluginRequests()', context);
  const sync = (ctx.PDL_THEME_SYNC as Array<() => void>)[0];
  expect(sync).toBeTypeOf('function');
  const frameMessage = runInContext('A.pluginFrameMessage', context) as FrameMessage;

  const mount = (node: string) => {
    const nonce = runInContext(
      `VM.pluginFrame('test-theme-plugin',{request:'frame'},{},${JSON.stringify(node)}).name`,
      context,
    ) as string;
    const frame = document.createElement('iframe');
    frame.dataset.frameKey = node;
    frame.dataset.frameOnMessage = 'pluginFrameMessage';
    frame.srcdoc = '<p>Hi</p>';
    document.body.append(frame);
    const source = {
      postMessage(message: Record<string, unknown>, origin: string) {
        posted.push({ frame: node, message, origin });
      },
    };
    Object.defineProperty(frame, 'contentWindow', { value: source, configurable: true });
    frameMessage({ channel: 'clowder-plugin-ui/v1', nonce, type: 'ready' }, frame, {
      origin: 'null',
      source,
    });
    return { frame, nonce };
  };

  const first = mount('test.themed');
  expect(posted).toHaveLength(1);
  expect(posted[0]?.frame).toBe('test.themed');
  expect(posted[0]?.message).toMatchObject({
    channel: 'clowder-plugin-ui/v1',
    type: 'theme',
    theme: 'light',
    mode: 'light',
  });
  expect((posted[0]?.message.tokens as Record<string, string>)['--bg-page']).toBe('#f5f1ea');
  expect((posted[0]?.message.tokens as Record<string, string>)['--font-text']).toBe('"Inter", sans-serif');
  expect((posted[0]?.message.tokens as Record<string, string>)['--sample-typography']).toBeUndefined();

  // A frame mounted after the theme is already set gets the same payload through ready.
  mount('test.late');
  expect(posted).toHaveLength(2);
  expect(posted[1]?.frame).toBe('test.late');
  expect(posted[1]?.message).toMatchObject({ type: 'theme', theme: 'light', mode: 'light' });
  expect((posted[1]?.message.tokens as Record<string, string>)['--font-text']).toBe('"Inter", sans-serif');
  expect((posted[1]?.message.tokens as Record<string, string>)['--sample-typography']).toBeUndefined();

  // Live toggle reaches both mounted frames once.
  (ctx.S as { tweaks: { theme: string } }).tweaks.theme = 'dark';
  styleValues.set('--bg-page', '#151517');
  sync();
  expect(posted).toHaveLength(4);
  expect(
    posted
      .slice(2)
      .map((item) => item.frame)
      .sort(),
  ).toEqual(['test.late', 'test.themed']);
  for (const item of posted.slice(2)) {
    expect(item.message).toMatchObject({ type: 'theme', theme: 'dark', mode: 'dark' });
    expect((item.message.tokens as Record<string, string>)['--bg-page']).toBe('#151517');
    expect((item.message.tokens as Record<string, string>)['--font-text']).toBe('"Inter", sans-serif');
    expect((item.message.tokens as Record<string, string>)['--sample-typography']).toBeUndefined();
  }
  for (const item of posted)
    expect((item.message.tokens as Record<string, string>)['--sample-typography']).toBeUndefined();

  // An unchanged payload is not re-sent (no message storm).
  sync();
  expect(posted).toHaveLength(4);
  expect(first.frame.isConnected).toBe(true);
});
