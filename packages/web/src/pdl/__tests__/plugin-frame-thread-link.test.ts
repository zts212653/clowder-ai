// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const pluginsSource = readFileSync('public/pdl-app/plugins.js', 'utf8');
const CHANNEL = 'clowder-plugin-ui/v1';

type Reply = (message: Record<string, unknown>, origin: string) => void;
type FrameMessage = (
  message: Record<string, unknown>,
  frame: HTMLIFrameElement,
  event: { origin: string; source: { postMessage: Reply } },
) => void;
type PluginAction = (data: Record<string, unknown>, trigger?: HTMLElement) => Promise<unknown>;
type MountOptions = {
  bridge?: Record<string, boolean>;
  focus?: boolean;
  off?: boolean;
  panel?: boolean;
  srcdoc?: boolean;
  workbench?: string;
};

let focused: Element | null = null;

function createHarness() {
  const action = vi.fn<(...args: unknown[]) => Promise<unknown>>().mockResolvedValue(true);
  const api = {
    get: vi.fn(async (): Promise<unknown> => ({})),
    post: vi.fn(async (): Promise<unknown> => ({})),
    on() {},
  };
  const navigatorState = { isActive: true };
  const location = { href: 'http://127.0.0.1:4173/thread/current', origin: 'http://127.0.0.1:4173' };
  const plugins: Record<string, { installed: boolean; on: boolean }> = {};
  const views: Record<
    string,
    {
      plugin: string;
      type: string;
      bridge?: Record<string, boolean>;
      src?: string;
      blocks?: { type: string; id: string }[];
    }
  > = {};
  const requests: Record<string, Record<string, { path: string }>> = {};
  const state = { plugins, tweaks: { theme: 'light' }, popOn: {}, plug: {} };
  const ctx: Record<string, unknown> = {
    document,
    window,
    location,
    navigator: { userActivation: navigatorState },
    CSS,
    Node,
    URL,
    Date,
    TextEncoder,
    setTimeout,
    clearTimeout,
    MutationObserver: class {
      observe() {}
    },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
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
    PDL_VIEWS: views,
    PDL_PLUGIN_REQ: requests,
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
    PLATFORM: {
      uuid: () => 'nonce-' + Math.random().toString(16).slice(2),
      clipboard: vi.fn(),
      download() {},
    },
    onStart() {},
    onRender() {},
    render() {},
    navStale() {},
    chatDataRender() {},
    settleHold() {},
    placementData: () => ({ plugins: [] }),
    plugOn: (plugin: string) => plugins[plugin]?.on === true,
    tc: (key: string) => key,
    h: (value: unknown) => String(value ?? ''),
    icon: () => '',
    btn: () => '<button></button>',
    toast() {},
    dialog() {},
    actFn: () => () => {},
    api,
    chatPort: { action },
    pdlView: () => '',
    pdlReads: () => ({}),
    projectData: () => ({ load: '', value: { html: '<p>Threads</p>' } }),
    projectionNeeded: new Set(),
    vmRead: () => undefined,
    pdlEntry: () => null,
    pdlWhen: () => true,
  };
  Object.defineProperty(document, 'activeElement', { configurable: true, get: () => focused });
  const context = createContext(ctx);
  runInContext(pluginsSource, context, { filename: 'pdl-app/plugins.js' });
  runInContext('bindPluginRequests()', context);
  const frameMessage = runInContext('A.pluginFrameMessage', context) as FrameMessage;
  const pluginAction = runInContext('A.plugin', context) as PluginAction;
  const clipboard = (ctx.PLATFORM as { clipboard: ReturnType<typeof vi.fn> }).clipboard;

  function mount(node: string, options: MountOptions = {}) {
    const plugin = 'test-thread';
    plugins[plugin] = { installed: true, on: !options.off };
    views[node] = {
      plugin,
      type: 'frame',
      bridge: options.bridge ?? { openThread: true },
      ...(options.srcdoc === false ? { src: 'https://plugin.test/view' } : {}),
    };
    if (options.workbench)
      views[options.workbench] = {
        plugin,
        type: 'view',
        blocks: [{ type: 'view', id: node }],
      };
    requests[plugin] = { frame: { path: 'frame' }, open: { path: 'open' } };
    const frame = document.createElement('iframe');
    frame.dataset.frameKey = node;
    if (options.srcdoc === false) frame.src = 'https://plugin.test/view';
    else frame.srcdoc = '<p>Threads</p>';
    if (options.panel) {
      const panel = document.createElement('aside');
      panel.className = 'panel ws';
      document.body.append(panel);
      panel.append(frame);
    } else document.body.append(frame);
    if (options.focus === false) {
      const other = document.createElement('input');
      document.body.append(other);
      focused = other;
    } else focused = frame;
    const nonce = runInContext(
      `VM.pluginFrame(${JSON.stringify(plugin)},{request:'frame'},{},${JSON.stringify(node)}).name`,
      context,
    ) as string;
    return { frame, node, nonce };
  }

  function send(
    message: Record<string, unknown>,
    mounted: ReturnType<typeof mount>,
    overrides: { nonce?: string; origin?: string } = {},
  ) {
    const reply = vi.fn();
    frameMessage(
      { channel: CHANNEL, nonce: overrides.nonce ?? mounted.nonce, requestId: 1, ...message },
      mounted.frame,
      {
        origin: overrides.origin ?? (mounted.frame.hasAttribute('srcdoc') ? 'null' : new URL(mounted.frame.src).origin),
        source: { postMessage: reply },
      },
    );
    return reply;
  }

  return {
    action,
    api,
    clipboard,
    frameMessage,
    location,
    mount,
    navigatorState,
    plugin: pluginAction,
    plugins,
    send,
    state,
    views,
  };
}

let harness: ReturnType<typeof createHarness>;

beforeEach(() => {
  document.body.innerHTML = '';
  focused = null;
  harness = createHarness();
});

afterEach(() => {
  document.body.innerHTML = '';
  Reflect.deleteProperty(document, 'activeElement');
  Reflect.deleteProperty(document, 'hidden');
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it('opens a host-built same-origin thread URL for http and https pages', async () => {
  const httpFrame = harness.mount('test.thread.http');
  const httpReply = harness.send({ type: 'openThread', value: 'thread_01-Ab' }, httpFrame);
  await vi.waitFor(() =>
    expect(httpReply).toHaveBeenCalledWith(expect.objectContaining({ result: true }), '*'),
  );
  expect(harness.action).toHaveBeenCalledExactlyOnceWith('platform:openUrl', {
    url: 'http://127.0.0.1:4173/thread/thread_01-Ab',
  });

  harness.location.href = 'https://local.test:8443/thread/current';
  harness.location.origin = 'https://local.test:8443';
  const httpsFrame = harness.mount('test.thread.https');
  const longest = 'A'.repeat(200);
  const httpsReply = harness.send({ type: 'openThread', value: longest }, httpsFrame);
  await vi.waitFor(() =>
    expect(httpsReply).toHaveBeenCalledWith(expect.objectContaining({ result: true }), '*'),
  );
  expect(harness.action).toHaveBeenLastCalledWith('platform:openUrl', {
    url: 'https://local.test:8443/thread/' + longest,
  });
});

it('rejects unapproved, inactive, unfocused, forged, cross-origin and non-srcdoc requests', async () => {
  const unapproved = harness.mount('test.thread.unapproved', { bridge: { openUrl: true } });
  let reply = harness.send({ type: 'openThread', value: 'thread_1' }, unapproved);
  await vi.waitFor(() =>
    expect(reply).toHaveBeenCalledWith(
      expect.objectContaining({ error: 'openThread is not granted to this view' }),
      '*',
    ),
  );

  const inactive = harness.mount('test.thread.inactive');
  harness.navigatorState.isActive = false;
  reply = harness.send({ type: 'openThread', value: 'thread_1' }, inactive);
  await vi.waitFor(() =>
    expect(reply).toHaveBeenCalledWith(
      expect.objectContaining({ error: 'User activation is required to open a thread' }),
      '*',
    ),
  );

  const unfocused = harness.mount('test.thread.unfocused', { focus: false });
  reply = harness.send({ type: 'openThread', value: 'thread_1' }, unfocused);
  await vi.waitFor(() =>
    expect(reply).toHaveBeenCalledWith(
      expect.objectContaining({ error: 'User activation is required to open a thread' }),
      '*',
    ),
  );

  const external = harness.mount('test.thread.external', { srcdoc: false });
  reply = harness.send({ type: 'openThread', value: 'thread_1' }, external);
  await vi.waitFor(() =>
    expect(reply).toHaveBeenCalledWith(
      expect.objectContaining({ error: 'openThread is not granted to this view' }),
      'https://plugin.test',
    ),
  );

  const valid = harness.mount('test.thread.forged');
  const forged = harness.send({ type: 'openThread', value: 'thread_1' }, valid, { nonce: 'forged' });
  const crossOrigin = harness.send({ type: 'openThread', value: 'thread_1' }, valid, {
    origin: 'https://evil.test',
  });

  const disabled = harness.mount('test.thread.disabled', { off: true });
  const off = harness.send({ type: 'openThread', value: 'thread_1' }, disabled);

  await Promise.resolve();
  expect(forged).not.toHaveBeenCalled();
  expect(crossOrigin).not.toHaveBeenCalled();
  expect(off).not.toHaveBeenCalled();
  expect(harness.action).not.toHaveBeenCalled();
});

it('rejects every value that is not one raw thread id', async () => {
  const mounted = harness.mount('test.thread.ids');
  const invalid: unknown[] = [
    'https://evil.test/thread/x',
    '//evil.test/thread/x',
    '/thread/x',
    '../thread/x',
    'thread/../x',
    '..',
    '.hidden',
    'a.b',
    'a\\b',
    'a%2Fb',
    'a?x=1',
    'a#fragment',
    '',
    '-leading',
    '_leading',
    'a b',
    'thread\t1',
    'é',
    'x'.repeat(201),
    null,
    42,
    {},
    ['thread_1'],
  ];
  for (const value of invalid) {
    const reply = harness.send({ type: 'openThread', value }, mounted);
    await vi.waitFor(() =>
      expect(reply).toHaveBeenCalledWith(expect.objectContaining({ error: 'Invalid openThread target' }), '*'),
    );
  }
  expect(harness.action).not.toHaveBeenCalled();
});

it('requires the host to confirm the open and refuses non-http(s) pages', async () => {
  const mounted = harness.mount('test.thread.host');

  harness.action.mockResolvedValueOnce(false);
  let reply = harness.send({ type: 'openThread', value: 'thread_1' }, mounted);
  await vi.waitFor(() =>
    expect(reply).toHaveBeenCalledWith(expect.objectContaining({ error: 'Open thread is unavailable' }), '*'),
  );

  harness.action.mockResolvedValueOnce(undefined);
  reply = harness.send({ type: 'openThread', value: 'thread_1' }, mounted);
  await vi.waitFor(() =>
    expect(reply).toHaveBeenCalledWith(expect.objectContaining({ error: 'Open thread is unavailable' }), '*'),
  );

  harness.action.mockRejectedValueOnce(new Error('host denied'));
  reply = harness.send({ type: 'openThread', value: 'thread_1' }, mounted);
  await vi.waitFor(() =>
    expect(reply).toHaveBeenCalledWith(expect.objectContaining({ error: 'host denied' }), '*'),
  );

  harness.action.mockClear();
  harness.location.href = 'file:///C:/app/index.html';
  harness.location.origin = 'null';
  reply = harness.send({ type: 'openThread', value: 'thread_1' }, mounted);
  await vi.waitFor(() =>
    expect(reply).toHaveBeenCalledWith(expect.objectContaining({ error: 'Open thread is unavailable' }), '*'),
  );
  expect(harness.action).not.toHaveBeenCalled();
});

it('keeps the existing openUrl guard HTTPS-only and separate from openThread', async () => {
  const mounted = harness.mount('test.thread.url', { bridge: { openUrl: true } });

  let reply = harness.send({ type: 'openUrl', value: 'http://127.0.0.1:4173/thread/x' }, mounted);
  await vi.waitFor(() =>
    expect(reply).toHaveBeenCalledWith(expect.objectContaining({ error: 'Invalid openUrl target' }), '*'),
  );
  expect(harness.action).not.toHaveBeenCalled();

  reply = harness.send({ type: 'openUrl', value: 'https://example.test/evidence' }, mounted);
  await vi.waitFor(() =>
    expect(reply).toHaveBeenCalledWith(expect.objectContaining({ result: true }), '*'),
  );
  expect(harness.action).toHaveBeenCalledExactlyOnceWith('platform:openUrl', {
    url: 'https://example.test/evidence',
  });

  reply = harness.send({ type: 'openThread', value: 'thread_1' }, mounted);
  await vi.waitFor(() =>
    expect(reply).toHaveBeenCalledWith(
      expect.objectContaining({ error: 'openThread is not granted to this view' }),
      '*',
    ),
  );
});

const workbenchOpen = (node: string) => ({
  act: 'open',
  args: { node, anchor: 'panel', as: 'beside' },
});

function streamTrigger(act = 'plugin') {
  let stream = document.getElementById('stream');
  if (!stream) {
    stream = document.createElement('div');
    stream.id = 'stream';
    document.body.append(stream);
  }
  const button = document.createElement('button');
  button.dataset.act = act;
  stream.append(button);
  focused = button;
  return button;
}

async function clickOpen(trigger: HTMLElement | undefined, receipt: Record<string, unknown>) {
  harness.api.get.mockResolvedValueOnce(receipt);
  await harness.plugin({ plugin: 'test-thread', request: 'open' }, trigger);
}

it('hands focus once to the frame opened by the clicked message card', async () => {
  const mounted = harness.mount('test.thread.frame', {
    bridge: {},
    panel: true,
    workbench: 'test.thread.workbench',
  });
  const trigger = streamTrigger();
  const focus = vi.spyOn(HTMLElement.prototype, 'focus');

  await clickOpen(trigger, workbenchOpen('test.thread.workbench'));
  harness.send({ type: 'ready' }, mounted);

  expect(focus).toHaveBeenCalledTimes(1);
  expect(focus.mock.instances[0]).toBe(mounted.frame);
  expect(focus.mock.calls[0]).toEqual([{ preventScroll: true }]);

  harness.send({ type: 'ready' }, mounted);
  expect(focus).toHaveBeenCalledTimes(1);
});

it('records no handoff unless a focused plugin card in the visible stream was clicked', async () => {
  const mounted = harness.mount('test.thread.frame', {
    bridge: {},
    panel: true,
    workbench: 'test.thread.workbench',
  });
  const focus = vi.spyOn(HTMLElement.prototype, 'focus');
  const receipt = workbenchOpen('test.thread.workbench');

  harness.api.get.mockResolvedValueOnce(receipt);
  await harness.plugin({ plugin: 'test-thread', request: 'open' });
  harness.send({ type: 'ready' }, mounted);

  let trigger = streamTrigger('other');
  await clickOpen(trigger, receipt);
  harness.send({ type: 'ready' }, mounted);

  trigger = document.createElement('button');
  trigger.dataset.act = 'plugin';
  document.body.append(trigger);
  focused = trigger;
  await clickOpen(trigger, receipt);
  harness.send({ type: 'ready' }, mounted);

  trigger = streamTrigger();
  focused = document.body;
  await clickOpen(trigger, receipt);
  harness.send({ type: 'ready' }, mounted);

  trigger = streamTrigger();
  harness.navigatorState.isActive = false;
  await clickOpen(trigger, receipt);
  harness.send({ type: 'ready' }, mounted);

  expect(focus).not.toHaveBeenCalled();
});

it('records only a declared same-plugin beside-panel open receipt', async () => {
  const mounted = harness.mount('test.thread.frame', {
    bridge: {},
    panel: true,
    workbench: 'test.thread.workbench',
  });
  harness.views['other.workbench'] = { plugin: 'other', type: 'view', blocks: [{ type: 'view', id: 'other.frame' }] };
  harness.views['other.frame'] = { plugin: 'other', type: 'frame' };
  const focus = vi.spyOn(HTMLElement.prototype, 'focus');
  const trigger = streamTrigger();

  for (const receipt of [
    { error: 'denied' },
    { act: 'open', args: { node: 'test.thread.workbench', anchor: 'panel', as: 'cover' } },
    { act: 'open', args: { node: 'test.thread.workbench', anchor: 'sidebar', as: 'beside' } },
    { act: 'open', args: { node: 'other.workbench', anchor: 'panel', as: 'beside' } },
  ]) {
    await clickOpen(trigger, receipt);
    harness.send({ type: 'ready' }, mounted);
  }

  expect(focus).not.toHaveBeenCalled();
});

it('ignores forged ready messages and still takes the genuine one once', async () => {
  const mounted = harness.mount('test.thread.frame', {
    bridge: {},
    panel: true,
    workbench: 'test.thread.workbench',
  });
  const focus = vi.spyOn(HTMLElement.prototype, 'focus');
  const trigger = streamTrigger();
  await clickOpen(trigger, workbenchOpen('test.thread.workbench'));

  harness.send({ type: 'ready' }, mounted, { nonce: 'forged' });
  harness.send({ type: 'ready' }, mounted, { origin: 'https://evil.test' });
  expect(focus).not.toHaveBeenCalled();

  harness.send({ type: 'ready' }, mounted);
  expect(focus).toHaveBeenCalledTimes(1);
});

it('matches only the opened node or its directly referenced frames', async () => {
  const target = harness.mount('test.thread.frame', {
    bridge: {},
    panel: true,
    workbench: 'test.thread.workbench',
  });
  const other = harness.mount('test.thread.other', {
    bridge: {},
    panel: true,
    workbench: 'test.thread.other.workbench',
  });
  const focus = vi.spyOn(HTMLElement.prototype, 'focus');
  const trigger = streamTrigger();
  await clickOpen(trigger, workbenchOpen('test.thread.workbench'));

  harness.send({ type: 'ready' }, other);
  expect(focus).not.toHaveBeenCalled();

  harness.send({ type: 'ready' }, target);
  expect(focus).toHaveBeenCalledTimes(1);
  expect(focus.mock.instances[0]).toBe(target.frame);
});

it('does not focus external, hidden, or covered frames', async () => {
  const focus = vi.spyOn(HTMLElement.prototype, 'focus');

  const external = harness.mount('test.thread.external', {
    bridge: {},
    panel: true,
    srcdoc: false,
    workbench: 'test.thread.external.workbench',
  });
  await clickOpen(streamTrigger(), workbenchOpen('test.thread.external.workbench'));
  harness.send({ type: 'ready' }, external);
  expect(focus).not.toHaveBeenCalled();

  const hidden = harness.mount('test.thread.hidden', {
    bridge: {},
    panel: true,
    workbench: 'test.thread.hidden.workbench',
  });
  await clickOpen(streamTrigger(), workbenchOpen('test.thread.hidden.workbench'));
  hidden.frame.closest('.panel.ws')?.setAttribute('hidden', '');
  harness.send({ type: 'ready' }, hidden);
  expect(focus).not.toHaveBeenCalled();

  const covered = harness.mount('test.thread.covered', {
    bridge: {},
    panel: true,
    workbench: 'test.thread.covered.workbench',
  });
  await clickOpen(streamTrigger(), workbenchOpen('test.thread.covered.workbench'));
  covered.frame.closest('.panel.ws')?.classList.add('layer-covered');
  harness.send({ type: 'ready' }, covered);
  expect(focus).not.toHaveBeenCalled();
});

it('also hands focus when the opened node is itself a frame', async () => {
  const mounted = harness.mount('test.thread.direct', { bridge: {}, panel: true });
  const focus = vi.spyOn(HTMLElement.prototype, 'focus');

  await clickOpen(streamTrigger(), workbenchOpen('test.thread.direct'));
  harness.send({ type: 'ready' }, mounted);

  expect(focus).toHaveBeenCalledTimes(1);
  expect(focus.mock.instances[0]).toBe(mounted.frame);
});

it('resolves the referenced frame when the declaration arrives after the click', async () => {
  const mounted = harness.mount('test.thread.lazy', { bridge: {}, panel: true });
  harness.views['test.thread.lazy.workbench'] = { plugin: 'test-thread', type: 'view' };
  const focus = vi.spyOn(HTMLElement.prototype, 'focus');

  await clickOpen(streamTrigger(), workbenchOpen('test.thread.lazy.workbench'));
  harness.views['test.thread.lazy.workbench'].blocks = [{ type: 'view', id: 'test.thread.lazy' }];
  harness.send({ type: 'ready' }, mounted);

  expect(focus).toHaveBeenCalledTimes(1);
  expect(focus.mock.instances[0]).toBe(mounted.frame);
});

it('does not auto-focus frames granted openUrl or openThread', async () => {
  const focus = vi.spyOn(HTMLElement.prototype, 'focus');
  const mounted: ReturnType<typeof harness.mount>[] = [];
  for (const grant of ['openUrl', 'openThread']) {
    const node = 'test.thread.grant.' + grant;
    mounted.push(
      harness.mount(node, {
        bridge: { [grant]: true },
        panel: true,
        workbench: node + '.workbench',
      }),
    );
    await clickOpen(streamTrigger(), workbenchOpen(node + '.workbench'));
  }
  for (const item of mounted) harness.send({ type: 'ready' }, item);
  expect(focus).not.toHaveBeenCalled();
});

it('does not take focus after the click moved, expired, or went to the background', async () => {
  const focus = vi.spyOn(HTMLElement.prototype, 'focus');

  const moved = harness.mount('test.thread.moved', {
    bridge: {},
    panel: true,
    workbench: 'test.thread.moved.workbench',
  });
  await clickOpen(streamTrigger(), workbenchOpen('test.thread.moved.workbench'));
  const other = document.createElement('input');
  document.body.append(other);
  focused = other;
  harness.send({ type: 'ready' }, moved);
  expect(focus).not.toHaveBeenCalled();

  const inactive = harness.mount('test.thread.inactive', {
    bridge: {},
    panel: true,
    workbench: 'test.thread.inactive.workbench',
  });
  await clickOpen(streamTrigger(), workbenchOpen('test.thread.inactive.workbench'));
  harness.navigatorState.isActive = false;
  harness.send({ type: 'ready' }, inactive);
  expect(focus).not.toHaveBeenCalled();
  harness.navigatorState.isActive = true;

  const background = harness.mount('test.thread.background', {
    bridge: {},
    panel: true,
    workbench: 'test.thread.background.workbench',
  });
  await clickOpen(streamTrigger(), workbenchOpen('test.thread.background.workbench'));
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
  harness.send({ type: 'ready' }, background);
  expect(focus).not.toHaveBeenCalled();
  Reflect.deleteProperty(document, 'hidden');

  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  const expired = harness.mount('test.thread.expired', {
    bridge: {},
    panel: true,
    workbench: 'test.thread.expired.workbench',
  });
  await clickOpen(streamTrigger(), workbenchOpen('test.thread.expired.workbench'));
  clock.mockReturnValue(now + 16000);
  harness.send({ type: 'ready' }, expired);
  expect(focus).not.toHaveBeenCalled();
  clock.mockRestore();
});

it('retires the handoff when another card is clicked', async () => {
  const mounted = harness.mount('test.thread.frame', {
    bridge: {},
    panel: true,
    workbench: 'test.thread.workbench',
  });
  const focus = vi.spyOn(HTMLElement.prototype, 'focus');

  await clickOpen(streamTrigger(), workbenchOpen('test.thread.workbench'));
  await clickOpen(streamTrigger(), {});
  harness.send({ type: 'ready' }, mounted);

  expect(focus).not.toHaveBeenCalled();
});

it('never hands a stale clipboard receipt to a reloaded frame that reused the request id', async () => {
  const mounted = harness.mount('test.thread.clipboard', { bridge: {} });
  harness.send({ type: 'ready' }, mounted);

  const stale = Promise.withResolvers<undefined>();
  const live = Promise.withResolvers<undefined>();
  harness.clipboard.mockReturnValueOnce(stale.promise).mockReturnValueOnce(live.promise);

  const staleReply = harness.send(
    { type: 'clipboard.text', value: 'https://host.test/thread/old', requestId: 1 },
    mounted,
  );
  await vi.waitFor(() => expect(harness.clipboard).toHaveBeenCalledTimes(1));

  // The frame document reloads and reuses request id 1 for its next copy before the old write settles.
  harness.send({ type: 'ready' }, mounted);
  const liveReply = harness.send(
    { type: 'clipboard.text', value: 'https://host.test/thread/new', requestId: 1 },
    mounted,
  );
  await vi.waitFor(() => expect(harness.clipboard).toHaveBeenCalledTimes(2));

  live.resolve(undefined);
  await vi.waitFor(() =>
    expect(liveReply).toHaveBeenCalledWith(expect.objectContaining({ result: true, requestId: 1 }), '*'),
  );
  stale.resolve(undefined);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(staleReply).not.toHaveBeenCalled();
});
